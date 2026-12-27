import { unsupportedCommandError } from './errors.js'
import { createToolError } from '../../src/core/tool-error.js'
import { DEFAULT_WAIT_STATE } from '../../src/core/wait.js'
import { CLICK_DEFAULT_TIMEOUT_MS } from '../../src/core/timeouts.js'
import type { CommandExecutionContext } from './command-queue.js'
import type { CommandRunScope } from './command-router-context.js'
import {
  readBooleanArg,
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
  readStringArrayArg,
} from './command-router-context.js'
import type { CommandDomainDependencies } from './command-domains.js'
import type { Lazy } from './lazy.js'
import { createLazy } from './lazy.js'
import type { CommandArgs, FrameSelector } from './types.js'
import { readFillFormFields } from './handlers/args.js'
import { createFindCommandHandler } from './handlers/find.js'
import { createWaitHandler } from './handlers/wait.js'
import { createTabLifecycleHandlers } from './handlers/tabs.js'
import { createNavigationCommandHandlers } from './handlers/navigation.js'
import { createMediaCommandHandler } from './handlers/media.js'
import { createScriptCommandHandler } from './handlers/script.js'
import { createWebMcpCommandHandler } from './handlers/webmcp.js'
import { createKeyboardCommandHandler } from './handlers/keyboard.js'
import { createEvalCommandHandler } from './handlers/eval.js'
import { createObserveCommandHandlers } from './handlers/observe.js'

interface CommandHandlerInput {
  scope: CommandRunScope
  executionFrame: FrameSelector
  context?: CommandExecutionContext | undefined
  request?: { id?: string; deadlineAt?: string } | undefined
}

type CommandHandler = (input: CommandHandlerInput) => Promise<unknown>
type ScopeHandler = (scope: CommandRunScope) => Promise<unknown>

interface CommandHandlerDependencies extends CommandDomainDependencies {
  handleTabsCommand: Lazy<ScopeHandler>
  handleDiagnosticsCommand: Lazy<ScopeHandler>
  handleNetworkCommand: Lazy<ScopeHandler>
  handleSessionCommand: Lazy<ScopeHandler>
  handleBookmarksCommand: Lazy<ScopeHandler>
  handleReadingListCommand: Lazy<ScopeHandler>
  handleHistoryCommand: Lazy<ScopeHandler>
  handleNotificationCommand: Lazy<ScopeHandler>
  handleBrowsingDataCommand: Lazy<ScopeHandler>
  handleProxyCommand: Lazy<ScopeHandler>
  handleSessionsCommand: Lazy<ScopeHandler>
  handleTabGroupsCommand: Lazy<ScopeHandler>
  handleDownloadsCommand: Lazy<ScopeHandler>
  handleBatchCommand: (
    args: CommandArgs,
    context?: CommandExecutionContext,
    heldQueueKey?: string,
  ) => Promise<unknown>
}

/**
 * 业务命令注册表；目标固定、队列、meta 和日志由调用方的统一管线负责。
 *
 * 注册阶段只登记「命令 → 何时取哪组处理器」，处理器与其领域依赖都在第一次执行到
 * 对应命令时才构造；这样建立注册表（以及只跑 status/tab.list 等控制面命令）不会
 * 触发无关域的初始化。
 */
export function createCommandHandlers(dependencies: CommandHandlerDependencies) {
  const handlers = new Map<string, CommandHandler>()
  const register = (commands: readonly string[], handler: CommandHandler) => {
    for (const command of commands) handlers.set(command, handler)
  }

  const {
    state,
    pageInput,
    pageObserve,
    webmcp,
    fileTransfer,
    mediaDomain,
    initScripts,
    getTargetTab,
    sendDebuggerCommand,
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
  } = dependencies

  // 内嵌业务逻辑已按领域拆到 ./handlers/；这里只做依赖注入与命令注册。
  // 每个处理器组都是显式惰性单例：首次执行到该组命令时才解析所需领域并构造处理器。
  const findHandler = createLazy('handler.find', () =>
    createFindCommandHandler({ pageInput, pageObserve }),
  )
  const waitHandler = createLazy('handler.wait', () =>
    createWaitHandler({ pageObserve: pageObserve() }),
  )
  const tabLifecycle = createLazy('handler.tab-lifecycle', () =>
    createTabLifecycleHandlers({ state, getTargetTab }),
  )
  const navigationHandlers = createLazy('handler.navigation', () =>
    createNavigationCommandHandlers({
      pageInput: pageInput(),
      pageObserve: pageObserve(),
      wait: waitHandler(),
    }),
  )
  const mediaHandler = createLazy('handler.media', () =>
    createMediaCommandHandler({ state, mediaDomain: mediaDomain(), wait: waitHandler() }),
  )
  const scriptHandler = createLazy('handler.script', () =>
    createScriptCommandHandler({ initScripts: initScripts(), getTargetTab }),
  )
  const webmcpHandler = createLazy('handler.webmcp', () =>
    createWebMcpCommandHandler({ webmcp: webmcp() }),
  )
  const keyboardHandler = createLazy('handler.keyboard', () =>
    createKeyboardCommandHandler({ pageInput: pageInput() }),
  )
  const evalHandler = createLazy('handler.eval', () =>
    createEvalCommandHandler({ pageInput: pageInput() }),
  )
  const observeHandlers = createLazy('handler.observe', () =>
    createObserveCommandHandlers({ pageObserve: pageObserve() }),
  )

  register(['extension', 'status'], async ({ scope }) => await handleTabsCommand()(scope))
  register(['actions', 'tracing', 'video', 'diagnose'], async ({ scope }) => {
    return await handleDiagnosticsCommand()(scope)
  })
  register(
    [
      'workspace',
      'tab.list',
      'tab.attach',
      'tab.detach',
      'tab.mark',
      'tab.unmark',
      'tab.select',
      'tab.new',
      'tab.close',
      'tab.pin',
      'tab.unpin',
      'tab.mute',
      'tab.unmute',
      'tab.duplicate',
      'target',
      'command',
    ],
    async ({ scope }) => await handleTabsCommand()(scope),
  )

  register(['webmcp'], async ({ scope, context }) => {
    return await webmcpHandler()(scope, context)
  })

  register(['goto', 'open'], async ({ scope, context }) => {
    const { handleNavigate } = navigationHandlers()
    return await handleNavigate(scope, context)
  })

  register(['eval'], async ({ scope, context }) => {
    return await evalHandler()(scope, context)
  })
  register(['locator'], async ({ scope }) => {
    return await pageInput().generateLocator(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
    )
  })
  register(['highlight'], async ({ scope }) => {
    const { args } = scope
    return await pageInput().highlightElement(
      scope.tabId,
      readOptionalStringArg(args, 'selector'),
      readOptionalStringArg(args, 'style'),
      readBooleanArg(args, 'hide'),
      scope.frameSelector,
    )
  })
  register(['cdp'], async ({ scope, context }) => {
    const tab = await getTargetTab(scope.tabId)
    const method = readStringArg(scope.args, 'method')
    const result = await sendDebuggerCommand(
      tab.id,
      method,
      (scope.args.params || {}) as Record<string, unknown>,
      context,
    )
    return { method, result }
  })

  register(['snapshot'], async ({ scope }) => {
    const { handleSnapshot } = observeHandlers()
    return await handleSnapshot(scope)
  })
  register(['feed'], async ({ scope, context }) => {
    const { handleFeed } = observeHandlers()
    return await handleFeed(scope, context)
  })
  register(['search'], async ({ scope }) => {
    const { handleSearch } = observeHandlers()
    return await handleSearch(scope)
  })
  register(['read_page'], async ({ scope, context }) => {
    const { handleReadPage } = observeHandlers()
    return await handleReadPage(scope, context)
  })
  register(['screenshot'], async ({ scope, context }) => {
    const { handleScreenshot } = observeHandlers()
    return await handleScreenshot(scope, context)
  })

  register(['click'], async ({ scope, context }) => {
    return await pageInput().clickSelector(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
      readNumberArg(scope.args, 'timeoutMs', CLICK_DEFAULT_TIMEOUT_MS),
      context,
      // 调用方打算接管新标签时才愿意为"onCreated 晚到"多等一小段
      readBooleanArg(scope.args, 'followNewTab', false),
      // 显式要求送达验证时才准备 ready/装探针；默认路径完全不变
      readBooleanArg(scope.args, 'verifyDelivery', false),
    )
  })
  register(['dblclick'], async ({ scope, context }) => {
    return await pageInput().doubleClickSelector(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
      context,
    )
  })
  register(['fill'], async ({ scope, context }) => {
    return await pageInput().fillSelector(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArg(scope.args, 'value'),
      scope.frameSelector,
      context,
      typeof scope.args.expectedValue === 'string' ? scope.args.expectedValue : undefined,
    )
  })
  register(['fillform'], async ({ scope, context }) => {
    return await pageInput().fillFields(
      scope.tabId,
      readFillFormFields(scope.args),
      scope.frameSelector,
      context,
    )
  })
  register(['find'], async ({ scope, context }) => {
    return await findHandler()(scope.tabId, scope.args, scope.frameSelector, context)
  })
  register(['type'], async ({ scope, context }) => {
    return await pageInput().typeIntoSelector(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArg(scope.args, 'value'),
      scope.frameSelector,
      readBooleanArg(scope.args, 'submit'),
      context,
      typeof scope.args.expectedValue === 'string' ? scope.args.expectedValue : undefined,
    )
  })
  register(['hover'], async ({ scope, context }) => {
    return await pageInput().hoverElement(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
      context,
    )
  })
  register(['press'], async ({ scope, context }) => {
    return await pageInput().pressKey(scope.tabId, readStringArg(scope.args, 'key'), context)
  })
  register(['keyboard'], async ({ scope, context }) => {
    return await keyboardHandler()(scope, context)
  })

  register(['focus'], async ({ scope, context }) => {
    return await pageInput().focusElement(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
      context,
    )
  })
  register(['select'], async ({ scope }) => {
    return await pageInput().selectOption(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArg(scope.args, 'value'),
      scope.frameSelector,
    )
  })
  register(['check', 'uncheck'], async ({ scope }) => {
    return await pageInput().checkElement(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.command === 'check',
      scope.frameSelector,
    )
  })
  register(['scroll'], async ({ scope, context }) => {
    const selector = readOptionalStringArg(scope.args, 'selector') || null
    return await pageInput().scrollElement(
      scope.tabId,
      selector,
      readNumberArg(scope.args, 'deltaX'),
      readNumberArg(scope.args, 'deltaY', 100),
      scope.frameSelector,
      context,
    )
  })
  register(['scrollintoview'], async ({ scope, context }) => {
    return await pageInput().scrollIntoViewSelector(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      scope.frameSelector,
      context,
    )
  })
  register(['drag'], async ({ scope, context }) => {
    return await pageInput().dragElement(
      scope.tabId,
      readStringArg(scope.args, 'start'),
      readStringArg(scope.args, 'end'),
      scope.frameSelector,
      context,
    )
  })
  register(['drop'], async ({ scope, context }) => {
    return await pageInput().dropData(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      (scope.args.data || {}) as Record<string, string>,
      (scope.args.files || []) as Array<{ name: string; mimeType: string; dataBase64: string }>,
      scope.frameSelector,
      context,
    )
  })
  register(['mousemove'], async ({ scope, context }) => {
    return await pageInput().mouseMove(
      scope.tabId,
      readNumberArg(scope.args, 'x'),
      readNumberArg(scope.args, 'y'),
      context,
    )
  })
  register(['mousedown', 'mouseup'], async ({ scope, context }) => {
    return await pageInput().mouseButton(
      scope.tabId,
      scope.command === 'mousedown',
      readStringArg(scope.args, 'button', 'left'),
      context,
    )
  })
  register(['mousewheel'], async ({ scope, context }) => {
    return await pageInput().mouseWheel(
      scope.tabId,
      readNumberArg(scope.args, 'deltaX'),
      readNumberArg(scope.args, 'deltaY'),
      context,
    )
  })
  register(['upload'], async ({ scope, context }) => {
    return await pageInput().uploadFiles(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArrayArg(scope.args, 'files'),
      scope.frameSelector,
      context,
    )
  })

  register(
    ['back'],
    async ({ scope, context }) => await pageInput().navigateBack(scope.tabId, context),
  )
  register(
    ['forward'],
    async ({ scope, context }) => await pageInput().navigateForward(scope.tabId, context),
  )
  register(['reload'], async ({ scope, context }) => {
    const { handleReload } = navigationHandlers()
    return await handleReload(scope, context)
  })
  register(['close'], async ({ scope }) => {
    const { closeTabs } = tabLifecycle()
    return await closeTabs(scope.tabId, readBooleanArg(scope.args, 'all'), scope.workspace)
  })
  register(['window'], async ({ scope }) => {
    if (scope.action === 'new') {
      const { createWindow } = tabLifecycle()
      return await createWindow()
    }
    if (scope.action === 'list') {
      const { listWindows } = tabLifecycle()
      return await listWindows()
    }
    if (scope.action === 'focus') {
      const { focusWindow } = tabLifecycle()
      return await focusWindow(readNumberArg(scope.args, 'windowId'))
    }
    if (scope.action === 'close') {
      const { closeWindow } = tabLifecycle()
      return await closeWindow(readNumberArg(scope.args, 'windowId'))
    }
    throw createToolError('INVALID_COMMAND_ARGS', `unsupported window action: ${scope.action}`)
  })
  register(['frame'], async ({ scope }) => {
    return await pageInput().switchToFrame(scope.tabId, readStringArg(scope.args, 'selector'))
  })
  register(['is'], async ({ scope }) => {
    return await pageInput().checkIsState(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArg(scope.args, 'state', DEFAULT_WAIT_STATE),
      scope.frameSelector,
    )
  })
  register(['get'], async ({ scope }) => {
    return await pageInput().getAttribute(
      scope.tabId,
      readStringArg(scope.args, 'selector'),
      readStringArg(scope.args, 'attr', 'text'),
      scope.frameSelector,
    )
  })

  register(
    ['dialog', 'cookies', 'storage', 'set', 'pdf', 'clipboard', 'state'],
    async ({ scope }) => {
      return await handleSessionCommand()(scope)
    },
  )
  register(['downloads'], async ({ scope }) => await handleDownloadsCommand()(scope))
  register(['download'], async ({ scope, context, request }) => {
    const retries = readOptionalNumberArg(scope.args, 'retries')
    const retryDelayMs = readOptionalNumberArg(scope.args, 'retryDelayMs')
    return await fileTransfer().download({
      url: scope.url,
      ...(retries !== undefined ? { retries } : {}),
      ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
      ...(typeof request?.id === 'string' ? { requestId: request.id } : {}),
      ...(typeof request?.deadlineAt === 'string' ? { deadlineAt: request.deadlineAt } : {}),
      ...(context !== undefined ? { context } : {}),
    })
  })
  register(['media'], async ({ scope, executionFrame, context }) => {
    return await mediaHandler()(scope, executionFrame, context)
  })
  register(['wait'], async ({ scope, context }) => {
    return await waitHandler()(scope.tabId, scope.args, scope.frameSelector, context)
  })
  register(['console', 'errors'], async ({ scope }) => await handleDiagnosticsCommand()(scope))
  register(
    ['batch'],
    async ({ scope, context }) =>
      await handleBatchCommand(scope.args, context, scope.batchHeldQueueKey),
  )
  register(['script'], async ({ scope }) => {
    return await scriptHandler()(scope)
  })
  register(['network'], async ({ scope }) => await handleNetworkCommand()(scope))
  register(['bookmark'], async ({ scope }) => await handleBookmarksCommand()(scope))
  register(['reading-list'], async ({ scope }) => await handleReadingListCommand()(scope))
  register(['history'], async ({ scope }) => await handleHistoryCommand()(scope))
  register(['notification'], async ({ scope }) => await handleNotificationCommand()(scope))
  register(['proxy'], async ({ scope }) => await handleProxyCommand()(scope))
  register(
    ['browsing-data.remove', 'browsing-data.settings'],
    async ({ scope }) => await handleBrowsingDataCommand()(scope),
  )
  register(
    ['tab.closed.list', 'tab.closed.restore'],
    async ({ scope }) => await handleSessionsCommand()(scope),
  )
  register(
    [
      'tab-group.list',
      'tab-group.create',
      'tab-group.update',
      'tab-group.add',
      'tab-group.ungroup',
    ],
    async ({ scope }) => await handleTabGroupsCommand()(scope),
  )

  async function handle(input: CommandHandlerInput): Promise<unknown> {
    const handler = handlers.get(input.scope.command)
    if (!handler) throw unsupportedCommandError(input.scope.command)
    return await handler(input)
  }

  return { handle, commands: [...handlers.keys()] }
}
