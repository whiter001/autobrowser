import { createCommandQueue, type CommandQueueStorage } from '../command-queue.js'
import type { CommandExecutionContext } from '../command-queue.js'
import { getPersistenceTracker } from '../state-persistence.js'
import { createBatchCommandHandler } from '../command-batch.js'
import { createDiagnosticsCommandHandler } from '../command-router-diagnostics.js'
import { createCommandHandlers } from '../command-handlers.js'
import { createBookmarksCommandHandler } from '../command-router-bookmarks.js'
import { createDownloadsCommandHandler } from '../command-router-downloads.js'
import { createReadingListCommandHandler } from '../command-router-reading-list.js'
import { createHistoryCommandHandler } from '../command-router-history.js'
import { createNotificationCommandHandler } from '../command-router-notification.js'
import { createBrowsingDataCommandHandler } from '../command-router-browsing-data.js'
import { createProxyCommandHandler } from '../command-router-proxy.js'
import { createSessionsCommandHandler } from '../command-router-sessions.js'
import { createTabGroupsCommandHandler } from '../command-router-tab-groups.js'
import { createNetworkCommandHandler } from '../command-router-network.js'
import { createSessionCommandHandler } from '../command-router-session.js'
import { createTabsCommandHandler } from '../command-router-tabs.js'
import { createWorkspaceManager } from '../workspaces.js'
import { applyBatchStepOverrides, isWorkspaceTargetCommand } from '../command-router-args.js'
import {
  readNumberArg,
  readOptionalNumberArg,
  readStringArg,
  readTabInputArg,
  type CommandRunScope,
} from '../command-router-context.js'
import { isRecord } from '../../../src/core/record.js'
import { validateCommandArgs } from '../../../src/core/command-spec/index.js'
import { resolveEffectiveFrameSelector } from '../targeting.js'
import type { ExtensionControlDomain } from '../extension-control.js'
import type {
  CommandDomainDependencies,
  NetworkDomain,
  SessionDomain,
  TracingDomain,
  VideoDomain,
} from '../command-domains.js'
import type { CommandArgs, CommandMessage, FrameSelector, TabInput, TabSummary } from '../types.js'
import { createLazy, type Lazy } from '../lazy.js'
import { createCommandGuards } from './guards.js'
import { createPageCommandTracker } from './page-command-tracker.js'
import { classifyCommandControl, planCommandQueue, resolveBatchQueueKey } from './queue.js'
import { recordAction, recordCommandFailure } from './records.js'
import {
  buildCommandRunScope,
  createCommandResultContext,
  createPreEnqueueDeadlineGuard,
  resolveCommandDeadline,
} from './execution-context.js'
import {
  indexResultElementRefs,
  pinCommandTargetTabId,
  readFrameSelectorArg,
  resolveCommandFrameSelector,
  resolveCommandQueueKey,
  resolveEffectiveTargetTabId,
  resolveWorkspaceTargetTabId,
} from './targets.js'

/**
 * 路由自身需要的领域访问器；继承 CommandDomainDependencies 的 Lazy 领域依赖。
 * 建立路由器与处理器注册表时不调用任何访问器，避免为了注册命令而构造全部域。
 */
interface CommandRouterDependencies extends CommandDomainDependencies {
  extensionControl: Lazy<ExtensionControlDomain>
  session: Lazy<SessionDomain>
  network: Lazy<NetworkDomain>
  tracing: Lazy<TracingDomain>
  video: Lazy<VideoDomain>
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
  request?: {
    id?: string
    deadlineAt?: string
    requestedAt?: string
    receivedAt?: string
    connectionId?: string | null
  }
  context?: CommandExecutionContext
  /** 内部步骤避让外层 batch 已持有的队列槽，避免同键重新入队自死锁 */
  avoidQueueKey?: string
  /** 外层 batch 已持有的队列槽 key，供嵌套 batch 继续向下传递 */
  batchHeldQueueKey?: string
}

/**
 * 命令执行管线入口：只负责编排顺序，各职责委托给 ./command-router/ 下的单职责模块。
 *
 * 顺序约束（并发与时序敏感，不可调换）：
 * 1. 入队前先校验参数、固定目标、跑对话框与 Playwright 独占守卫；失败走入队前留痕。
 * 2. 守卫通过后才入队（或外层 batch 同键避让原地执行）。
 * 3. 队列内执行前再跑一次守卫，并紧邻同步递增页面命令计数，消除 guard 通过后被 run 插队的窗口。
 * 4. 执行期间持 workspace lease、登记 ref 来源；结果依次经过 autoSnapshot 与 meta 附加。
 * 5. 成功/失败路径最后记录 actionLog 与 video callout，失败再补一次非 FIFO 留痕。
 */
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
    history,
    notifications,
    browsingData,
    proxy,
    sessions,
    tabGroups,
    downloads,
    listTabs,
    getTargetTab,
    createTab,
    commandQueueStorage,
    sendDebuggerCommand,
  } = dependencies
  // 命令队列与工作区等持久化点共用 state 上的同一份错误记录器
  const commandQueue = createCommandQueue({
    storage: commandQueueStorage,
    persistence: getPersistenceTracker(state),
  })
  const isPageScriptActive = dependencies.isPageScriptActive ?? (() => false)
  const pageCommandTracker = createPageCommandTracker()
  const commandGuards = createCommandGuards({
    state,
    getTargetTab,
    isPageScriptActive,
    listPageScriptActiveTabIds: dependencies.listPageScriptActiveTabIds,
  })
  const resultContext = createCommandResultContext({ state, pageObserve, getTargetTab })
  const workspaceManager = createWorkspaceManager({ state, getTargetTab, createTab, listTabs })
  const { handleBatchCommand } = createBatchCommandHandler(executeCommand)
  // 各命令组处理器在第一次执行到该组命令时才构造：注册表建立阶段只登记按需访问器，
  // 因而 status 这类只命中 tabs 组的命令不会构造网络/会话/诊断等其它域。
  const handleDiagnosticsCommand = createLazy(
    'handler.diagnostics',
    () =>
      createDiagnosticsCommandHandler({
        state,
        tracing,
        video,
        commandQueue,
        listTabs,
      }).handleDiagnosticsCommand,
  )
  const handleNetworkCommand = createLazy(
    'handler.network',
    () => createNetworkCommandHandler({ state, network: network() }).handleNetworkCommand,
  )
  const handleBookmarksCommand = createLazy(
    'handler.bookmarks',
    () => createBookmarksCommandHandler({ bookmarks: bookmarks() }).handleBookmarksCommand,
  )
  const handleReadingListCommand = createLazy(
    'handler.readingList',
    () => createReadingListCommandHandler({ readingList: readingList() }).handleReadingListCommand,
  )
  const handleHistoryCommand = createLazy(
    'handler.history',
    () => createHistoryCommandHandler({ history: history() }).handleHistoryCommand,
  )
  const handleNotificationCommand = createLazy(
    'handler.notification',
    () =>
      createNotificationCommandHandler({ notifications: notifications() })
        .handleNotificationCommand,
  )
  const handleBrowsingDataCommand = createLazy(
    'handler.browsingData',
    () =>
      createBrowsingDataCommandHandler({ browsingData: browsingData() }).handleBrowsingDataCommand,
  )
  const handleProxyCommand = createLazy(
    'handler.proxy',
    () => createProxyCommandHandler({ proxy: proxy() }).handleProxyCommand,
  )
  const handleSessionsCommand = createLazy(
    'handler.sessions',
    () => createSessionsCommandHandler({ sessions: sessions() }).handleSessionsCommand,
  )
  const handleTabGroupsCommand = createLazy(
    'handler.tabGroups',
    () => createTabGroupsCommandHandler({ tabGroups: tabGroups(), state }).handleTabGroupsCommand,
  )
  const handleDownloadsCommand = createLazy(
    'handler.downloads',
    () => createDownloadsCommandHandler({ downloads: downloads() }).handleDownloadsCommand,
  )
  const handleSessionCommand = createLazy(
    'handler.session',
    () => createSessionCommandHandler({ state, session: session() }).handleSessionCommand,
  )
  const handleTabsCommand = createLazy(
    'handler.tabs',
    () =>
      createTabsCommandHandler({
        state,
        extensionControl,
        listTabs,
        getTargetTab,
        createTab,
        workspaceManager,
        commandQueue,
        cancelTrackedCommand: commandQueue.cancel,
        resolveCommandQueueKey: (tabTarget: TabInput) => resolveCommandQueueKey(state, tabTarget),
      }).handleTabsCommand,
  )
  // 领域依赖整体透传，避免在路由与处理器之间逐个字段重列；handlers 只读取自己声明的字段。
  const commandHandlers = createCommandHandlers({
    ...dependencies,
    handleTabsCommand,
    handleDiagnosticsCommand,
    handleNetworkCommand,
    handleSessionCommand,
    handleBookmarksCommand,
    handleReadingListCommand,
    handleHistoryCommand,
    handleNotificationCommand,
    handleBrowsingDataCommand,
    handleProxyCommand,
    handleSessionsCommand,
    handleTabGroupsCommand,
    handleDownloadsCommand,
    handleBatchCommand,
  })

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
    // 入队前的目标解析/守卫不在 FIFO 里，队列计时器与 cancel 都看不到它；
    // 同一命令级 deadline（并联动父命令取消信号）在这里先约束这一段，到期/取消后不再入队。
    const commandId = request?.id || crypto.randomUUID()
    const preEnqueueDeadline = createPreEnqueueDeadlineGuard({
      commandId,
      command,
      deadlineAt: deadline.deadlineAt,
      deadlineSource: deadline.deadlineSource,
      signal: context?.signal,
    })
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
    // tab 目标按 action 粒度判定；控制面/network har 控制规则与 batch 队列扫描共用同一纯函数。
    const { tabTargetable, controlCommand, networkControl, diagnosticRead } =
      classifyCommandControl(command, action, subaction)

    // fallback note 与旧模式的全局查询口径都要用固定之前的目标。
    const targetTabIdBeforeCommand = state.targeting.targetTabId
    const legacyQueryTargetTabId = resolveEffectiveTargetTabId(state, explicitTabTarget)
    let pinnedTabId: number | null = null
    let batchQueueKey: string | null = null
    let autoAttachedTabId: number | null = null
    let tabId: TabInput = explicitTabTarget
    let queryTargetTabId: number | null = legacyQueryTargetTabId
    // 自动认领只在该命令的首次 resolve 时报告；后续 lease/重试的 resolve 不再重复标记
    const trackAutoAttachment = (resolvedTabId: number): number => {
      if (workspace && workspaceManager.consumeAutoAttachment(workspace, resolvedTabId)) {
        autoAttachedTabId = resolvedTabId
      }
      return resolvedTabId
    }

    // 每次等待 I/O 后复核：到期/被父命令取消后不再启动下一步守卫，也不入队
    const assertPreEnqueueAllowed = (): void => {
      preEnqueueDeadline.throwIfExpired()
      context?.throwIfCancelled()
    }

    try {
      await preEnqueueDeadline.run(async () => {
        assertPreEnqueueAllowed()
        // args 已经过 applyBatchStepOverrides；提前算出 batch 队列 key，入队前失败也能记到正确 key
        if (command === 'batch')
          batchQueueKey = resolveBatchQueueKey(state, args, explicitTabTarget)
        // 扩展侧只保留防御性参数/上限校验；deadline 不在这里按参数重算（relay 是唯一权威）
        validateCommandArgs(command, args)

        if (workspace) {
          // global / target / 排除 action（如 window new）均由 CommandDescriptor 统一派生
          if (isWorkspaceTargetCommand(command, action, tabTargetable)) {
            pinnedTabId = await resolveWorkspaceTargetTabId({
              workspaceManager,
              command,
              workspace,
              args,
              explicitTabTarget,
              url,
              trackAutoAttachment,
              assertBeforeCreate: assertPreEnqueueAllowed,
            })
          }
        } else {
          pinnedTabId =
            controlCommand || networkControl
              ? null
              : await pinCommandTargetTabId(state, getTargetTab, command, action, explicitTabTarget)
        }
        assertPreEnqueueAllowed()
        tabId = typeof pinnedTabId === 'number' ? pinnedTabId : explicitTabTarget
        queryTargetTabId = workspace
          ? (pinnedTabId ?? legacyQueryTargetTabId)
          : legacyQueryTargetTabId

        // 先做可能有 I/O 的对话框检查，再跑独占守卫并紧邻同步计数，消除 guard 通过后被 run 插队而漏计数的窗口
        await commandGuards.assertNoOpenDialog(command, tabId)
        assertPreEnqueueAllowed()
        await commandGuards.assertNoActivePageScript(
          command,
          action,
          args,
          typeof pinnedTabId === 'number' ? pinnedTabId : tabId,
          { tabTargetable, networkControl, workspace },
        )
        // 真正 enqueue 前的最后边界：命中已取消/已到期就不入队
        assertPreEnqueueAllowed()
      })
    } catch (error) {
      // 入队前的失败不会进 FIFO，必须单独留痕，否则 diagnose 查不到这条命令。
      recordCommandFailure({
        commandQueue,
        command,
        workspace,
        request,
        error,
        key: batchQueueKey ?? resolveCommandQueueKey(state, pinnedTabId ?? explicitTabTarget),
      })
      throw error
    }

    const { queueKeyForRun, runsInQueue } = planCommandQueue({
      command,
      requestId: request?.id,
      skipQueue: options.skipQueue,
      controlCommand,
      networkControl,
      diagnosticRead,
      batchQueueKey,
      tabId,
      resolveCommandQueueKey: (tabTarget: TabInput) => resolveCommandQueueKey(state, tabTarget),
      avoidQueueKey: options.avoidQueueKey,
    })

    // 入队时的 raw frame 只作为缺省值；真正的来源解析推迟到 runWithMeta（队列内、执行前）。
    const scope: CommandRunScope = buildCommandRunScope({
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
      pageSize,
      limit,
      cursor,
      batchHeldQueueKey:
        command === 'batch'
          ? runsInQueue
            ? queueKeyForRun
            : (options.batchHeldQueueKey ?? batchQueueKey ?? 'default')
          : undefined,
    })
    // 供 actionLog 使用：记录本次实际执行解析出的 frame，中途抛错则保持 raw 值
    let executedFrameSelector: FrameSelector = frameSelector

    async function runWithMeta() {
      context?.throwIfCancelled()
      if (workspace && pinnedTabId !== null) {
        await workspaceManager.resolveCommandTab(workspace, command, args, pinnedTabId)
      }
      // 排队等待期间可能刚启动了同 tab 的 run：先做完含 I/O 的对话框检查，再跑独占守卫
      await commandGuards.assertNoOpenDialog(command, tabId)
      const guardCandidateTabIds = await commandGuards.assertNoActivePageScript(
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
        releaseExecution = pageCommandTracker.beginPageCommandExecutions(guardCandidateTabIds)
        // 同 tab 的 snapshot/find 可能就在本命令排队等待期间更新了 ref 来源，必须此时再解析一次。
        routedFrameSelector = resolveCommandFrameSelector(state, pinnedTabId, args, frameSelector)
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
        indexResultElementRefs(state, pinnedTabId, executionFrame, result)
      }

      result = await resultContext.withAutoSnapshot({
        command,
        tabId,
        pinnedTabId,
        result,
        executionFrame,
      })
      return await resultContext.attachCommandMetaResult({
        command,
        args,
        tabId,
        workspace,
        routedFrameSelector,
        pinnedTabId,
        targetTabIdBeforeCommand,
        autoAttachedTabId,
        result,
      })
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
              // 入口已生成兜底 commandId：队列项 id 必须与入队前 deadline 错误 details.commandId 一致
              id: commandId,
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
      recordAction({
        state,
        video,
        command,
        request,
        tabId: queryTargetTabId,
        frame: executedFrameSelector || null,
        selector,
        startedAt: actionStartedAt,
        ok: true,
        error: null,
      })
      return result
    } catch (error) {
      recordAction({
        state,
        video,
        command,
        request,
        tabId: queryTargetTabId,
        frame: executedFrameSelector || null,
        selector,
        startedAt: actionStartedAt,
        ok: false,
        error,
      })
      // 控制面（skipQueue）失败不会进 FIFO；已入队的失败队列已经记过，这里不重复。
      recordCommandFailure({
        commandQueue,
        command,
        workspace,
        request,
        error,
        key: batchQueueKey ?? resolveCommandQueueKey(state, tabId),
      })
      throw error
    }
  }

  async function handleCommand(message: CommandMessage & { requestedAt?: unknown }) {
    // receivedAt 在这里生成：它与 requestedAt/deadlineAt/enqueuedAt/startedAt 一起
    // 把 relay→扩展接收→入队→执行→完成拆成可分别度量的区段。
    const requestedAt = typeof message.requestedAt === 'string' ? message.requestedAt : undefined
    const connectionId =
      typeof message.connectionId === 'string' && message.connectionId
        ? message.connectionId
        : undefined
    return await executeCommand(String(message.command || ''), message.args || {}, {
      request: {
        ...(typeof message.id === 'string' ? { id: message.id } : {}),
        ...(typeof message.deadlineAt === 'string' ? { deadlineAt: message.deadlineAt } : {}),
        ...(requestedAt ? { requestedAt } : {}),
        ...(connectionId ? { connectionId } : {}),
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

  return {
    handleCommand,
    cancelCommand,
    cancelCommandAfterReady,
    waitForTabCommandsIdle: pageCommandTracker.waitForTabCommandsIdle,
  }
}
