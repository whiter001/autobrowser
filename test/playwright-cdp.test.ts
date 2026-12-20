import { describe, expect, test } from 'bun:test'
import { createPlaywrightCdpBridge } from '../extension/background/playwright-cdp.js'
import { createDebuggerEventBridge } from '../extension/background/connection-debugger-events.js'
import { createNetworkDomain } from '../extension/background/network.js'
import { createExtensionState } from '../extension/background/state.js'
import type { SendDebuggerCommand } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

interface CdpResponsePayload {
  type?: string
  id?: string
  runId?: string
  ok?: boolean
  result?: unknown
  error?: string | { message?: string }
  method?: string
  params?: unknown
}

function responsePayloads(sent: string[]): CdpResponsePayload[] {
  return sent.map((message) => JSON.parse(message) as CdpResponsePayload)
}

describe('Playwright CDP extension bridge', () => {
  test('scopes commands and events to the exclusive tab and restores routes on stop', async () => {
    const sent: string[] = []
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
    })
    const attached: number[] = []
    const commands: unknown[] = []
    let refreshes = 0
    const bridge = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async (tabId) => {
        attached.push(tabId)
      },
      sendDebuggerSessionCommand: async (target, method, params) => {
        commands.push([target, method, params])
        return { answer: 42 }
      },
      refreshInterceptors: async () => {
        refreshes += 1
      },
    })

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start',
      runId: 'run-1',
      action: 'start',
      tabId: 7,
    })
    await bridge.handleMessage(socket, {
      type: 'cdp.command',
      id: 'command',
      runId: 'run-1',
      method: 'chrome.debugger.sendCommand',
      params: [{ tabId: 7, sessionId: 'child' }, 'Runtime.evaluate', { expression: '6 * 7' }],
    })
    bridge.handleDebuggerEvent({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'log' })
    bridge.handleDebuggerEvent({ tabId: 8 }, 'Runtime.consoleAPICalled', { type: 'ignored' })

    expect(attached).toEqual([7])
    expect(commands).toEqual([
      [{ tabId: 7 }, 'Runtime.disable', {}],
      [{ tabId: 7 }, 'Fetch.disable', {}],
      [{ tabId: 7, sessionId: 'child' }, 'Runtime.evaluate', { expression: '6 * 7' }],
    ])
    expect(responsePayloads(sent)).toContainEqual({
      type: 'cdp.event',
      runId: 'run-1',
      method: 'chrome.debugger.onEvent',
      params: [{ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'log' }],
    })
    expect(responsePayloads(sent).filter((message) => message.type === 'cdp.event')).toHaveLength(1)

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'stop',
      runId: 'run-1',
      action: 'stop',
    })
    expect(refreshes).toBe(1)
    expect(responsePayloads(sent).at(-1)).toMatchObject({
      type: 'cdp.response',
      id: 'stop',
      ok: true,
      result: { stopped: true },
    })
  })

  test('rejects crossing the run tab boundary', async () => {
    const sent: string[] = []
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
    })
    const bridge = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async () => {},
      sendDebuggerSessionCommand: async () => ({}),
      refreshInterceptors: async () => {},
    })
    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start',
      runId: 'run-1',
      action: 'start',
      tabId: 7,
    })
    await bridge.handleMessage(socket, {
      type: 'cdp.command',
      id: 'cross',
      runId: 'run-1',
      method: 'chrome.debugger.sendCommand',
      params: [{ tabId: 8 }, 'Runtime.evaluate', {}],
    })
    expect(responsePayloads(sent).at(-1)).toMatchObject({
      type: 'cdp.response',
      id: 'cross',
      ok: false,
      error: 'CDP command crossed the exclusive tab boundary',
    })
  })
})

describe('Playwright CDP exclusive tab ownership lifecycle', () => {
  test('releases ownsTab when the debugger detaches or the tab closes before run stop arrives', async () => {
    const sent: string[] = []
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
    })
    let refreshes = 0
    const bridge = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async () => {},
      sendDebuggerSessionCommand: async () => ({}),
      refreshInterceptors: async () => {
        refreshes += 1
      },
    })

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start-7',
      runId: 'run-7',
      action: 'start',
      tabId: 7,
    })
    expect(bridge.ownsTab(7)).toBe(true)
    bridge.handleDebuggerDetach({ tabId: 7 })
    expect(bridge.ownsTab(7)).toBe(false)

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start-8',
      runId: 'run-8',
      action: 'start',
      tabId: 8,
    })
    expect(bridge.ownsTab(8)).toBe(true)
    bridge.handleTabRemoved(8)
    expect(bridge.ownsTab(8)).toBe(false)

    // 迟到的 stop 仍然正常回执 stopped:false，且不再触发多余的 route 刷新
    const refreshesBeforeStop = refreshes
    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'stop-7',
      runId: 'run-7',
      action: 'stop',
    })
    expect(responsePayloads(sent).at(-1)).toMatchObject({
      type: 'cdp.response',
      id: 'stop-7',
      ok: true,
      result: { stopped: false },
    })
    expect(refreshes).toBe(refreshesBeforeStop)
  })
})

describe('Playwright CDP start ordering with in-flight page commands', () => {
  test('start marks tab owned before waiting for in-flight commands, then takes over CDP domains', async () => {
    const events: string[] = []
    const sent: string[] = []
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
    })
    const bridge: ReturnType<typeof createPlaywrightCdpBridge> = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async () => {},
      sendDebuggerSessionCommand: async (_target, method) => {
        events.push(`cdp:${method}`)
        return {}
      },
      refreshInterceptors: async () => {},
      waitForTabCommandsIdle: async (tabId, timeoutMs) => {
        events.push(
          `idle-wait:${tabId}:${timeoutMs}:cmdOwned=${bridge.ownsTab(tabId)}:fetchOwned=${bridge.ownsFetch(tabId)}`,
        )
      },
    })

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start',
      runId: 'run-1',
      action: 'start',
      tabId: 7,
    })
    expect(events).toEqual([
      'idle-wait:7:30000:cmdOwned=true:fetchOwned=false',
      'cdp:Runtime.disable',
      'cdp:Fetch.disable',
    ])
    expect(bridge.ownsFetch(7)).toBe(true)
    expect(responsePayloads(sent).at(-1)).toMatchObject({ ok: true, result: { tabId: 7 } })

    // stop 后两个归属标记都释放
    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'stop',
      runId: 'run-1',
      action: 'stop',
    })
    expect(bridge.ownsTab(7)).toBe(false)
    expect(bridge.ownsFetch(7)).toBe(false)
  })

  test('start cleans up runs registration and skips CDP domain takeover when idle wait fails', async () => {
    const events: string[] = []
    const sent: string[] = []
    let refreshCalls = 0
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
    })
    const bridge = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async () => {},
      sendDebuggerSessionCommand: async (_target, method) => {
        events.push(method)
        return {}
      },
      refreshInterceptors: async () => {
        refreshCalls += 1
      },
      waitForTabCommandsIdle: async () => {
        throw new Error('tab stayed busy')
      },
    })

    await bridge.handleMessage(socket, {
      type: 'cdp.control',
      id: 'start',
      runId: 'run-1',
      action: 'start',
      tabId: 7,
    })
    expect(events).toEqual([])
    expect(refreshCalls).toBe(1)
    expect(bridge.ownsTab(7)).toBe(false)
    expect(bridge.ownsFetch(7)).toBe(false)
    expect(responsePayloads(sent).at(-1)).toMatchObject({
      ok: false,
      error: 'tab stayed busy',
    })
  })
})

describe('Fetch.requestPaused ownership during run start and active bridge', () => {
  test('extension handles paused requests during start idle-wait and hands them to Playwright only after takeover', async () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(7)
    const sendCalls: Array<{ method: string; tabId: number }> = []
    const recordSend = async <TResult = unknown>(
      tabId: number,
      method: string,
    ): Promise<TResult> => {
      sendCalls.push({ method, tabId })
      return {} as TResult
    }

    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send() {},
    })
    let releaseIdle!: () => void
    const idleGate = new Promise<void>((resolve) => {
      releaseIdle = resolve
    })
    let idleEntered!: () => void
    const idleStarted = new Promise<void>((resolve) => {
      idleEntered = resolve
    })

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(7),
      sendRawDebuggerCommand: recordSend as SendDebuggerCommand,
      sendDebuggerCommand: recordSend as SendDebuggerCommand,
      isFetchControlledElsewhere: (tabId) => bridge.ownsFetch(tabId),
    })

    const bridge = createPlaywrightCdpBridge({
      getSocket: () => socket,
      ensureDebuggerAttached: async () => {},
      sendDebuggerSessionCommand: async (_target, method) => {
        sendCalls.push({ tabId: 7, method: `session:${method}` })
        return {}
      },
      refreshInterceptors: network.refreshInterceptors,
      waitForTabCommandsIdle: async () => {
        idleEntered()
        await idleGate
      },
    })

    const listeners: Array<(source: { tabId?: number }, method: string, params?: unknown) => void> =
      []
    const originalChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome')
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      value: {
        debugger: {
          onEvent: {
            addListener: (
              fn: (source: { tabId?: number }, method: string, params?: unknown) => void,
            ) => listeners.push(fn),
          },
          onDetach: { addListener: () => {} },
        },
      },
    })

    try {
      createDebuggerEventBridge({
        state,
        network: {
          handleRequestPaused: network.handleRequestPaused,
          handleEvent: network.handleEvent,
        },
        sendDebuggerCommand: recordSend as SendDebuggerCommand,
        playwrightCdp: bridge,
        handlePageNavigation: () => {},
        handleDebuggerDetach: () => {},
      }).setupDebuggerEventListeners()

      const startPromise = bridge.handleMessage(socket, {
        type: 'cdp.control',
        id: 'start',
        runId: 'run-1',
        action: 'start',
        tabId: 7,
      })
      await idleStarted
      // idle wait 期间：命令守卫独占已生效（ownsTab=true），但 Fetch 事件仍归扩展处理
      expect(bridge.ownsTab(7)).toBe(true)
      expect(bridge.ownsFetch(7)).toBe(false)

      listeners.forEach((fn) =>
        fn({ tabId: 7 }, 'Fetch.requestPaused', {
          requestId: 'req-during-wait',
          request: { url: 'https://example.com/a', method: 'GET', headers: {} },
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sendCalls).toContainEqual({ method: 'Fetch.continueRequest', tabId: 7 })

      releaseIdle()
      await startPromise
      expect(bridge.ownsFetch(7)).toBe(true)

      // 接管完成后：扩展不再消费 Fetch.requestPaused（交由 Playwright 自己处理）
      sendCalls.length = 0
      listeners.forEach((fn) =>
        fn({ tabId: 7 }, 'Fetch.requestPaused', {
          requestId: 'req-in-run',
          request: { url: 'https://example.com/b', method: 'GET', headers: {} },
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sendCalls).toEqual([])

      // 接管完成后即便对该 tab 新增 route，也不会重开 Fetch 域去抢 Playwright 的请求
      await network.routeRequest(7, '/api/x', { body: { ok: 1 } })
      expect(sendCalls.some((call) => call.method === 'Fetch.enable')).toBe(false)
    } finally {
      bridge.clear()
      if (originalChrome) Object.defineProperty(globalThis, 'chrome', originalChrome)
      else Reflect.deleteProperty(globalThis, 'chrome')
    }
  })
})
