import { describe, expect, test } from 'bun:test'
import { createDebuggerEventBridge } from '../extension/background/connection-debugger-events.js'
import { enableDebuggerDomains } from '../extension/background/debugger-domains.js'
import { lazyValue } from '../extension/background/lazy.js'
import {
  buildNetworkRequestList,
  upsertNetworkRequest,
} from '../extension/background/network-records.js'
import { createExtensionState } from '../extension/background/state.js'
import type { ExtensionState } from '../extension/background/types.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stubDebuggerCommand } from './test-doubles.js'

type DebuggerEvent = (source: { tabId?: number }, method: string, params?: unknown) => void

function installDebuggerChromeStub() {
  const listeners: DebuggerEvent[] = []
  const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: {
      debugger: {
        onEvent: { addListener: (fn: DebuggerEvent) => listeners.push(fn) },
        onDetach: { addListener: () => {} },
      },
    },
  })
  return {
    emit(source: { tabId?: number }, method: string, params?: unknown) {
      for (const fn of listeners) fn(source, method, params)
    },
    restore() {
      if (originalChrome) Object.defineProperty(globalThis, 'chrome', originalChrome)
      else Reflect.deleteProperty(globalThis, 'chrome')
    },
  }
}

function setupBridgeForState(
  state: ExtensionState,
  onPageNavigation?: (tabId: number, crossDocument: boolean) => void,
) {
  const chromeStub = installDebuggerChromeStub()
  createDebuggerEventBridge({
    state,
    network: lazyValue({
      handleRequestPaused: async () => {},
      handleEvent: async () => {},
    }),
    sendDebuggerCommand: stubDebuggerCommand({}),
    handlePageNavigation: onPageNavigation ?? (() => {}),
    handleDebuggerDetach: () => {},
  }).setupDebuggerEventListeners()
  return chromeStub
}

describe('navigation event classification', () => {
  test('only main-frame Page.frameNavigated is reported as a cross-document navigation', () => {
    const state = createExtensionState(57978)
    const calls: Array<{ tabId: number; crossDocument: boolean }> = []
    const chromeStub = setupBridgeForState(state, (tabId, crossDocument) =>
      calls.push({ tabId, crossDocument }),
    )
    try {
      chromeStub.emit({ tabId: 3 }, 'Page.frameNavigated', { frame: { id: 'main-frame' } })
      chromeStub.emit({ tabId: 3 }, 'Page.frameNavigated', {
        frame: { id: 'child-frame', parentId: 'main-frame' },
      })
      chromeStub.emit({ tabId: 3 }, 'Page.navigatedWithinDocument', { frameId: 'main-frame' })

      // 子 frame 导航不触发；主框架跨文档为 true；SPA 路由跳转为 false
      expect(calls).toEqual([
        { tabId: 3, crossDocument: true },
        { tabId: 3, crossDocument: false },
      ])
    } finally {
      chromeStub.restore()
    }
  })

  test('does not treat the initial Page.enable frameNavigated replay as a cross-document load', () => {
    const state = createExtensionState(57978)
    const calls: boolean[] = []
    const chromeStub = setupBridgeForState(state, (_tabId, crossDocument) =>
      calls.push(crossDocument),
    )
    try {
      chromeStub.emit({ tabId: 3 }, 'Page.frameNavigated', {
        frame: { id: 'main-frame', loaderId: 'loader-1' },
      })
      chromeStub.emit({ tabId: 3 }, 'Page.frameNavigated', {
        frame: { id: 'main-frame', loaderId: 'loader-1' },
      })
      chromeStub.emit({ tabId: 3 }, 'Page.frameNavigated', {
        frame: { id: 'main-frame', loaderId: 'loader-2' },
      })
      chromeStub.emit({ tabId: 3 }, 'Page.navigatedWithinDocument', { frameId: 'main-frame' })

      expect(calls).toEqual([false, false, true, false])
    } finally {
      chromeStub.restore()
    }
  })
})

describe('Log.entryAdded browser-level diagnostics', () => {
  test('records a module 404 log error in pageErrors and returns it from errors list', async () => {
    const { router, state } = createMinimalRouter()
    const chromeStub = setupBridgeForState(state)
    try {
      chromeStub.emit({ tabId: 1 }, 'Log.entryAdded', {
        entry: {
          level: 'error',
          source: 'network',
          text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
          url: 'https://example.com/assets/app.js',
          lineNumber: 0,
        },
      })
      // 非 error 级别不写入 pageErrors，避免 warning 污染 errors
      chromeStub.emit({ tabId: 1 }, 'Log.entryAdded', {
        entry: {
          level: 'warning',
          source: 'javascript',
          text: 'some warning',
          url: 'https://example.com/assets/app.js',
        },
      })

      expect(state.session.pageErrors).toHaveLength(1)
      const result = (await router.handleCommand({
        command: 'errors',
        args: { tabId: 1 },
      })) as { errors: Array<Record<string, unknown>> }
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toMatchObject({
        error: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
        url: 'https://example.com/assets/app.js',
        source: 'log',
        logSource: 'network',
      })
    } finally {
      chromeStub.restore()
    }
  })

  test('does not duplicate an uncaught JS exception reported by both Runtime.exceptionThrown and Log.entryAdded', () => {
    const { state } = createMinimalRouter()
    const chromeStub = setupBridgeForState(state)
    try {
      // 先 exceptionThrown 后 Log：Log 条目跳过
      chromeStub.emit({ tabId: 1 }, 'Runtime.exceptionThrown', {
        exceptionDetails: {
          exception: {
            description: 'TypeError: x is not a function\n    at https://example.com/app.js:1:1',
          },
          url: 'https://example.com/app.js',
          lineNumber: 0,
          columnNumber: 1,
        },
      })
      chromeStub.emit({ tabId: 1 }, 'Log.entryAdded', {
        entry: {
          level: 'error',
          source: 'javascript',
          text: 'Uncaught TypeError: x is not a function',
          url: 'https://example.com/app.js',
          lineNumber: 0,
        },
      })
      expect(state.session.pageErrors.filter((error) => error.tabId === 1)).toHaveLength(1)
      expect(state.session.pageErrors.find((error) => error.tabId === 1)).toMatchObject({
        source: 'exception',
      })

      // 反向顺序（Log 先到）：exceptionThrown 同样跳过
      chromeStub.emit({ tabId: 2 }, 'Log.entryAdded', {
        entry: {
          level: 'error',
          source: 'javascript',
          text: 'Uncaught TypeError: y is not a function',
          url: 'https://example.com/b.js',
        },
      })
      chromeStub.emit({ tabId: 2 }, 'Runtime.exceptionThrown', {
        exceptionDetails: {
          exception: {
            description: 'TypeError: y is not a function\n    at https://example.com/b.js:1:1',
          },
          url: 'https://example.com/b.js',
        },
      })
      expect(state.session.pageErrors.filter((error) => error.tabId === 2)).toHaveLength(1)
      expect(state.session.pageErrors.find((error) => error.tabId === 2)).toMatchObject({
        source: 'log',
        logSource: 'javascript',
      })
    } finally {
      chromeStub.restore()
    }
  })

  test('does not collapse 404 logs for different resource URLs', () => {
    const { state } = createMinimalRouter()
    const chromeStub = setupBridgeForState(state)
    try {
      for (const url of ['https://example.com/assets/a.js', 'https://example.com/assets/b.js']) {
        chromeStub.emit({ tabId: 1 }, 'Log.entryAdded', {
          entry: {
            level: 'error',
            source: 'network',
            text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
            url,
          },
        })
      }
      expect(state.session.pageErrors).toHaveLength(2)
    } finally {
      chromeStub.restore()
    }
  })
})

describe('Log.enable best-effort', () => {
  test('Log.enable failure does not reject enableDebuggerDomains', async () => {
    const calls: string[] = []
    await expect(
      enableDebuggerDomains(7, async (method) => {
        calls.push(method)
        if (method === 'Log.enable') throw new Error('log unavailable')
        return {}
      }),
    ).resolves.toBeUndefined()
    expect(calls).toContain('Log.enable')

    // send 同步抛错同样被兜住
    await expect(
      enableDebuggerDomains(7, (method) => {
        if (method === 'Log.enable') throw new Error('sync log failure')
        return Promise.resolve({})
      }),
    ).resolves.toBeUndefined()
  })
})

describe('console/errors epoch visibility', () => {
  test('errors list returns EPOCH_FILTERED diagnostics and allEpochs reveals hidden errors', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.pageEpochs.set(1, 2)
    state.session.pageErrors.push({
      error: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
      url: 'https://example.com/assets/app.js',
      timestamp: 100,
      tabId: 1,
      pageEpoch: 1,
    })

    const hidden = (await router.handleCommand({
      command: 'errors',
      args: { tabId: 1 },
    })) as {
      errors: unknown[]
      empty?: boolean
      emptyReason?: string
      currentEpoch?: number | null
      suggestedAction?: string
    }
    expect(hidden.errors).toEqual([])
    expect(hidden.empty).toBe(true)
    expect(hidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(hidden.currentEpoch).toBe(2)
    expect(hidden.suggestedAction).toContain('autobrowser errors --all-epochs')
    expect(hidden.suggestedAction).toContain('Failed to load resource')

    const all = (await router.handleCommand({
      command: 'errors',
      args: { tabId: 1, allEpochs: true },
    })) as { errors: unknown[]; emptyReason?: string }
    expect(all.errors).toHaveLength(1)
    expect(all.emptyReason).toBeUndefined()
  })

  test('console list returns EPOCH_FILTERED diagnostics and allEpochs reveals hidden messages', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.pageEpochs.set(1, 2)
    state.session.consoleMessages.push({
      type: 'error',
      text: 'Failed to load module script',
      timestamp: 100,
      tabId: 1,
      pageEpoch: 1,
    })

    const hidden = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1 },
    })) as {
      messages: unknown[]
      empty?: boolean
      emptyReason?: string
      currentEpoch?: number | null
      suggestedAction?: string
    }
    expect(hidden.messages).toEqual([])
    expect(hidden.empty).toBe(true)
    expect(hidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(hidden.currentEpoch).toBe(2)
    expect(hidden.suggestedAction).toContain('autobrowser console --all-epochs')
    expect(hidden.suggestedAction).toContain('Failed to load module script')

    const all = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, allEpochs: true },
    })) as { messages: unknown[]; emptyReason?: string }
    expect(all.messages).toHaveLength(1)
    expect(all.emptyReason).toBeUndefined()
  })

  test('empty list without records reports NO_DATA with a network hint', async () => {
    const { router } = createMinimalRouter()
    const result = (await router.handleCommand({
      command: 'errors',
      args: { tabId: 1 },
    })) as { empty?: boolean; emptyReason?: string; suggestedAction?: string }
    expect(result.empty).toBe(true)
    expect(result.emptyReason).toBe('NO_DATA')
    expect(result.suggestedAction).toContain('autobrowser network requests --all-epochs')
  })
})

describe('network EPOCH_FILTERED failure hints', () => {
  test('surfaces hidden failed requests and suggests --all-epochs', () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:app-js',
      requestId: 'app-js',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/assets/app.js',
      status: 404,
      errorText: 'net::ERR_ABORTED',
    })
    upsertNetworkRequest(state, {
      id: '1:other-js',
      requestId: 'other-js',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/assets/other.js',
      status: 404,
    })

    const result = buildNetworkRequestList(state, { tabId: 1, pageEpoch: 2 }) as {
      empty?: boolean
      emptyReason?: string
      hiddenFailedCount?: number
      suggestedAction?: string
    }
    expect(result.empty).toBe(true)
    expect(result.emptyReason).toBe('EPOCH_FILTERED')
    expect(result.hiddenFailedCount).toBe(2)
    expect(result.suggestedAction).toContain('--all-epochs')
    expect(result.suggestedAction).toContain('https://example.com/assets/app.js')
    expect(result.suggestedAction).toContain('HTTP 404')
    expect(result.suggestedAction).toContain('net::ERR_ABORTED')
    expect(result.suggestedAction).toContain('hidden request(s) failed')
  })

  test('omits hiddenFailedCount when hidden requests did not fail', () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:ok',
      requestId: 'ok',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/api/ok',
      status: 200,
    })

    const result = buildNetworkRequestList(state, { tabId: 1, pageEpoch: 2 }) as {
      emptyReason?: string
      hiddenFailedCount?: number
      suggestedAction?: string
    }
    expect(result.emptyReason).toBe('EPOCH_FILTERED')
    expect(result).not.toHaveProperty('hiddenFailedCount')
    expect(result.suggestedAction).not.toContain('hidden request(s) failed')
  })
})
