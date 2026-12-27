import { lazyValue } from '../../extension/background/lazy.js'
import { createCommandRouter } from '../../extension/background/command-router.js'
import type {
  DownloadsDomain,
  FileTransferDomain,
  InitScriptDomain,
  MediaDomain,
  NetworkDomain,
  PageInputDomain,
  PageObserveDomain,
  SessionDomain,
  TracingDomain,
  VideoDomain,
  WebMcpDomain,
} from '../../extension/background/command-domains.js'
import type { CommandExecutionContext } from '../../extension/background/operation-types.js'
import type {
  DialogState,
  ExtensionState,
  SendDebuggerCommand,
} from '../../extension/background/types.js'
import { stub, stubDomain } from '../test-doubles.js'

// 路由测试共享的最小 fake 域与 meta 断言 helper：从 command-router.test.ts 抽出，供各路由测试复用。
// tab-target 命令的元数据：mock getTargetTab 返回 { id: 1 }，无 url/title
const TAB_META = {
  tabHandle: 't1',
  tabId: 1,
  frame: null,
  pageEpoch: 1,
  url: null,
  title: null,
}
// 无页面上下文命令（status/script/batch 等）的元数据全为 null
export const EMPTY_META = {
  tabHandle: null,
  tabId: null,
  frame: null,
  pageEpoch: null,
  url: null,
  title: null,
}

// meta 现在总是带 target 解析结果，按命令是否显式指定 tabId/handle 与是否发生兜底选择区分：
// explicit=true 显式指定；explicit=false 且首次 fallback 时带 note
function metaWithTarget(
  target: { tabId: number; handle: string; explicit: boolean; note?: string },
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...TAB_META, target, ...extra }
}

export function explicitTabMeta(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return metaWithTarget({ tabId: 1, handle: 't1', explicit: true }, extra)
}

export function fallbackTabMeta(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return metaWithTarget(
    { tabId: 1, handle: 't1', explicit: false, note: 'fell back to last non-active tab' },
    extra,
  )
}

export function ambientTabMeta(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return metaWithTarget({ tabId: 1, handle: 't1', explicit: false }, extra)
}

// 单页内完整返回时的分页信息（console/errors/network requests 响应的固定字段）
export function singlePageInfo(count: number): Record<string, unknown> {
  return {
    currentPage: 0,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
    startIndex: 0,
    endIndex: count,
    invalidPage: false,
  }
}

export function createMinimalRouter(overrides?: {
  getTargetTab?: (tabId?: unknown) => Promise<{ id: number }>
  createTab?: (url: string) => Promise<{ id: number; url: string }>
  snapshotTab?: (tabId: unknown, frameSelector: unknown, options?: unknown) => Promise<unknown>
  navigateTo?: (tabId: unknown, url: string) => Promise<unknown>
  listTabs?: () => Promise<unknown[]>
  findSemanticTarget?: (tabId: unknown, options: unknown, frame: unknown) => Promise<unknown>
  download?: (args: Record<string, unknown>) => Promise<unknown>
  mediaList?: (tabId: number, frame: unknown, options: unknown) => Promise<unknown>
  waitSelector?: (
    tabId: unknown,
    frame: unknown,
    context?: CommandExecutionContext,
  ) => Promise<void>
  waitWithTimeout?: (
    tabId: unknown,
    ms: number,
    context?: CommandExecutionContext,
  ) => Promise<unknown>
  getRequestDetail?: () => Promise<unknown>
  stopHar?: (options?: { captureId?: string; includeUrls?: boolean }) => Promise<unknown>
  clickSelector?: (tabId: unknown, selector: unknown, frame?: unknown) => Promise<unknown>
  fillFields?: (tabId: unknown, fields: unknown) => Promise<unknown>
  typeIntoSelector?: (tabId: unknown, selector: unknown) => Promise<unknown>
  evaluateScript?: (tabId: unknown, script: unknown) => Promise<unknown>
  sendDebuggerCommand?: (
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>
  commandQueueStorage?: {
    get: (keys: string[]) => Promise<Record<string, unknown>>
    set: (items: Record<string, unknown>) => Promise<void>
  }
  isPageScriptActive?: (tabId: number) => boolean
  listPageScriptActiveTabIds?: () => number[]
}) {
  const cdpCalls: Array<{
    tabId: number
    method: string
    params?: Record<string, unknown> | undefined
  }> = []
  const snapshotCalls: Array<{ tabId: unknown; frameSelector: unknown; options?: unknown }> = []
  const feedCalls: Array<{
    tabId: unknown
    options: unknown
    frameSelector: unknown
  }> = []
  const navigateCalls: Array<{ tabId: unknown; url: string }> = []
  const waitTimeoutCalls: number[] = []
  const waitUrlCalls: Array<{ url: unknown; timeout: unknown }> = []
  const waitSelectorCalls: Array<{ selector: unknown; state: unknown; timeout: unknown }> = []
  const screenshotCalls: Array<{ tabId: unknown; options: unknown }> = []
  const waitTextCalls: Array<{ text: unknown; gone?: unknown }> = []
  const typeCalls: Array<{ tabId: unknown; selector: unknown; value: unknown; submit?: unknown }> =
    []
  const evalCalls: Array<{
    tabId: unknown
    script: unknown
    maxResultBytes?: number | undefined
    options?: unknown
  }> = []
  const cookieGetCalls: Array<{ tabId: unknown; filters: unknown }> = []
  const clickCalls: Array<{ tabId: unknown; selector: unknown }> = []
  const fillFieldsCalls: Array<{ tabId: unknown; fields: unknown }> = []
  const listRequestsCalls: Array<Record<string, unknown>> = []
  const searchCalls: Array<{
    tabId: unknown
    options: unknown
    frameSelector: unknown
  }> = []
  const downloadsCalls: Array<{ method: string; args: unknown[] }> = []
  const dropCalls: Array<{ args: unknown[] }> = []
  const mouseCalls: Array<{ method: string; args: unknown[] }> = []
  const elementToolCalls: Array<{ method: string; args: unknown[] }> = []
  const tracingCalls: Array<{ action: string; tabId: unknown }> = []
  const videoCalls: Array<{ action: string; args: unknown[] }> = []
  const webmcpCalls: Array<{ action: string; args: unknown[] }> = []
  const addScriptCalls: Array<{
    source: string
    options?: Record<string, unknown> | undefined
  }> = []
  const extensionEnabledCalls: Array<{ extensionId: string; enabled: boolean }> = []

  const state = stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({
      targetTabId: null as number | null,
      attachedTabs: new Set<number>(),
      tabIdsByHandle: new Map<string, number>(),
      tabHandles: new Map<number, string>(),
      selectedFrames: new Map<number, string>(),
      pageEpochs: new Map<number, number>(),
    }),
    session: stub<ExtensionState['session']>({
      dialogs: new Map<number, DialogState>(),
      lastDialog: null,
      consoleMessages: [],
      pageErrors: [],
      emulation: new Map(),
      actionLog: [],
      autoSnapshot: false,
    }),
  })

  const router = createCommandRouter(
    stub<Parameters<typeof createCommandRouter>[0]>({
      state,
      extensionControl: lazyValue({
        info: async () => ({
          extensionId: 'test-extension',
          version: '0.1.3',
          buildTime: null,
          commit: null,
          userAgent: 'test-browser',
        }),
        list: async () => [],
        reload: (extensionId?: string) =>
          extensionId
            ? { id: extensionId, reloaded: true as const, installType: 'development' as const }
            : { reloading: true as const, reconnectExpected: true as const },
        reconnect: () => ({ reconnecting: true, reconnectExpected: true }),
        setEnabled: async (extensionId: string, enabled: boolean) => {
          extensionEnabledCalls.push({ extensionId, enabled })
          return { id: extensionId, enabled }
        },
        uninstall: async (extensionId: string) => ({
          id: extensionId,
          name: 'sample',
          confirmRequired: true as const,
          tabId: null,
        }),
      }),
      pageInput: lazyValue(
        stubDomain<PageInputDomain>({
          navigateTo:
            overrides?.navigateTo ??
            (async (tabId: unknown, url: string) => {
              navigateCalls.push({ tabId, url })
              if (url.startsWith('chrome://')) {
                const error = new Error('cannot access chrome:// and edge:// urls') as Error & {
                  code?: string
                }
                error.code = 'EXTENSION_COMMAND_ERROR'
                throw error
              }
              return { navigated: true, url }
            }),
          evaluateScript: async (
            tabId: unknown,
            script: unknown,
            _frame: unknown,
            _timeout: unknown,
            _element: unknown,
            maxResultBytes?: number,
            options?: unknown,
          ) => {
            evalCalls.push({ tabId, script, maxResultBytes, options })
            if (overrides?.evaluateScript) return overrides.evaluateScript(tabId, script)
            return undefined
          },
          generateLocator: async (...args: unknown[]) => {
            elementToolCalls.push({ method: 'locator', args })
          },
          highlightElement: async (...args: unknown[]) => {
            elementToolCalls.push({ method: 'highlight', args })
          },
          clickSelector: async (_tabId: unknown, selector: unknown, frame?: unknown) => {
            clickCalls.push({ tabId: _tabId, selector })
            if (overrides?.clickSelector) return overrides.clickSelector(_tabId, selector, frame)
            // 模拟元素缺失时带引导字段的错误，验证 batch 错误序列化不丢字段
            if (selector === '#missing') {
              const error = new Error(`element not found: ${selector}`) as Error & {
                code?: string
                suggestedAction?: string
                ref?: string
              }
              error.code = 'ELEMENT_NOT_FOUND'
              error.suggestedAction = 'check the selector and selected frame'
              error.ref = String(selector)
              throw error
            }
            return { found: true, selector }
          },
          doubleClickSelector: async () => undefined,
          fillSelector: async () => undefined,
          fillFields: async (_tabId: unknown, fields: unknown) => {
            fillFieldsCalls.push({ tabId: _tabId, fields })
            if (overrides?.fillFields) return overrides.fillFields(_tabId, fields)
            return {
              results: (fields as Array<{ selector: string }>).map((field) => ({
                selector: field.selector,
                ok: true,
              })),
              succeeded: Array.isArray(fields) ? fields.length : 0,
              failed: 0,
            }
          },
          typeIntoSelector: async (
            _tabId: unknown,
            selector: unknown,
            value: unknown,
            _frame: unknown,
            submit?: unknown,
          ) => {
            typeCalls.push({ tabId: _tabId, selector, value, submit })
            if (overrides?.typeIntoSelector) return overrides.typeIntoSelector(_tabId, selector)
            return { found: true, selector, typed: true, ...(submit ? { submitted: true } : {}) }
          },
          hoverElement: async () => undefined,
          pressKey: async () => undefined,
          insertTextSequentially: async () => undefined,
          insertTextOnce: async () => undefined,
          keyDownOnly: async () => undefined,
          keyUpOnly: async () => undefined,
          focusElement: async () => undefined,
          selectOption: async () => undefined,
          checkElement: async () => undefined,
          scrollElement: async () => undefined,
          scrollIntoViewSelector: async () => undefined,
          dragElement: async () => undefined,
          dropData: async (...args: unknown[]) => {
            dropCalls.push({ args })
          },
          mouseMove: async (...args: unknown[]) => {
            mouseCalls.push({ method: 'move', args })
          },
          mouseButton: async (...args: unknown[]) => {
            mouseCalls.push({ method: 'button', args })
          },
          mouseWheel: async (...args: unknown[]) => {
            mouseCalls.push({ method: 'wheel', args })
          },
          uploadFiles: async () => undefined,
          navigateBack: async () => undefined,
          navigateForward: async () => undefined,
          reloadPage: async () => undefined,
          switchToFrame: async (tabId: number, selector: string) => {
            if (['top', 'main', 'default'].includes(selector))
              state.targeting.selectedFrames.delete(tabId)
            else state.targeting.selectedFrames.set(tabId, selector)
            return { found: true }
          },
          checkIsState: async () => undefined,
          getAttribute: async () => ({ value: undefined }),
        }),
      ),
      pageObserve: lazyValue(
        stubDomain<PageObserveDomain>({
          snapshotTab: async (tabId: unknown, frameSelector: unknown, options?: unknown) => {
            snapshotCalls.push({ tabId, frameSelector, options })
            if (overrides?.snapshotTab) return overrides.snapshotTab(tabId, frameSelector, options)
            return { snapshotId: `snapshot-${snapshotCalls.length}` }
          },
          collectFeed: async (tabId: unknown, options: unknown, frameSelector: unknown) => {
            feedCalls.push({ tabId, options, frameSelector })
            return {
              pageEpoch: 1,
              selector: 'article',
              limit: 30,
              dedupe: 'url',
              maxScrolls: 20,
              pauseMs: 900,
              stallRounds: 3,
              scrolls: 0,
              stopReason: 'stalled',
              count: 0,
              items: [],
            }
          },
          captureScreenshot: async (tabId: unknown, options: unknown) => {
            screenshotCalls.push({ tabId, options })
            return { captured: true }
          },
          findSemanticTarget:
            overrides?.findSemanticTarget ??
            (async () => ({ match: null, reason: 'not used in test' })),
          searchPageText: async (tabId: unknown, options: unknown, frameSelector: unknown) => {
            searchCalls.push({ tabId, options, frameSelector })
            return {
              pageEpoch: 1,
              query: '',
              regex: false,
              pattern: '',
              context: 3,
              limit: 20,
              readyState: 'complete',
              totalMatches: 0,
              returned: 0,
              truncated: false,
              windows: [],
            }
          },
          waitWithTimeout: async (
            _tabId: unknown,
            ms: number,
            context?: CommandExecutionContext,
          ) => {
            waitTimeoutCalls.push(ms)
            if (overrides?.waitWithTimeout) {
              return await overrides.waitWithTimeout(_tabId, ms, context)
            }
            return undefined
          },
          waitForSelectorState: async (
            _tabId: unknown,
            selector: unknown,
            state: unknown,
            timeout: unknown,
            frame: unknown,
            context?: CommandExecutionContext,
          ) => {
            waitSelectorCalls.push({ selector, state, timeout })
            await overrides?.waitSelector?.(_tabId, frame, context)
            return {
              waited: true,
              condition: 'selector-stable',
              selector,
              state,
            }
          },
          waitForUrl: async (_tabId: unknown, url: unknown, timeout: unknown) => {
            waitUrlCalls.push({ url, timeout })
            return { waited: true, condition: 'url', url }
          },
          waitForText: async (
            _tabId: unknown,
            text: unknown,
            _timeout: unknown,
            _frame: unknown,
            gone?: unknown,
          ) => {
            waitTextCalls.push({ text, gone })
            return { waited: true, condition: gone ? 'text-gone' : 'text', text }
          },
          waitForLoadEvent: async () => undefined,
          waitForNetworkIdle: async () => undefined,
          waitForExpression: async () => undefined,
        }),
      ),
      session: lazyValue(
        stubDomain<SessionDomain>({
          getDialogStatus: () => ({}),
          getDialogAutoAccept: () => true,
          setDialogAutoAccept: (enabled: boolean) => ({ autoAccept: enabled }),
          handleDialog: async () => undefined,
          cookiesGet: async (tabId: unknown, filters: unknown) => {
            cookieGetCalls.push({ tabId, filters })
          },
          cookiesSet: async () => undefined,
          cookiesClear: async () => undefined,
          cookiesDelete: async (_tabId: unknown, name: string) => ({ deleted: 1, name }),
          storageGet: async () => undefined,
          storageSet: async () => undefined,
          storageDelete: async (
            _tabId: unknown,
            key: string,
            _frame: unknown,
            session: boolean,
          ) => ({
            key,
            deleted: true,
            session,
          }),
          storageClear: async () => undefined,
          setViewport: async () => undefined,
          setOffline: async () => undefined,
          setHeaders: async () => undefined,
          setGeo: async () => undefined,
          setMedia: async () => undefined,
          setPermission: async (_tabId: unknown, name: string, reset: boolean) => ({
            permission: name,
            setting: reset ? 'default' : 'granted',
          }),
          setUserAgent: async (_tabId: unknown, userAgent: string | null) => ({ userAgent }),
          setTimezone: async (_tabId: unknown, timezone: string | null) => ({ timezone }),
          setLocale: async (_tabId: unknown, locale: string | null) => ({ locale }),
          generatePdf: async () => undefined,
          clipboardRead: async () => undefined,
          clipboardWrite: async () => undefined,
          saveState: async () => undefined,
          loadState: async () => undefined,
          loadStateByName: async () => undefined,
        }),
      ),
      network: lazyValue(
        stubDomain<NetworkDomain>({
          routeRequest: async (_tabId: unknown, url: string, options: unknown) => ({
            route: { id: 'route_1', pattern: url, ...(options as Record<string, unknown>) },
            routes: [],
          }),
          unrouteRequest: async () => undefined,
          listRoutes: () => ({ routes: [{ id: 'route_1', pattern: '**/api/*', abort: true }] }),
          listRequests: (args: Record<string, unknown>) => {
            listRequestsCalls.push(args)
            return {}
          },
          getRequestDetail: overrides?.getRequestDetail ?? (() => ({})),
          startHar: async () => undefined,
          stopHar: overrides?.stopHar ?? (() => undefined),
          getHarStatus: async () => ({ recording: false }),
        }),
      ),
      downloads: lazyValue(
        stubDomain<DownloadsDomain>({
          listDownloads: (...args: unknown[]) => {
            downloadsCalls.push({ method: 'list', args })
            return {
              downloads: [],
              total: 0,
              pagination: singlePageInfo(0),
            }
          },
          clearDownloads: () => {
            downloadsCalls.push({ method: 'clear', args: [] })
            return { cleared: 0 }
          },
          pause: async (id: number) => {
            downloadsCalls.push({ method: 'pause', args: [id] })
            return { id, action: 'pause', download: null }
          },
          resume: async (id: number) => {
            downloadsCalls.push({ method: 'resume', args: [id] })
            return { id, action: 'resume', download: null }
          },
          cancel: async (id: number) => {
            downloadsCalls.push({ method: 'cancel', args: [id] })
            return { id, action: 'cancel', download: null }
          },
          removeFile: async (id: number) => {
            downloadsCalls.push({ method: 'remove-file', args: [id] })
            return { id, action: 'remove-file', download: null, fileRemoved: true }
          },
        }),
      ),
      mediaDomain: lazyValue({
        list: stub<MediaDomain['list']>(overrides?.mediaList ?? (async () => ({ media: [] }))),
      }),
      fileTransfer: lazyValue(
        stub<FileTransferDomain>({
          download: stub<FileTransferDomain['download']>(overrides?.download ?? (async () => ({}))),
        }),
      ),
      initScripts: lazyValue(
        stubDomain<InitScriptDomain>({
          addScript: async (source: string, options?: Record<string, unknown>) => {
            addScriptCalls.push({ source, options })
            return {
              script: { id: 'script_1', preview: source },
              scripts: [{ id: 'script_1', preview: source }],
            }
          },
          listScripts: () => ({ scripts: [{ id: 'script_1', preview: 'window.x = 1' }] }),
          removeScript: async (id: string) => ({ removed: id, scripts: [] }),
          removeAllScripts: async () => ({ removed: ['script_1'], scripts: [] }),
        }),
      ),
      tracing: lazyValue(
        stubDomain<TracingDomain>({
          start: async (tabId: unknown) => {
            tracingCalls.push({ action: 'start', tabId })
            return { recording: true }
          },
          status: async (tabId: unknown) => {
            tracingCalls.push({ action: 'status', tabId })
            return { recording: false }
          },
          stop: async (tabId: unknown) => {
            tracingCalls.push({ action: 'stop', tabId })
            return { recording: false, data: '{"events":[]}', base64Encoded: false }
          },
        }),
      ),
      video: lazyValue(
        stubDomain<VideoDomain>({
          start: async (...args: unknown[]) => {
            videoCalls.push({ action: 'start', args })
            return { recording: true }
          },
          status: async (...args: unknown[]) => {
            videoCalls.push({ action: 'status', args })
            return { recording: true }
          },
          stop: async (...args: unknown[]) => {
            videoCalls.push({ action: 'stop', args })
            return { recording: false, data: 'VklERU8=', chapters: [] }
          },
          chapter: async (...args: unknown[]) => {
            videoCalls.push({ action: 'chapter', args })
            return { added: true }
          },
          showActions: async (...args: unknown[]) => {
            videoCalls.push({ action: 'show-actions', args })
            return { showActions: true }
          },
          hideActions: async (...args: unknown[]) => {
            videoCalls.push({ action: 'hide-actions', args })
            return { showActions: false }
          },
          handleAction: async (...args: unknown[]) => {
            videoCalls.push({ action: 'handle-action', args })
          },
        }),
      ),
      webmcp: lazyValue(
        stubDomain<WebMcpDomain>({
          list: async (...args: unknown[]) => {
            webmcpCalls.push({ action: 'list', args })
            return { tools: [], untrusted: true }
          },
          call: async (...args: unknown[]) => {
            webmcpCalls.push({ action: 'call', args })
            return { result: {}, untrusted: true }
          },
        }),
      ),
      listTabs: stub<Parameters<typeof createCommandRouter>[0]['listTabs']>(
        overrides?.listTabs ?? (async () => []),
      ),
      getTargetTab: stub<Parameters<typeof createCommandRouter>[0]['getTargetTab']>(
        overrides?.getTargetTab ?? (async () => ({ id: 1 })),
      ),
      ...(overrides?.createTab
        ? {
            createTab: stub<NonNullable<Parameters<typeof createCommandRouter>[0]['createTab']>>(
              overrides.createTab,
            ),
          }
        : {}),
      ...(overrides?.commandQueueStorage
        ? { commandQueueStorage: overrides.commandQueueStorage }
        : {}),
      ...(overrides?.isPageScriptActive
        ? { isPageScriptActive: overrides.isPageScriptActive }
        : {}),
      ...(overrides?.listPageScriptActiveTabIds
        ? { listPageScriptActiveTabIds: overrides.listPageScriptActiveTabIds }
        : {}),
      sendDebuggerCommand: stub<SendDebuggerCommand>(
        async (tabId: number, method: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ tabId, method, params })
          if (overrides?.sendDebuggerCommand)
            return await overrides.sendDebuggerCommand(tabId, method, params)
          return { answered: true }
        },
      ),
    }),
  )

  return {
    router,
    state,
    cdpCalls,
    snapshotCalls,
    feedCalls,
    navigateCalls,
    waitTimeoutCalls,
    waitUrlCalls,
    waitSelectorCalls,
    screenshotCalls,
    waitTextCalls,
    typeCalls,
    evalCalls,
    cookieGetCalls,
    clickCalls,
    fillFieldsCalls,
    listRequestsCalls,
    searchCalls,
    downloadsCalls,
    dropCalls,
    mouseCalls,
    elementToolCalls,
    tracingCalls,
    videoCalls,
    webmcpCalls,
    addScriptCalls,
    extensionEnabledCalls,
  }
}

export function openConfirmDialog(_tabId: number): {
  open: boolean
  type: string
  message: string
  defaultPrompt: string
  url: string | null
  openedAt: string
} {
  return {
    open: true,
    type: 'confirm',
    message: 'Continue?',
    defaultPrompt: '',
    url: 'https://example.com',
    openedAt: new Date().toISOString(),
  }
}
