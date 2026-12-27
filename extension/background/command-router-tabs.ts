import {
  tabsDuplicate,
  tabsGet,
  tabsQuery,
  tabsRemove,
  tabsUpdate,
  windowsGet,
  windowsUpdate,
  tabsCreate,
} from './chrome.js'
import { unsupportedCommandError } from './errors.js'
import { isDeadlineExceeded, withHardDeadline } from './operation-context.js'
import { COMMAND_ACTIONS } from '../../src/core/commands/schema.js'
import {
  createStaleTabHandleError,
  getOrCreateTabHandle,
  rememberTargetTab,
  resolveTabInput,
  toTabSummary,
} from './targeting.js'
import { paginateList } from './pagination.js'
import {
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
  readTabInputArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { CommandQueue } from './command-queue.js'
import type { ExtensionControlDomain } from './extension-control.js'
import type { createWorkspaceManager } from './workspaces.js'
import type { Lazy } from './lazy.js'
import type { ExtensionState, GetTargetTab, TabInput, TabSummary } from './types.js'
import { createToolError } from '../../src/core/tool-error.js'

/** 窗口置前/还原是 best-effort：Promise 永不回调时也要让 tab.select 准时返回。 */
const WINDOW_FOCUS_TIMEOUT_MS = 1500

/** 命令历史的队列 key 形如 tab:<tabId>；--for-tab 接受 tN 句柄或裸 tabId */
function resolveHistoryTabKey(forTab: string): string {
  const trimmed = forTab.trim()
  return `tab:${trimmed.startsWith('t') ? trimmed.slice(1) : trimmed}`
}

interface TabsCommandDependencies {
  state: ExtensionState
  extensionControl: Lazy<ExtensionControlDomain>
  listTabs: () => Promise<TabSummary[]>
  getTargetTab: GetTargetTab
  createTab?: ((url: string) => Promise<chrome.tabs.Tab | undefined>) | undefined
  workspaceManager: ReturnType<typeof createWorkspaceManager>
  /** 命令队列：供 command list/reset 查询与重置 */
  commandQueue: CommandQueue
  /** 取消命令的统一入口（含运行中 eval 的定向中断） */
  cancelTrackedCommand: (id: string) => boolean
  /** 命令串行化队列的 key 解析 */
  resolveCommandQueueKey: (tabTarget: TabInput) => string
}

/** 标签页与控制面命令：tab 生命周期、workspace 归属、目标选择与扩展自身状态 */
export function createTabsCommandHandler({
  state,
  extensionControl,
  listTabs,
  getTargetTab,
  createTab = async (url) => await tabsCreate({ url }),
  workspaceManager,
  commandQueue,
  cancelTrackedCommand,
  resolveCommandQueueKey,
}: TabsCommandDependencies) {
  function requireWorkspace(workspace: string | null): string {
    if (workspace) return workspace
    throw createToolError('WORKSPACE_REQUIRED', 'this command requires a workspace', {
      suggestedAction:
        'Set AUTOBROWSER_WORKSPACE=auto, pass --workspace <id>, or use the normal tab commands without workspace ownership.',
    })
  }

  async function presentTab(tab: chrome.tabs.Tab, detailed = false): Promise<TabSummary> {
    const [decorated] = await workspaceManager.decorateTabs([toTabSummary(state, tab)], detailed)
    // decorateTabs 按输入一对一回填，单个输入必有结果
    return decorated!
  }

  async function selectTab(tabHandle: TabInput, workspace: string | null) {
    const tabId = workspace
      ? await workspaceManager.resolveCommandTab(workspace, 'tab.select', {}, tabHandle)
      : null
    const tab = await getTargetTab(tabId ?? tabHandle)
    const updatedTab = await tabsUpdate(tab.id, {
      active: true,
    })

    rememberTargetTab(state, tab.id)

    const warnings: string[] = []
    if (typeof updatedTab?.windowId === 'number') {
      const windowId = updatedTab.windowId
      let restoreMinimized = false
      try {
        // 先读窗口状态：只有确知最小化才能把 state 设为 normal，否则会把最大化/全屏窗口降级。
        // 读取同样走硬上界，失败或超时时保持状态未知，仅尝试 focused:true。
        const currentWindow = await withHardDeadline(
          windowsGet(windowId),
          WINDOW_FOCUS_TIMEOUT_MS,
          `read window ${windowId}`,
        )
        restoreMinimized = currentWindow?.state === 'minimized'
      } catch (error) {
        if (isDeadlineExceeded(error)) warnings.push('window state not confirmed')
      }

      try {
        // focused 只把窗口提到前台，不会还原最小化窗口；最小化时 document 仍是 hidden，
        // Drawer/TreeSelect 的 CSS transition 与 rAF motion 会被挂起。state:'normal' 同时恢复窗口，
        // 才能真正让页面 visible。这里只动窗口，不新增 CDP 调用，避免调试器超时拖住 tab.select。
        // chrome.windows.update 的回调可能永不触发，必须加硬上界。
        await withHardDeadline(
          windowsUpdate(windowId, {
            focused: true,
            ...(restoreMinimized ? { state: 'normal' as const } : {}),
          }),
          WINDOW_FOCUS_TIMEOUT_MS,
          `focus window ${windowId}`,
        )
      } catch (error) {
        // Best effort only；死线超时额外告知调用方"可见性未确认"，选择本身仍已完成。
        if (isDeadlineExceeded(error)) warnings.push('window focus not confirmed')
      }
    }

    return {
      selected: true,
      tab: await presentTab(updatedTab || tab),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  async function closeTab(tabHandle: TabInput, workspace: string | null) {
    const tabId = workspace
      ? await workspaceManager.resolveCommandTab(workspace, 'tab.close', {}, tabHandle)
      : null
    const tab = await getTargetTab(tabId ?? tabHandle)
    const handle = getOrCreateTabHandle(state, tab.id)
    await tabsRemove([tab.id])
    if (workspace) await workspaceManager.detach(workspace, tab.id)
    return {
      closed: true,
      tab: {
        ...toTabSummary(state, tab),
        handle,
        ...(workspace ? { workspace, attachment: 'owned', attachable: false } : {}),
      },
    }
  }

  /**
   * 标签控制命令（tab.pin/unpin/mute/unmute/duplicate）的只读目标解析。
   *
   * 不改写全局/workspace 当前目标，也不自动 attach、不续租：
   * workspace 下走 workspaceManager.resolveTabForControl（含 hydrate 与归属/只读校验），
   * 非 workspace 下自己解析句柄/目标，且显式给出无法解析的 handle 时绝不回落到别的标签。
   */
  async function resolveAndGetTab(
    tabHandle: TabInput,
    workspace: string | null,
    command: string,
  ): Promise<chrome.tabs.Tab & { id: number }> {
    let tabId: number | null
    if (workspace) {
      tabId = await workspaceManager.resolveTabForControl(workspace, command, tabHandle)
    } else {
      const explicit = tabHandle != null && String(tabHandle).trim() !== ''
      const resolved = resolveTabInput(state, tabHandle)
      // 显式给了无法解析的 handle（如 'not-a-handle'/-1/0）必须报错，不能当成没给而落到别的标签
      if (explicit && (resolved === null || !Number.isInteger(resolved) || resolved <= 0)) {
        throw createStaleTabHandleError(tabHandle)
      }
      tabId = resolved
      if (tabId === null) tabId = state.targeting.targetTabId
      if (tabId === null) {
        const [active] = await tabsQuery({ active: true, lastFocusedWindow: true })
        tabId = typeof active?.id === 'number' ? active.id : null
      }
      if (tabId === null) {
        throw createToolError('INVALID_COMMAND_ARGS', 'no target tab available', {
          suggestedAction: 'Run tab list and pass a tab handle such as t123.',
        })
      }
    }
    let tab: chrome.tabs.Tab | undefined
    try {
      tab = await tabsGet(tabId)
    } catch {
      tab = undefined
    }
    if (!tab || typeof tab.id !== 'number') {
      throw createStaleTabHandleError(tabId)
    }
    return { ...tab, id: tab.id }
  }

  async function handleTabsCommand(scope: CommandRunScope): Promise<unknown> {
    const {
      command,
      args,
      action,
      url,
      explicitTabTarget,
      queryTargetTabId,
      pageIdx,
      pageSize,
      workspace,
    } = scope
    switch (command) {
      case 'workspace': {
        // groups 是整个 profile 的展示层开关，不属于任何 workspace；必须放在 requireWorkspace
        // 之前，--no-workspace 下也能查询或关闭分组。
        if (action === 'groups') {
          return await workspaceManager.groups(args.enabled as boolean | undefined)
        }
        const currentWorkspace = requireWorkspace(workspace)
        if (action === 'current') return await workspaceManager.current(currentWorkspace)
        if (action === 'list') return await workspaceManager.list()
        if (action === 'assert') {
          const tabId = await workspaceManager.resolveCommandTab(
            currentWorkspace,
            'run',
            args,
            explicitTabTarget,
          )
          const autoAttached = workspaceManager.consumeAutoAttachment(currentWorkspace, tabId)
          return {
            tabId,
            ...(autoAttached ? { autoAttached: true, autoAttachedTabId: tabId } : {}),
          }
        }
        if (action === 'release') {
          return await workspaceManager.release(
            readOptionalStringArg(args, 'workspaceId') || currentWorkspace,
          )
        }
        if (action === 'finish') return await workspaceManager.finish(currentWorkspace)
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported workspace action: ${action}`)
      }
      case 'extension':
        if (action === 'list') return await extensionControl().list()
        if (action === 'info') {
          const extensionId = readOptionalStringArg(args, 'extensionId')?.trim()
          return await extensionControl().info(extensionId ? extensionId : undefined)
        }
        if (action === 'reload') {
          return await extensionControl().reload(readOptionalStringArg(args, 'extensionId'))
        }
        if (action === 'reconnect') return extensionControl().reconnect()
        if (action === 'enable') {
          return await extensionControl().setEnabled(readStringArg(args, 'extensionId'), true)
        }
        if (action === 'disable') {
          return await extensionControl().setEnabled(readStringArg(args, 'extensionId'), false)
        }
        if (action === 'uninstall') {
          return await extensionControl().uninstall(readStringArg(args, 'extensionId'))
        }
        throw createToolError(
          'INVALID_COMMAND_ARGS',
          `unsupported extension action: ${action} (expected ${(COMMAND_ACTIONS.extension?.actions ?? []).join('|')})`,
        )
      case 'status':
        return {
          connected: true,
          tabs: await workspaceManager.decorateTabs(await listTabs()),
        }
      case 'tab.list': {
        let tabs = await workspaceManager.decorateTabs(
          await listTabs(),
          args.responseFormat === 'detailed',
          workspace,
        )
        const filter = readStringArg(args, 'filter').toLowerCase()
        if (args.active === true) tabs = tabs.filter((tab) => tab.active)
        if (args.currentWindow === true) {
          const targetId = queryTargetTabId
          const currentWindowId = tabs.find((tab) => tab.id === targetId)?.windowId
          if (typeof currentWindowId === 'number') {
            tabs = tabs.filter((tab) => tab.windowId === currentWindowId)
          }
        }
        if (filter) {
          tabs = tabs.filter((tab) =>
            `${tab.handle || ''} ${tab.title} ${tab.url} ${tab.workspace || ''}`
              .toLowerCase()
              .includes(filter),
          )
        }
        const { items, pagination } = paginateList(tabs, pageIdx, pageSize, {
          limit: readOptionalNumberArg(args, 'limit'),
          cursor: readStringArg(args, 'cursor'),
          defaultLimit: 50,
          maxLimit: 200,
          queryKey: {
            filter,
            active: args.active,
            currentWindow: args.currentWindow,
            queryTargetTabId,
          },
          getKey: (tab) => String(tab.handle || tab.id),
        })
        return { tabs: items, total: tabs.length, pagination }
      }
      case 'tab.attach':
        return await workspaceManager.attach(
          requireWorkspace(workspace),
          explicitTabTarget,
          args.readonly === true ? 'readonly' : 'owned',
        )
      case 'tab.mark': {
        const keep = readStringArg(args, 'mode')
        if (keep !== 'deliverable' && keep !== 'handoff') {
          throw createToolError(
            'INVALID_COMMAND_ARGS',
            `tab mark mode must be deliverable or handoff, got ${keep || '(empty)'}`,
            {
              suggestedAction:
                "Mark the page as 'tab mark <tN> deliverable' for a finished result, or 'tab mark <tN> handoff' for a page the next caller should continue with.",
            },
          )
        }
        return await workspaceManager.mark(requireWorkspace(workspace), explicitTabTarget, keep)
      }
      case 'tab.unmark':
        return await workspaceManager.unmark(requireWorkspace(workspace), explicitTabTarget)
      case 'tab.detach':
        return await workspaceManager.detach(requireWorkspace(workspace), explicitTabTarget)
      case 'tab.select':
        return await selectTab(explicitTabTarget, workspace)
      case 'tab.new': {
        if (workspace) return await workspaceManager.createWorkspaceTab(workspace, url)
        const tab = await createTab(url)

        if (tab && typeof tab.id === 'number') {
          rememberTargetTab(state, tab.id)
        }

        return { tab: toTabSummary(state, tab || {}) }
      }
      case 'tab.close':
        return await closeTab(explicitTabTarget, workspace)
      case 'tab.pin':
      case 'tab.unpin':
      case 'tab.mute':
      case 'tab.unmute': {
        // 用 ?? 从原始 args 取目标：scope.explicitTabTarget 经入口 `handle || tabId` 会把 handle: 0 吞成 undefined
        const tabControlInput = readTabInputArg(args, 'handle') ?? readTabInputArg(args, 'tabId')
        const tab = await resolveAndGetTab(tabControlInput, workspace, command)
        const updateProperties: chrome.tabs.UpdateProperties =
          command === 'tab.pin'
            ? { pinned: true }
            : command === 'tab.unpin'
              ? { pinned: false }
              : command === 'tab.mute'
                ? { muted: true }
                : { muted: false }
        const updatedTab = await tabsUpdate(tab.id, updateProperties)
        const resultTab = updatedTab || tab
        return {
          updated: true,
          tab: await presentTab(resultTab),
          pinned: Boolean(resultTab.pinned),
          muted: Boolean(resultTab.mutedInfo?.muted),
        }
      }
      case 'tab.duplicate': {
        const tabControlInput = readTabInputArg(args, 'handle') ?? readTabInputArg(args, 'tabId')
        const tab = await resolveAndGetTab(tabControlInput, workspace, command)
        const dup = await tabsDuplicate(tab.id)
        if (!dup || typeof dup.id !== 'number') {
          throw createToolError('INVALID_COMMAND_ARGS', `failed to duplicate tab ${tab.id}`, {
            suggestedAction: "Run 'autobrowser tab list' to confirm the source tab still exists.",
          })
        }
        // 复制不改变当前目标标签：避免悄悄劫持调用方后续命令的作用对象
        return { duplicated: true, tab: await presentTab(dup) }
      }
      case 'target': {
        if (action === 'show') {
          if (workspace) {
            const current = await workspaceManager.current(workspace)
            return {
              workspace,
              targetTabId: (current.workspace as WorkspaceRecordLike).targetTabId,
            }
          }
          return { targetTabId: state.targeting.targetTabId }
        }
        if (action === 'clear') {
          if (workspace) return await workspaceManager.clearTarget(workspace)
          rememberTargetTab(state, null)
          return { targetTabId: null }
        }
        if (action === 'active') {
          const tabs = await listTabs()
          const activeTab = tabs.find((tab) => tab.active && typeof tab.id === 'number')
          if (workspace) {
            if (!activeTab || typeof activeTab.id !== 'number') {
              return { target: null }
            }
            return await workspaceManager.attach(workspace, activeTab.id)
          }
          rememberTargetTab(state, activeTab?.id ?? null)
          return { target: activeTab || null }
        }
        if (action === 'set') {
          return await selectTab(explicitTabTarget, workspace)
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported target action: ${action}`)
      }
      case 'command': {
        if (action === 'list' || action === 'status') {
          await commandQueue.ready()
          const commandId = readOptionalStringArg(args, 'commandId')
          const commands = commandQueue.list()
          const filtered = commandId ? commands.filter((entry) => entry.id === commandId) : commands
          // 历史是所有 AI 共用的一份：--for-tab/--for-workspace 收窄范围，--sort newest 把最近的排前面
          const forTab = readOptionalStringArg(args, 'forTab')
          const forWorkspace = readOptionalStringArg(args, 'forWorkspace')
          const scoped = filtered.filter(
            (entry) =>
              (!forTab || entry.key === resolveHistoryTabKey(forTab)) &&
              (!forWorkspace || entry.workspace === forWorkspace),
          )
          const sort = readOptionalStringArg(args, 'sort')
          const ordered =
            sort === 'newest'
              ? [...scoped].sort(
                  (left, right) => Date.parse(right.enqueuedAt) - Date.parse(left.enqueuedAt),
                )
              : scoped
          const { items, pagination } = paginateList(ordered, pageIdx, pageSize, {
            limit: readOptionalNumberArg(args, 'limit'),
            cursor: readStringArg(args, 'cursor'),
            queryKey: { commandId, forTab, forWorkspace, sort },
            getKey: (item) => String(item.id),
          })
          return {
            commands: items,
            total: ordered.length,
            pagination,
            // diagnostics 里带 lastRestoreError：恢复失败时历史为空不代表没有历史
            diagnostics: commandQueue.diagnostics(),
            // status 未命中时区分“明确被上限淘汰”和“当前历史与有界淘汰清单均未命中”；
            // 后者不能证明扩展从未收到该 id（旧版本记录、淘汰清单有界、恢复失败都可能未命中）
            ...(action === 'status' && commandId
              ? { evicted: commandQueue.wasEvicted(commandId) }
              : {}),
          }
        }
        if (action === 'cancel') {
          // storage 存在时本会话新入队项要等 restoration 完成才落进 itemsById；先等 ready 才能命中恢复窗口内的命令
          await commandQueue.ready()
          const commandId = readStringArg(args, 'commandId')
          return { commandId, cancelled: cancelTrackedCommand(commandId) }
        }
        if (action === 'reset') {
          // 同上：恢复未完成时新入队项尚未落进 queues，提前 reset 会漏掉它们并返回 0
          await commandQueue.ready()
          const key = readOptionalStringArg(args, 'queueKey') || resolveCommandQueueKey(scope.tabId)
          return { queueKey: key, cancelled: commandQueue.reset(key) }
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported command action: ${action}`)
      }
      default:
        throw unsupportedCommandError(command)
    }
  }

  return { handleTabsCommand }
}

interface WorkspaceRecordLike {
  targetTabId: number | null
}
