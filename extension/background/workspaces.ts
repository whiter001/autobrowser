import {
  DEFAULT_WORKSPACE_LEASE_MS,
  createWorkspaceState,
  isWorkspaceReadonlyCommand,
  normalizeWorkspaceId,
  type WorkspaceAttachment,
  type WorkspaceAttachmentKeep,
  type WorkspaceAttachmentMode,
  type WorkspaceAttachmentOrigin,
  type WorkspaceRecord,
} from '../../src/core/workspaces.js'
import { createToolError } from '../../src/core/tool-error.js'
import { storageLocalGet, storageLocalSet, tabsCreate, tabsQuery, tabsRemove } from './chrome.js'
import { isDeadlineExceeded, withHardDeadline } from './operation-context.js'
import { PERSISTENCE_KEYS, getPersistenceTracker } from './state-persistence.js'
import { createStaleTabHandleError, resolveTabInput } from './targeting.js'
import {
  createChromeWorkspaceGroupApi,
  createWorkspaceGroupsController,
  type StoredWorkspaceGroups,
  type WorkspaceGroupApi,
} from './workspace-groups.js'
import type { CommandArgs, ExtensionState, GetTargetTab, TabInput, TabSummary } from './types.js'

// 键名与版本从持久化协议清单读取
const WORKSPACE_STORAGE_KEY = PERSISTENCE_KEYS.workspaces.key

/**
 * 单次 storage.local 写的有界上限：某次写 Promise 永不 settle 时解开 persistChain，
 * 避免后续 persist 全部永久排队。取 5s 高于 boundedTailTask 的默认 2s 展示层上限，
 * 正常慢写在展示层先报 warning 后有充足时间落盘，真挂死时 5s 内一定能解锁链。
 */
const WORKSPACE_PERSIST_WRITE_TIMEOUT_MS = 5_000

/** 自动认领只需要 id/active/url；chrome.tabs.Tab 与 TabSummary 都满足 */
interface AutoAttachTab {
  id?: number | null | undefined
  active?: boolean | undefined
  url?: string | undefined
  pendingUrl?: string | undefined
}

interface WorkspaceManagerDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  createTab?: ((url: string) => Promise<chrome.tabs.Tab | undefined>) | undefined
  listTabs?: (() => Promise<AutoAttachTab[]>) | undefined
  /** finish 关闭临时页；与 tabsRemove 同样的签名，测试可注入假浏览器 */
  closeTabs?: ((tabIds: number[]) => Promise<void>) | undefined
  storageGet?: ((keys: string | string[] | null) => Promise<Record<string, unknown>>) | undefined
  storageSet?: ((items: Record<string, unknown>) => Promise<void>) | undefined
  /** 标签组展示层；null 表示浏览器不支持，传 undefined 时探测当前环境 */
  groupApi?: WorkspaceGroupApi | null | undefined
  now?: (() => number) | undefined
  leaseMs?: number | undefined
  /** 展示层/落盘尾部的有界等待上限；超时只记 warnings，不影响归属提交 */
  backgroundTaskTimeoutMs?: number | undefined
  /** 单次 storage.local 写的超时上限；测试可缩短，默认取 WORKSPACE_PERSIST_WRITE_TIMEOUT_MS */
  persistWriteTimeoutMs?: number | undefined
}

/** 浏览器自身页面无法被 debugger 附加，自动认领时必须跳过；about:blank 仍可调试 */
const UNDEBUGGABLE_URL_PROTOCOLS = new Set([
  'chrome:',
  'edge:',
  'devtools:',
  'chrome-extension:',
  'edge-extension:',
  'chrome-untrusted:',
  'chrome-search:',
  'view-source:',
])

function isAutoAttachableUrl(url: string | undefined): boolean {
  const protocol = /^\s*([a-z][a-z0-9+.-]*):/i.exec(url || '')?.[1]
  return !protocol || !UNDEBUGGABLE_URL_PROTOCOLS.has(`${protocol.toLowerCase()}:`)
}

function isAutoAttachableTab(tab: Pick<AutoAttachTab, 'url' | 'pendingUrl'>): boolean {
  return isAutoAttachableUrl(tab.url) && isAutoAttachableUrl(tab.pendingUrl)
}

function autoAttachmentKey(workspaceId: string, tabId: number): string {
  return `${workspaceId}\u0000${tabId}`
}

interface StoredWorkspaces {
  workspaces?: WorkspaceRecord[]
  attachments?: WorkspaceAttachment[]
  /** 标签组展示层状态；旧版本存储没有该字段时按默认关闭处理 */
  groups?: StoredWorkspaceGroups
}

function workspaceError(
  code: string,
  message: string,
  suggestedAction: string,
  details?: Record<string, unknown>,
) {
  return createToolError(code, message, { suggestedAction, details })
}

/** Workspace 归属在扩展事件循环内原子变更；存储只承担恢复，不参与并发协商。 */
export function createWorkspaceManager({
  state,
  getTargetTab,
  createTab = async (url) => await tabsCreate({ url }),
  listTabs = async () => await tabsQuery({}),
  closeTabs = async (tabIds) => await tabsRemove(tabIds),
  // 仅无 chrome.storage.local 的纯单测环境回退内存态；真实环境 API 存在时读写报错仍向上传播
  storageGet = async (keys) =>
    typeof chrome === 'undefined' || !chrome.storage?.local ? {} : await storageLocalGet(keys),
  storageSet = async (items) => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return
    await storageLocalSet(items)
  },
  groupApi = createChromeWorkspaceGroupApi(),
  now = Date.now,
  leaseMs = DEFAULT_WORKSPACE_LEASE_MS,
  backgroundTaskTimeoutMs = 2000,
  persistWriteTimeoutMs = WORKSPACE_PERSIST_WRITE_TIMEOUT_MS,
}: WorkspaceManagerDependencies) {
  state.workspaces ??= createWorkspaceState()
  const persistenceTracker = getPersistenceTracker(state)
  let loadPromise: Promise<void> | null = null
  /** 自动认领只标记一次：由 command-router 在首次 resolve 后消费 */
  const autoAttachments = new Set<string>()
  /** 只有成功读到 storage.local 后才允许写回，避免读取失败用空内存覆盖已有归属 */
  let loaded = false
  let lastRestoreError: string | null = null
  let lastPersistError: string | null = null
  /** 串行化 storage 写，避免后台续租与生命周期操作并发写同一份状态 */
  let persistChain: Promise<void> = Promise.resolve()

  /**
   * 归属提交之后的展示层/落盘尾部必须有界等待：chrome.* 回调或 storage 写挂住时，
   * relay 会先报 COMMAND_DEADLINE_EXCEEDED，而内存里的 attachment/target 其实已经生效。
   * 超时只记 warning，绝不把已提交的归属回滚成失败。
   */
  async function boundedTailTask<T>(
    task: Promise<T>,
    label: string,
    warning: string,
    warnings: string[],
  ): Promise<T | null> {
    try {
      return await withHardDeadline(task, backgroundTaskTimeoutMs, label)
    } catch (error) {
      if (!isDeadlineExceeded(error)) throw error
      warnings.push(warning)
      return null
    }
  }

  function serialize(): StoredWorkspaces {
    return {
      workspaces: Array.from(state.workspaces.workspaces.values()),
      attachments: Array.from(state.workspaces.attachments.values()),
      groups: groupsController.serialize(),
    }
  }

  function persistenceDiagnostics() {
    return { lastRestoreError, lastPersistError }
  }

  function persist(): Promise<void> {
    if (!loaded) {
      return Promise.reject(
        workspaceError(
          'WORKSPACE_STORAGE_UNAVAILABLE',
          'refusing to persist workspace state before initial storage load succeeds',
          'Retry the workspace command after storage.local loads; saved ownership on disk was not overwritten.',
          { lastRestoreError },
        ),
      )
    }
    // 写入时再取快照：即便前面排队了多次续租，落盘的也是最新状态。
    // 内存归属可能已提交，单次写失败只记诊断、下次成功自动清除（与命令队列持久化契约一致），不卡死后续写队列。
    const write = persistChain.then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const storageWrite = storageSet({ [WORKSPACE_STORAGE_KEY]: serialize() })
        // 单次 storage 写挂死不 settle 时不能永久堵住串行链：有界超时后走 catch
        // 记录 lastPersistError，再让队列里的下一次写继续。Promise.race 会为
        // storageWrite 挂上 reject handler，超时后迟到的失败不会成为未处理拒绝。
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(`workspace state persistence timed out after ${persistWriteTimeoutMs}ms`),
            )
          }, persistWriteTimeoutMs)
        })
        await Promise.race([storageWrite, timeout])
        lastPersistError = null
        persistenceTracker.recordWriteSuccess(WORKSPACE_STORAGE_KEY)
      } catch (cause) {
        lastPersistError = cause instanceof Error ? cause.message : String(cause)
        persistenceTracker.recordWriteFailure(WORKSPACE_STORAGE_KEY, cause)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    })
    persistChain = write
    return write
  }

  // 分组展示层只读 attachments 判断归属，写状态时复用同一份持久化
  const groupsController = createWorkspaceGroupsController({
    api: groupApi,
    listAttachments: () =>
      Array.from(state.workspaces.attachments.values()).map((attachment) => ({
        tabId: attachment.tabId,
        workspaceId: attachment.workspaceId,
      })),
    persist,
  })

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (!loadPromise) {
      const pending = (async () => {
        const stored = await storageGet([WORKSPACE_STORAGE_KEY])
        const value = stored[WORKSPACE_STORAGE_KEY] as StoredWorkspaces | undefined
        if (value && typeof value === 'object') {
          for (const workspace of value.workspaces || []) {
            if (
              workspace &&
              typeof workspace.id === 'string' &&
              typeof workspace.createdAt === 'string' &&
              typeof workspace.lastActiveAt === 'string'
            ) {
              state.workspaces.workspaces.set(workspace.id, {
                ...workspace,
                targetTabId:
                  typeof workspace.targetTabId === 'number' ? workspace.targetTabId : null,
              })
            }
          }
          for (const attachment of value.attachments || []) {
            if (
              attachment &&
              typeof attachment.tabId === 'number' &&
              typeof attachment.workspaceId === 'string' &&
              state.workspaces.workspaces.has(attachment.workspaceId)
            ) {
              // 旧版本没有 origin/keep：来源无法证明一律按 attached，keep 按无标记，
              // 这样 finish 永远不会把这些页面当成可自动关闭的临时页。
              state.workspaces.attachments.set(attachment.tabId, {
                ...attachment,
                origin: attachment.origin === 'created' ? 'created' : 'attached',
                keep:
                  attachment.keep === 'deliverable' || attachment.keep === 'handoff'
                    ? attachment.keep
                    : null,
              })
            }
          }
          // 恢复展示层开关与 group 缓存；旧 group 失效时下一次同步会重建
          groupsController.restore(value.groups)
        }
        loaded = true
        lastRestoreError = null
        persistenceTracker.recordRestoreSuccess(WORKSPACE_STORAGE_KEY)
      })().catch((cause: unknown) => {
        lastRestoreError = cause instanceof Error ? cause.message : String(cause)
        persistenceTracker.recordRestoreFailure(WORKSPACE_STORAGE_KEY, cause)
        throw workspaceError(
          'WORKSPACE_STORAGE_UNAVAILABLE',
          `failed to load workspace state from storage.local: ${lastRestoreError}`,
          'Retry the workspace command after storage.local recovers; saved ownership on disk was left untouched.',
          { lastRestoreError },
        )
      })
      loadPromise = pending
    }
    const current = loadPromise
    try {
      await current
    } catch (error) {
      // 失败不缓存空 Promise：下次调用重新尝试读取，loaded 仍为 false，期间 persist 拒绝写盘
      if (loadPromise === current) loadPromise = null
      throw error
    }
  }

  async function pruneExpired(): Promise<boolean> {
    const timestamp = now()
    const expired: WorkspaceAttachment[] = []
    for (const [tabId, attachment] of state.workspaces.attachments) {
      if (Date.parse(attachment.leaseExpiresAt) > timestamp) continue
      expired.push(attachment)
      state.workspaces.attachments.delete(tabId)
      const workspace = state.workspaces.workspaces.get(attachment.workspaceId)
      if (workspace?.targetTabId === tabId) workspace.targetTabId = null
    }
    // 过期等同于 detach：先把仍留在管理组里的 tab 还原到进入前的组
    for (const attachment of expired) {
      await groupsController.restoreTab(attachment.tabId, attachment.workspaceId)
    }
    if (expired.length > 0) await persist()
    return expired.length > 0
  }

  async function ensureWorkspace(id: string): Promise<WorkspaceRecord> {
    await ensureLoaded()
    const workspaceId = normalizeWorkspaceId(id)
    let workspace = state.workspaces.workspaces.get(workspaceId)
    if (!workspace) {
      const timestamp = new Date(now()).toISOString()
      workspace = {
        id: workspaceId,
        createdAt: timestamp,
        lastActiveAt: timestamp,
        targetTabId: null,
      }
      state.workspaces.workspaces.set(workspaceId, workspace)
      await persist()
    }
    return workspace
  }

  function applyTouch(workspace: WorkspaceRecord, tabId?: number): void {
    const timestamp = now()
    workspace.lastActiveAt = new Date(timestamp).toISOString()
    if (tabId !== undefined) {
      const attachment = state.workspaces.attachments.get(tabId)
      if (attachment?.workspaceId === workspace.id) {
        attachment.lastActiveAt = new Date(timestamp).toISOString()
        attachment.leaseExpiresAt = new Date(timestamp + leaseMs).toISOString()
      }
    }
  }

  /** 生命周期操作：等本次变更真正落盘 */
  async function touch(workspace: WorkspaceRecord, tabId?: number): Promise<void> {
    applyTouch(workspace, tabId)
    await persist()
  }

  /** 命令解析时的续租：内存立即生效，落盘转入后台串行队列，不能拖慢入队 */
  function renewLease(workspace: WorkspaceRecord, tabId?: number): void {
    applyTouch(workspace, tabId)
    void persist().catch(() => {})
  }

  function busyError(attachment: WorkspaceAttachment, tabId: number) {
    const owner = attachment.workspaceId
    const handle = `t${tabId}`
    // 连续命令失败最常见的原因是自动 workspace 每次不同：必须把真实归属和句柄写进建议，
    // 否则调用方只知道“忙”，不知道是换 workspace、换 tab 还是等租约。
    const suggestedAction = [
      `If this is the same workflow that owns the tab, rerun the command in the owning workspace: 'autobrowser --workspace ${owner} --tab ${handle} <command>'.`,
      `Otherwise pick a free tab from 'autobrowser tab list' (attachable: true) and run 'autobrowser --workspace <your-workspace> tab attach <tN>', or ask workspace ${owner} to release it with 'autobrowser --workspace ${owner} tab detach ${handle}'; do not force takeover.`,
      ...(attachment.keep
        ? [
            `Workspace ${owner} marked this tab as ${attachment.keep}; only that workspace can unmark it with 'tab unmark ${handle}' or release it with 'workspace finish'.`,
          ]
        : []),
      `A single agent that needs no isolation can drop workspaces with 'autobrowser --no-workspace <command>'.`,
    ].join(' ')
    return workspaceError(
      'TAB_BUSY',
      `tab ${handle} is attached to workspace ${owner}`,
      suggestedAction,
      {
        tabHandle: `t${tabId}`,
        workspace: attachment.workspaceId,
        attachment: attachment.mode,
        origin: attachment.origin,
        keep: attachment.keep ?? null,
        leaseExpiresAt: attachment.leaseExpiresAt,
      },
    )
  }

  async function attach(
    workspaceId: string,
    tabInput: TabInput,
    mode: WorkspaceAttachmentMode = 'owned',
    origin: WorkspaceAttachmentOrigin = 'attached',
  ): Promise<Record<string, unknown>> {
    const workspace = await ensureWorkspace(workspaceId)
    const tab = await getTargetTab(tabInput)
    await pruneExpired()
    const existing = state.workspaces.attachments.get(tab.id)
    if (existing && existing.workspaceId !== workspace.id) throw busyError(existing, tab.id)
    // 浏览器内部页在 tab list 中不可 attachable；显式 attach 也必须在写归属前拒绝，
    // 否则会返回 attached:true，但后续 snapshot/click 根本无法访问该页面。
    if (!isAutoAttachableTab(tab)) {
      const handle = `t${tab.id}`
      const blockedUrl = tab.pendingUrl || tab.url || 'unknown URL'
      throw workspaceError(
        'BROWSER_CAPABILITY_UNSUPPORTED',
        `${handle} is or is navigating to a browser-internal page (${blockedUrl}) and cannot be debugged or attached`,
        "Pick a normal web page from 'tab list' (attachable: true) and run 'tab attach <tN>', or create one with 'tab new <https-url>'. Browser-internal pages such as chrome://, edge://, devtools:// and extension pages are not debuggable; about:blank is supported.",
        {
          tabHandle: handle,
          url: tab.url || '',
          ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}),
          reason: 'undebuggable_url',
        },
      )
    }

    const timestamp = new Date(now()).toISOString()
    const attachment: WorkspaceAttachment = {
      tabId: tab.id,
      workspaceId: workspace.id,
      mode,
      // 重复 attach 只更新租约/模式：来源与交付标记属于页面的既有事实，不能被重新认领改写
      origin: existing?.origin ?? origin,
      keep: existing?.keep ?? null,
      attachedAt: existing?.attachedAt || timestamp,
      lastActiveAt: timestamp,
      leaseExpiresAt: new Date(now() + leaseMs).toISOString(),
    }
    state.workspaces.attachments.set(tab.id, attachment)
    workspace.targetTabId = tab.id
    // 归属已在内存提交；下面三步都是展示层/持久化尾部，必须各自有界等待。
    // 先同步分组再 touch，保证正常落盘时带上最新的 group 映射。
    const warnings: string[] = []
    await boundedTailTask(
      groupsController.syncTab(tab.id, workspace.id),
      'workspace group sync',
      'group sync timed out; attachment kept in memory',
      warnings,
    )
    await boundedTailTask(
      touch(workspace, tab.id),
      'workspace persist',
      'state persistence timed out; attachment kept in memory',
      warnings,
    )
    const decorated = await boundedTailTask(
      decorateTabs([toWorkspaceTabSummary(state, tab)]),
      'workspace tab decoration',
      'tab metadata decoration timed out; returned undecorated tab',
      warnings,
    )
    // 装饰失败时用未装饰摘要兜底；调用方仍必须拿到 attached:true。
    const resultTab =
      decorated?.[0] ??
      ({
        ...toWorkspaceTabSummary(state, tab),
        workspace: workspace.id,
        attachment: mode,
        origin: attachment.origin,
        keep: attachment.keep ?? null,
        attachable: false,
      } as TabSummary)
    return {
      attached: true,
      workspace: workspace.id,
      attachment: mode,
      tab: resultTab,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async function detach(
    workspaceId: string,
    tabInput?: TabInput,
  ): Promise<Record<string, unknown>> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const tabId =
      resolveTabInput(state, tabInput) ??
      (tabInput == null || String(tabInput).trim() === '' ? workspace.targetTabId : null)
    if (typeof tabId !== 'number') {
      throw workspaceError(
        'WORKSPACE_TARGET_REQUIRED',
        `workspace ${workspace.id} has no target tab to detach`,
        "Run 'tab list', then 'tab attach <tN>' to attach an existing tab or 'tab new [url]' to create one.",
        { workspace: workspace.id },
      )
    }
    const attachment = state.workspaces.attachments.get(tabId)
    if (attachment && attachment.workspaceId !== workspace.id) throw busyError(attachment, tabId)
    state.workspaces.attachments.delete(tabId)
    if (workspace.targetTabId === tabId) {
      workspace.targetTabId =
        Array.from(state.workspaces.attachments.values()).find(
          (candidate) => candidate.workspaceId === workspace.id,
        )?.tabId ?? null
    }
    await groupsController.restoreTab(tabId, workspace.id)
    await touch(workspace)
    return { detached: true, workspace: workspace.id, tabId }
  }

  /**
   * mark/unmark 的公共前置：只认本 workspace 的 owned attachment。
   * 这里不做自动认领，也不改 target，避免一次标记操作悄悄换掉调用方正在操作的页面。
   */
  async function requireMarkableAttachment(
    workspaceId: string,
    tabInput: TabInput,
  ): Promise<{ workspace: WorkspaceRecord; attachment: WorkspaceAttachment; tabId: number }> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const tabId = resolveTabInput(state, tabInput)
    if (typeof tabId !== 'number') {
      throw workspaceError(
        'WORKSPACE_TARGET_REQUIRED',
        `workspace ${workspace.id} needs an explicit tab handle for this command`,
        "Run 'tab list' and pass the handle, for example 'tab mark t12 deliverable'.",
        { workspace: workspace.id },
      )
    }
    const attachment = state.workspaces.attachments.get(tabId)
    if (!attachment) {
      throw workspaceError(
        'TAB_NOT_ATTACHED',
        `tab t${tabId} is not attached to workspace ${workspace.id}`,
        "Run 'tab attach <tN>' from this workspace before marking the tab.",
        { workspace: workspace.id, tabHandle: `t${tabId}` },
      )
    }
    if (attachment.workspaceId !== workspace.id) throw busyError(attachment, tabId)
    if (attachment.mode === 'readonly') {
      throw workspaceError(
        'WORKSPACE_READONLY',
        `tab t${tabId} is read-only in workspace ${workspace.id}; marking it as deliverable or handoff needs an owned attachment`,
        "Reattach it with 'tab attach <tN>' without --readonly if this page is yours to hand over.",
        { workspace: workspace.id, tabHandle: `t${tabId}`, attachment: attachment.mode },
      )
    }
    return { workspace, attachment, tabId }
  }

  async function mark(
    workspaceId: string,
    tabInput: TabInput,
    keep: WorkspaceAttachmentKeep,
  ): Promise<Record<string, unknown>> {
    const { workspace, attachment, tabId } = await requireMarkableAttachment(workspaceId, tabInput)
    // 先确认 tab 还在：否则会留下一条指向已关闭页面的 keep 标记
    const tab = await getTargetTab(tabId)
    attachment.keep = keep
    await touch(workspace, tabId)
    const [decorated] = await decorateTabs([toWorkspaceTabSummary(state, tab)])
    return { marked: true, workspace: workspace.id, keep, tab: decorated }
  }

  async function unmark(workspaceId: string, tabInput: TabInput): Promise<Record<string, unknown>> {
    const { workspace, attachment, tabId } = await requireMarkableAttachment(workspaceId, tabInput)
    const tab = await getTargetTab(tabId)
    attachment.keep = null
    await touch(workspace, tabId)
    const [decorated] = await decorateTabs([toWorkspaceTabSummary(state, tab)])
    return { unmarked: true, workspace: workspace.id, keep: null, tab: decorated }
  }

  /**
   * 显式收尾：只关闭本 workspace 创建且没有交付/交接标记的普通临时页。
   *
   * 判定顺序是保守的：keep 标记优先（deliverable/handoff），其次是借用页（origin=attached），
   * 最后才看前台。只有全部条件都通过才会关闭，任何无法证明的信息都不作为关闭依据。
   * 保留的页面一律 detach 并恢复标签组；关闭失败的页面保留 attachment 供重试。
   */
  async function finish(workspaceId: string): Promise<Record<string, unknown>> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const attachments = Array.from(state.workspaces.attachments.values())
      .filter((attachment) => attachment.workspaceId === workspace.id)
      .sort((left, right) => left.tabId - right.tabId)

    let tabsById: Map<number, AutoAttachTab> | null = null
    let inspectError: string | null = null
    try {
      const tabs = await listTabs()
      tabsById = new Map(
        tabs
          .filter((tab): tab is AutoAttachTab & { id: number } => typeof tab.id === 'number')
          .map((tab) => [tab.id, tab]),
      )
    } catch (error) {
      inspectError = error instanceof Error ? error.message : String(error)
    }

    const closedTabIds: number[] = []
    const releasedTabIds: number[] = []
    const preserved: Array<{ tabId: number; handle: string; reason: string }> = []
    const missingTabIds: number[] = []
    const failedTabs: Array<{ tabId: number; handle: string; error: string }> = []

    for (const attachment of attachments) {
      const tabId = attachment.tabId
      const handle = `t${tabId}`
      if (!tabsById) {
        // 连页面是否存在、是否前台都无法核实：既不关闭也不解除绑定，交给调用方重试
        failedTabs.push({
          tabId,
          handle,
          error: `could not inspect open tabs: ${inspectError ?? 'unknown error'}`,
        })
        continue
      }
      if (!tabsById.has(tabId)) {
        // 用户已经关掉的页面属于正常生命周期，不是失败
        state.workspaces.attachments.delete(tabId)
        groupsController.forgetTab(tabId)
        missingTabIds.push(tabId)
        continue
      }

      const reason: 'deliverable' | 'handoff' | 'borrowed' | 'foreground' | null =
        attachment.keep === 'deliverable'
          ? 'deliverable'
          : attachment.keep === 'handoff'
            ? 'handoff'
            : attachment.origin !== 'created'
              ? 'borrowed'
              : tabsById.get(tabId)?.active === true
                ? 'foreground'
                : null

      if (reason) {
        preserved.push({ tabId, handle, reason })
        state.workspaces.attachments.delete(tabId)
        releasedTabIds.push(tabId)
        await groupsController.restoreTab(tabId, workspace.id)
        continue
      }

      try {
        await closeTabs([tabId])
      } catch (error) {
        // 关闭失败必须保留 attachment：否则调用方既拿不到页面，也不知道还有页面没关
        failedTabs.push({
          tabId,
          handle,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      state.workspaces.attachments.delete(tabId)
      groupsController.forgetTab(tabId)
      closedTabIds.push(tabId)
    }

    // workspace 本身保留，后续任务还能继续；只把默认目标清空
    workspace.targetTabId = null
    await touch(workspace)
    const remainingTabIds = Array.from(state.workspaces.attachments.values())
      .filter((attachment) => attachment.workspaceId === workspace.id)
      .map((attachment) => attachment.tabId)
    return {
      success: failedTabs.length === 0,
      workspace: workspace.id,
      closed: closedTabIds.length,
      closedTabIds,
      releasedTabIds,
      preserved,
      missingTabIds,
      failedTabs,
      remainingTabIds,
    }
  }

  /**
   * 自动认领：active 未绑定 tab 优先，其余按 tabId 升序。
   * 候选之间用 attach 逐个原子尝试，TAB_BUSY 只说明被别的 workspace 抢先，继续换下一个。
   */
  async function autoAttachTab(workspaceId: string): Promise<number | null> {
    const tabs = await listTabs()
    const candidates = tabs
      .filter(
        (tab): tab is AutoAttachTab & { id: number } =>
          typeof tab.id === 'number' &&
          isAutoAttachableTab(tab) &&
          !state.workspaces.attachments.has(tab.id),
      )
      .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || a.id - b.id)

    for (const candidate of candidates) {
      try {
        await attach(workspaceId, candidate.id)
        autoAttachments.add(autoAttachmentKey(normalizeWorkspaceId(workspaceId), candidate.id))
        return candidate.id
      } catch (error) {
        // 候选在 list 与 attach 之间跳转到内部页时换下一个，而不是让整次自动认领失败；
        // 其他错误照旧上抛，兼容调用方显式指定的未绑定 tab。
        if (
          (error as { code?: unknown }).code === 'TAB_BUSY' ||
          (error as { code?: unknown }).code === 'BROWSER_CAPABILITY_UNSUPPORTED'
        )
          continue
        throw error
      }
    }
    return null
  }

  /** 消费自动认领标记；同一 (workspace, tab) 只会返回一次 true */
  function consumeAutoAttachment(workspaceId: string, tabId: number): boolean {
    return autoAttachments.delete(autoAttachmentKey(normalizeWorkspaceId(workspaceId), tabId))
  }

  async function resolveCommandTab(
    workspaceId: string,
    command: string,
    args: CommandArgs,
    tabInput?: TabInput,
  ): Promise<number> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const explicit = tabInput != null && String(tabInput).trim() !== ''
    let tabId = resolveTabInput(state, tabInput) ?? (explicit ? null : workspace.targetTabId)
    if (typeof tabId !== 'number' && !explicit) {
      // 没有默认目标时自动认领已有标签；显式 tab 的认领在下方按 args.autoAttach 单独处理
      if (args.autoAttach !== false) tabId = (await autoAttachTab(workspace.id)) ?? null
      if (typeof tabId !== 'number') {
        throw workspaceError(
          'WORKSPACE_TARGET_REQUIRED',
          args.autoAttach === false
            ? `workspace ${workspace.id} has no target tab`
            : `workspace ${workspace.id} has no target tab and no existing tab is available to auto-attach`,
          args.autoAttach === false
            ? "Run 'tab list', then 'tab attach <tN>' to reuse an existing tab or 'tab new [url]' to create one."
            : "Open a page or run 'tab new [url]', or attach one explicitly with 'tab list' and 'tab attach <tN>'.",
          { workspace: workspace.id },
        )
      }
    }
    if (typeof tabId !== 'number') {
      throw workspaceError(
        explicit ? 'TAB_NOT_ATTACHED' : 'WORKSPACE_TARGET_REQUIRED',
        explicit
          ? `tab ${String(tabInput)} is not attached to workspace ${workspace.id}`
          : `workspace ${workspace.id} has no target tab`,
        "Run 'tab list', then 'tab attach <tN>' to reuse an existing tab or 'tab new [url]' to create one.",
        { workspace: workspace.id },
      )
    }

    let attachment = state.workspaces.attachments.get(tabId)
    if (!attachment && explicit && args.autoAttach !== false) {
      // 显式指定未绑定 tab 与隐式自动认领共用同一条原子 attach 路径：
      // 目标已属于其他 workspace 时 attach 直接抛 TAB_BUSY，绝不在这里抢占或转移归属。
      await attach(workspace.id, tabId)
      autoAttachments.add(autoAttachmentKey(workspace.id, tabId))
      attachment = state.workspaces.attachments.get(tabId)
    }
    if (!attachment) {
      throw workspaceError(
        'TAB_NOT_ATTACHED',
        `tab t${tabId} is not attached to workspace ${workspace.id}`,
        "Run 'tab attach <tN>' from this workspace before operating the tab.",
        { workspace: workspace.id, tabHandle: `t${tabId}` },
      )
    }
    if (attachment.workspaceId !== workspace.id) throw busyError(attachment, tabId)
    if (attachment.mode === 'readonly' && !isWorkspaceReadonlyCommand(command, args)) {
      throw workspaceError(
        'WORKSPACE_READONLY',
        `tab t${tabId} is read-only in workspace ${workspace.id}; ${command} is not allowed`,
        "Use a read-only observation command, or reattach the tab with 'tab attach <tN>' without --readonly.",
        { workspace: workspace.id, tabHandle: `t${tabId}`, attachment: attachment.mode },
      )
    }

    try {
      await getTargetTab(tabId)
    } catch (error) {
      state.workspaces.attachments.delete(tabId)
      if (workspace.targetTabId === tabId) workspace.targetTabId = null
      // tab 已不存在，分组缓存无需再尝试恢复
      groupsController.forgetTab(tabId)
      await persist()
      throw error
    }
    workspace.targetTabId = tabId
    renewLease(workspace, tabId)
    return tabId
  }

  /**
   * 控制类命令（tab.pin/unpin/mute/unmute/duplicate）的只读目标解析：
   * 与 resolveCommandTab 做同样的 hydrate / 过期清理 / 归属与只读模式校验，
   * 但不改写 workspace.targetTabId、不自动 attach、不续租。
   */
  async function resolveTabForControl(
    workspaceId: string,
    command: string,
    tabInput?: TabInput,
  ): Promise<number> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const explicit = tabInput != null && String(tabInput).trim() !== ''
    const resolved = resolveTabInput(state, tabInput)
    if (explicit && (resolved === null || !Number.isInteger(resolved) || resolved <= 0)) {
      throw createStaleTabHandleError(tabInput)
    }
    const tabId = resolved ?? (explicit ? null : workspace.targetTabId)
    if (typeof tabId !== 'number') {
      throw workspaceError(
        'WORKSPACE_TARGET_REQUIRED',
        `workspace ${workspace.id} has no target tab`,
        "Run 'tab list', then 'tab attach <tN>' to reuse an existing tab or 'tab new [url]' to create one.",
        { workspace: workspace.id },
      )
    }
    const attachment = state.workspaces.attachments.get(tabId)
    if (attachment && attachment.workspaceId !== workspace.id) {
      throw busyError(attachment, tabId)
    }
    if (!attachment) {
      throw workspaceError(
        'TAB_NOT_ATTACHED',
        `tab t${tabId} is not attached to workspace ${workspace.id}`,
        "Run 'tab attach <tN>' from this workspace before operating the tab.",
        { workspace: workspace.id, tabHandle: `t${tabId}` },
      )
    }
    if (attachment.mode === 'readonly') {
      throw workspaceError(
        'WORKSPACE_READONLY',
        `tab t${tabId} is read-only in workspace ${workspace.id}; ${command} is not allowed`,
        "Use a read-only observation command, or reattach the tab with 'tab attach <tN>' without --readonly.",
        { workspace: workspace.id, tabHandle: `t${tabId}`, attachment: attachment.mode },
      )
    }
    return tabId
  }

  function startCommandLease(
    workspaceId: string,
    tabId: number,
    intervalMs = Math.max(1000, Math.floor(leaseMs / 3)),
  ): () => void {
    const normalizedId = normalizeWorkspaceId(workspaceId)
    const timer = setInterval(() => {
      // 长命令续租只做轻量内存 touch：不能调用 resolveCommandTab，它会回写 workspace.targetTabId
      // 并做归属/IO 检查，把用户命令执行期间切换的 workspace 目标 tab 改回旧 tab。
      const workspace = state.workspaces.workspaces.get(normalizedId)
      const attachment = state.workspaces.attachments.get(tabId)
      if (!workspace || !attachment || attachment.workspaceId !== workspace.id) return
      renewLease(workspace, tabId)
    }, intervalMs)
    return () => clearInterval(timer)
  }

  async function createWorkspaceTab(
    workspaceId: string,
    url: string,
  ): Promise<Record<string, unknown>> {
    const tab = await createTab(url)
    if (!tab || typeof tab.id !== 'number') throw new Error('failed to create a tab with an id')
    // 只有这里能证明页面由 workspace 自己创建；click 新标签、window new、attach 都不算
    const attached = await attach(workspaceId, tab.id, 'owned', 'created')
    return { tab: (attached.tab as Record<string, unknown>) || toWorkspaceTabSummary(state, tab) }
  }

  async function decorateTabs(
    tabs: TabSummary[],
    detailed = false,
    callerWorkspace?: string | null,
  ): Promise<TabSummary[]> {
    await ensureLoaded()
    await pruneExpired()
    return tabs.map((tab) => {
      const attachment =
        typeof tab.id === 'number' ? state.workspaces.attachments.get(tab.id) : null
      const attachable = !attachment && isAutoAttachableTab(tab)
      // attachable 只表示“未归属、可自动认领的空闲候选”，不是“当前调用方能否使用”：
      // 本 workspace 已拥有的标签 attachable 仍为 false，靠 ownedByYou:true 告知可直接带 --tab 使用。
      const ownedByYou = Boolean(
        attachment && callerWorkspace && attachment.workspaceId === callerWorkspace,
      )
      // 仅 attachable:false 的 tab 带 attachNote，让 "workspace 非空 = 被别的 workspace 占用" 一眼可见；
      // 自有标签改带使用方式提示，attachable:true 时不输出，保持既有 concise 回执字段集合不变。
      const attachNote = attachment
        ? ownedByYou
          ? `Owned by your current workspace (${attachment.workspaceId}); pass --tab <handle> on page commands directly or run tab attach to set it as default target. Other workspaces get TAB_BUSY.`
          : `Attached to workspace ${attachment.workspaceId}; other workspaces cannot attach (TAB_BUSY). Use tab new or pick an attachable:true tab, or ask the owner to run workspace release.`
        : !attachable
          ? 'Not an auto-attachable page (restricted URL such as chrome://); use tab new with an http(s) URL.'
          : undefined
      return {
        ...tab,
        workspace: attachment?.workspaceId ?? null,
        attachment: attachment?.mode ?? null,
        origin: attachment?.origin ?? null,
        keep: attachment?.keep ?? null,
        attachable,
        ...(ownedByYou ? { ownedByYou: true } : {}),
        ...(attachNote !== undefined ? { attachNote } : {}),
        ...(detailed && attachment
          ? { lastActiveAt: attachment.lastActiveAt, leaseExpiresAt: attachment.leaseExpiresAt }
          : {}),
      }
    })
  }

  async function current(workspaceId: string): Promise<Record<string, unknown>> {
    const workspace = await ensureWorkspace(workspaceId)
    await pruneExpired()
    const tabs = Array.from(state.workspaces.attachments.values()).filter(
      (attachment) => attachment.workspaceId === workspace.id,
    )
    await touch(workspace)
    for (const attachment of tabs) await touch(workspace, attachment.tabId)
    return { workspace, tabs, persistence: persistenceDiagnostics() }
  }

  async function list(): Promise<Record<string, unknown>> {
    await ensureLoaded()
    await pruneExpired()
    return {
      workspaces: Array.from(state.workspaces.workspaces.values()).map((workspace) => ({
        ...workspace,
        tabIds: Array.from(state.workspaces.attachments.values())
          .filter((attachment) => attachment.workspaceId === workspace.id)
          .map((attachment) => attachment.tabId),
      })),
      persistence: persistenceDiagnostics(),
    }
  }

  async function clearTarget(workspaceId: string): Promise<Record<string, unknown>> {
    const workspace = await ensureWorkspace(workspaceId)
    workspace.targetTabId = null
    await touch(workspace)
    return { workspace: workspace.id, targetTabId: null }
  }

  async function release(workspaceId: string): Promise<Record<string, unknown>> {
    await ensureLoaded()
    const id = normalizeWorkspaceId(workspaceId)
    const attachments = Array.from(state.workspaces.attachments.values()).filter(
      (attachment) => attachment.workspaceId === id,
    )
    for (const attachment of attachments) state.workspaces.attachments.delete(attachment.tabId)
    state.workspaces.workspaces.delete(id)
    await groupsController.releaseWorkspace(
      id,
      attachments.map((attachment) => attachment.tabId),
    )
    await persist()
    return { released: true, workspace: id, detachedTabs: attachments.map((item) => item.tabId) }
  }

  /** 无参查询展示层状态；true/false 切换全局开关并同步现有 attachments */
  async function groups(enabled?: boolean): Promise<Record<string, unknown>> {
    await ensureLoaded()
    if (enabled === undefined) return groupsController.status()
    return groupsController.setEnabled(enabled)
  }

  return {
    attach,
    clearTarget,
    consumeAutoAttachment,
    createWorkspaceTab,
    current,
    decorateTabs,
    detach,
    finish,
    groups,
    list,
    mark,
    release,
    resolveCommandTab,
    resolveTabForControl,
    startCommandLease,
    unmark,
  }
}

function toWorkspaceTabSummary(_state: ExtensionState, tab: chrome.tabs.Tab): TabSummary {
  return {
    id: typeof tab.id === 'number' ? tab.id : null,
    handle: typeof tab.id === 'number' ? `t${tab.id}` : null,
    title: tab.title || '',
    url: tab.url || '',
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    status: tab.status || '',
    windowId: typeof tab.windowId === 'number' ? tab.windowId : null,
  }
}
