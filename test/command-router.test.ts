import { describe, expect, test } from 'bun:test'
import { createCommandRouter } from '../extension/background/command-router.js'
import { isRecord } from '../src/core/record.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { createWaitFeature } from '../extension/background/page-observe-wait.js'
import {
  createStaleTabHandleError,
  invalidatePageRefs,
  recordElementRefFrame,
} from '../extension/background/targeting.js'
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
} from '../extension/background/command-domains.js'
import type { CommandExecutionContext } from '../extension/background/operation-types.js'
import type {
  DialogState,
  ExtensionState,
  SendDebuggerCommand,
  TabInput,
} from '../extension/background/types.js'
import { stub, stubDomain } from './test-doubles.js'

/** 路由测试只构造了部分 state；targeting helper 只需要 targeting，用共享替身补齐类型并保留同一引用。 */
function asExtensionState(state: {
  targeting: Partial<ExtensionState['targeting']>
}): ExtensionState {
  return stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>(state.targeting),
  })
}

function asTabInput(value: unknown): TabInput {
  return value as TabInput
}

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
      extensionControl: {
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
      },
      pageInput: stubDomain<PageInputDomain>({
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
      pageObserve: stubDomain<PageObserveDomain>({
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
        waitWithTimeout: async (_tabId: unknown, ms: number, context?: CommandExecutionContext) => {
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
      session: stubDomain<SessionDomain>({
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
        storageDelete: async (_tabId: unknown, key: string, _frame: unknown, session: boolean) => ({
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
      network: stubDomain<NetworkDomain>({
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
      downloads: stubDomain<DownloadsDomain>({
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
      mediaDomain: {
        list: stub<MediaDomain['list']>(overrides?.mediaList ?? (async () => ({ media: [] }))),
      },
      fileTransfer: stub<FileTransferDomain>({
        download: stub<FileTransferDomain['download']>(overrides?.download ?? (async () => ({}))),
      }),
      initScripts: stubDomain<InitScriptDomain>({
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
      tracing: stubDomain<TracingDomain>({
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
      video: stubDomain<VideoDomain>({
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
      webmcp: stubDomain<WebMcpDomain>({
        list: async (...args: unknown[]) => {
          webmcpCalls.push({ action: 'list', args })
          return { tools: [], untrusted: true }
        },
        call: async (...args: unknown[]) => {
          webmcpCalls.push({ action: 'call', args })
          return { result: {}, untrusted: true }
        },
      }),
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

describe('command router Playwright exclusive tab guard', () => {
  test('blocks page commands on the exclusive tab while leaving control commands and other tabs working', async () => {
    const activeTabs = new Set([1])
    const { router, clickCalls, evalCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({ command: 'click', args: { selector: '#save', tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', retryable: true, details: { tabId: 1 } })
    await expect(
      router.handleCommand({ command: 'eval', args: { script: '1', tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })
    expect(clickCalls).toHaveLength(0)
    expect(evalCalls).toHaveLength(0)

    await router.handleCommand({ command: 'click', args: { selector: '#other', tabId: 2 } })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2])

    await expect(
      router.handleCommand({ command: 'command', args: { action: 'list' } }),
    ).resolves.toMatchObject({ commands: expect.any(Array) })
    await expect(router.handleCommand({ command: 'tab.list', args: {} })).resolves.toBeDefined()

    activeTabs.clear()
    await router.handleCommand({ command: 'click', args: { selector: '#again', tabId: 1 } })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2, 1])
  })

  test('does not block networkControl commands that deliberately skip tab pinning', async () => {
    const activeTabs = new Set([1])
    const { router } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({
        command: 'network',
        args: { action: 'har', subaction: 'status', tabId: 1 },
      }),
    ).resolves.toMatchObject({ recording: false })
  })

  test('does not mask an unresolved explicit handle with PAGE_SCRIPT_ACTIVE from global target tab', async () => {
    const activeTabs = new Set([1])
    const { router, state, clickCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
      clickSelector: async () => ({ clicked: true }),
    })
    state.targeting.targetTabId = 1

    // 无法解析的显式 handle 不应回退到全局目标 tab 1 的 run 状态而抛 PAGE_SCRIPT_ACTIVE
    await router.handleCommand({
      command: 'click',
      args: { selector: '#a', handle: 'unregistered-handle' },
    })
    expect(clickCalls[0]?.tabId).toBe('unregistered-handle')
  })

  test('blocks fan-out close --all and workspace finish when their candidate tabs include a run tab', async () => {
    const activeTabs = new Set<number>()
    const { router, state } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      listTabs: async () => [
        { id: 1, handle: 't1', title: 'A', url: 'https://a.example', active: true },
        { id: 2, handle: 't2', title: 'B', url: 'https://b.example', active: false },
      ],
      createTab: async (url) => ({ id: 9, url }),
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't2' },
    })
    // 当前 workspace 目标是 tab 2，但 tab 1 在跑 run：close --all 必须被 fan-out 守卫拦下
    state.targeting.targetTabId = 2
    activeTabs.add(1)
    await expect(
      router.handleCommand({
        command: 'close',
        args: { workspace: 'ai-a', all: true },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })

    // 新工作区 ai-b 无既有目标时 open 会新建 origin=created 的 tab 9；正在跑 run 时 finish 不得关掉它
    activeTabs.clear()
    await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-b', url: 'https://new.example' },
    })
    expect(state.workspaces.attachments.get(9)?.origin).toBe('created')
    activeTabs.add(9)
    await expect(
      router.handleCommand({
        command: 'workspace',
        args: { action: 'finish', workspace: 'ai-b' },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })
    expect(state.workspaces.attachments.get(9)?.workspaceId).toBe('ai-b')
  })

  test('waitForTabCommandsIdle waits for running page commands on that tab and times out if stuck', async () => {
    let releaseClick!: () => void
    const clickGate = new Promise<void>((resolve) => {
      releaseClick = resolve
    })
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const { router } = createMinimalRouter({
      clickSelector: async () => {
        markEntered()
        await clickGate
        return { clicked: true }
      },
    })

    const running = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 1 },
    })
    await entered

    const idleOutcome = router.waitForTabCommandsIdle(1, 5_000).then(() => 'idle')
    const raceBeforeRelease = await Promise.race([
      idleOutcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('still-waiting'), 30)),
    ])
    expect(raceBeforeRelease).toBe('still-waiting')
    releaseClick()
    await running
    await expect(idleOutcome).resolves.toBe('idle')

    // 再跑一个长命令验证超时路径返回 PLAYWRIGHT_SCRIPT_TIMEOUT，随后释放避免悬挂
    let releaseStuck!: () => void
    const stuckGate = new Promise<void>((resolve) => {
      releaseStuck = resolve
    })
    const slowOverride = createMinimalRouter({
      clickSelector: async () => {
        await stuckGate
        return { clicked: true }
      },
    })
    const stuckRun = slowOverride.router.handleCommand({
      command: 'click',
      args: { selector: '#stuck', tabId: 3 },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await expect(slowOverride.router.waitForTabCommandsIdle(3, 20)).rejects.toMatchObject({
      code: 'PLAYWRIGHT_SCRIPT_TIMEOUT',
      retryable: true,
      details: { tabId: 3 },
    })
    releaseStuck()
    await stuckRun
  })

  test('enforces exclusivity inside batch steps without blocking steps on unrelated tabs', async () => {
    const activeTabs = new Set([1])
    const { router, clickCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({
        command: 'batch',
        args: { steps: [{ command: 'click', args: { selector: '#a', tabId: 1 } }] },
      }),
    ).rejects.toMatchObject({
      code: 'BATCH_STEP_FAILED',
      details: {
        failedStep: {
          response: { ok: false, error: { code: 'PAGE_SCRIPT_ACTIVE' } },
        },
      },
    })
    expect(clickCalls).toHaveLength(0)

    const partial = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'click', args: { selector: '#a', tabId: 1 } },
          { command: 'click', args: { selector: '#b', tabId: 2 } },
        ],
      },
    })) as { summary: { succeeded: number; failed: number } }
    expect(partial.summary).toMatchObject({ succeeded: 1, failed: 1 })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2])
  })
})

describe('command router media readiness', () => {
  test('rejects a stale media epoch before re-listing', async () => {
    let listed = false
    const { router } = createMinimalRouter({
      mediaList: async () => {
        listed = true
        return { media: [] }
      },
    })
    await expect(
      router.handleCommand({ command: 'media', args: { action: 'list', mediaEpoch: 2 } }),
    ).rejects.toMatchObject({ code: 'STALE_MEDIA_STATE' })
    expect(listed).toBe(false)
  })
  for (const frame of ['#original', 'top']) {
    for (const removed of [false, true]) {
      test(`implicit media frame stays fixed after wait clears selection, frame=${frame}, removed=${removed}`, async () => {
        const calls: unknown[][] = []
        const { router, state } = createMinimalRouter({
          waitSelector: async (tabId, executionFrame) => {
            calls.push(['wait', tabId, executionFrame])
            state.targeting.selectedFrames.delete(1)
            if (frame === 'top') state.targeting.selectedFrames.set(1, '#different')
          },
          mediaList: async (tabId, executionFrame) => {
            calls.push(['list', tabId, executionFrame])
            if (removed) throw new Error(`frame not found: ${executionFrame}`)
            return { media: [] }
          },
        })
        state.targeting.targetTabId = 1
        if (frame !== 'top') state.targeting.selectedFrames.set(1, frame)
        const request = router.handleCommand({
          command: 'media',
          args: { action: 'list', waitFor: 'article', selector: 'article' },
        })
        if (removed) await expect(request).rejects.toThrow(`frame not found: ${frame}`)
        else expect(await request).toMatchObject({ wait: { completed: true, selector: 'article' } })
        expect(calls).toEqual([
          ['wait', 1, frame],
          ['list', 1, frame],
        ])
      })
    }
  }
  for (const fail of [false, true]) {
    test(`wait and list stay on the resolved tab/frame despite ambient drift, failure=${fail}`, async () => {
      const calls: unknown[][] = []
      const { router, state } = createMinimalRouter({
        waitSelector: async (tabId, frame) => {
          calls.push(['wait', tabId, frame])
          state.targeting.targetTabId = 2
          state.targeting.selectedFrames.set(1, '#different')
          if (fail) throw new Error('wait timeout')
        },
        mediaList: async (tabId, frame, options) => {
          calls.push(['list', tabId, frame, options])
          return { media: [] }
        },
      })
      state.targeting.targetTabId = 1
      state.targeting.selectedFrames.set(1, '#original')
      const request = router.handleCommand({
        command: 'media',
        args: {
          action: 'list',
          waitFor: 'article',
          timeoutMs: 45000,
          selector: 'article',
          frame: '#original',
        },
      })
      if (fail) await expect(request).rejects.toThrow('wait timeout')
      else expect(await request).toMatchObject({ wait: { completed: true, selector: 'article' } })
      expect(calls).toEqual(
        fail
          ? [['wait', 1, '#original']]
          : [
              ['wait', 1, '#original'],
              [
                'list',
                1,
                '#original',
                { resolve: false, selector: 'article', includeBackground: false },
              ],
            ],
      )
    })
  }
})

describe('command router network/session extensions', () => {
  test('forwards guarded HAR stop options and validates direct callers', async () => {
    const calls: unknown[] = []
    const { router } = createMinimalRouter({
      stopHar: async (options) => {
        calls.push(options)
        return { captureId: 'capture-1' }
      },
    })
    expect(
      await router.handleCommand({
        command: 'network',
        args: { action: 'har', subaction: 'stop', captureId: 'capture-1', includeUrls: true },
      }),
    ).toMatchObject({ captureId: 'capture-1' })
    expect(calls).toEqual([{ captureId: 'capture-1', includeUrls: true }])
    for (const invalid of [{ captureId: '' }, { captureId: null }, { includeUrls: 'true' }]) {
      await expect(
        router.handleCommand({
          command: 'network',
          args: { action: 'har', subaction: 'stop', ...invalid },
        }),
      ).rejects.toThrow()
    }
    expect(calls).toHaveLength(1)
  })

  test('routes network route list to the network domain', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'network',
      args: { action: 'route', subaction: 'list' },
    })

    expect(result).toEqual({
      routes: [{ id: 'route_1', pattern: '**/api/*', abort: true }],
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('passes route mock options through to the network domain', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'network',
      args: {
        action: 'route',
        url: '**/api/user',
        status: 404,
        contentType: 'text/plain',
        headers: { 'x-mock': 'yes' },
        removeHeaders: ['authorization'],
      },
    })) as { route: Record<string, unknown> }

    expect(result.route).toMatchObject({
      pattern: '**/api/user',
      abort: false,
      status: 404,
      contentType: 'text/plain',
      headers: { 'x-mock': 'yes' },
      removeHeaders: ['authorization'],
    })
  })

  test('rejects route mock options outside the 100-599 status range', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'network',
        args: { action: 'route', url: '**/api/*', status: 99 },
      }),
    ).rejects.toThrow('status must be an integer 100-599')
  })

  test('routes cookies delete with a required name', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'cookies',
      args: { action: 'delete', name: 'session' },
    })
    expect(result).toEqual({
      deleted: 1,
      name: 'session',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'cookies', args: { action: 'delete' } }),
    ).rejects.toThrow('cookies delete requires a cookie name')
  })

  test('routes cookies list as a get alias', async () => {
    const { router, cookieGetCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'cookies',
      args: { action: 'list', domain: 'example.com' },
    })

    // 未显式指定 tab 时命令已固定到回落的 tab 1（getTargetTab 的兜底选择结果）
    expect(cookieGetCalls).toEqual([
      { tabId: 1, filters: { domain: 'example.com', path: undefined } },
    ])
  })

  test('routes storage delete with the session flag', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'storage',
      args: { action: 'delete', key: 'draft', session: true },
    })

    expect(result).toEqual({
      key: 'draft',
      deleted: true,
      session: true,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('routes set permission/ua/timezone/locale to the session domain', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'set',
        args: { type: 'permission', name: 'geolocation' },
      }),
    ).resolves.toEqual({
      permission: 'geolocation',
      setting: 'granted',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({
        command: 'set',
        args: { type: 'permission', name: 'geolocation', reset: true },
      }),
    ).resolves.toEqual({
      permission: 'geolocation',
      setting: 'default',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'ua', value: 'My Agent 1.0' } }),
    ).resolves.toEqual({
      userAgent: 'My Agent 1.0',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'timezone', value: 'Asia/Shanghai' } }),
    ).resolves.toEqual({
      timezone: 'Asia/Shanghai',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'locale', value: '' } }),
    ).resolves.toEqual({
      locale: null,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })
})

describe('command router script management', () => {
  test('routes script add to the init script domain', async () => {
    const { router, addScriptCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true' },
    })

    // script add 绑定具体目标 tab，meta 与其它 tab 命令一样携带真实 tabId/tabHandle
    expect(result).toMatchObject({
      script: { id: 'script_1', preview: 'window.__injected = true' },
      scripts: [{ id: 'script_1', preview: 'window.__injected = true' }],
      meta: { tabId: 1, tabHandle: 't1' },
    })
    const resultMeta = isRecord(result) && isRecord(result.meta) ? result.meta : {}
    expect(resultMeta.tabId).toBe(1)
    expect(typeof resultMeta.tabHandle).toBe('string')
    expect(resultMeta.tabHandle).not.toBe('')
    // createMinimalRouter 的 targetTabId 初值为 null，未显式指定目标会记录兜底解析：
    // 解析出的 tab 1 与命令前目标不同，因此确定性地出现 targetFallback
    expect(isRecord(result) ? result.targetFallback : undefined).toBe(
      'fell back to last non-active tab',
    )
    // 默认作用域是命令解析后的当前 tab，不是全部已附加 tab
    expect(addScriptCalls).toEqual([
      { source: 'window.__injected = true', options: { targetTabId: 1 } },
    ])
  })

  test('routes script add --global with target-less meta', async () => {
    const { router, addScriptCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', global: true },
    })

    expect(addScriptCalls).toEqual([
      { source: 'window.__injected = true', options: { global: true } },
    ])
    expect(result).toEqual({
      script: { id: 'script_1', preview: 'window.__injected = true' },
      scripts: [{ id: 'script_1', preview: 'window.__injected = true' }],
      meta: EMPTY_META,
    })
    expect(isRecord(result)).toBe(true)
    expect(isRecord(result) && 'targetFallback' in result).toBe(false)
  })

  test('resolves the explicit tab before registering a scoped script', async () => {
    const resolved: unknown[] = []
    const { router, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => {
        resolved.push(tabId)
        return { id: 7 }
      },
    })

    await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', handle: 't9' },
    })

    // tN 句柄解析为 tabId（9）：第一次 getTargetTab 是注册脚本查目标 tab，第二次是构建 meta 读 tab 摘要（与其它 tab 命令一致）
    expect(resolved).toEqual([9, 9])
    expect(addScriptCalls[0]!.options).toEqual({ targetTabId: 7 })
  })

  test('keeps script list and remove target-less', async () => {
    let targetCalls = 0
    const { router } = createMinimalRouter({
      getTargetTab: async () => {
        targetCalls += 1
        return { id: 1 }
      },
    })

    await router.handleCommand({ command: 'script', args: { action: 'list' } })
    await router.handleCommand({ command: 'script', args: { action: 'remove', id: 'script_1' } })
    await router.handleCommand({ command: 'script', args: { action: 'remove', all: true } })

    // list/remove 是控制面命令：不解析目标、不触发 attach
    expect(targetCalls).toBe(0)
  })

  test('routes script list to the init script domain', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'list' },
    })

    expect(result).toEqual({
      scripts: [{ id: 'script_1', preview: 'window.x = 1' }],
      meta: EMPTY_META,
    })
  })

  test('routes script remove by id and --all to the init script domain', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove', id: 'script_1' } }),
    ).resolves.toEqual({ removed: 'script_1', scripts: [], meta: EMPTY_META })

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove', all: true } }),
    ).resolves.toEqual({ removed: ['script_1'], scripts: [], meta: EMPTY_META })

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove' } }),
    ).rejects.toThrow('script remove requires an id or --all')
  })

  test('rejects script add without source', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'add' } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })
})

describe('command router playwright parity commands', () => {
  test('routes snapshot subtree targets to the page observer', async () => {
    const { router, snapshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'snapshot',
      args: { selector: '#panel' },
    })

    expect(snapshotCalls).toHaveLength(1)
    expect(snapshotCalls[0]).toMatchObject({ frameSelector: null, options: { selector: '#panel' } })
  })

  test('routes element screenshot options to the page observer', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'screenshot',
      args: { element: '#card' },
    })

    expect(screenshotCalls).toHaveLength(1)
    expect(screenshotCalls[0]!.options).toMatchObject({
      full: false,
      annotate: false,
      element: '#card',
    })
  })

  test('preserves zero quality for jpeg screenshots', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'screenshot',
      args: { format: 'jpeg', quality: 0 },
    })

    expect(screenshotCalls).toHaveLength(1)
    const options = screenshotCalls[0]!.options as Record<string, unknown>
    expect('quality' in options).toBe(true)
    expect(options).toHaveProperty('quality', 0)
    expect(options).toMatchObject({
      full: false,
      annotate: false,
      format: 'jpeg',
      quality: 0,
    })
  })

  test('routes search queries with default context and limit', async () => {
    const { router, searchCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'search',
      args: { tabId: 1, query: 'Sign in' },
    })

    expect(searchCalls).toEqual([
      {
        tabId: 1,
        options: { query: 'Sign in', context: 3, limit: 10, responseFormat: 'concise' },
        frameSelector: null,
      },
    ])
    expect(result).toEqual(
      expect.objectContaining({
        readyState: 'complete',
        meta: explicitTabMeta(),
      }),
    )
  })

  test('rejects search queries with invalid arguments', async () => {
    const { router, searchCalls } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'search', args: { tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({ command: 'search', args: { tabId: 1, query: '/foo[/' } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(searchCalls).toHaveLength(0)
  })

  test('rejects element screenshots combined with full page capture', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'screenshot',
        args: { element: '#card', full: true },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(screenshotCalls).toHaveLength(0)
  })

  test('routes text-gone waits to the page observer', async () => {
    const { router, waitTextCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'wait',
      args: { type: 'text', text: 'Loading', gone: true },
    })

    expect(waitTextCalls).toEqual([{ text: 'Loading', gone: true }])
    expect(result).toEqual({
      waited: true,
      condition: 'text-gone',
      text: 'Loading',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('rejects --gone for non-text waits', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'wait',
        args: { selector: '#spinner', gone: true },
      }),
    ).rejects.toThrow('wait --gone requires --text')
  })

  test('routes type submit to the page input domain', async () => {
    const { router, typeCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'type',
      args: { selector: '#q', value: 'hello', submit: true },
    })

    expect(typeCalls).toEqual([{ tabId: 1, selector: '#q', value: 'hello', submit: true }])
    expect(result).toMatchObject({ typed: true, submitted: true })
  })

  test('routes fillform fields to the page input batch fill with statistics', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'fillform',
      args: {
        fields: [
          { selector: '#name', value: 'Ada' },
          { selector: '#age', value: '36' },
        ],
      },
    })

    expect(result).toEqual({
      results: [
        { selector: '#name', ok: true },
        { selector: '#age', ok: true },
      ],
      succeeded: 2,
      failed: 0,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('rejects fillform with invalid fields', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'fillform', args: { fields: [] } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({ command: 'fillform', args: { fields: [{ selector: '#a' }] } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({
        command: 'fillform',
        args: { fields: [{ selector: ' ', value: 'x' }] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })
})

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

describe('command router modal blocking', () => {
  test('blocks interactive commands with a MODAL_OPEN error when the target tab has an open dialog', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'click', args: { tabId: 1, selector: '#ok' } }),
    ).rejects.toMatchObject({
      code: 'MODAL_OPEN',
      message: 'page has an open confirm dialog: Continue?',
      suggestedAction: expect.stringContaining("run 'dialog accept'"),
      details: { type: 'confirm', message: 'Continue?' },
    })
  })

  test('blocks goto/wait/type while a dialog is open', async () => {
    const { router, state, navigateCalls } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'goto', args: { tabId: 1, url: 'https://example.com/x' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await expect(
      router.handleCommand({ command: 'wait', args: { tabId: 1, selector: '#done' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await expect(
      router.handleCommand({ command: 'type', args: { tabId: 1, selector: '#q', value: 'x' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    expect(navigateCalls).toHaveLength(0)
  })

  test('does not block dialog, query and snapshot commands while a dialog is open', async () => {
    const { router, state, snapshotCalls } = createMinimalRouter()
    const dialog = openConfirmDialog(1)
    state.session.dialogs.set(1, dialog)

    const status = await router.handleCommand({ command: 'dialog', args: { action: 'status' } })
    expect(status).toEqual({
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta({
        dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
      }),
    })

    const handled = await router.handleCommand({
      command: 'dialog',
      args: { tabId: 1, accept: true, promptText: 'Continue?' },
    })
    expect(handled).toBeUndefined()

    const consoleResult = await router.handleCommand({ command: 'console' })
    expect(consoleResult).toEqual({
      messages: [],
      pagination: singlePageInfo(0),
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta({
        dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
      }),
    })

    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toEqual(expect.objectContaining({ snapshotId: 'snapshot-1' }))
    expect(snapshotCalls).toHaveLength(1)
  })

  test('routes search to the page observe domain while a dialog is open', async () => {
    const { router, state, searchCalls } = createMinimalRouter()
    const dialog = openConfirmDialog(1)
    state.session.dialogs.set(1, dialog)

    const result = await router.handleCommand({
      command: 'search',
      args: { tabId: 1, query: 'Sign in', context: 2, limit: 5 },
    })

    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0]).toEqual({
      tabId: 1,
      options: { query: 'Sign in', context: 2, limit: 5, responseFormat: 'concise' },
      frameSelector: null,
    })
    expect(result).toEqual(
      expect.objectContaining({
        readyState: 'complete',
        meta: explicitTabMeta({
          dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
        }),
      }),
    )
  })

  test('blocks via getTargetTab fallback when no explicit target is given', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'click', args: { selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
  })

  test('blocks via getTargetTab fallback when only a handle is given', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    // handle 未登记在 tabIdsByHandle 时，兜底走 getTargetTab 解析实际目标 tab
    await expect(
      router.handleCommand({ command: 'click', args: { handle: 't1', selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
  })

  test('does not block when the dialog is on a different tab', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(2, openConfirmDialog(2))

    const result = await router.handleCommand({
      command: 'click',
      args: { tabId: 1, selector: '#ok' },
    })
    expect(result).toEqual({ found: true, selector: '#ok', meta: explicitTabMeta() })
  })
})

describe('command router recovery control plane', () => {
  test('extension actions do not resolve a tab or wait for the page queue', async () => {
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let targetCalls = 0
    const { router, state, extensionEnabledCalls } = createMinimalRouter({
      getTargetTab: async () => {
        targetCalls += 1
        return { id: 1 }
      },
      navigateTo: async () => {
        entered()
        return await new Promise(() => {})
      },
    })
    const stuck = router.handleCommand({
      command: 'goto',
      id: 'extension-stuck',
      args: { url: 'https://stuck' },
    })
    await started
    const callsBefore = targetCalls
    state.session.dialogs.set(1, { open: true, type: 'confirm', message: 'blocked' } as DialogState)
    try {
      for (const action of ['reload', 'reconnect']) {
        expect(await router.handleCommand({ command: 'extension', args: { action } })).toEqual({
          [action === 'reload' ? 'reloading' : 'reconnecting']: true,
          reconnectExpected: true,
          meta: EMPTY_META,
        })
      }
      expect(
        await router.handleCommand({
          command: 'extension',
          args: { action: 'reload', extensionId: 'other-extension' },
        }),
      ).toEqual({
        id: 'other-extension',
        reloaded: true,
        installType: 'development',
        meta: EMPTY_META,
      })
      expect(
        await router.handleCommand({ command: 'extension', args: { action: 'info' } }),
      ).toEqual({
        extensionId: 'test-extension',
        version: '0.1.3',
        buildTime: null,
        commit: null,
        userAgent: 'test-browser',
        meta: EMPTY_META,
      })
      for (const [action, enabled] of [
        ['enable', true],
        ['disable', false],
      ] as const) {
        expect(
          await router.handleCommand({
            command: 'extension',
            args: { action, extensionId: 'other-extension' },
          }),
        ).toEqual({ id: 'other-extension', enabled, meta: EMPTY_META })
      }
      expect(extensionEnabledCalls).toEqual([
        { extensionId: 'other-extension', enabled: true },
        { extensionId: 'other-extension', enabled: false },
      ])
      expect(targetCalls).toBe(callsBefore)
      await expect(
        router.handleCommand({ command: 'extension', args: { action: 'restart' } }),
      ).rejects.toThrow('action must be list, info, reload, reconnect, enable or disable')
    } finally {
      router.cancelCommand('extension-stuck')
      await stuck.catch(() => {})
    }
  })

  test('tab control remains available while a page command is stuck', async () => {
    const { router, state } = createMinimalRouter({
      navigateTo: async () => new Promise(() => {}),
      listTabs: async () => [
        {
          id: 2,
          handle: 't2',
          title: 'healthy',
          url: 'https://example.com',
          active: true,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
      ],
    })
    state.targeting.targetTabId = 1
    void router
      .handleCommand({ command: 'goto', id: 'stuck', args: { url: 'https://stuck' } })
      .catch(() => {})

    const result = await router.handleCommand({ command: 'tab.list' })
    expect(result).toMatchObject({ total: 1, tabs: [{ handle: 't2' }] })
    const cancelled = await router.handleCommand({
      command: 'command',
      args: { action: 'cancel', commandId: 'stuck' },
    })
    expect(cancelled).toMatchObject({ commandId: 'stuck', cancelled: true })
  })
})

describe('command router eval cancellation', () => {
  test('applies the concise result budget and leaves detailed eval uncapped by default', async () => {
    const { router, evalCalls } = createMinimalRouter()

    await router.handleCommand({ command: 'eval', args: { script: '1 + 1' } })
    await router.handleCommand({
      command: 'eval',
      args: { script: '1 + 1', responseFormat: 'detailed' },
    })

    expect(evalCalls.map((call) => call.maxResultBytes)).toEqual([32_768, undefined])
  })

  test('forwards eval args and pagination options to the page input domain', async () => {
    const { router, evalCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'eval',
      args: { script: 'args.keyword', args: { keyword: 'shoes' }, offset: 2, limit: 5 },
    })

    expect(evalCalls).toHaveLength(1)
    expect(evalCalls[0]).toMatchObject({
      options: { args: { keyword: 'shoes' }, offset: 2, limit: 5 },
    })
  })

  test('terminates a running eval and lets subsequent tab commands run', async () => {
    let releaseEval!: (value: unknown) => void
    let evalEntered!: () => void
    const evalStarted = new Promise<void>((resolve) => {
      evalEntered = resolve
    })
    const evalGate = new Promise((resolve) => {
      releaseEval = resolve
    })

    const { router, cdpCalls, evalCalls, snapshotCalls } = createMinimalRouter({
      evaluateScript: async () => {
        evalEntered()
        return await evalGate
      },
    })

    const evalPromise = router.handleCommand({
      command: 'eval',
      id: 'eval-running',
      args: { tabId: 1, script: 'while (true) {}' },
    })
    await evalStarted
    expect(evalCalls).toHaveLength(1)

    expect(router.cancelCommand('eval-running')).toBe(true)
    // 运行中的 eval 使用 pin 后的真实 tabId 定向中断
    expect(cdpCalls).toEqual([{ tabId: 1, method: 'Runtime.terminateExecution', params: {} }])

    // 队列已脱钩：同 tab 的后继命令无需等待被中断的 eval
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)

    releaseEval({ province: '江西', timepoints: 24 })
    await evalPromise.catch(() => {})
    await Bun.sleep(0)

    const status = await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'eval-running' },
    })
    expect(status).toMatchObject({
      commands: [
        {
          id: 'eval-running',
          state: 'completed_late',
          result: { province: '江西', timepoints: 24 },
        },
      ],
    })
  })

  test('does not terminate an eval that is still queued', async () => {
    let releaseBlocker!: () => void
    let blockerEntered!: () => void
    const blockerStarted = new Promise<void>((resolve) => {
      blockerEntered = resolve
    })
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })

    const { router, cdpCalls, evalCalls } = createMinimalRouter({
      navigateTo: async () => {
        blockerEntered()
        await blockerGate
        return { navigated: true }
      },
    })

    const blocker = router.handleCommand({
      command: 'goto',
      id: 'blocker',
      args: { tabId: 1, url: 'https://example.com' },
    })
    await blockerStarted

    const queuedEval = router.handleCommand({
      command: 'eval',
      id: 'eval-queued',
      args: { tabId: 1, script: '1 + 1' },
    })
    // 给调度完整的执行机会：eval 仍应停在队列里，未真正开始
    await Bun.sleep(5)
    expect(evalCalls).toHaveLength(0)

    const cancelled = await router.handleCommand({
      command: 'command',
      args: { action: 'cancel', commandId: 'eval-queued' },
    })
    expect(cancelled).toMatchObject({ commandId: 'eval-queued', cancelled: true })
    expect(cdpCalls).toEqual([])

    releaseBlocker()
    await blocker
    await queuedEval.catch(() => {})
  })

  test('does not terminate a cancelled non-eval command', async () => {
    let releaseBlocker!: () => void
    let blockerEntered!: () => void
    const blockerStarted = new Promise<void>((resolve) => {
      blockerEntered = resolve
    })
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })

    const { router, cdpCalls } = createMinimalRouter({
      navigateTo: async () => {
        blockerEntered()
        await blockerGate
        return { navigated: true }
      },
    })

    const blocker = router.handleCommand({
      command: 'goto',
      id: 'goto-running',
      args: { tabId: 1, url: 'https://example.com' },
    })
    await blockerStarted

    expect(router.cancelCommand('goto-running')).toBe(true)
    expect(cdpCalls).toEqual([])

    releaseBlocker()
    await blocker.catch(() => {})
  })
})

describe('command router wait cancellation', () => {
  test('cancelling a running wait releases the tab queue and never completes late', async () => {
    const { waitWithTimeout } = createWaitFeature(stub<PageObserveDependencies>({}))
    let waitStarted!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    let waitSettled!: (error: unknown) => void
    const waitSettledPromise = new Promise<unknown>((resolve) => {
      waitSettled = resolve
    })
    const { router, snapshotCalls } = createMinimalRouter({
      waitWithTimeout: async (tabId, ms, context) => {
        waitStarted()
        try {
          return await waitWithTimeout(tabId as number, ms, context)
        } catch (error) {
          waitSettled(error)
          throw error
        }
      },
    })

    const pending = router.handleCommand({
      command: 'wait',
      id: 'wait-running',
      args: { tabId: 1, type: 'time', ms: 10_000 },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(router.cancelCommand('wait-running')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    const settled = await Promise.race([
      waitSettledPromise,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(settled).toMatchObject({ code: 'COMMAND_CANCELLED' })

    // 队列已和被取消的 wait 脱钩：同 tab 后继命令立即运行。
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)

    await Bun.sleep(20)
    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'wait-running' },
    })) as { commands: Array<Record<string, unknown>> }
    const entry = status.commands.find((command) => command.id === 'wait-running')
    expect(entry?.state).not.toBe('completed_late')
    expect(entry?.result).toBeUndefined()
  })

  test('media waitFor forwards the command context to the selector wait', async () => {
    let waitContext: CommandExecutionContext | undefined
    let waitStarted!: () => void
    let releaseWait!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    const { router } = createMinimalRouter({
      mediaList: async () => ({ media: [] }),
      waitSelector: async (_tabId, _frame, context) => {
        waitContext = context
        waitStarted()
        await waitGate
      },
    })

    const pending = router.handleCommand({
      command: 'media',
      id: 'media-wait',
      args: { tabId: 1, action: 'list', waitFor: 'article', selector: 'article' },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(waitContext?.cancelled).toBe(false)
    expect(router.cancelCommand('media-wait')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(waitContext?.cancelled).toBe(true)
    releaseWait()
    await Bun.sleep(0)
  })

  test('reload waitFor forwards the command context to the selector wait', async () => {
    let waitContext: CommandExecutionContext | undefined
    let waitStarted!: () => void
    let releaseWait!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    const { router } = createMinimalRouter({
      waitSelector: async (_tabId, _frame, context) => {
        waitContext = context
        waitStarted()
        await waitGate
      },
    })

    const pending = router.handleCommand({
      command: 'reload',
      id: 'reload-wait',
      args: { tabId: 1, waitFor: 'selector', selector: '#done' },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(waitContext?.cancelled).toBe(false)
    expect(router.cancelCommand('reload-wait')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(waitContext?.cancelled).toBe(true)
    releaseWait()
    await Bun.sleep(0)
  })
})

describe('command router console/errors tab isolation', () => {
  test('console returns all messages when no tab target is resolved', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'from tab 1', timestamp: 1, tabId: 1 },
      { type: 'error', text: 'from tab 2', timestamp: 2, tabId: 2 },
      { type: 'warn', text: 'no tab', timestamp: 3, tabId: null },
    )

    const result = await router.handleCommand({ command: 'console' })

    // 数据查询的过滤口径独立于页面操作目标：未解析出目标时仍是全局查询
    expect(result).toEqual({
      messages: [
        { type: 'log', text: 'from tab 1', timestamp: 1, tabId: 1 },
        { type: 'error', text: 'from tab 2', timestamp: 2, tabId: 2 },
        { type: 'warn', text: 'no tab', timestamp: 3, tabId: null },
      ],
      pagination: singlePageInfo(3),
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('console clear empties every tab buffer when no tab target is resolved', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
      { type: 'log', text: 'no tab msg', timestamp: 3, tabId: null },
    )

    const result = await router.handleCommand({ command: 'console', args: { action: 'clear' } })

    expect(result).toMatchObject({ cleared: 3 })
    expect(state.session.consoleMessages).toEqual([])
  })

  test('console clear only drops the target tab buffer when a tab resolves', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
    )

    const result = await router.handleCommand({
      command: 'console',
      args: { action: 'clear', tabId: 2 },
    })

    expect(result).toMatchObject({ cleared: 1 })
    expect(
      state.session.consoleMessages.map((message) => (message as { text: string }).text),
    ).toEqual(['tab1 msg'])
  })

  test('network requests keeps the global scope without a tab target and filters across tabs with one', async () => {
    const { router, state, listRequestsCalls } = createMinimalRouter()
    state.targeting.targetTabId = null

    await router.handleCommand({ command: 'network', args: { action: 'requests' } })
    await router.handleCommand({ command: 'network', args: { action: 'requests', tabId: 2 } })

    // 未解析出目标时不注入 tabId 过滤（全局），显式指定时按该 tab 过滤
    expect(listRequestsCalls[0]).not.toHaveProperty('tabId')
    expect(listRequestsCalls[1]).toMatchObject({ tabId: 2 })
  })

  test('network requests reports its cross-tab scope alongside the resolved fallback tab', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.targetTabId = null

    const global = await router.handleCommand({ command: 'network', args: { action: 'requests' } })
    const scoped = await router.handleCommand({
      command: 'network',
      args: { action: 'requests', tabId: 2 },
    })
    const forcedGlobal = await router.handleCommand({
      command: 'network',
      args: { action: 'requests', tabId: 2, allTabs: true },
    })

    expect(global).toMatchObject({ scope: { allTabs: true, targetTabId: 1 } })
    expect(scoped).toMatchObject({ scope: { allTabs: false, tabId: 2 } })
    // --all-tabs 显式跨 tab 时 scope 必须与过滤行为一致，同时保留当前目标 id
    expect(forcedGlobal).toMatchObject({ scope: { allTabs: true, targetTabId: 2 } })
  })

  test('console filters messages by explicit tabId', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
    )

    const result = await router.handleCommand({ command: 'console', args: { tabId: 2 } })

    expect(result).toEqual({
      messages: [{ type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 }],
      pagination: singlePageInfo(1),
      meta: explicitTabMeta(),
    })
  })

  test('console resolves handle to its tab id for filtering', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.tabIdsByHandle.set('t7', 7)
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab7 msg', timestamp: 1, tabId: 7 },
      { type: 'log', text: 'tab1 msg', timestamp: 2, tabId: 1 },
    )

    const result = await router.handleCommand({ command: 'console', args: { handle: 't7' } })

    expect(result).toEqual({
      messages: [{ type: 'log', text: 'tab7 msg', timestamp: 1, tabId: 7 }],
      pagination: singlePageInfo(1),
      meta: explicitTabMeta(),
    })
  })

  test('console folds consecutive identical messages with repeatCount', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'same', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 2, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 3, tabId: 1 },
      { type: 'log', text: 'other', timestamp: 4, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 5, tabId: 1 },
    )

    const result = await router.handleCommand({ command: 'console', args: { tabId: 1 } })

    expect(result).toEqual({
      messages: [
        { type: 'log', text: 'same', timestamp: 3, tabId: 1, repeatCount: 3 },
        { type: 'log', text: 'other', timestamp: 4, tabId: 1 },
        { type: 'log', text: 'same', timestamp: 5, tabId: 1 },
      ],
      pagination: singlePageInfo(3),
      meta: explicitTabMeta(),
    })
    // 折叠不改动原始数组，只影响返回快照
    expect(state.session.consoleMessages).toHaveLength(5)
  })

  test('errors are filtered by tab and not folded', async () => {
    const { router, state } = createMinimalRouter()
    state.session.pageErrors.push(
      { error: 'boom', url: 'https://a', timestamp: 1, tabId: 1 },
      { error: 'boom', url: 'https://a', timestamp: 2, tabId: 1 },
      { error: 'boom', url: 'https://b', timestamp: 3, tabId: 2 },
    )

    const result = await router.handleCommand({ command: 'errors', args: { tabId: 1 } })

    expect(result).toEqual({
      errors: [
        { error: 'boom', url: 'https://a', timestamp: 1, tabId: 1 },
        { error: 'boom', url: 'https://a', timestamp: 2, tabId: 1 },
      ],
      pagination: singlePageInfo(2),
      meta: explicitTabMeta(),
    })
  })
})

describe('command router list pagination', () => {
  test('console paginates after tab filtering with hasNextPage flags', async () => {
    const { router, state } = createMinimalRouter()
    for (let index = 1; index <= 5; index += 1) {
      state.session.consoleMessages.push({
        type: 'log',
        text: `msg ${index}`,
        timestamp: index,
        tabId: 1,
      })
    }

    const first = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 2, pageIdx: 0 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }

    expect(first.messages.map((message) => (message as { text: string }).text)).toEqual([
      'msg 1',
      'msg 2',
    ])
    expect(first.pagination).toMatchObject({
      currentPage: 0,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: false,
      startIndex: 0,
      endIndex: 2,
      invalidPage: false,
    })
    expect(first.pagination.nextCursor).toBeString()

    const middle = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 2, pageIdx: 1 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }
    expect(middle.messages.map((message) => (message as { text: string }).text)).toEqual([
      'msg 3',
      'msg 4',
    ])
    expect(middle.pagination).toMatchObject({
      currentPage: 1,
      hasNextPage: true,
      hasPreviousPage: true,
      startIndex: 2,
      endIndex: 4,
      invalidPage: false,
    })
  })

  test('console filters level before folding and paginating results', async () => {
    const { router, state } = createMinimalRouter()
    for (const [index, type] of ['log', 'error', 'debug', 'warning', 'log'].entries()) {
      state.session.consoleMessages.push({
        type,
        text: `msg ${index + 1}`,
        timestamp: index + 1,
        tabId: 1,
      })
    }

    const first = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, level: 'warning', pageSize: 1, pageIdx: 0 },
    })) as { messages: Array<{ type: string }>; pagination: Record<string, unknown> }
    expect(first.messages.map((message) => message.type)).toEqual(['error'])
    expect(first.pagination).toMatchObject({ totalPages: 2, hasNextPage: true, endIndex: 1 })

    const second = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, level: 'warning', pageSize: 1, pageIdx: 1 },
    })) as { messages: Array<{ type: string }>; pagination: Record<string, unknown> }
    expect(second.messages.map((message) => message.type)).toEqual(['warning'])
    expect(second.pagination).toMatchObject({
      currentPage: 1,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
      endIndex: 2,
    })
  })

  test('console falls back to the first page with invalidPage for an out-of-range pageIdx', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'only msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'other tab', timestamp: 2, tabId: 2 },
    )

    const result = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 1, pageIdx: 9 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }

    // 越界不报错：回退第一页，只含 tabId=1 过滤后的消息
    expect(result.messages.map((message) => (message as { text: string }).text)).toEqual([
      'only msg',
    ])
    expect(result.pagination).toEqual({
      currentPage: 0,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
      startIndex: 0,
      endIndex: 1,
      invalidPage: true,
    })
  })

  test('errors paginate after the tabId filter', async () => {
    const { router, state } = createMinimalRouter()
    state.session.pageErrors.push(
      { error: 'tab1 a', url: null, timestamp: 1, tabId: 1 },
      { error: 'tab2 x', url: null, timestamp: 2, tabId: 2 },
      { error: 'tab1 b', url: null, timestamp: 3, tabId: 1 },
    )

    const result = (await router.handleCommand({
      command: 'errors',
      args: { tabId: 1, pageSize: 1, pageIdx: 1 },
    })) as { errors: unknown[]; pagination: Record<string, unknown> }

    expect(result.errors.map((error) => (error as { error: string }).error)).toEqual(['tab1 b'])
    expect(result.pagination).toEqual({
      currentPage: 1,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
      startIndex: 1,
      endIndex: 2,
      invalidPage: false,
    })
  })
})

describe('command router window/downloads/dialog-auto routing', () => {
  function defineGlobalValue(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    })
  }

  test('window new remembers the new tab as the command target', async () => {
    const originalChrome = globalThis.chrome
    defineGlobalValue('chrome', {
      runtime: { lastError: undefined },
      windows: {
        // chrome.js 的 runChromeCallback 通过回调收结果，mock 必须显式调用 callback
        create: (_createData: unknown, callback: (window: unknown) => void) => {
          callback({ id: 10, tabs: [{ id: 5 }] })
        },
      },
    })

    try {
      const { router, state } = createMinimalRouter()
      const result = (await router.handleCommand({
        command: 'window',
        args: { action: 'new' },
      })) as { windowId: number; tabId: number }

      expect(result).toMatchObject({ windowId: 10, tabId: 5 })
      // 新窗口的第一个 tab 成为后续命令的默认目标
      expect(state.targeting.targetTabId).toBe(5)
    } finally {
      defineGlobalValue('chrome', originalChrome)
    }
  })

  test('validates and forwards download retry options with the original deadline', async () => {
    const calls: Record<string, unknown>[] = []
    const { router } = createMinimalRouter({
      download: async (args) => {
        calls.push(args)
        return {}
      },
    })
    const deadlineAt = new Date(Date.now() + 10_000).toISOString()
    for (const retries of [0, 5]) {
      await router.handleCommand({
        command: 'download',
        id: `retry_${retries}`,
        deadlineAt,
        args: {
          url: 'https://example.com/file',
          outputPath: '/tmp/file',
          retries,
          retryDelayMs: 17,
        },
      })
      expect(calls.at(-1)).toMatchObject({
        url: 'https://example.com/file',
        retries,
        retryDelayMs: 17,
        requestId: `retry_${retries}`,
        deadlineAt,
      })
      expect(calls.at(-1)!.context).toBeDefined()
    }
    for (const args of [{ retries: 6 }, { retryDelayMs: 60_001 }, { retries: 1.5 }]) {
      await expect(
        router.handleCommand({
          command: 'download',
          args: { url: 'https://example.com/file', outputPath: '/tmp/file', ...args },
        }),
      ).rejects.toThrow()
    }
    expect(calls).toHaveLength(2)
  })

  test('downloads list defaults to the first page and passes pagination through', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'downloads',
      args: { action: 'list', pageIdx: 2, pageSize: 10 },
    })) as { downloads: unknown[]; total: number }

    expect(result).toMatchObject({ downloads: [], total: 0 })
    expect(downloadsCalls).toContainEqual({ method: 'list', args: [2, 10] })
  })

  test('downloads without an action falls back to list', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    await router.handleCommand({ command: 'downloads', args: {} })

    expect(downloadsCalls.some((call) => call.method === 'list')).toBe(true)
  })

  test('downloads clear empties the buffer through the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'downloads',
      args: { action: 'clear' },
    })) as { cleared: number }

    expect(result).toMatchObject({ cleared: 0 })
    expect(downloadsCalls).toContainEqual({ method: 'clear', args: [] })
  })

  test('downloads control actions forward the positive integer id to the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      const result = (await router.handleCommand({
        command: 'downloads',
        args: { action, id: 7 },
      })) as { id: number; action: string }
      expect(result).toMatchObject({ id: 7, action })
    }

    expect(downloadsCalls).toEqual([
      { method: 'pause', args: [7] },
      { method: 'resume', args: [7] },
      { method: 'cancel', args: [7] },
      { method: 'remove-file', args: [7] },
    ])
  })

  test('downloads control actions reject missing or invalid ids before reaching the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    for (const args of [
      { action: 'pause' },
      { action: 'resume', id: 0 },
      { action: 'cancel', id: -1 },
      { action: 'remove-file', id: 1.5 },
    ]) {
      await expect(router.handleCommand({ command: 'downloads', args })).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }

    expect(downloadsCalls).toHaveLength(0)
  })

  test('dialog auto without enabled queries the current flag', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'dialog',
      args: { action: 'auto' },
    })) as { autoAccept: boolean }

    expect(result).toMatchObject({ autoAccept: true })
  })

  test('dialog auto with enabled updates the runtime flag', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'dialog',
      args: { action: 'auto', enabled: false },
    })) as { autoAccept: boolean }

    expect(result).toMatchObject({ autoAccept: false })
  })
})

describe('observer and asynchronous network routing', () => {
  test('passes search continuation to the domain', async () => {
    const { router, searchCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'search', args: { query: 'x', startLine: 201 } })
    expect(searchCalls[0]?.options).toMatchObject({ startLine: 201 })
  })

  test('requires uniqueness only for actions without an explicit position', async () => {
    const options: unknown[] = []
    const { router } = createMinimalRouter({
      findSemanticTarget: async (_tab, opts) => {
        options.push(opts)
        return { match: { ref: '@e1' } }
      },
    })
    for (const args of [
      { action: 'locate' },
      { action: 'text' },
      { action: 'click' },
      { action: 'click', position: 'first' },
    ]) {
      await router.handleCommand({
        command: 'find',
        args: { strategy: 'text', query: 'x', ...args },
      })
    }
    expect(options.map((option) => (option as { requireUnique: boolean }).requireUnique)).toEqual([
      false,
      false,
      true,
      false,
    ])
  })

  test('awaits asynchronous request details and preserves errors and result metadata', async () => {
    const { router } = createMinimalRouter({
      getRequestDetail: async () => {
        await Bun.sleep(1)
        return { requestId: 'r1', body: 'loaded' }
      },
    })
    await expect(
      router.handleCommand({ command: 'network', args: { action: 'request', requestId: 'r1' } }),
    ).resolves.toMatchObject({ body: 'loaded', meta: expect.any(Object) })
    const failing = createMinimalRouter({
      getRequestDetail: async () => {
        throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' })
      },
    })
    await expect(
      failing.router.handleCommand({
        command: 'network',
        args: { action: 'request', requestId: 'r1' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('batch cancellation lifecycle', () => {
  for (const mode of ['cancel', 'reset', 'deadline'] as const) {
    test(`${mode} stops nested steps and retries after an in-flight operation`, async () => {
      let release!: () => void
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      let calls = 0
      const { router, navigateCalls } = createMinimalRouter({
        snapshotTab: async () => {
          calls++
          started()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          throw new Error('late failure')
        },
      })
      const pending = router.handleCommand({
        id: 'cancel-batch',
        command: 'batch',
        ...(mode === 'deadline' ? { deadlineAt: new Date(Date.now() + 40).toISOString() } : {}),
        args: {
          continueOnError: true,
          retries: 1,
          steps: [
            {
              command: 'batch',
              args: {
                continueOnError: true,
                retries: 2,
                steps: ['snapshot', { command: 'goto', args: { url: 'https://nested.example' } }],
              },
            },
            { command: 'goto', args: { url: 'https://outer.example' } },
          ],
        },
      })
      const outcome = pending.catch((error) => error)
      await entered
      if (mode === 'cancel') expect(router.cancelCommand('cancel-batch')).toBe(true)
      if (mode === 'reset') {
        await router.handleCommand({
          command: 'command',
          args: { action: 'reset', queueKey: 'default' },
        })
      }
      if (mode === 'deadline') {
        // 等 deadline 真正结算后再释放卡住的 snapshot，避免高并发下定时器晚于固定 sleep
        expect(await outcome).toMatchObject({ code: 'COMMAND_DEADLINE_EXCEEDED', retryable: false })
        release()
      } else {
        release()
        expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      }
      await Bun.sleep(10)
      expect(calls).toBe(1)
      expect(navigateCalls).toHaveLength(0)
      await expect(router.handleCommand({ command: 'status' })).resolves.toMatchObject({
        connected: true,
      })
    })
  }

  test('cancel during retry delay never starts another attempt or next step', async () => {
    let calls = 0
    const { router, navigateCalls } = createMinimalRouter({
      snapshotTab: async () => {
        calls++
        throw new Error('retry me')
      },
    })
    const pending = router.handleCommand({
      id: 'retry-delay',
      command: 'batch',
      args: {
        retries: 2,
        retryDelayMs: 40,
        continueOnError: true,
        steps: ['snapshot', { command: 'goto', args: { url: 'https://next.example' } }],
      },
    })
    const outcome = pending.catch((error) => error)
    await Bun.sleep(10)
    expect(calls).toBe(1)
    expect(router.cancelCommand('retry-delay')).toBe(true)
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(60)
    expect(calls).toBe(1)
    expect(navigateCalls).toHaveLength(0)
  })

  test('cancelled successful step cannot start the following step', async () => {
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const { router, navigateCalls } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { done: true }
      },
    })
    const outcome = router
      .handleCommand({
        id: 'success-cancel',
        command: 'batch',
        args: {
          steps: ['snapshot', { command: 'goto', args: { url: 'https://next.example' } }],
        },
      })
      .catch((error) => error)
    await entered
    router.cancelCommand('success-cancel')
    release()
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(10)
    expect(navigateCalls).toHaveLength(0)
  })
})

describe('stale tab handle errors', () => {
  test('createStaleTabHandleError carries a machine-readable code and guidance', () => {
    const error = createStaleTabHandleError('t99')

    expect(error).toMatchObject({
      message: 'tab not found: t99',
      code: 'STALE_TAB_HANDLE',
      suggestedAction: 'Run tab list to see open tabs and refresh handles.',
    })
  })

  test('stale tab handle errors propagate through the command path unchanged', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async () => {
        throw createStaleTabHandleError('t99')
      },
    })

    await expect(
      router.handleCommand({ command: 'tab.select', args: { handle: 't99' } }),
    ).rejects.toMatchObject({
      code: 'STALE_TAB_HANDLE',
      suggestedAction: 'Run tab list to see open tabs and refresh handles.',
    })
  })
})

describe('tab select visibility recovery', () => {
  // tab.select 走 chrome.tabs.update/windows.update 的回调封装，mock 必须同步回调；
  // 记录窗口 updateInfo 并允许模拟拒绝，用于验证恢复窗口的语义与 best-effort 容错
  function installChromeTabUpdateStub(
    tab: { id: number; windowId: number },
    options: {
      rejectWindowUpdate?: boolean
      hangWindowUpdate?: boolean
      rejectWindowGet?: boolean
      hangWindowGet?: boolean
      windowState?: string
    } = {},
  ): { windowUpdates: Array<{ windowId: number; info: unknown }>; restore: () => void } {
    const originalChrome = globalThis.chrome
    const windowUpdates: Array<{ windowId: number; info: unknown }> = []
    // 复用一个 runtime 对象：拒绝窗口更新时在回调前注入 lastError，模拟真实 API 失败路径
    const runtime: { lastError?: { message: string } } = {}
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        runtime,
        tabs: {
          update: (_tabId: number, _props: unknown, callback: (value: unknown) => void) => {
            callback(tab)
          },
        },
        windows: {
          get: (_windowId: number, callback: (value: unknown) => void) => {
            if (options.hangWindowGet) return
            if (options.rejectWindowGet) runtime.lastError = { message: 'window unavailable' }
            callback({ id: tab.windowId, state: options.windowState ?? 'minimized' })
            // 真实 lastError 只在本次回调内有效，避免污染后续 windows.update 调用
            if (options.rejectWindowGet) delete runtime.lastError
          },
          update: (windowId: number, info: unknown, callback: (value: unknown) => void) => {
            windowUpdates.push({ windowId, info })
            if (options.hangWindowUpdate) return
            if (options.rejectWindowUpdate) runtime.lastError = { message: 'window unavailable' }
            callback({ id: tab.windowId })
          },
        },
      },
    })
    const restore = () => {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalChrome,
      })
    }
    return { windowUpdates, restore }
  }

  test('restores and focuses the selected tab window without CDP calls', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub({ id: 2, windowId: 7 })
    try {
      const { router, cdpCalls } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      // focused 不会还原最小化窗口，必须同时 state:'normal'，否则 document 仍是 hidden
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true, state: 'normal' } }])
      // 置前不再经过 CDP：调试器超时不会拖住 tab.select
      expect(cdpCalls).toEqual([])
    } finally {
      restore()
    }
  })

  test('keeps the tab selected when the window update is rejected', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { rejectWindowUpdate: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      // 窗口恢复失败只影响可见性，tab 选择本身仍然完成
      expect(windowUpdates).toHaveLength(1)
      expect(result).toMatchObject({ selected: true, tab: expect.objectContaining({ id: 2 }) })
    } finally {
      restore()
    }
  })

  test('restores a minimized window with focused and normal state', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'minimized' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true, state: 'normal' } }])
    } finally {
      restore()
    }
  })

  test('focuses a maximized window without restoring it to normal', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'maximized' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      // 最大化窗口只置前，不发送 state:'normal'，避免退出最大化
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
      expect(windowUpdates[0]?.info).not.toHaveProperty('state')
    } finally {
      restore()
    }
  })

  test('focuses a normal window without changing its state', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'normal' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
    } finally {
      restore()
    }
  })

  test('does not send normal state when reading the window fails', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { rejectWindowGet: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true, tab: expect.objectContaining({ id: 2 }) })
      // 状态未知时仍 best effort 置前，但不能误发 state:'normal'
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
    } finally {
      restore()
    }
  })

  test('does not send normal state and still selects when reading the window hangs', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { hangWindowGet: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })
      const startedAt = Date.now()

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
      expect(result).toMatchObject({
        selected: true,
        warnings: ['window state not confirmed'],
      })
      expect(Date.now() - startedAt).toBeLessThan(2500)
    } finally {
      restore()
    }
    // 真实计时器要等满 1.5s 的窗口读取超时：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('keeps the tab selected when the window update never calls back', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { hangWindowUpdate: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })
      const startedAt = Date.now()

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(windowUpdates).toHaveLength(1)
      expect(result).toMatchObject({
        selected: true,
        warnings: ['window focus not confirmed'],
      })
      // 不能被永不回调的 chrome.windows.update 拖到 relay 30s 死线
      expect(Date.now() - startedAt).toBeLessThan(2500)
    } finally {
      restore()
    }
    // 真实计时器要等满 1.5s 的窗口更新超时：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)
})

describe('command target pinning', () => {
  test('applies a handle target to the page action and to meta', async () => {
    // 生产环境 getTargetTab 对无法解析的目标回落到当前 targetTabId，
    // 这里用同样的回落规则暴露"handle 只进 meta、页面动作仍打当前 tab"的缺陷
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({
        id: typeof tabId === 'number' ? tabId : 1,
      }),
    })
    state.targeting.targetTabId = 1
    // 生产环境 getOrCreateTabHandle 同时维护两个方向的映射
    state.targeting.tabHandles.set(2, 't2')
    state.targeting.tabIdsByHandle.set('t2', 2)

    const result = await router.handleCommand({
      command: 'click',
      args: { handle: 't2', selector: '#ok' },
    })

    expect(clickCalls).toEqual([{ tabId: 2, selector: '#ok' }])
    expect(result).toMatchObject({
      found: true,
      selector: '#ok',
      meta: {
        tabId: 2,
        tabHandle: 't2',
        target: { tabId: 2, handle: 't2', explicit: true },
      },
    })
  })

  test('keeps the pinned tab when the target tab changes while the command is queued', async () => {
    let releaseStuck!: () => void
    const { router, state, snapshotCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({ id: typeof tabId === 'number' ? tabId : 1 }),
      navigateTo: async (tabId: unknown, url: string) => {
        if (url === 'https://stuck') {
          await new Promise<void>((resolve) => {
            releaseStuck = resolve
          })
        }
        return { navigated: true, tabId, url }
      },
    })
    state.targeting.targetTabId = 1

    const stuck = router
      .handleCommand({ command: 'goto', args: { url: 'https://stuck' } })
      .catch(() => undefined)
    await Bun.sleep(5)
    // 无显式目标的命令按入队时的 targetTabId=1 排队
    const queued = router.handleCommand({ command: 'snapshot' })
    await Bun.sleep(5)

    // 生产环境执行过 tab 2 的命令后 targetTabId 会变成 2（getTargetTab 会 rememberTargetTab）
    await router.handleCommand({
      command: 'snapshot',
      args: { tabId: 2 },
    })
    state.targeting.targetTabId = 2
    releaseStuck()

    const queuedResult = (await queued) as { meta: Record<string, unknown> }
    await stuck
    // 最后一条是无显式目标、排队等待的那次 snapshot
    expect(snapshotCalls.at(-1)?.tabId).toBe(1)
    expect(queuedResult.meta.tabId).toBe(1)
  })

  test('reports a stale handle instead of silently acting on the current tab', async () => {
    // t99 会先派生回 tabId 99（SW 重启后句柄映射为空时也能解析），
    // 真正判定"已失效"的是浏览器侧的 tab 存在性校验，这里用同一个契约模拟。
    const { router, state, clickCalls } = createMinimalRouter({
      clickSelector: async (tabId?: unknown) => {
        if (tabId === 99) throw createStaleTabHandleError(asTabInput(tabId))
        return { clicked: true }
      },
    })
    state.targeting.targetTabId = 1

    await expect(
      router.handleCommand({ command: 'click', args: { handle: 't99', selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    // 目标钉在 t99 上，没有静默回落到当前 tab 1
    expect(clickCalls).toEqual([{ tabId: 99, selector: '#ok' }])
  })

  test('pins each batch step when the step starts instead of pinning the whole batch', async () => {
    // page-input 内部在 focus 与 insert/Enter 之间会重新解析目标；
    // 可变变量模拟 step 执行期间另一条命令把 target 改成了 tab 2
    let currentTargetTabId: number | null = 1
    const resolvedTargets: Array<{ atFocus: unknown; atInsert: unknown }> = []
    const { router } = createMinimalRouter({
      typeIntoSelector: async (tabId: unknown) => {
        const atFocus = tabId ?? currentTargetTabId
        currentTargetTabId = 2
        resolvedTargets.push({ atFocus, atInsert: tabId ?? currentTargetTabId })
        return { found: true, selector: '#q', typed: true }
      },
    })

    await router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'type', args: { selector: '#q', value: 'hi', submit: true } }] },
    })

    // step 开始时固定为 tab 1：focus 与后续输入/Enter 都留在 tab 1
    expect(resolvedTargets).toEqual([{ atFocus: 1, atInsert: 1 }])
  })

  test('lets a batch step that follows tab.select act on the newly selected tab', async () => {
    const originalChrome = globalThis.chrome
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        runtime: { lastError: undefined },
        tabs: {
          update: (_tabId: number, _props: unknown, callback: (tab: unknown) => void) => {
            callback({ id: 2, windowId: 1 })
          },
        },
        windows: {
          get: (_windowId: number, callback: (window: unknown) => void) => {
            callback({ id: 1, state: 'normal' })
          },
          update: (_windowId: number, _info: unknown, callback: (window: unknown) => void) => {
            callback({ id: 1 })
          },
        },
      },
    })

    try {
      // 未指定目标时按当前 targetTabId 回落，模拟生产环境 loadTargetTab 的解析顺序
      const harness = createMinimalRouter({
        getTargetTab: async (tabId?: unknown) => ({
          id:
            typeof tabId === 'number'
              ? tabId
              : tabId === 't2'
                ? 2
                : (harness.state.targeting.targetTabId ?? 1),
        }),
      })
      const { router, typeCalls } = harness
      harness.state.targeting.targetTabId = 1
      harness.state.targeting.tabHandles.set(2, 't2')
      harness.state.targeting.tabIdsByHandle.set('t2', 2)

      await router.handleCommand({
        command: 'batch',
        args: {
          steps: [
            { command: 'tab.select', args: { handle: 't2' } },
            { command: 'type', args: { selector: '#q', value: 'hi' } },
          ],
        },
      })

      // 固定发生在每个 step 自己的执行前，因此后续 step 用的是 tab.select 之后的 target
      expect(typeCalls).toEqual([{ tabId: 2, selector: '#q', value: 'hi', submit: false }])
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalChrome,
      })
    }
  })

  test('re-checks the dialog on the fixed tab right before a queued command runs', async () => {
    let releaseStuck!: () => void
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({ id: typeof tabId === 'number' ? tabId : 1 }),
      navigateTo: async (tabId: unknown, url: string) => {
        if (url === 'https://stuck') {
          await new Promise<void>((resolve) => {
            releaseStuck = resolve
          })
        }
        return { navigated: true, tabId, url }
      },
    })
    state.targeting.targetTabId = 1

    const stuck = router
      .handleCommand({ command: 'goto', args: { url: 'https://stuck' } })
      .catch(() => undefined)
    await Bun.sleep(5)
    const queued = router.handleCommand({ command: 'click', args: { selector: '#ok' } })
    await Bun.sleep(5)

    // 入队时没有对话框，排队期间页面弹出 confirm
    state.session.dialogs.set(1, openConfirmDialog(1))
    releaseStuck()

    await expect(queued).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await stuck
    expect(clickCalls).toEqual([])
  })
})

describe('raw CDP command', () => {
  test('forwards tab-scoped methods, params and results', async () => {
    const { router, cdpCalls } = createMinimalRouter({
      getTargetTab: async () => ({ id: 7 }),
      sendDebuggerCommand: async () => ({ value: 42 }),
    })
    const result = await router.handleCommand({
      command: 'cdp',
      args: {
        tabId: 7,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7', returnByValue: true },
      },
    })
    expect(cdpCalls).toEqual([
      {
        tabId: 7,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7', returnByValue: true },
      },
    ])
    expect(result).toMatchObject({ method: 'Runtime.evaluate', result: { value: 42 } })
  })

  test('propagates debugger failures', async () => {
    const failure = Object.assign(new Error('CDP failed'), { code: 'CDP_ERROR' })
    const { router } = createMinimalRouter({
      sendDebuggerCommand: async () => {
        throw failure
      },
    })
    await expect(
      router.handleCommand({ command: 'cdp', args: { method: 'Runtime.enable' } }),
    ).rejects.toBe(failure)
  })
})

describe('coordinate mouse and drop routing', () => {
  test('forwards drop data and frame targets', async () => {
    const { router, dropCalls } = createMinimalRouter()
    await router.handleCommand({
      command: 'drop',
      args: {
        selector: '#drop',
        frame: '@f1',
        data: { 'text/plain': 'hello' },
        files: [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      },
    })
    expect(dropCalls[0]!.args.slice(0, 5)).toEqual([
      1,
      '#drop',
      { 'text/plain': 'hello' },
      [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      '@f1',
    ])
  })

  test('forwards coordinates, button and wheel deltas', async () => {
    const { router, mouseCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'mousemove', args: { x: 10, y: 20 } })
    await router.handleCommand({ command: 'mousedown', args: { button: 'right' } })
    await router.handleCommand({ command: 'mousewheel', args: { deltaX: 0, deltaY: 100 } })
    await router.handleCommand({ command: 'mouseup', args: {} })
    expect(mouseCalls.map((call) => call.method)).toEqual(['move', 'button', 'wheel', 'button'])
    expect(mouseCalls[0]!.args.slice(1, 3)).toEqual([10, 20])
    expect(mouseCalls[1]!.args.slice(1, 3)).toEqual([true, 'right'])
    expect(mouseCalls[2]!.args.slice(1, 3)).toEqual([0, 100])
    expect(mouseCalls[3]!.args.slice(1, 3)).toEqual([false, 'left'])
  })
})

describe('element tooling routing', () => {
  test('forwards locator and highlight targets', async () => {
    const { router, elementToolCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'locator', args: { selector: '@e1', frame: '@f1' } })
    await router.handleCommand({
      command: 'highlight',
      args: { selector: '@e1', style: '2px solid red', frame: '@f1' },
    })
    expect(elementToolCalls[0]).toMatchObject({ method: 'locator' })
    expect(elementToolCalls[0]!.args.slice(1, 3)).toEqual(['@e1', '@f1'])
    expect(elementToolCalls[1]).toMatchObject({ method: 'highlight' })
    expect(elementToolCalls[1]!.args.slice(1, 5)).toEqual(['@e1', '2px solid red', false, '@f1'])
  })
})

describe('command router snapshot limits', () => {
  test('forwards the requested element limit to the page observer', async () => {
    const { router, snapshotCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', args: { limit: 60 } })

    expect(snapshotCalls).toHaveLength(1)
    expect(snapshotCalls[0]?.options).toMatchObject({ limit: 60, responseFormat: 'concise' })
  })
})

describe('workspace tab group display control', () => {
  test('reports group status without requiring a workspace', async () => {
    const { router } = createMinimalRouter()

    // groups 是 profile 级开关：没有 workspace 上下文（--no-workspace）时也必须可查询
    const result = await router.handleCommand({
      command: 'workspace',
      args: { action: 'groups' },
    })

    expect(result).toMatchObject({ enabled: false, available: false, groups: [] })
  })

  test('keeps requiring a workspace for the ownership actions', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'workspace', args: { action: 'current' } }),
    ).rejects.toThrow('requires a workspace')
  })
})

describe('command history diagnostics', () => {
  test('forwards requestedAt and receivedAt into the recorded history', async () => {
    const { router } = createMinimalRouter()
    const requestedAt = '2026-11-17T07:24:24.893Z'
    await router.handleCommand({
      command: 'snapshot',
      id: 'timed-router',
      requestedAt,
      args: { tabId: 1 },
    })

    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'timed-router' },
    })) as { commands: Array<Record<string, unknown>> }

    expect(status.commands[0]).toMatchObject({ id: 'timed-router', requestedAt })
    // receivedAt 由扩展收到命令时生成；只断言存在且可解析，不依赖它与 requestedAt 的时钟大小关系
    const receivedAt = status.commands[0]?.receivedAt
    expect(receivedAt).toBeString()
    expect(Number.isNaN(Date.parse(receivedAt as string))).toBe(false)
  })

  test('distinguishes an evicted command id from an unknown id', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const commands = Array.from({ length: 501 }, (_, index) => ({
      id: `hist-${index}`,
      key: 'tab:1',
      command: 'snapshot',
      workspace: null,
      state: 'completed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: null,
    }))
    const storage = {
      get: async () => ({ 'autobrowser.command-history.v1': { commands } }),
      set: async () => {},
    }
    const { router } = createMinimalRouter({ commandQueueStorage: storage })

    const evicted = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'hist-0' },
    })) as Record<string, unknown>
    expect(evicted).toMatchObject({
      commands: [],
      total: 0,
      evicted: true,
      diagnostics: {
        historyLimit: 500,
        lateResultLimit: 25,
        evictedCount: 1,
        lastRestoreError: null,
      },
    })
    expect(evicted.pagination).toBeDefined()

    const kept = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'hist-1' },
    })) as Record<string, unknown>
    expect(kept).toMatchObject({ total: 1, evicted: false })

    const unknown = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'never-seen' },
    })) as Record<string, unknown>
    expect(unknown).toMatchObject({ total: 0, evicted: false })

    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: unknown[]; total: number; diagnostics: Record<string, unknown> }
    // list 仍保持原来的 commands/total 契约，只额外附带诊断
    expect(list.total).toBe(500)
    expect(list.commands.length).toBeGreaterThan(0)
    expect(list.commands.length).toBeLessThanOrEqual(500)
    expect(list.diagnostics).toMatchObject({ restoredCount: 500, evictedCount: 1 })
  })

  test('waits for command queue restoration before cancelling a queued command', async () => {
    let releaseGet!: (value: Record<string, unknown>) => void
    const getGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseGet = resolve
    })
    const { router } = createMinimalRouter({
      commandQueueStorage: {
        get: () => getGate,
        set: async () => {},
      },
    })

    // 恢复未完成：普通命令的 enqueue 被 restoration 阻塞，尚未进入 itemsById
    const queued = router.handleCommand({
      command: 'snapshot',
      id: 'queued-during-restore',
      args: { tabId: 5 },
    })
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    )
    let cancelSettled = false
    const cancelOutcome = router
      .handleCommand({
        command: 'command',
        args: { action: 'cancel', commandId: 'queued-during-restore' },
      })
      .then((value) => {
        cancelSettled = true
        return { ok: true as const, value }
      })
    await Bun.sleep(5)
    // 旧实现不 await ready：这里会在恢复前立即返回 cancelled:false
    expect(cancelSettled).toBe(false)

    releaseGet({ 'autobrowser.command-history.v1': { commands: [] } })
    const cancelled = await cancelOutcome
    expect(cancelled.ok).toBe(true)
    if (cancelled.ok) {
      expect(cancelled.value).toMatchObject({
        commandId: 'queued-during-restore',
        cancelled: true,
      })
    }
    expect(await queuedOutcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
  })

  test('waits for command queue restoration before resetting a queued command', async () => {
    let releaseGet!: (value: Record<string, unknown>) => void
    const getGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseGet = resolve
    })
    const { router } = createMinimalRouter({
      commandQueueStorage: {
        get: () => getGate,
        set: async () => {},
      },
    })

    const queued = router.handleCommand({
      command: 'snapshot',
      id: 'queued-reset-during-restore',
      args: { tabId: 5 },
    })
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    )
    let resetSettled = false
    const resetOutcome = router
      .handleCommand({
        command: 'command',
        args: { action: 'reset', queueKey: 'tab:5' },
      })
      .then((value) => {
        resetSettled = true
        return value
      })
    await Bun.sleep(5)
    expect(resetSettled).toBe(false)

    releaseGet({ 'autobrowser.command-history.v1': { commands: [] } })
    await expect(resetOutcome).resolves.toMatchObject({ queueKey: 'tab:5', cancelled: 1 })
    expect(await queuedOutcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
  })
})

describe('command list ordering and tab scope', () => {
  test('sorts newest first and scopes the list to one tab', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab1-a', args: { tabId: 1 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab2-a', args: { tabId: 2 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab1-b', args: { tabId: 1 } })

    const newest = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(newest.total).toBe(3)
    expect(newest.commands.map((entry) => entry.id)).toEqual([
      'cmd-tab1-b',
      'cmd-tab2-a',
      'cmd-tab1-a',
    ])

    const scoped = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forTab: 't2' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(scoped.total).toBe(1)
    expect(scoped.commands[0]?.id).toBe('cmd-tab2-a')

    // 裸 tabId 与 tN 句柄等价
    const byId = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forTab: '2' },
    })) as { total: number }
    expect(byId.total).toBe(1)
  })

  test('keeps the oldest-first order by default', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'cmd-oldest-a', args: { tabId: 1 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-oldest-b', args: { tabId: 1 } })

    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<{ id: string }> }

    expect(list.commands.map((entry) => entry.id)).toEqual(['cmd-oldest-a', 'cmd-oldest-b'])
  })

  test('scopes the command list to one workspace', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const commands = ['ai-a', 'ai-b'].map((workspace, index) => ({
      id: `cmd-workspace-${workspace}`,
      key: `tab:${index + 1}`,
      command: 'snapshot',
      workspace,
      state: 'completed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: null,
    }))
    const storage = {
      get: async () => ({ 'autobrowser.command-history.v1': { commands } }),
      set: async () => {},
    }
    const { router } = createMinimalRouter({ commandQueueStorage: storage })

    const scoped = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forWorkspace: 'ai-a' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(scoped.total).toBe(1)
    expect(scoped.commands[0]?.id).toBe('cmd-workspace-ai-a')

    const newest = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forWorkspace: 'ai-b', sort: 'newest' },
    })) as { commands: Array<{ id: string }>; total: number }
    expect(newest.total).toBe(1)
    expect(newest.commands[0]?.id).toBe('cmd-workspace-ai-b')
  })

  test('paginates a newest-first list and rejects cursors from a different filter', async () => {
    const { router } = createMinimalRouter()
    for (let index = 0; index < 3; index += 1) {
      await router.handleCommand({
        command: 'snapshot',
        id: `cmd-page-${index}`,
        args: { tabId: 1 },
      })
      await Bun.sleep(2)
    }

    const first = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest', limit: 2 },
    })) as { commands: Array<{ id: string }>; pagination: { nextCursor?: string } }

    expect(first.commands.map((entry) => entry.id)).toEqual(['cmd-page-2', 'cmd-page-1'])
    expect(first.pagination.nextCursor).toBeString()

    const second = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest', limit: 2, cursor: first.pagination.nextCursor },
    })) as { commands: Array<{ id: string }> }
    expect(second.commands.map((entry) => entry.id)).toEqual(['cmd-page-0'])

    // 筛选条件进入 cursor 指纹，跨条件复用会被拒绝
    await expect(
      router.handleCommand({
        command: 'command',
        args: { action: 'list', forTab: 't1', cursor: first.pagination.nextCursor },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
    await expect(
      router.handleCommand({
        command: 'command',
        args: { action: 'list', forWorkspace: 'ai-a', cursor: first.pagination.nextCursor },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
  })
})

describe('command history metadata', () => {
  test('records the command name and owning workspace for queued commands', async () => {
    const { router } = createMinimalRouter()
    // 先 attach 再入队，避免 workspace 解析失败掩盖元数据断言
    await router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', tabId: 1 } })
    await router.handleCommand({
      command: 'goto',
      id: 'workspace-goto',
      args: { workspace: 'ai-a', tabId: 1, url: 'https://example.com/a' },
    })
    await router.handleCommand({ command: 'snapshot', id: 'plain-snapshot', args: { tabId: 1 } })

    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }

    expect(result.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'workspace-goto',
          command: 'goto',
          workspace: 'ai-a',
          state: 'completed',
        }),
        expect.objectContaining({
          id: 'plain-snapshot',
          command: 'snapshot',
          workspace: null,
          state: 'completed',
        }),
      ]),
    )
    // 历史只记命令名和 workspace，不落 URL、selector 等参数
    expect(JSON.stringify(result.commands)).not.toContain('https://example.com/a')
  })
})

describe('element ref source frame routing', () => {
  test('a ref observed at top returns to the top document after switching into a subframe', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await router.handleCommand({ command: 'frame', args: { selector: '#sub' } })
    expect(state.targeting.selectedFrames.get(1)).toBe('#sub')

    // 未显式 --frame：@e7#p1 的来源是主文档，不能被 selectedFrames 带到子 frame
    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: 'top', meta: { frame: null } })
  })

  test('the latest subframe observation wins for the same tab+ref', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await router.handleCommand({ command: 'frame', args: { selector: '#sub' } })
    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    // 切回主框架后，最新观察仍是子 frame，同号 ref 应回到子 frame
    await router.handleCommand({ command: 'frame', args: { selector: 'top' } })
    expect(state.targeting.selectedFrames.has(1)).toBe(false)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: '#sub' })
  })

  test('an explicit --frame still wins over the registered source frame', async () => {
    const { router } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1', frame: '#explicit' },
    })
    expect(result).toMatchObject({ routedFrame: '#explicit' })
  })

  test('navigation clears registrations so an old ref falls back to the current selection', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    invalidatePageRefs(asExtensionState(state), 1)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: null })
  })

  test('refs returned by find are registered with the frame find actually used', async () => {
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async () => ({ found: true, match: { ref: '@e9#p2' } }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })
    state.targeting.selectedFrames.set(1, '#sub')

    await router.handleCommand({
      command: 'find',
      args: { tabId: 1, strategy: 'role', role: 'button', name: 'Go', action: 'locate' },
    })
    state.targeting.selectedFrames.delete(1)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e9#p2' },
    })
    expect(result).toMatchObject({ routedFrame: '#sub' })
  })

  test('a queued observation updates the ref source before a later queued click runs', async () => {
    let releaseSnapshot!: () => void
    let markSnapshotStarted!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    const snapshotStarted = new Promise<void>((resolve) => {
      markSnapshotStarted = resolve
    })
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => {
        markSnapshotStarted()
        await gate
        return { elements: [{ ref: '@e7#p1' }] }
      },
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })
    // 入队前来源是 A；排在前面的 snapshot 会在等待期间把它改成 B（通过 selectedFrames 作为执行 frame）
    recordElementRefFrame(asExtensionState(state), 1, '@e7#p1', '#A')
    state.targeting.selectedFrames.set(1, '#B')

    const observation = router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await snapshotStarted
    const click = router.handleCommand({ command: 'click', args: { tabId: 1, selector: '@e7#p1' } })
    releaseSnapshot()

    await observation
    // 若在入队时一次性解析，click 会错误地走旧来源 #A
    expect(await click).toMatchObject({ routedFrame: '#B' })
  })

  test('conflicting ref source frames fail closed before any page input', async () => {
    const { router, state, fillFieldsCalls } = createMinimalRouter()
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', null)
    recordElementRefFrame(asExtensionState(state), 1, '@e2#p1', '#sub')

    const failure = router.handleCommand({
      command: 'fillform',
      args: {
        tabId: 1,
        fields: [
          { selector: '@e1#p1', value: 'a' },
          { selector: '@e2#p1', value: 'b' },
        ],
      },
    })

    await expect(failure).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      suggestedAction: expect.stringContaining('snapshot'),
    })
    // 冲突必须在任何页面动作之前被拦住，不能悄悄退回当前 selected frame
    expect(fillFieldsCalls).toHaveLength(0)
  })

  test('commands without registered refs keep the previous frame behavior', async () => {
    const { router, fillFieldsCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'fillform',
      args: { tabId: 1, fields: [{ selector: '#plain', value: '1' }] },
    })
    // 普通选择器与未登记的 @e 引用都不改变原有 frame 选择
    await router.handleCommand({
      command: 'fillform',
      args: { tabId: 1, fields: [{ selector: '@e99#p1', value: '1' }] },
    })

    expect(fillFieldsCalls).toHaveLength(2)
  })

  test('find routes by @e within ref source frame without an explicit --frame', async () => {
    const frames: unknown[] = []
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async (_tabId, _options, frame) => {
        frames.push(frame)
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', 'child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: '@e1#p1',
        action: 'locate',
      },
    })
    expect(frames[0]).toBe('child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: ['.panel', '@e1#p1'],
        action: 'locate',
      },
    })
    expect(frames[1]).toBe('child-frame')
  })

  test('conflicting @e within refs fail closed before the find handler runs', async () => {
    let findCalls = 0
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async () => {
        findCalls += 1
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', null)
    recordElementRefFrame(asExtensionState(state), 1, '@e2#p1', 'child-frame')

    await expect(
      router.handleCommand({
        command: 'find',
        args: {
          tabId: 1,
          strategy: 'role',
          role: 'button',
          within: ['@e1#p1', '@e2#p1'],
          action: 'locate',
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('different frames'),
    })
    expect(findCalls).toBe(0)
  })

  test('css-only within does not trigger ref frame routing', async () => {
    const frames: unknown[] = []
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async (_tabId, _options, frame) => {
        frames.push(frame)
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', 'child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: '.panel',
        action: 'locate',
      },
    })
    expect(frames).toEqual([null])
  })
})

describe('command router exclusive guard fan-out and implicit target tracking', () => {
  test('script add --global is rejected when any attached tab is running a Playwright script, while tab-local script add works', async () => {
    const activeTabs = new Set([5])
    const { router, state, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })
    // tab 5 在跑 run；调用方显式指定 --tab 2 想加全局脚本——全局脚本会在 tab 5 后续 goto/reload 中执行
    state.targeting.attachedTabs.add(5)
    state.targeting.attachedTabs.add(2)

    await expect(
      router.handleCommand({
        command: 'script',
        args: { action: 'add', source: 'window.x = 1', global: true, tabId: 2 },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', details: { tabId: 5 } })
    expect(addScriptCalls).toHaveLength(0)

    await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.y = 2', tabId: 2 },
    })
    expect(addScriptCalls).toHaveLength(1)
  })

  test('non-workspace open with implicit target is counted on the fallback target tab for idle wait', async () => {
    let releaseNav!: () => void
    const navGate = new Promise<void>((resolve) => {
      releaseNav = resolve
    })
    let markNavEntered!: () => void
    const navEntered = new Promise<void>((resolve) => {
      markNavEntered = resolve
    })
    const { router, state } = createMinimalRouter({
      navigateTo: async (tabId, url) => {
        markNavEntered()
        await navGate
        return { navigated: true, url, tabId }
      },
    })
    state.targeting.targetTabId = 4

    const openPromise = router.handleCommand({
      command: 'open',
      args: { url: 'https://example.com/open' },
    })
    await navEntered
    const idlePromise = router.waitForTabCommandsIdle(4, 5_000).then(() => 'idle')
    const before = await Promise.race([
      idlePromise,
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 30)),
    ])
    expect(before).toBe('waiting')
    releaseNav()
    await openPromise
    await expect(idlePromise).resolves.toBe('idle')
  })
})

describe('execution count leak prevention and global script run-union guard', () => {
  test('frame ref conflict throwing inside runWithMeta releases execution count immediately', async () => {
    const { router, state } = createMinimalRouter({
      getTargetTab: async () => ({ id: 1 }),
    })
    const { recordElementRefFrame } = await import('../extension/background/targeting.js')
    recordElementRefFrame(state, 1, '@e1', null)
    recordElementRefFrame(state, 1, '@e2', '#sub-frame')

    // drag 同时携带两个不同文档来源的 ref：runWithMeta 内 resolveCommandFrameSelector fail closed 抛错
    await expect(
      router.handleCommand({
        command: 'drag',
        args: { start: '@e1', end: '@e2', tabId: 1 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })

    // 若在计数递增后、try 前抛错导致计数泄漏，下面 30ms 内就会超时 reject；正确释放应立即返回
    await expect(router.waitForTabCommandsIdle(1, 30)).resolves.toBeUndefined()
  })

  test('script add --global also checks run tabs that have started guard ownership but are not attached yet', async () => {
    const { router, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      isPageScriptActive: (tabId) => tabId === 9,
      listPageScriptActiveTabIds: () => [9],
    })
    // state.targeting.attachedTabs 保持空：模拟 run 已 start（ownsTab=9）但还没 chrome.debugger.attach 的窗口

    await expect(
      router.handleCommand({
        command: 'script',
        args: { action: 'add', source: 'window.z = 1', global: true, tabId: 1 },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', details: { tabId: 9 } })
    expect(addScriptCalls).toHaveLength(0)
  })
})

describe('dialog protocol action execution in session handler', () => {
  test('dialog action accept/dismiss map to handleDialog booleans and unknown action is INVALID_COMMAND_ARGS', async () => {
    const { createSessionCommandHandler } =
      await import('../extension/background/command-router-session.js')
    const { createExtensionState } = await import('../extension/background/state.js')
    const state = createExtensionState(57978)
    const calls: Array<{ tabId: unknown; accept: boolean }> = []
    const autoCalls: boolean[] = []
    const session = {
      getDialogStatus: () => ({}),
      getDialogAutoAccept: () => true,
      setDialogAutoAccept: (enabled: boolean) => {
        autoCalls.push(enabled)
        return { autoAccept: enabled }
      },
      handleDialog: async (tabId: unknown, accept: boolean) => {
        calls.push({ tabId, accept })
        return { handled: true, accept }
      },
    } as unknown as Parameters<typeof createSessionCommandHandler>[0]['session']
    const { handleSessionCommand } = createSessionCommandHandler({ state, session })
    const baseScope = {
      command: 'dialog',
      args: {},
      tabId: 7,
      frameSelector: 'top',
    } as unknown as Parameters<typeof handleSessionCommand>[0]

    await handleSessionCommand({ ...baseScope, action: 'accept', args: { action: 'accept' } })
    await handleSessionCommand({ ...baseScope, action: 'dismiss', args: { action: 'dismiss' } })
    await handleSessionCommand({ ...baseScope, action: '', args: { accept: false } })
    // 显式 action 优先于冲突的 accept 布尔；auto 分支不应进入 handleDialog
    await handleSessionCommand({
      ...baseScope,
      action: 'accept',
      args: { action: 'accept', accept: false },
    })
    await handleSessionCommand({
      ...baseScope,
      action: 'dismiss',
      args: { action: 'dismiss', accept: true },
    })
    await handleSessionCommand({
      ...baseScope,
      action: 'auto',
      args: { action: 'auto', enabled: true, accept: true },
    })
    expect(calls).toEqual([
      { tabId: 7, accept: true },
      { tabId: 7, accept: false },
      { tabId: 7, accept: false },
      { tabId: 7, accept: true },
      { tabId: 7, accept: false },
    ])
    expect(autoCalls).toEqual([true])

    try {
      await handleSessionCommand({ ...baseScope, action: 'bogus', args: { action: 'bogus' } })
      throw new Error('should reject')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
    }
  })
})

describe('command router batch queue keys', () => {
  async function listCommandHistory(
    router: ReturnType<typeof createMinimalRouter>['router'],
  ): Promise<Array<Record<string, unknown>>> {
    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }
    return result.commands
  }

  test('serializes a batch on the same tab behind an external command on that tab', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const { router, clickCalls } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        if (selector === '#slow') await slowGate
        return { found: true, selector }
      },
    })

    const slow = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 5 },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow'])

    const batch = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#in-batch', tabId: 5 } }] },
    })
    // batch 排在 tab:5 FIFO 上，不能在慢命令执行窗口内交错启动
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow'])
    const stillWaiting = await Promise.race([
      batch.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 20)),
    ])
    expect(stillWaiting).toBe('waiting')

    releaseSlow()
    await Promise.all([slow, batch])
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow', '#in-batch'])
  })

  test('does not serialize batches targeting different tabs', async () => {
    const releaseBySelector = new Map<string, () => void>()
    let notifyBothStarted!: () => void
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve
    })
    let started = 0
    const { router, clickCalls } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        started += 1
        if (started === 2) notifyBothStarted()
        await new Promise<void>((resolve) => {
          releaseBySelector.set(String(selector), resolve)
        })
        return { found: true, selector }
      },
    })

    const batchA = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#a', tabId: 5 } }] },
    })
    const batchB = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#b', tabId: 6 } }] },
    })
    const startedOutcome = await Promise.race([
      bothStarted.then(() => 'both'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 250)),
    ])
    expect(startedOutcome).toBe('both')
    expect(clickCalls.map((call) => String(call.selector)).sort()).toEqual(['#a', '#b'])

    for (const release of releaseBySelector.values()) release()
    await Promise.all([batchA, batchB])
  })

  test('derives the queue key from batch step targets instead of the global target tab', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.targetTabId = 9

    await router.handleCommand({
      command: 'batch',
      id: 'batch-tab-5',
      args: { steps: [{ command: 'click', args: { selector: '#x', tabId: 5 } }] },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-cross-tab',
      args: {
        steps: [
          { command: 'click', args: { selector: '#x', tabId: 5 } },
          { command: 'click', args: { selector: '#y', tabId: 6 } },
        ],
      },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-control-only',
      args: { steps: [{ command: 'status' }] },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-explicit-outer',
      args: {
        tabId: 5,
        steps: [{ command: 'click', args: { selector: '#x', tabId: 6 } }],
      },
    })
    state.targeting.tabIdsByHandle.set('t1', 7)
    await router.handleCommand({
      command: 'batch',
      id: 'batch-handle',
      args: { steps: [{ command: 'click', args: { selector: '#x', handle: 't1' } }] },
    })

    const history = await listCommandHistory(router)
    const keyOf = (id: string) => history.find((entry) => entry.id === id)?.key
    expect(keyOf('batch-tab-5')).toBe('tab:5')
    expect(keyOf('batch-cross-tab')).toBe('default')
    expect(keyOf('batch-control-only')).toBe('default')
    expect(keyOf('batch-explicit-outer')).toBe('tab:5')
    expect(keyOf('batch-handle')).toBe('tab:7')
  })

  test('runs nested batch steps without deadlocking on the outer batch queue', async () => {
    const { router, clickCalls } = createMinimalRouter()
    let timer: ReturnType<typeof setTimeout> | undefined
    let outcome: unknown
    try {
      outcome = await Promise.race([
        router.handleCommand({
          command: 'batch',
          args: {
            steps: [
              {
                command: 'batch',
                args: { steps: [{ command: 'click', args: { selector: '#nested', tabId: 5 } }] },
              },
            ],
          },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('nested batch timed out')), 2_000)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    expect(outcome).toMatchObject({ summary: { succeeded: 1, failed: 0 } })
    expect(clickCalls.map((call) => call.selector)).toEqual(['#nested'])
  })

  test('does not inherit a nested batch tabId into its steps when deriving the queue key', async () => {
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: typeof input === 'number' ? input : 9 }),
    })
    state.targeting.targetTabId = 9

    await router.handleCommand({
      command: 'batch',
      id: 'batch-nested-tab',
      args: {
        steps: [
          {
            command: 'batch',
            args: { tabId: 5, steps: [{ command: 'click', args: { selector: '#n' } }] },
          },
        ],
      },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-nested-explicit',
      args: {
        steps: [
          {
            command: 'batch',
            args: {
              tabId: 5,
              steps: [{ command: 'click', args: { selector: '#m', tabId: 5 } }],
            },
          },
        ],
      },
    })

    const history = await listCommandHistory(router)
    const keyOf = (id: string) => history.find((entry) => entry.id === id)?.key
    // 嵌套 batch 的 tabId 不会传给子步骤：内层 click 无显式目标时与执行一致地落到全局目标 tab 9
    expect(keyOf('batch-nested-tab')).toBe('tab:9')
    expect(clickCalls.find((call) => call.selector === '#n')?.tabId).toBe(9)
    // 内层 click 自身带 tabId 时仍按该 tab 归组
    expect(keyOf('batch-nested-explicit')).toBe('tab:5')
    expect(clickCalls.find((call) => call.selector === '#m')?.tabId).toBe(5)
  })
})

describe('command deadline authority contract', () => {
  async function listCommandHistory(
    router: ReturnType<typeof createMinimalRouter>['router'],
  ): Promise<Array<Record<string, unknown>>> {
    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }
    return result.commands
  }

  test('running command settles at the relay deadline as failed with no zombie and no duplicate terminal', async () => {
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const deadlineAt = new Date(Date.now() + 25).toISOString()
    const { router } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await snapshotGate
        return { late: true }
      },
    })

    const outcome = router
      .handleCommand({
        command: 'snapshot',
        id: 'deadline-router',
        deadlineAt,
        args: { tabId: 1 },
      })
      .catch((error: unknown) => error)
    await entered
    const error = await outcome
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'deadline-router',
        command: 'snapshot',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    expect(router.cancelCommand('deadline-router')).toBe(false)

    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'deadline-router',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
        deadlineAt,
        deadlineSource: 'relay',
      }),
    )
    expect(history.some((entry) => entry.state === 'running')).toBe(false)

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'deadline-router' },
    })) as { command: Record<string, unknown> }
    expect(report.command).toMatchObject({
      id: 'deadline-router',
      state: 'failed',
      errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      deadlineAt,
      deadlineSource: 'relay',
    })

    // 迟到结果不能改写已结算的终态
    releaseSnapshot()
    await Bun.sleep(0)
    const afterLate = await listCommandHistory(router)
    expect(afterLate.filter((entry) => entry.id === 'deadline-router')).toEqual([
      expect.objectContaining({ state: 'failed', errorCode: 'COMMAND_DEADLINE_EXCEEDED' }),
    ])
  })

  test('relay timeout cancel reason settles the queue item with the deadline error', async () => {
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const { router } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await snapshotGate
        return { late: true }
      },
    })
    const outcome = router
      .handleCommand({
        command: 'snapshot',
        id: 'relay-timeout-cancel',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        args: { tabId: 1 },
      })
      .catch((error: unknown) => error)
    await entered
    await expect(
      router.cancelCommandAfterReady('relay-timeout-cancel', 'relay timeout'),
    ).resolves.toBe(true)
    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'relay-timeout-cancel', deadlineSource: 'relay' },
    })
    await expect(
      router.cancelCommandAfterReady('relay-timeout-cancel', 'relay timeout'),
    ).resolves.toBe(false)
    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'relay-timeout-cancel',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    )
    releaseSnapshot()
    await Bun.sleep(0)
  })

  test('extension consumes the relay deadlineAt instead of recomputing from args', async () => {
    let releaseEval!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseEval = resolve
    })
    const { router } = createMinimalRouter({
      evaluateScript: async () => {
        await gate
        return 'late'
      },
    })
    // 参数 timeoutMs=150s 若被扩展重算会得到 ~155s 预算；relay 只给了 25ms，必须以 relay 为准。
    const deadlineAt = new Date(Date.now() + 25).toISOString()
    const error = await router
      .handleCommand({
        command: 'eval',
        id: 'relay-deadline-wins',
        deadlineAt,
        args: { tabId: 1, script: '1', timeoutMs: 150_000 },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'relay-deadline-wins', deadlineAt, deadlineSource: 'relay' },
    })
    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'relay-deadline-wins',
        state: 'failed',
        deadlineAt,
        deadlineSource: 'relay',
      }),
    )
    releaseEval()
    await Bun.sleep(0)
  })

  test('missing deadlineAt falls back to the local default and records the source for diagnosis', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'local-fallback', args: { tabId: 1 } })
    const history = await listCommandHistory(router)
    const entry = history.find((candidate) => candidate.id === 'local-fallback')
    expect(entry).toMatchObject({ state: 'completed', deadlineSource: 'local-fallback' })
    const deadlineMs = Date.parse(String(entry?.deadlineAt))
    const enqueuedMs = Date.parse(String(entry?.enqueuedAt))
    // 本地回落使用 core/timeouts 的默认请求预算（100s），不再是按参数重算的预算
    expect(Math.abs(deadlineMs - enqueuedMs - 100_000)).toBeLessThan(1_000)

    const relayDeadlineAt = new Date(Date.now() + 10_000).toISOString()
    await router.handleCommand({
      command: 'snapshot',
      id: 'relay-source',
      deadlineAt: relayDeadlineAt,
      args: { tabId: 1 },
    })
    const afterRelay = await listCommandHistory(router)
    expect(afterRelay).toContainEqual(
      expect.objectContaining({
        id: 'relay-source',
        state: 'completed',
        deadlineAt: relayDeadlineAt,
        deadlineSource: 'relay',
      }),
    )
  })
})
