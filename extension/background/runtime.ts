import { CONNECTION_DIAGNOSTICS_STORAGE_KEY } from '../shared.js'
import type { DiagnosticsState } from '../shared.js'
import {
  debuggerAttach,
  debuggerDetach,
  debuggerSendCommand,
  storageLocalGet,
  storageLocalSet,
  storageSessionGet,
  storageSessionSet,
  tabsCreate,
  tabsGet,
  tabsQuery,
  tabsReload,
  tabsRemove,
  tabsUpdate,
} from './chrome.js'
import {
  ACTION_INVOCATION_STORAGE_KEY,
  createActionInvocationStore,
  registerActionInvocationListener,
  registerActionInvocationNavigationListener,
} from './action-invocation.js'
import { createManagedTabFactory } from './managed-tab.js'
import { createCommandRouter } from './command-router.js'
import { createConnectionRuntime } from './connection.js'
import { createDebuggerCommandSender } from './debugger-command.js'
import { enableDebuggerDomains } from './debugger-domains.js'
import { NETWORK_ENABLE_PARAMS } from './network-enable-params.js'
import { createExtensionControl } from './extension-control.js'
import { readExtensionBuildInfo } from './build-info.js'
import { createBookmarksDomain } from './bookmarks.js'
import { createReadingListDomain } from './reading-list.js'
import { createHistoryDomain } from './history.js'
import { createNotificationsDomain } from './notifications.js'
import { createBrowsingDataDomain } from './browsing-data.js'
import { createProxyDomain } from './proxy.js'
import { createSessionsDomain } from './sessions.js'
import { createTabGroupsDomain } from './tab-groups.js'
import { createDownloadsDomain } from './downloads.js'
import { createFileTransferDomain } from './file-transfer.js'
import { createFrameContext } from './frame-context.js'
import { createMediaDomain } from './media.js'
import { createNetworkDomain } from './network.js'
import { createInitScriptDomain } from './init-scripts.js'
import { createPageEvaluation } from './page-evaluation.js'
import { createPageInputDomain } from './page-input.js'
import { recordCreatedTab } from './page-input-pointer.js'
import { createPageObserveDomain } from './page-observe.js'
import { createPlaywrightCdpBridge } from './playwright-cdp.js'
import type { CDPResult } from '../../src/core/playwright-cdp-types.js'
import { createSessionDomain } from './session.js'
import { createTracingDomain } from './tracing.js'
import { createVideoDomain } from './video.js'
import { isVideoTransferMessage } from './video-transfer.js'
import { createWebMcpDomain } from './webmcp.js'
import { createTabSessionRegistry } from './tab-session.js'
import {
  assertFreshElementRef,
  createStaleTabHandleError,
  getPageEpoch,
  rememberTargetTab,
  resolveTabInput,
  toTabSummary,
} from './targeting.js'
import type {
  CommandMessage,
  EvaluateInTabContextOptions,
  ExtensionState,
  GetFrameExecutionContext,
  ResolveFrameTarget,
  ResolvedSelectorTarget,
  TabInput,
  TabWithId,
} from './types.js'
import { createLazy, type Lazy } from './lazy.js'
import { resolveAgentSelector } from '../../src/core/agent-selectors.js'
import { pickFallbackTab } from '../../src/core/tab-selection.js'

/**
 * 组合根：把扩展各域的构造拆成按需访问器，并负责把连接、命令路由与域的依赖接起来。
 *
 * 之前 background-main 在模块顶层立即构造所有域。命令路由/注册表本身不执行任何域方法，
 * 因此这里只注入 Lazy 访问器，第一次真正用到某个域时才构造：
 * - 只执行 status 这类控制面命令时，不需要构造页面输入/观察、网络、会话、媒体、脚本等域；
 * - 启动时的显式副作用（视频 offscreen 握手恢复、下载/连接监听注册、连接初始化）仍由
 *   activateStartup 按原顺序触发，因而仍会构造它实际用到的域（video/downloads/connection）。
 *
 * 域之间仍有相互回调（例如 tabSessions 在 attach 后刷新 network/initScripts），
 * 一律通过访问器延迟解析，不在构造阶段调用，避免隐式初始化顺序依赖。
 */
export function createBackgroundRuntime({ state }: { state: ExtensionState }) {
  // 「用户在哪个标签页点击过扩展图标」的会话级记录（chrome.storage.session，不落盘）：
  // 注册 action.onClicked 时写入，video status 与 VIDEO_TAB_NOT_INVOKED 诊断时读取。
  const actionInvocation = createActionInvocationStore({
    get: async () =>
      (await storageSessionGet<Record<string, unknown>>(ACTION_INVOCATION_STORAGE_KEY))[
        ACTION_INVOCATION_STORAGE_KEY
      ],
    set: async (record) => {
      await storageSessionSet({ [ACTION_INVOCATION_STORAGE_KEY]: record })
    },
  })

  async function loadTargetTab(tabId: TabInput): Promise<TabWithId | null> {
    const resolvedTabId = resolveTabInput(state, tabId)

    if (typeof resolvedTabId === 'number') {
      try {
        return await tabsGet(resolvedTabId)
      } catch {
        // 数字 tabId / 已失效 handle 指向的 tab 已关闭：统一抛机器可读的错误码，
        // 让 agent 能区分「句柄过期」与其它失败，并按 suggestedAction 重新拉取 tab 列表
        throw createStaleTabHandleError(tabId)
      }
    }

    if (tabId !== undefined && tabId !== null && String(tabId).trim()) {
      throw createStaleTabHandleError(tabId)
    }

    if (typeof state.targeting.targetTabId === 'number') {
      try {
        return await tabsGet(state.targeting.targetTabId)
      } catch {
        rememberTargetTab(state, null)
      }
    }

    const tabs = await tabsQuery({
      currentWindow: true,
    })
    // 兜底目标要排除浏览器自身页面：否则没指定 tab 时会打到扩展管理页/devtools 上
    const fallbackTab = pickFallbackTab(
      tabs
        .filter(
          (candidate): candidate is chrome.tabs.Tab & { id: number } =>
            typeof candidate.id === 'number',
        )
        .map(({ url, ...candidate }) => ({
          ...candidate,
          active: Boolean(candidate.active),
          ...(typeof url === 'string' ? { url } : {}),
        })),
    )
    if (!fallbackTab || typeof fallbackTab.id !== 'number') {
      return null
    }

    return await tabsGet(fallbackTab.id)
  }

  async function sendRawDebuggerCommand<TResult = unknown>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<TResult> {
    return await debuggerSendCommand<TResult>({ tabId }, method, params)
  }

  async function listTabs() {
    const tabs = await tabsQuery({})
    return tabs.map((tab) => toTabSummary(state, tab))
  }

  async function getTargetTab(tabId: TabInput): Promise<TabWithId> {
    const tab = await loadTargetTab(tabId)
    if (!tab) {
      throw new Error('no target tab available')
    }

    rememberTargetTab(state, tab.id)
    return tab
  }

  async function resolveElementSelectorForTab(
    tabId: TabInput,
    selector: string,
  ): Promise<ResolvedSelectorTarget> {
    const tab = await getTargetTab(tabId)
    assertFreshElementRef(state, tab.id, selector)
    return {
      tab,
      pageEpoch: getPageEpoch(state, tab.id),
      resolvedSelector: resolveAgentSelector(selector),
    }
  }

  const tabSessions = createLazy('tabSessions', () =>
    createTabSessionRegistry({
      state,
      attach: debuggerAttach,
      detach: debuggerDetach,
      isTargetAttached: async (tabId) =>
        (await chrome.debugger.getTargets()).some(
          (target) => target.tabId === tabId && target.attached === true,
        ),
      clearFrameContext: (tabId) => {
        // 未构造 frameContext 说明它的 world 缓存为空，无需为了清空而构造
        if (frameContext.isInitialized()) frameContext().clearTab(tabId)
      },
      onAttached: async (tabId) => {
        // 核心 CDP 域或 init script 重放失败必须抛错：ensureAttached 会回滚 attachedTabs 并释放调试器，
        // 不能留下看似就绪、实际无法工作的半初始化会话。
        await enableDebuggerDomains(tabId, (method, params) =>
          sendRawDebuggerCommand(tabId, method, params ?? {}),
        )
        // attach 已成功，route 刷新失败不反向判 attach 失败；显式 route 命令会自己感知并回滚
        await network()
          .refreshInterceptors(tabId)
          .catch((error: unknown) => {
            console.warn('failed to refresh network interceptors on attach', tabId, error)
          })
        await initScripts().replayForTab(tabId)
      },
    }),
  )

  const { sendDebuggerCommand } = createDebuggerCommandSender({
    ensureDebuggerAttached: async (tabId) => await tabSessions().ensureAttached(tabId),
    sendRawDebuggerCommand,
    recoverDebugger: async (tabId) => await tabSessions().detachDebugger(tabId),
  })

  const createManagedTab = createManagedTabFactory({
    createTab: tabsCreate,
    updateTab: tabsUpdate,
    removeTab: tabsRemove,
    attach: async (tabId) => {
      await tabSessions().ensureAttached(tabId)
    },
    enableNetwork: async (tabId) => {
      await sendRawDebuggerCommand(tabId, 'Network.enable', NETWORK_ENABLE_PARAMS)
    },
  })

  const downloads = createLazy('downloads', () => createDownloadsDomain(state))
  const bookmarks = createLazy('bookmarks', () => createBookmarksDomain())
  const readingList = createLazy('readingList', () => createReadingListDomain())
  const history = createLazy('history', () => createHistoryDomain())
  const notificationsDomain = createLazy('notificationsDomain', () => createNotificationsDomain())
  const browsingData = createLazy('browsingData', () => createBrowsingDataDomain())
  const proxyDomain = createLazy('proxyDomain', () => createProxyDomain())
  const browserSessions = createLazy('browserSessions', () => createSessionsDomain())
  const tabGroupDomain = createLazy('tabGroupDomain', () => createTabGroupsDomain())

  const network: Lazy<ReturnType<typeof createNetworkDomain>> = createLazy('network', () =>
    createNetworkDomain({
      state,
      getTargetTab,
      sendRawDebuggerCommand,
      sendDebuggerCommand,
      // 未构造桥接说明没有进行中的 Playwright run，不可能由它独占 Fetch 域
      isFetchControlledElsewhere: (tabId) =>
        playwrightCdp.isInitialized() && playwrightCdp().ownsFetch(tabId),
    }),
  )

  const initScripts = createLazy('initScripts', () =>
    createInitScriptDomain({
      state,
      sendRawDebuggerCommand,
      // 用 storage.local 而非 storage.session：实测 chrome.runtime.reload() 会清掉 session 区，
      // 而重载扩展正是"升级后脚本还在不在"的主要场景。global 脚本跨浏览器会话保留；
      // tab 作用域脚本依赖 tabId，只在扩展 reload / SW 重启后保留，浏览器启动时由 onStartup 清除。
      storage: { get: storageLocalGet, set: storageLocalSet },
    }),
  )

  const frameContext = createLazy('frameContext', () =>
    createFrameContext({ state, getTargetTab, sendDebuggerCommand }),
  )
  const resolveFrameTarget: ResolveFrameTarget = async (tabId, selector) =>
    await frameContext().resolveFrameTarget(tabId, selector)
  const getFrameExecutionContext: GetFrameExecutionContext = async (tabId, frameSelector) =>
    await frameContext().getFrameExecutionContext(tabId, frameSelector)

  const pageEvaluation = createLazy('pageEvaluation', () =>
    createPageEvaluation({
      getFrameExecutionContext,
      sendDebuggerCommand,
      clearWorldContext: (key) => {
        if (frameContext.isInitialized()) frameContext().clearWorldContext(key)
      },
    }),
  )

  async function evaluateInTabContext<TValue = unknown>(
    tabId: TabInput,
    expression: string,
    options: EvaluateInTabContextOptions = {},
  ): Promise<{
    tab: TabWithId
    response: { result: unknown }
    value: TValue | null
  }> {
    return await pageEvaluation().evaluateInTabContext<TValue>(tabId, expression, options)
  }

  const pageInput = createLazy('pageInput', () =>
    createPageInputDomain({
      state,
      getTargetTab,
      resolveElementSelectorForTab,
      resolveFrameTarget,
      getFrameExecutionContext,
      evaluateInTabContext,
      sendDebuggerCommand,
      updateTab: async (tabId, url) => await tabsUpdate(tabId, { url }),
      reloadTab: tabsReload,
    }),
  )

  const pageObserve = createLazy('pageObserve', () =>
    createPageObserveDomain({
      state,
      getTargetTab,
      resolveElementSelectorForTab,
      resolveFrameTarget,
      evaluateInTabContext,
      sendDebuggerCommand,
    }),
  )

  const session = createLazy('session', () =>
    createSessionDomain({
      state,
      getTargetTab,
      evaluateInTabContext,
      sendDebuggerCommand,
      storageLocalGet,
      storageLocalSet,
    }),
  )

  const tracing = createLazy('tracing', () =>
    createTracingDomain({
      getTargetTab,
      sendDebuggerCommand,
    }),
  )

  const video = createLazy('video', () =>
    createVideoDomain({
      getTargetTab,
      evaluateInTabContext,
      // 握手恢复只读查询 tab 是否仍存在，不能顺带改写 targeting.targetTabId。
      tabExists: async (tabId) => {
        try {
          await tabsGet(tabId)
          return true
        } catch {
          return false
        }
      },
      browser: {
        // tabCapture 的 activeTab 前置条件实测（Chrome for Testing 153，独立探针扩展）：
        //   目标 tab 已获 activeTab 授予、但当前不是活动标签页时：
        //     { consumerTabId }              → ERR（not invoked）
        //     { targetTabId, consumerTabId } → OK
        //     { targetTabId }                → OK
        //   host_permissions（含 http://*/* + https://*/*）不能替代 activeTab 授予，
        //   三种参数形态在未获授予时一律报 not invoked。
        //
        // 这里只传 targetTabId（「采集哪个 tab」），不传 consumerTabId：取流的真正使用方是
        // offscreen 文档（MediaRecorder 在那边跑），不是某个标签页的渲染进程；consumerTabId
        // 单独使用在目标 tab 非活动时直接报 not invoked，即使与 targetTabId 一起传，也会把流
        // 限制在目标 tab 的渲染进程内，offscreen 里 getUserMedia 报 "Error starting tab capture"
        // （CfT 153 实测；回归锁见 test/background-runtime.test.ts 对 options 的断言）。
        // 不要改用「免手势」的替代：chrome.tabs.captureVisibleTab 要求字面量 <all_urls>
        // （http://*/* 不满足）且只截窗口可见区域，对后台 tab 无意义；chrome.debugger +
        // Page.startScreencast 能录但只能录活动标签页（实测活动页 4s 39 帧、后台页 4s 1 帧）
        // 且无音频，是降级替代而非等价替代。
        getMediaStreamId: async (tabId) =>
          await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }),
        // 只读诊断线索：用来给出「最近一次在哪个标签页调用过扩展」，不参与授权判定。
        readActionInvocation: async () => await actionInvocation.read(),
        ensureOffscreen: async () => {
          if (await chrome.offscreen.hasDocument()) return
          await chrome.offscreen.createDocument({
            url: 'offscreen-recorder.html',
            reasons: ['USER_MEDIA'],
            justification: 'Record the target tab as WebM video',
          })
        },
        sendMessage: async (message) => await chrome.runtime.sendMessage(message),
        hasOffscreen: async () => await chrome.offscreen.hasDocument(),
        addTransferMessageHandler: (handler) => {
          chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
            if (!isVideoTransferMessage(message)) return false
            Promise.resolve(handler(message as Record<string, unknown>)).then(
              (response) => sendResponse(response),
              (error: unknown) =>
                sendResponse({
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                }),
            )
            return true
          })
        },
      },
    }),
  )

  const webmcp = createLazy('webmcp', () =>
    createWebMcpDomain({
      getTargetTab,
      resolveFrameTarget,
      sendDebuggerCommand,
    }),
  )

  const fileTransfer = createLazy('fileTransfer', () => createFileTransferDomain({ state }))
  const media = createLazy('media', () => createMediaDomain({ state, evaluateInTabContext }))

  const playwrightCdp: Lazy<ReturnType<typeof createPlaywrightCdpBridge>> = createLazy(
    'playwrightCdp',
    () =>
      createPlaywrightCdpBridge({
        getSocket: () => state.connection.socket,
        ensureDebuggerAttached: async (tabId) => await tabSessions().ensureAttached(tabId),
        sendDebuggerSessionCommand: async (target, method, params) =>
          await debuggerSendCommand<CDPResult>(target, method, params),
        refreshInterceptors: async (tabId) => await network().refreshInterceptors(tabId),
        waitForTabCommandsIdle: async (tabId, timeoutMs) =>
          await commandRouter().waitForTabCommandsIdle(tabId, timeoutMs),
      }),
  )

  const extensionControl: Lazy<ReturnType<typeof createExtensionControl>> = createLazy(
    'extensionControl',
    () =>
      createExtensionControl({
        info: async () => {
          // 诊断信息落在 storage 里（连接状态、心跳、keepalive 计数），这里一并带出，
          // 让 CLI 侧不用 DevTools 就能判断报警链路是否在工作。
          const stored = await storageLocalGet<Record<string, unknown>>([
            CONNECTION_DIAGNOSTICS_STORAGE_KEY,
          ])
          return {
            extensionId: chrome.runtime.id,
            version: chrome.runtime.getManifest().version,
            userAgent: navigator.userAgent,
            ...(await readExtensionBuildInfo(chrome.runtime.getURL('build-info.json'))),
            diagnostics: (stored?.[CONNECTION_DIAGNOSTICS_STORAGE_KEY] as DiagnosticsState) || null,
          }
        },
        list: () => chrome.management.getAll(),
        reload: () => chrome.runtime.reload(),
        reconnect: () => connection().reconnect(),
        selfId: chrome.runtime.id,
        setEnabled: (extensionId, enabled) => chrome.management.setEnabled(extensionId, enabled),
        openUninstallConfirm: async (extensionId) => {
          const tab = await tabsCreate({
            url: chrome.runtime.getURL('uninstall.html') + '?id=' + encodeURIComponent(extensionId),
            active: true,
          })
          return typeof tab?.id === 'number' ? tab.id : null
        },
      }),
  )

  const commandRouter: Lazy<ReturnType<typeof createCommandRouter>> = createLazy(
    'commandRouter',
    () =>
      createCommandRouter({
        state,
        extensionControl,
        pageInput,
        pageObserve,
        session,
        network,
        downloads,
        fileTransfer,
        mediaDomain: media,
        initScripts,
        bookmarks,
        readingList,
        history,
        notifications: notificationsDomain,
        browsingData,
        proxy: proxyDomain,
        sessions: browserSessions,
        tabGroups: tabGroupDomain,
        listTabs,
        getTargetTab,
        createTab: createManagedTab,
        commandQueueStorage: { get: storageLocalGet, set: storageLocalSet },
        sendDebuggerCommand,
        // 未构造桥接说明没有 Playwright run 占据 tab，守卫按“无独占”处理且不为此构造桥接
        isPageScriptActive: (tabId) =>
          playwrightCdp.isInitialized() && playwrightCdp().ownsTab(tabId),
        listPageScriptActiveTabIds: () =>
          playwrightCdp.isInitialized() ? playwrightCdp().listActiveTabIds() : [],
        tracing,
        video,
        webmcp,
      }),
  )

  const connection: Lazy<ReturnType<typeof createConnectionRuntime>> = createLazy(
    'connection',
    () =>
      createConnectionRuntime({
        state,
        network,
        fileUploads: {
          // 文件传输域只在真正发起/登记上传后才有需确认或释放的状态：未构造时保持无操作，
          // 避免一次连接关闭就为空的文件传输域做构造。
          confirm: (transferId, ok, message) => {
            if (fileTransfer.isInitialized())
              fileTransfer().confirmRegistration(transferId, ok, message)
          },
          dispose: () => {
            if (fileTransfer.isInitialized()) fileTransfer().dispose()
          },
        },
        tracing,
        video,
        playwrightCdp,
        listTabs,
        handleCommand: async (message) => await commandRouter().handleCommand(message),
        cancelCommand: (id, reason) => commandRouter().cancelCommandAfterReady(id, reason),
        sendDebuggerCommand,
        storageLocalGet,
        storageLocalSet,
        // network 已在上方定义；闭包只在 tabs.onRemoved 触发时执行，关 tab 时同步清掉它的路由残留
        clearTabRuntimeState: (tabId) => {
          if (network.isInitialized()) network().removeRoutesForTab(tabId)
          tabSessions().dispose(tabId)
          // 关掉的 tab 不会再有 activeTab 授予：顺手清掉它的调用记录，避免记录无界残留。
          void actionInvocation.forget(tabId).catch((error: unknown) => {
            console.warn(
              'autobrowser: failed to clear action invocation for closed tab',
              tabId,
              error,
            )
          })
          // 关 tab 路径同样要收敛视频录制：清理本地状态并丢弃 offscreen 会话。
          video().handleTabRemoved(tabId)
        },
        detachDebugger: async (tabId) => await tabSessions().detachDebugger(tabId),
        handleDebuggerDetach: (tabId) => tabSessions().handleDetach(tabId),
        handlePageNavigation: (tabId, crossDocument) =>
          tabSessions().invalidatePage(tabId, crossDocument),
        getDialogStatus: () => session().getDialogStatus(),
      }),
  )

  const domains = {
    tabSessions,
    downloads,
    bookmarks,
    readingList,
    history,
    notifications: notificationsDomain,
    browsingData,
    proxy: proxyDomain,
    sessions: browserSessions,
    tabGroups: tabGroupDomain,
    network,
    initScripts,
    frameContext,
    pageEvaluation,
    pageInput,
    pageObserve,
    session,
    tracing,
    video,
    webmcp,
    fileTransfer,
    media,
    playwrightCdp,
    extensionControl,
    commandRouter,
    connection,
  }

  /** 按需访问当前已构造的域名称（不触发任何构造），供测试/基准确认惰性构造范围。 */
  function initializedDomains(): Array<keyof typeof domains> {
    return (Object.keys(domains) as Array<keyof typeof domains>).filter((name) =>
      domains[name].isInitialized(),
    )
  }

  /**
   * 启动副作用保持原 background-main 顶层顺序：
   * 先发起视频握手恢复，再注册连接/下载监听、初始化连接、挂 tab 创建与 runtime onStartup 监听。
   */
  function activateStartup(): void {
    void video()
      .recover()
      .catch((error) => {
        console.warn('failed to recover offscreen video sessions', error)
      })

    const connectionRuntime = connection()
    connectionRuntime.registerChromeListeners()
    downloads().registerChromeListeners()
    connectionRuntime.initialize()

    // 用户点击工具栏图标时只做两件事的扩展侧：记录本次调用发生在哪个标签页（写入
    // storage.session）；activeTab 授予由 Chromium 在真实用户调用时自行完成。处理器不
    // 开始/停止录制，不产生任何录制副作用（见 action-invocation.ts）。
    registerActionInvocationListener(chrome.action.onClicked, actionInvocation)
    // 顶层文档导航提交后清除该 tab 的调用记录：跨 origin 导航会撤销 activeTab，继续保留
    // 会让 video status 显示已失效的 invokedTabId（本地探针与取舍见 action-invocation.ts）。
    registerActionInvocationNavigationListener(chrome.webNavigation.onCommitted, actionInvocation)

    // 新标签记录：target=_blank / window.open 打开的标签会带上 openerTabId，
    // 点击后据此判断"这次点击是不是开了新标签"。记录是有界的，不会无限增长。
    chrome.tabs.onCreated.addListener((tab) => {
      recordCreatedTab(state, tab)
    })

    // tab 作用域的 init script 依赖 tabId，而 tabId 只在单次浏览器会话内有效：重启后可能被
    // 复用，留着旧记录会把脚本注入到无关页面。global 记录与 tabId 无关，保持不变。
    chrome.runtime.onStartup.addListener(() => {
      void initScripts().clearTabScopedScripts()
    })
  }

  async function handleCommand(message: CommandMessage): Promise<unknown> {
    return await commandRouter().handleCommand(message)
  }

  return {
    state,
    domains,
    initializedDomains,
    handleCommand,
    activateStartup,
  }
}

export type BackgroundRuntime = ReturnType<typeof createBackgroundRuntime>
export type BackgroundDomainName = keyof BackgroundRuntime['domains']
