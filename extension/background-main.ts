import { CONNECTION_DIAGNOSTICS_STORAGE_KEY, DEFAULT_RELAY_PORT } from './shared.js'
import type { DiagnosticsState } from './shared.js'
import {
  debuggerAttach,
  debuggerDetach,
  debuggerSendCommand,
  storageLocalGet,
  storageLocalSet,
  tabsCreate,
  tabsGet,
  tabsQuery,
  tabsReload,
  tabsRemove,
  tabsUpdate,
} from './background/chrome.js'
import { createManagedTabFactory } from './background/managed-tab.js'
import { createCommandRouter } from './background/command-router.js'
import { createConnectionRuntime } from './background/connection.js'
import { createDebuggerCommandSender } from './background/debugger-command.js'
import { enableDebuggerDomains } from './background/debugger-domains.js'
import { createExtensionControl } from './background/extension-control.js'
import { readExtensionBuildInfo } from './background/build-info.js'
import { createBookmarksDomain } from './background/bookmarks.js'
import { createReadingListDomain } from './background/reading-list.js'
import { createDownloadsDomain } from './background/downloads.js'
import { createFileTransferDomain } from './background/file-transfer.js'
import { createFrameContext } from './background/frame-context.js'
import { createMediaDomain } from './background/media.js'
import { createNetworkDomain } from './background/network.js'
import { createInitScriptDomain } from './background/init-scripts.js'
import { createPageEvaluation } from './background/page-evaluation.js'
import { createPageInputDomain } from './background/page-input.js'
import { recordCreatedTab } from './background/page-input-pointer.js'
import { createPageObserveDomain } from './background/page-observe.js'
import { createPlaywrightCdpBridge } from './background/playwright-cdp.js'
import type { CDPResult } from '../src/core/playwright-cdp-types.js'
import { createSessionDomain } from './background/session.js'
import { createTracingDomain } from './background/tracing.js'
import { createVideoDomain } from './background/video.js'
import { isVideoTransferMessage } from './background/video-transfer.js'
import { createWebMcpDomain } from './background/webmcp.js'
import { createExtensionState, resetDiscardedRuntimeState } from './background/state.js'
import { createTabSessionRegistry } from './background/tab-session.js'
import {
  assertFreshElementRef,
  createStaleTabHandleError,
  getPageEpoch,
  rememberTargetTab,
  resolveTabInput,
  toTabSummary,
} from './background/targeting.js'
import type { ResolvedSelectorTarget, TabInput, TabWithId } from './background/types.js'
import { resolveAgentSelector } from '../src/core/agent-selectors.js'
import { pickFallbackTab } from '../src/core/tab-selection.js'

const DEFAULT_SERVER_PORT = DEFAULT_RELAY_PORT
const state = createExtensionState(DEFAULT_SERVER_PORT)
// 每次后台上下文新建（含 SW 被回收后重启）都显式清空可丢弃的运行期缓冲，
// 避免未来复用 state 或误接持久化时留下半恢复状态；诊断会标注这些状态因重启丢失。
resetDiscardedRuntimeState(state)
const tabSessions = createTabSessionRegistry({
  state,
  attach: debuggerAttach,
  detach: debuggerDetach,
  isTargetAttached: async (tabId) =>
    (await chrome.debugger.getTargets()).some(
      (target) => target.tabId === tabId && target.attached === true,
    ),
  clearFrameContext: (tabId) => frameContext.clearTab(tabId),
  onAttached: async (tabId) => {
    // 核心 CDP 域或 init script 重放失败必须抛错：ensureAttached 会回滚 attachedTabs 并释放调试器，
    // 不能留下看似就绪、实际无法工作的半初始化会话。
    await enableDebuggerDomains(tabId, (method) => sendRawDebuggerCommand(tabId, method, {}))
    // attach 已成功，route 刷新失败不反向判 attach 失败；显式 route 命令会自己感知并回滚
    await network.refreshInterceptors(tabId).catch((error: unknown) => {
      console.warn('failed to refresh network interceptors on attach', tabId, error)
    })
    await initScripts.replayForTab(tabId)
  },
})
const { sendDebuggerCommand } = createDebuggerCommandSender({
  ensureDebuggerAttached: tabSessions.ensureAttached,
  sendRawDebuggerCommand,
  recoverDebugger: tabSessions.detachDebugger,
})

const createManagedTab = createManagedTabFactory({
  createTab: tabsCreate,
  updateTab: tabsUpdate,
  removeTab: tabsRemove,
  attach: async (tabId) => {
    await tabSessions.ensureAttached(tabId)
  },
  enableNetwork: async (tabId) => {
    await sendRawDebuggerCommand(tabId, 'Network.enable', {})
  },
})

const downloads = createDownloadsDomain(state)
const bookmarks = createBookmarksDomain()
const readingList = createReadingListDomain()

const network = createNetworkDomain({
  state,
  getTargetTab,
  sendRawDebuggerCommand,
  sendDebuggerCommand,
  isFetchControlledElsewhere: (tabId) => playwrightCdp.ownsFetch(tabId),
})

const initScripts = createInitScriptDomain({
  state,
  sendRawDebuggerCommand,
  // 用 storage.local 而非 storage.session：实测 chrome.runtime.reload() 会清掉 session 区，
  // 而重载扩展正是"升级后脚本还在不在"的主要场景。global 脚本跨浏览器会话保留；
  // tab 作用域脚本依赖 tabId，只在扩展 reload / SW 重启后保留，浏览器启动时由 onStartup 清除。
  storage: { get: storageLocalGet, set: storageLocalSet },
})

const frameContext = createFrameContext({ state, getTargetTab, sendDebuggerCommand })
const { resolveFrameTarget, getFrameExecutionContext } = frameContext
const { evaluateInTabContext } = createPageEvaluation({
  getFrameExecutionContext,
  sendDebuggerCommand,
  clearWorldContext: frameContext.clearWorldContext,
})

const pageInput = createPageInputDomain({
  state,
  getTargetTab,
  resolveElementSelectorForTab,
  resolveFrameTarget,
  getFrameExecutionContext,
  evaluateInTabContext,
  sendDebuggerCommand,
  updateTab: async (tabId, url) => await tabsUpdate(tabId, { url }),
  reloadTab: tabsReload,
})

const pageObserve = createPageObserveDomain({
  state,
  getTargetTab,
  resolveElementSelectorForTab,
  resolveFrameTarget,
  evaluateInTabContext,
  sendDebuggerCommand,
})

const session = createSessionDomain({
  state,
  getTargetTab,
  evaluateInTabContext,
  sendDebuggerCommand,
  storageLocalGet,
  storageLocalSet,
})

const tracing = createTracingDomain({
  getTargetTab,
  sendDebuggerCommand,
})

const video = createVideoDomain({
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
    getMediaStreamId: async (tabId) =>
      await chrome.tabCapture.getMediaStreamId({ consumerTabId: tabId }),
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
})
// SW 每次启动（含被回收后重启）都主动与 offscreen 重新握手：offscreen 会话不随 SW 消失，
// 必须靠握手发现并清理孤儿录制，否则会一直占着标签流与内存。
void video.recover().catch((error) => {
  console.warn('failed to recover offscreen video sessions', error)
})

const webmcp = createWebMcpDomain({
  getTargetTab,
  resolveFrameTarget,
  sendDebuggerCommand,
})

const fileTransfer = createFileTransferDomain({ state })
const media = createMediaDomain({ state, evaluateInTabContext })
const playwrightCdp = createPlaywrightCdpBridge({
  getSocket: () => state.connection.socket,
  ensureDebuggerAttached: tabSessions.ensureAttached,
  sendDebuggerSessionCommand: async (target, method, params) =>
    await debuggerSendCommand<CDPResult>(target, method, params),
  refreshInterceptors: network.refreshInterceptors,
  waitForTabCommandsIdle: (tabId, timeoutMs) =>
    commandRouter.waitForTabCommandsIdle(tabId, timeoutMs),
})

const extensionControl = createExtensionControl({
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
  reconnect: () => connection.reconnect(),
  selfId: chrome.runtime.id,
  setEnabled: (extensionId, enabled) => chrome.management.setEnabled(extensionId, enabled),
})

const commandRouter = createCommandRouter({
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
  listTabs,
  getTargetTab,
  createTab: createManagedTab,
  commandQueueStorage: { get: storageLocalGet, set: storageLocalSet },
  sendDebuggerCommand,
  isPageScriptActive: (tabId) => playwrightCdp.ownsTab(tabId),
  listPageScriptActiveTabIds: () => playwrightCdp.listActiveTabIds(),
  tracing,
  video,
  webmcp,
})

const connection = createConnectionRuntime({
  state,
  network,
  fileUploads: {
    confirm: (transferId, ok, message) => fileTransfer.confirmRegistration(transferId, ok, message),
    dispose: () => fileTransfer.dispose(),
  },
  tracing,
  video,
  playwrightCdp,
  listTabs,
  handleCommand: commandRouter.handleCommand,
  cancelCommand: (id, reason) => commandRouter.cancelCommandAfterReady(id, reason),
  sendDebuggerCommand,
  storageLocalGet,
  storageLocalSet,
  // network 已在同模块上方定义；闭包只在 tabs.onRemoved 触发时执行，关 tab 时同步清掉它的路由残留
  clearTabRuntimeState: (tabId: number) => {
    network.removeRoutesForTab(tabId)
    tabSessions.dispose(tabId)
    // 关 tab 路径同样要收敛视频录制：清理本地状态并丢弃 offscreen 会话。
    video.handleTabRemoved(tabId)
  },
  detachDebugger: tabSessions.detachDebugger,
  handleDebuggerDetach: tabSessions.handleDetach,
  handlePageNavigation: tabSessions.invalidatePage,
  getDialogStatus: session.getDialogStatus,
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

connection.registerChromeListeners()
downloads.registerChromeListeners()
connection.initialize()

// 新标签记录：target=_blank / window.open 打开的标签会带上 openerTabId，
// 点击后据此判断"这次点击是不是开了新标签"。记录是有界的，不会无限增长。
chrome.tabs.onCreated.addListener((tab) => {
  recordCreatedTab(state, tab)
})

// tab 作用域的 init script 依赖 tabId，而 tabId 只在单次浏览器会话内有效：重启后可能被
// 复用，留着旧记录会把脚本注入到无关页面。global 记录与 tabId 无关，保持不变。
chrome.runtime.onStartup.addListener(() => {
  void initScripts.clearTabScopedScripts()
})
