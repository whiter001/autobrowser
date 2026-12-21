import {
  recordElementRefFrame,
  resolveEffectiveFrameSelector,
  resolveElementRefFrameForRefs,
  resolveTabInput,
} from './targeting.js'
import { createCodedError } from './errors.js'
import { tabsQuery } from './chrome.js'
import { isAgentElementRef } from '../../src/core/agent-selectors.js'
import { isRecord } from '../../src/core/record.js'
import {
  createCommandQueue,
  type CommandExecutionContext,
  type CommandQueueStorage,
} from './command-queue.js'
import { createBatchCommandHandler } from './command-batch.js'
import { createCommandMetaBuilder } from './command-meta.js'
import { createDiagnosticsCommandHandler } from './command-router-diagnostics.js'
import { createCommandHandlers } from './command-handlers.js'
import { createBookmarksCommandHandler } from './command-router-bookmarks.js'
import { createDownloadsCommandHandler } from './command-router-downloads.js'
import { createReadingListCommandHandler } from './command-router-reading-list.js'
import { createNetworkCommandHandler } from './command-router-network.js'
import { createSessionCommandHandler } from './command-router-session.js'
import { createTabsCommandHandler } from './command-router-tabs.js'
import { createWorkspaceManager } from './workspaces.js'
import { applyBatchStepOverrides, isWorkspaceTargetCommand } from './command-router-args.js'
import {
  readNumberArg,
  readOptionalNumberArg,
  readStringArg,
  readTabInputArg,
  type CommandRunScope,
} from './command-router-context.js'
import { MAX_BATCH_DEPTH, MAX_BATCH_NODES } from '../../src/core/command-budget.js'
import type { CommandDeadlineSource } from '../../src/core/command-deadline.js'
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../../src/core/timeouts.js'
import { validateCommandArgs } from '../../src/core/command-spec/index.js'
import {
  FIND_MAX_WITHIN_LAYERS,
  commandAutoSnapshots,
  commandBlockedByDialog,
  commandSkipsTabQueue,
  commandSupportsTabTargetAction,
} from '../../src/core/commands/schema.js'
import type { ExtensionControlDomain } from './extension-control.js'
import type {
  CommandDomainDependencies,
  NetworkDomain,
  SessionDomain,
  TracingDomain,
  VideoDomain,
} from './command-domains.js'
import type {
  CommandArgs,
  CommandMessage,
  DialogState,
  ErrorWithCode,
  FrameSelector,
  TabInput,
  TabSummary,
} from './types.js'

interface CommandRouterDependencies extends CommandDomainDependencies {
  extensionControl: ExtensionControlDomain
  session: SessionDomain
  network: NetworkDomain
  tracing: TracingDomain
  video: VideoDomain
  listTabs: () => Promise<TabSummary[]>
  createTab?: (url: string) => Promise<chrome.tabs.Tab | undefined>
  commandQueueStorage?: CommandQueueStorage
  /** Playwright run 独占桥接正在运行的 tab（扩展侧按真实 pin 目标判定，覆盖 workspace 隐式目标与 batch 步骤） */
  isPageScriptActive?: (tabId: number) => boolean
  /** 当前所有处于命令守卫独占中的 tabId（含 run 已 start 但尚未 attach 的 tab，供 script --global 等全局扇出判定） */
  listPageScriptActiveTabIds?: () => number[]
}

interface CommandExecutionOptions {
  skipQueue?: boolean
  request?: { id?: string; deadlineAt?: string; requestedAt?: string; receivedAt?: string }
  context?: CommandExecutionContext
  /** 内部步骤避让外层 batch 已持有的队列槽，避免同键重新入队自死锁 */
  avoidQueueKey?: string
  /** 外层 batch 已持有的队列槽 key，供嵌套 batch 继续向下传递 */
  batchHeldQueueKey?: string
}

// 结果遍历必须有界：快照/查找正常只有数百个节点，但异常时不能因为深层结构或循环引用卡住命令。
const ELEMENT_REF_SCAN_NODE_LIMIT = 5000
const ELEMENT_REF_SCAN_DEPTH_LIMIT = 8

/** 命令参数里可能携带 @e 引用的字段；fields 只取前 100 项，避免超长表单拖慢路由。 */
function collectElementRefsFromArgs(args: CommandArgs): string[] {
  const refs: string[] = []
  for (const key of ['selector', 'element', 'start', 'end']) {
    const value = args[key]
    if (typeof value === 'string') refs.push(value)
  }
  // find 的 --within 层也可以是 @eN 容器引用，必须和 selector 一样参与来源 frame 路由
  const within = args.within
  if (typeof within === 'string') {
    refs.push(within)
  } else if (Array.isArray(within)) {
    // 按协议层的 within 上限截断，避免异常负载拖慢路由扫描
    for (const layer of within.slice(0, FIND_MAX_WITHIN_LAYERS)) {
      if (typeof layer === 'string') refs.push(layer)
    }
  }
  if (Array.isArray(args.fields)) {
    for (const field of args.fields.slice(0, 100)) {
      if (field && typeof field === 'object' && !Array.isArray(field)) {
        const selector = (field as Record<string, unknown>).selector
        if (typeof selector === 'string') refs.push(selector)
      }
    }
  }
  return refs
}

/** 收集结果对象中任意层级的元素 ref；只认 ref 字段，网络短引用 rN / frame ref 不会误入。 */
function collectElementRefsFromResult(value: unknown): string[] {
  const refs = new Set<string>()
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  const seen = new Set<object>()
  let visited = 0

  while (stack.length > 0 && visited < ELEMENT_REF_SCAN_NODE_LIMIT) {
    const current = stack.pop()!
    visited += 1
    const node = current.value
    if (!node || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (current.depth >= ELEMENT_REF_SCAN_DEPTH_LIMIT) continue

    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object' && stack.length < ELEMENT_REF_SCAN_NODE_LIMIT) {
          stack.push({ value: item, depth: current.depth + 1 })
        }
      }
      continue
    }

    for (const [key, item] of Object.entries(node)) {
      if (key === 'ref' && typeof item === 'string') {
        const ref = item.trim()
        if (isAgentElementRef(ref)) refs.add(ref)
        continue
      }
      if (item && typeof item === 'object' && stack.length < ELEMENT_REF_SCAN_NODE_LIMIT) {
        stack.push({ value: item, depth: current.depth + 1 })
      }
    }
  }

  return [...refs]
}

/** 命令执行管线：校验、目标固定、对话框检查、队列、取消、meta 和动作日志。 */
export function createCommandRouter(dependencies: CommandRouterDependencies) {
  const {
    state,
    extensionControl,
    pageObserve,
    session,
    network,
    tracing,
    video,
    bookmarks,
    readingList,
    downloads,
    listTabs,
    getTargetTab,
    createTab,
    commandQueueStorage,
    sendDebuggerCommand,
  } = dependencies
  const commandQueue = createCommandQueue({ storage: commandQueueStorage })
  const isPageScriptActive = dependencies.isPageScriptActive ?? (() => false)
  const listPageScriptActiveTabIds = dependencies.listPageScriptActiveTabIds
  const activePageCommandCounts = new Map<number, number>()
  const pageCommandIdleWaiters = new Map<number, Set<() => void>>()
  const workspaceManager = createWorkspaceManager({ state, getTargetTab, createTab, listTabs })
  const { handleBatchCommand } = createBatchCommandHandler(executeCommand)
  const { buildCommandMeta, attachCommandMeta } = createCommandMetaBuilder({ state, getTargetTab })
  const { handleDiagnosticsCommand } = createDiagnosticsCommandHandler({
    state,
    tracing,
    video,
    commandQueue,
    listTabs,
  })
  const { handleNetworkCommand } = createNetworkCommandHandler({ state, network })
  const { handleBookmarksCommand } = createBookmarksCommandHandler({ bookmarks })
  const { handleReadingListCommand } = createReadingListCommandHandler({ readingList })
  const { handleDownloadsCommand } = createDownloadsCommandHandler({ downloads })
  const { handleSessionCommand } = createSessionCommandHandler({ state, session })
  const { handleTabsCommand } = createTabsCommandHandler({
    state,
    extensionControl,
    listTabs,
    getTargetTab,
    createTab,
    workspaceManager,
    commandQueue,
    cancelTrackedCommand: commandQueue.cancel,
    resolveCommandQueueKey,
  })
  // 领域依赖整体透传，避免在路由与处理器之间逐个字段重列；handlers 只读取自己声明的字段。
  const commandHandlers = createCommandHandlers({
    ...dependencies,
    handleTabsCommand,
    handleDiagnosticsCommand,
    handleNetworkCommand,
    handleSessionCommand,
    handleBookmarksCommand,
    handleReadingListCommand,
    handleDownloadsCommand,
    handleBatchCommand,
  })

  function readFrameSelectorArg(args: CommandArgs, key: string): FrameSelector {
    return typeof args[key] === 'string' ? (args[key] as string) : null
  }

  /**
   * 显式 --frame 永远优先；没有显式 frame 时，已登记的 @e 引用按它被观察到的文档路由，
   * 不再沿用 selectedFrames（切换 frame 后同号 ref 可能来自另一个文档）。
   * 主框架必须传 'top'：null/空串会被下游回退成 selectedFrames。
   * 多个 ref 指向不同文档时 fail closed：执行前抛错，绝不退回当前 frame 误操作。
   */
  function resolveCommandFrameSelector(
    tabId: number | null,
    args: CommandArgs,
    frameSelector: FrameSelector,
  ): FrameSelector {
    if (typeof frameSelector === 'string' && frameSelector.trim()) return frameSelector
    if (typeof tabId !== 'number') return frameSelector
    const resolution = resolveElementRefFrameForRefs(state, tabId, collectElementRefsFromArgs(args))
    if (resolution.kind === 'conflict') {
      const error = createCodedError(
        'element refs in this command were observed in different frames; one command cannot act across frames',
        'INVALID_COMMAND_ARGS',
        {
          suggestedAction:
            'Run the action one frame at a time, pass an explicit --frame for each step, then snapshot again before retrying.',
          details: { field: 'frame', reason: 'element refs resolve to different frames' },
        },
      )
      throw error
    }
    return resolution.kind === 'frame' ? (resolution.frame ?? 'top') : frameSelector
  }

  /** 把 snapshot/find 结果里出现的 ref 记到实际执行 frame，供后续命令按来源路由 */
  function indexResultElementRefs(
    tabId: number,
    frameSelector: FrameSelector,
    value: unknown,
  ): void {
    for (const ref of collectElementRefsFromResult(value)) {
      recordElementRefFrame(state, tabId, ref, frameSelector)
    }
  }

  function resolveDialogTabId(tabTarget: TabInput): number | null {
    if (typeof tabTarget === 'number') return tabTarget
    if (typeof tabTarget === 'string') {
      return state.targeting.tabIdsByHandle.get(tabTarget) ?? null
    }
    return state.targeting.targetTabId
  }

  function resolveEffectiveTargetTabId(tabTarget: TabInput): number | null {
    return resolveTabInput(state, tabTarget) ?? state.targeting.targetTabId
  }

  function resolveCommandQueueKey(tabTarget: TabInput): string {
    const tabId = resolveEffectiveTargetTabId(tabTarget)
    return typeof tabId === 'number' ? `tab:${tabId}` : 'default'
  }

  /**
   * 解析本命令的 deadline 与来源。
   *
   * relay 下发的 deadlineAt 是唯一权威：扩展不得按参数重算预算。只有消息没带时才沿用
   * 父命令 context 的 deadline（batch/子步骤共享同一命令级 deadline），再缺才回落到
   * 本地默认值并标记 local-fallback，供诊断观测何时走了回落路径。
   */
  function resolveCommandDeadline(
    request: { deadlineAt?: string } | undefined,
    context: CommandExecutionContext | undefined,
  ): { deadlineAt: string; deadlineSource: CommandDeadlineSource } {
    const requestDeadlineAt = typeof request?.deadlineAt === 'string' ? request.deadlineAt : null
    if (requestDeadlineAt) return { deadlineAt: requestDeadlineAt, deadlineSource: 'relay' }
    const inheritedDeadlineAt = context?.deadlineAt ?? null
    if (inheritedDeadlineAt) {
      return {
        deadlineAt: inheritedDeadlineAt,
        deadlineSource: context?.deadlineSource ?? 'relay',
      }
    }
    return {
      deadlineAt: new Date(Date.now() + DEFAULT_REQUEST_TIMEOUT_MS).toISOString(),
      deadlineSource: 'local-fallback',
    }
  }

  /**
   * 计算 batch 命令的队列 key：按步骤实际目标 tab 归组，而不是一律落到全局当前目标 tab。
   *
   * - 外层显式 tabId/handle 优先；显式却解析不出时走 default，不回退全局目标。
   * - 否则递归扫描步骤：只统计真正占用 tab FIFO 的步骤；控制面/network control/download 跳过；
   *   所有步骤落在同一目标 tab 才返回 tab:<id>，跨 tab、workspace 隐式目标、无法解析或嵌套过深
   *   都退回 default，避免 batch 借全局目标 tab 的错误队列与其他命令互相阻塞。
   * - 嵌套 batch 的 tabId/handle 不会传给其子步骤（执行时按原样 step.args 调用），扫描时只认
   *   叶子步骤自身的显式目标；workspace 会经 applyBatchStepOverrides 向下传播，需按作用域继承。
   */
  function resolveBatchQueueKey(args: CommandArgs, explicitTabTarget: TabInput): string {
    if (explicitTabTarget != null && String(explicitTabTarget).trim() !== '') {
      const resolved = resolveTabInput(state, explicitTabTarget)
      return typeof resolved === 'number' ? `tab:${resolved}` : 'default'
    }

    const keys = new Set<string>()
    let hasUnresolvedExplicit = false
    let hasWorkspaceImplicit = false
    let aborted = false
    // 与 command-budget 的根 batch 节点计数对齐：根 batch 记 1，每个步骤/嵌套 batch 记 1。
    let scannedNodes = 1
    const outerWorkspace = typeof args.workspace === 'string' ? args.workspace.trim() : ''

    const scanSteps = (rawSteps: unknown, depth: number, scopeWorkspace: boolean): void => {
      if (aborted) return
      if (depth > MAX_BATCH_DEPTH) {
        aborted = true
        return
      }
      if (!Array.isArray(rawSteps)) return
      for (const step of rawSteps) {
        scannedNodes += 1
        // 超限 batch 交给 validateCommandArgs 报错；这里提前短路，避免无上限递归扫描后才拒绝。
        if (scannedNodes > MAX_BATCH_NODES) {
          aborted = true
          return
        }
        let cmd: string
        let stepArgs: CommandArgs
        if (typeof step === 'string') {
          cmd = step.trim()
          stepArgs = {}
        } else if (isRecord(step) && typeof step.command === 'string') {
          cmd = step.command.trim()
          stepArgs = isRecord(step.args) ? step.args : {}
        } else {
          continue
        }
        if (!cmd) continue

        const stepWorkspace =
          typeof stepArgs.workspace === 'string' ? stepArgs.workspace.trim() : ''
        if (cmd === 'batch') {
          scanSteps(stepArgs.steps, depth + 1, scopeWorkspace || stepWorkspace !== '')
          continue
        }

        const stepAction = typeof stepArgs.action === 'string' ? stepArgs.action : ''
        const stepTabTargetable = commandSupportsTabTargetAction(cmd, stepAction)
        const stepControl = commandSkipsTabQueue(cmd) && !stepTabTargetable
        const stepSubaction = typeof stepArgs.subaction === 'string' ? stepArgs.subaction : ''
        const stepNetworkControl =
          cmd === 'network' &&
          stepAction === 'har' &&
          ['stop', 'status', 'recover'].includes(stepSubaction)
        // 不占用 tab FIFO 的步骤不影响 batch 的队列归属
        if (stepControl || stepNetworkControl || cmd === 'download') continue

        const stepExplicit =
          readTabInputArg(stepArgs, 'handle') || readTabInputArg(stepArgs, 'tabId')
        if (stepExplicit != null && String(stepExplicit).trim() !== '') {
          const resolved = resolveTabInput(state, stepExplicit)
          if (typeof resolved === 'number') keys.add(`tab:${resolved}`)
          else hasUnresolvedExplicit = true
          continue
        }
        if (scopeWorkspace || stepWorkspace) {
          // workspace 命令的目标由 workspace 状态解析，不能拿全局 targetTabId 猜
          hasWorkspaceImplicit = true
          continue
        }
        const globalTarget = state.targeting.targetTabId
        if (typeof globalTarget === 'number') keys.add(`tab:${globalTarget}`)
      }
    }

    scanSteps(args.steps, 0, outerWorkspace !== '')
    if (aborted || hasUnresolvedExplicit || hasWorkspaceImplicit) return 'default'
    if (keys.size !== 1) return 'default'
    const [onlyKey] = Array.from(keys)
    return onlyKey ?? 'default'
  }

  async function pinCommandTargetTabId(
    command: string,
    action: string,
    tabTarget: TabInput,
  ): Promise<number | null> {
    if (!commandSupportsTabTargetAction(command, action)) return null
    const resolved = resolveTabInput(state, tabTarget)
    if (typeof resolved === 'number') return resolved
    // 显式但无法解析的 handle 留到执行阶段抛 STALE_TAB_HANDLE。
    if (tabTarget != null && String(tabTarget).trim()) return null
    try {
      const tab = await getTargetTab(tabTarget)
      return typeof tab?.id === 'number' ? tab.id : null
    } catch {
      return null
    }
  }

  function createDialogBlockedError(dialog: DialogState): ErrorWithCode {
    return createCodedError(
      `page has an open ${dialog.type} dialog: ${dialog.message || '(no message)'}`,
      'MODAL_OPEN',
      {
        suggestedAction:
          "Handle the dialog first: run 'dialog accept' to accept it, 'dialog dismiss' to dismiss it, or run 'dialog status' to inspect it.",
        details: {
          type: dialog.type,
          message: dialog.message,
          defaultPrompt: dialog.defaultPrompt,
        },
      },
    )
  }

  async function assertNoOpenDialog(command: string, tabTarget: TabInput): Promise<void> {
    if (!commandBlockedByDialog(command)) return
    let tabId = resolveDialogTabId(tabTarget)
    if (tabId === null && (tabTarget == null || typeof tabTarget === 'string')) {
      const tab = await getTargetTab(tabTarget)
      tabId = typeof tab?.id === 'number' ? tab.id : null
    }
    if (tabId !== null) {
      const dialog = state.session.dialogs.get(tabId)
      if (dialog) throw createDialogBlockedError(dialog)
    }
  }

  /**
   * run 的排他锁不能只靠 relay TabRunLock：它拿不到 workspace 真实 pin 的 tab，也管不到 batch 的 skipQueue 步骤。
   * 扩展这里按命令实际会操作的 tab 判定（含 close --all / workspace finish 的 fan-out 集合；status/command list 等控制面放行）。
   * Playwright 自身的 CDP 操作走 cdp.control/cdp.command 桥接、不经 executeCommand，不会被这条守卫挡住。
   */
  async function assertNoActivePageScript(
    command: string,
    action: string,
    args: CommandArgs,
    tabTarget: TabInput,
    options: { tabTargetable: boolean; networkControl: boolean; workspace: string | null },
  ): Promise<number[]> {
    let candidateTabIds: number[]
    if (command === 'close' && args.all === true) {
      // 与 command-handlers.ts 的 closeTabs 关闭集合对齐
      if (options.workspace) {
        candidateTabIds = Array.from(state.workspaces.attachments.values())
          .filter(
            (attachment) =>
              attachment.workspaceId === options.workspace && attachment.mode === 'owned',
          )
          .map((attachment) => attachment.tabId)
      } else {
        try {
          const tabs = await tabsQuery({ currentWindow: true })
          candidateTabIds = tabs
            .map((tab) => tab.id)
            .filter((id): id is number => typeof id === 'number')
        } catch {
          // 测试/非完整 chrome 环境下退化为只查 pin 目标；真实 closeTabs 仍会自行处理 chrome API 异常
          const fallback = resolveTabInput(state, tabTarget) ?? state.targeting.targetTabId
          candidateTabIds = fallback === null ? [] : [fallback]
        }
      }
    } else if (command === 'workspace' && action === 'finish') {
      // finish 只关闭本 workspace 创建且无 keep 标记的 tab；集合里有正在跑 run 的候选页就拒绝收尾
      if (!options.workspace) return []
      candidateTabIds = Array.from(state.workspaces.attachments.values())
        .filter(
          (attachment) =>
            attachment.workspaceId === options.workspace &&
            attachment.origin === 'created' &&
            !attachment.keep,
        )
        .map((attachment) => attachment.tabId)
    } else if (command === 'script' && action === 'add' && args.global === true) {
      // --global 注册到所有 attached tab 的新文档：run 脚本后续 goto/reload 会在独占页里执行它；
      // 并上正在独占但尚未 attach 的 run tab，覆盖 start idle-wait 窗口
      const attachedIds = state.targeting.attachedTabs
        ? Array.from(state.targeting.attachedTabs)
        : []
      const runIds = listPageScriptActiveTabIds ? listPageScriptActiveTabIds() : []
      candidateTabIds = Array.from(new Set([...attachedIds, ...runIds]))
    } else if (
      (options.tabTargetable || command === 'open' || command === 'tab.close') &&
      !options.networkControl
    ) {
      const explicitResolved = resolveTabInput(state, tabTarget)
      const resolved =
        explicitResolved ??
        (tabTarget === null || tabTarget === undefined || String(tabTarget).trim() === ''
          ? state.targeting.targetTabId
          : null)
      if (resolved === null) return []
      candidateTabIds = [resolved]
    } else {
      return []
    }

    const blockedIds = candidateTabIds.filter((id) => isPageScriptActive(id))
    const firstBlockedId = blockedIds[0]
    if (firstBlockedId === undefined) return candidateTabIds
    throw createCodedError(
      `a Playwright script is running exclusively on tab ${firstBlockedId}`,
      'PAGE_SCRIPT_ACTIVE',
      {
        retryable: true,
        suggestedAction:
          'Wait for the Playwright script to finish, target another tab with --tab, or inspect the page before retrying.',
        details: {
          tabId: firstBlockedId,
          ...(blockedIds.length > 1 ? { tabIds: blockedIds } : {}),
          command,
        },
      },
    )
  }

  function beginPageCommandExecutions(tabIds: readonly number[]): () => void {
    const uniqueTabIds = Array.from(new Set(tabIds))
    for (const tabId of uniqueTabIds) {
      activePageCommandCounts.set(tabId, (activePageCommandCounts.get(tabId) ?? 0) + 1)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const tabId of uniqueTabIds) {
        const remaining = (activePageCommandCounts.get(tabId) ?? 1) - 1
        if (remaining > 0) {
          activePageCommandCounts.set(tabId, remaining)
          continue
        }
        activePageCommandCounts.delete(tabId)
        const waiters = pageCommandIdleWaiters.get(tabId)
        if (!waiters) continue
        pageCommandIdleWaiters.delete(tabId)
        for (const resolve of waiters) resolve()
      }
    }
  }

  /** 供 Playwright bridge start 在接管 CDP 域前等待该 tab 当前在途的扩展页面命令收尾 */
  async function waitForTabCommandsIdle(tabId: number, timeoutMs: number): Promise<void> {
    const deadlineMs = Date.now() + timeoutMs
    while (true) {
      // 先跑一个宏任务节拍：batch 前一步骤结束与下一步骤同步进入执行计数之间不会插进 idle 判定
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (!activePageCommandCounts.has(tabId)) return
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        throw createCodedError(
          `timed out waiting for running commands on tab ${tabId} before starting a Playwright script`,
          'PLAYWRIGHT_SCRIPT_TIMEOUT',
          {
            retryable: true,
            suggestedAction:
              "Check running commands with 'command list', wait for them to finish or close the tab, then retry run.",
            details: { tabId },
          },
        )
      }
      await new Promise<void>((resolve) => {
        const waiters = pageCommandIdleWaiters.get(tabId) ?? new Set<() => void>()
        const removeWaiter = () => {
          waiters.delete(onIdle)
          if (waiters.size === 0) pageCommandIdleWaiters.delete(tabId)
        }
        const timer = setTimeout(() => {
          removeWaiter()
          resolve()
        }, remainingMs)
        const onIdle = () => {
          clearTimeout(timer)
          removeWaiter()
          resolve()
        }
        waiters.add(onIdle)
        pageCommandIdleWaiters.set(tabId, waiters)
      })
    }
  }

  function recordAction(
    command: string,
    request: { id?: string } | undefined,
    tabId: number | null,
    frame: string | null,
    selector: string,
    startedAt: number,
    ok: boolean,
    error: unknown,
  ): void {
    if (tabId !== null) void video.handleAction(command, tabId, frame, selector, ok).catch(() => {})
    state.session.actionLog.push({
      id: request?.id || null,
      command,
      tabId,
      frame,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      ok,
      error: ok
        ? null
        : typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : 'Command failed',
    })
    if (state.session.actionLog.length > 500) {
      state.session.actionLog.splice(0, state.session.actionLog.length - 500)
    }
  }

  async function executeCommand(
    command: string,
    args: CommandArgs = {},
    options: CommandExecutionOptions = {},
  ) {
    let context = options.context
    const { request } = options
    context?.throwIfCancelled()
    // deadline 只在入口解析一次，队列/子步骤/操作上下文全部消费同一个值
    const deadline = resolveCommandDeadline(request, context)
    const workspace = readStringArg(args, 'workspace').trim() || null
    const autoAttachDisabled = args.autoAttach === false
    args = applyBatchStepOverrides(command, args, workspace, autoAttachDisabled)
    const requestedTabId = readTabInputArg(args, 'tabId')
    const handle = readTabInputArg(args, 'handle')
    const explicitTabTarget = handle || requestedTabId
    const frameSelector = readFrameSelectorArg(args, 'frame')
    const action = readStringArg(args, 'action')
    const url = readStringArg(args, 'url', 'about:blank')
    const selector = readStringArg(args, 'selector')
    const requestId = readStringArg(args, 'requestId')
    const subaction = readStringArg(args, 'subaction')
    const pageIdx = readNumberArg(args, 'pageIdx', 0)
    const pageSize = readOptionalNumberArg(args, 'pageSize')
    const limit = readOptionalNumberArg(args, 'limit')
    const cursor = readStringArg(args, 'cursor')
    // tab 目标按 action 粒度判定：script add 要走正常目标解析，script list/remove 仍是控制面命令
    const tabTargetable = commandSupportsTabTargetAction(command, action)
    const controlCommand = commandSkipsTabQueue(command) && !tabTargetable

    // fallback note 与旧模式的全局查询口径都要用固定之前的目标。
    const targetTabIdBeforeCommand = state.targeting.targetTabId
    const legacyQueryTargetTabId = resolveEffectiveTargetTabId(explicitTabTarget)
    const networkControl =
      command === 'network' && action === 'har' && ['stop', 'status', 'recover'].includes(subaction)
    let pinnedTabId: number | null = null
    let batchQueueKey: string | null = null
    let autoAttachedTabId: number | null = null
    let tabId: TabInput = explicitTabTarget
    let queryTargetTabId: number | null = legacyQueryTargetTabId
    // 自动认领只在该命令的首次 resolve 时报告；后续 lease/重试的 resolve 不再重复标记
    const trackAutoAttachment = (tabId: number): number => {
      if (workspace && workspaceManager.consumeAutoAttachment(workspace, tabId)) {
        autoAttachedTabId = tabId
      }
      return tabId
    }

    /**
     * 记录没有进入 FIFO 的失败。
     *
     * 入队前失败（参数校验、workspace/目标解析、对话框阻塞）与控制面 skipQueue 失败
     * 都不会出现在命令历史里，但 agent 仍然拿着它们的 id 来 diagnose；
     * 已入队的失败由命令队列自己记录，这里不重复保存，也不覆盖原时间线。
     */
    const recordCommandFailure = (error: unknown, key: string): void => {
      // diagnose 自己失败时不需要被诊断。
      if (command === 'diagnose') return
      const id = request?.id
      if (!id) return
      if (commandQueue.list().some((entry) => entry.id === id)) return
      const failure = error as { code?: unknown; message?: unknown }
      commandQueue.recordFailure({
        id,
        key,
        command,
        workspace,
        ...(request?.requestedAt ? { requestedAt: request.requestedAt } : {}),
        ...(request?.receivedAt ? { receivedAt: request.receivedAt } : {}),
        error: typeof failure?.message === 'string' ? failure.message : String(error),
        errorCode: typeof failure?.code === 'string' ? failure.code : null,
      })
    }

    /**
     * 解析工作区命令的目标 tab。
     * open 拿不到目标时新建页面而不是报错；其余命令直接复用工作区当前目标。
     */
    async function resolveWorkspaceTargetTabId(workspace: string): Promise<number | null> {
      if (command === 'open') {
        try {
          return trackAutoAttachment(
            await workspaceManager.resolveCommandTab(
              workspace,
              command,
              // open 没有显式目标且工作区也没有当前目标时，新建页面比导航用户已有页面更安全；
              // 已有工作区目标仍正常复用，显式 --tab 仍可按原规则认领指定页面。
              explicitTabTarget ? args : { ...args, autoAttach: false },
              explicitTabTarget,
            ),
          )
        } catch (error) {
          if ((error as ErrorWithCode).code !== 'WORKSPACE_TARGET_REQUIRED') throw error
          const created = await workspaceManager.createWorkspaceTab(workspace, url)
          const tab = isRecord(created.tab) ? created.tab : {}
          if (typeof tab.id !== 'number') throw new Error('workspace open created no target tab')
          return tab.id
        }
      }
      return trackAutoAttachment(
        await workspaceManager.resolveCommandTab(workspace, command, args, explicitTabTarget),
      )
    }

    try {
      // args 已经过 applyBatchStepOverrides；提前算出 batch 队列 key，入队前失败也能记到正确 key
      if (command === 'batch') batchQueueKey = resolveBatchQueueKey(args, explicitTabTarget)
      // 扩展侧只保留防御性参数/上限校验；deadline 不在这里按参数重算（relay 是唯一权威）
      validateCommandArgs(command, args)

      if (workspace) {
        // global / target / 排除 action（如 window new）均由 CommandDescriptor 统一派生
        if (isWorkspaceTargetCommand(command, action, tabTargetable)) {
          pinnedTabId = await resolveWorkspaceTargetTabId(workspace)
        }
      } else {
        pinnedTabId =
          controlCommand || networkControl
            ? null
            : await pinCommandTargetTabId(command, action, explicitTabTarget)
      }
      tabId = typeof pinnedTabId === 'number' ? pinnedTabId : explicitTabTarget
      queryTargetTabId = workspace
        ? (pinnedTabId ?? legacyQueryTargetTabId)
        : legacyQueryTargetTabId

      // 先做可能有 I/O 的对话框检查，再跑独占守卫并紧邻同步计数，消除 guard 通过后被 run 插队而漏计数的窗口
      await assertNoOpenDialog(command, tabId)
      await assertNoActivePageScript(
        command,
        action,
        args,
        typeof pinnedTabId === 'number' ? pinnedTabId : tabId,
        { tabTargetable, networkControl, workspace },
      )
    } catch (error) {
      // 入队前的失败不会进 FIFO，必须单独留痕，否则 diagnose 查不到这条命令。
      recordCommandFailure(
        error,
        batchQueueKey ?? resolveCommandQueueKey(pinnedTabId ?? explicitTabTarget),
      )
      throw error
    }

    const baseRunsInQueue = !options.skipQueue && !controlCommand && !networkControl
    const queueKeyForRun =
      command === 'download'
        ? `download:${request?.id || crypto.randomUUID()}`
        : (batchQueueKey ?? resolveCommandQueueKey(tabId))
    // 外层 batch 已持有同一队列槽时原地执行（单目标 batch 保持原子块），杜绝同键重入自死锁
    const runsInQueue = baseRunsInQueue && queueKeyForRun !== options.avoidQueueKey

    // 入队时的 raw frame 只作为缺省值；真正的来源解析推迟到 runWithMeta（队列内、执行前）。
    const scope: CommandRunScope = {
      command,
      args,
      workspace,
      action,
      subaction,
      url,
      requestId,
      tabId,
      explicitTabTarget,
      frameSelector,
      queryTargetTabId,
      pageIdx,
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(limit !== undefined ? { limit } : {}),
      cursor,
      ...(command === 'batch'
        ? {
            batchHeldQueueKey: runsInQueue
              ? queueKeyForRun
              : (options.batchHeldQueueKey ?? batchQueueKey ?? 'default'),
          }
        : {}),
    }
    // 供 actionLog 使用：记录本次实际执行解析出的 frame，中途抛错则保持 raw 值
    let executedFrameSelector: FrameSelector = frameSelector

    /** 观察类命令按配置自动附带一次 snapshot；失败时把错误挂在结果上，不影响主结果。 */
    async function withAutoSnapshot(
      result: unknown,
      executionFrame: FrameSelector,
    ): Promise<unknown> {
      if (!(state.session.autoSnapshot && commandAutoSnapshots(command) && isRecord(result))) {
        return result
      }
      const actionResult = result
      try {
        const snapshot = await pageObserve.snapshotTab(tabId, executionFrame)
        if (typeof pinnedTabId === 'number') {
          indexResultElementRefs(pinnedTabId, executionFrame, snapshot)
        }
        return {
          ...result,
          snapshot,
        }
      } catch (error) {
        return {
          ...actionResult,
          snapshotError: error instanceof Error ? error.message : String(error),
        }
      }
    }

    /** 给结果附加命令 meta；diagnose 的报告已在诊断域内限长，不再附加通用 meta。 */
    async function attachCommandMetaResult(
      result: unknown,
      routedFrameSelector: FrameSelector,
    ): Promise<unknown> {
      // diagnose 的报告已在诊断域内整体限长；不能再附加未经裁剪的通用 meta（尤其 workspace）。
      if (command === 'diagnose') return result
      const metaFrame =
        command === 'frame' && typeof tabId === 'number'
          ? resolveEffectiveFrameSelector(state, { id: tabId }, null)
          : routedFrameSelector
      const meta = await buildCommandMeta(command, args, tabId, metaFrame, {
        pinnedTabId,
        targetTabIdBeforeCommand,
        autoAttached: autoAttachedTabId !== null,
      })
      const withMeta = attachCommandMeta(result, meta)
      if (workspace && isRecord(withMeta) && isRecord(withMeta.meta)) {
        return {
          ...withMeta,
          meta: {
            ...withMeta.meta,
            workspace,
            ...(autoAttachedTabId !== null ? { autoAttached: true, autoAttachedTabId } : {}),
          },
        }
      }
      return withMeta
    }

    async function runWithMeta() {
      context?.throwIfCancelled()
      if (workspace && pinnedTabId !== null) {
        await workspaceManager.resolveCommandTab(workspace, command, args, pinnedTabId)
      }
      // 排队等待期间可能刚启动了同 tab 的 run：先做完含 I/O 的对话框检查，再跑独占守卫
      await assertNoOpenDialog(command, tabId)
      const guardCandidateTabIds = await assertNoActivePageScript(
        command,
        action,
        args,
        typeof pinnedTabId === 'number' ? pinnedTabId : tabId,
        { tabTargetable, networkControl, workspace },
      )
      const evalTabId = command === 'eval' ? pinnedTabId : null
      const terminateEval = () => {
        if (evalTabId !== null) {
          void sendDebuggerCommand(evalTabId, 'Runtime.terminateExecution', {}).catch(() => {})
        }
      }
      let stopLease: () => void = () => {}
      let releaseExecution: (() => void) | null = null
      let result: unknown
      let routedFrameSelector: FrameSelector = frameSelector
      let executionFrame: FrameSelector = frameSelector
      try {
        // 放在 try 首行保证后续任何同步抛错都会走 finally 释放；到 begin 为止无任何语句可抛错且无 await，
        // 从 guard 的同步检查到计数递增全在同一同步执行段内完成，WebSocket 的 start 宏任务插不进来。
        releaseExecution = beginPageCommandExecutions(guardCandidateTabIds)
        // 同 tab 的 snapshot/find 可能就在本命令排队等待期间更新了 ref 来源，必须此时再解析一次。
        routedFrameSelector = resolveCommandFrameSelector(pinnedTabId, args, frameSelector)
        executedFrameSelector = routedFrameSelector
        const effectiveScope: CommandRunScope = { ...scope, frameSelector: routedFrameSelector }
        executionFrame =
          pinnedTabId === null
            ? routedFrameSelector
            : resolveEffectiveFrameSelector(state, { id: pinnedTabId }, routedFrameSelector) ||
              'top'

        if (evalTabId !== null && context?.signal) {
          context.signal.addEventListener('abort', terminateEval, { once: true })
        }
        stopLease =
          workspace && pinnedTabId !== null
            ? workspaceManager.startCommandLease(workspace, pinnedTabId)
            : () => {}
        result = await commandHandlers.handle({
          scope: effectiveScope,
          executionFrame,
          context,
          // download 等处理器消费的是本命令已解析的权威 deadline（含本地兜底标记来源）
          request: { ...request, deadlineAt: deadline.deadlineAt },
        })
        if (workspace && command === 'close' && args.all === true && isRecord(result)) {
          if (Array.isArray(result.tabIds)) {
            for (const id of result.tabIds) {
              if (typeof id === 'number') await workspaceManager.detach(workspace, id)
            }
          }
        }
        if (workspace && command === 'window' && action === 'new' && isRecord(result)) {
          if (typeof result.tabId === 'number')
            await workspaceManager.attach(workspace, result.tabId)
        }
      } finally {
        releaseExecution?.()
        stopLease()
        if (evalTabId !== null) context?.signal?.removeEventListener('abort', terminateEval)
      }

      // 观察结果里的 ref 只有登记了来源，后续 click/fill/get 才能在 selectedFrames 漂移后回到正确文档。
      if (typeof pinnedTabId === 'number' && (command === 'snapshot' || command === 'find')) {
        indexResultElementRefs(pinnedTabId, executionFrame, result)
      }

      result = await withAutoSnapshot(result, executionFrame)
      return await attachCommandMetaResult(result, routedFrameSelector)
    }

    const actionStartedAt = Date.now()
    try {
      const result = runsInQueue
        ? await commandQueue.enqueue(
            queueKeyForRun,
            async (queueContext) => {
              context = queueContext
              return await runWithMeta()
            },
            {
              ...request,
              // 父命令取消/超时时联动取消仍在排队或运行中的内部步骤
              ...(options.context ? { parentSignal: options.context.signal } : {}),
              // 只记录命令名和所属 workspace，命令参数可能含 URL/脚本/selector，不能进入历史
              command,
              workspace,
              // relay 下发的 deadlineAt 优先（source='relay'）；缺省时用入口解析的父子继承或本地默认
              deadlineAt: deadline.deadlineAt,
              deadlineSource: deadline.deadlineSource,
            },
          )
        : await runWithMeta()
      recordAction(
        command,
        request,
        queryTargetTabId,
        executedFrameSelector || null,
        selector,
        actionStartedAt,
        true,
        null,
      )
      return result
    } catch (error) {
      recordAction(
        command,
        request,
        queryTargetTabId,
        executedFrameSelector || null,
        selector,
        actionStartedAt,
        false,
        error,
      )
      // 控制面（skipQueue）失败不会进 FIFO；已入队的失败队列已经记过，这里不重复。
      recordCommandFailure(error, batchQueueKey ?? resolveCommandQueueKey(tabId))
      throw error
    }
  }

  async function handleCommand(message: CommandMessage & { requestedAt?: unknown }) {
    // receivedAt 在这里生成：它与 requestedAt/deadlineAt/enqueuedAt/startedAt 一起
    // 把 relay→扩展接收→入队→执行→完成拆成可分别度量的区段。
    const requestedAt = typeof message.requestedAt === 'string' ? message.requestedAt : undefined
    return await executeCommand(String(message.command || ''), message.args || {}, {
      request: {
        ...(typeof message.id === 'string' ? { id: message.id } : {}),
        ...(typeof message.deadlineAt === 'string' ? { deadlineAt: message.deadlineAt } : {}),
        ...(requestedAt ? { requestedAt } : {}),
        receivedAt: new Date().toISOString(),
      },
    })
  }

  function cancelCommand(id: string): boolean {
    return commandQueue.cancel(id)
  }

  /**
   * 取消可能早于队列恢复完成到达：storage 存在时本会话新入队项会等 restoration 完成才落进 itemsById，
   * 提前 cancel 会漏掉这些已调用 enqueue 但尚未落位的项；先等 ready 再取消（重启前的历史记录不会重新执行）。
   * relay 因命令级 deadline 到期发来的 cancel（reason='relay timeout'）与本地 deadline 计时器
   * 走同一条 settle 路径，返回稳定的 COMMAND_DEADLINE_EXCEEDED 终态。
   */
  async function cancelCommandAfterReady(id: string, reason?: string): Promise<boolean> {
    await commandQueue.ready()
    if (reason === 'relay timeout') return commandQueue.expireDeadline(id)
    return commandQueue.cancel(id)
  }

  return { handleCommand, cancelCommand, cancelCommandAfterReady, waitForTabCommandsIdle }
}
