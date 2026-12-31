import { lazyValue } from '../extension/background/lazy.js'
import { describe, expect, spyOn, test } from 'bun:test'
import { createConnectionRuntime } from '../extension/background/connection.js'
import { createConnectionChromeListeners } from '../extension/background/connection-listeners.js'
import type { createPlaywrightCdpBridge } from '../extension/background/playwright-cdp.js'
import { createExtensionState } from '../extension/background/state.js'
import { invalidatePageRefs } from '../extension/background/targeting.js'
import {
  CONNECTION_DIAGNOSTICS_STORAGE_KEY,
  RELAY_PORT_STORAGE_KEY,
  STORAGE_KEY,
} from '../extension/shared.js'
import { stub, stubStorageLocalGet, storageValue } from './test-doubles.js'

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  readonly url: string
  readonly sentMessages: string[] = []
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>()

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const listeners = this.listeners.get(type) || []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  send(message: string): void {
    this.sentMessages.push(message)
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED
    this.dispatch('close', { code: 1000, reason: '', wasClean: true })
  }

  dispatch(type: string, event: unknown = {}): void {
    if (type === 'open') {
      this.readyState = MockWebSocket.OPEN
    }

    for (const listener of this.listeners.get(type) || []) {
      listener(event)
    }
  }
}

function defineGlobalValue(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

type InstalledListener = (details?: { reason?: string }) => void

/** 用真实注册的 onInstalled listener 驱动安装引导逻辑，避免只测抽离后的纯函数。 */
function createInstalledListenerHarness(options: { token: string; readError?: boolean }) {
  const originalGlobals = {
    chrome: globalThis.chrome,
    WebSocket: globalThis.WebSocket,
  }

  const installedListeners: InstalledListener[] = []
  let openOptionsPageCalls = 0

  defineGlobalValue('chrome', {
    runtime: {
      id: 'ext-id',
      getManifest: () => ({ version: '1.2.3' }),
      lastError: undefined,
      onInstalled: {
        addListener: (listener: InstalledListener) => installedListeners.push(listener),
      },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} },
      openOptionsPage: async () => {
        openOptionsPageCalls += 1
      },
    },
    storage: {
      local: {
        set: async () => {},
        get: async () => ({}),
      },
      onChanged: { addListener: () => {} },
    },
    tabs: { onRemoved: { addListener: () => {} } },
    debugger: { onEvent: { addListener: () => {} } },
  })
  defineGlobalValue('WebSocket', MockWebSocket)

  const runtime = createConnectionRuntime({
    state: createExtensionState(57978),
    handleDebuggerDetach: () => {},
    handlePageNavigation: () => {},
    network: lazyValue({ handleRequestPaused: async () => {}, handleEvent: async () => {} }),
    listTabs: async () => [],
    handleCommand: async () => ({ ok: true }),
    sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    storageLocalGet: stubStorageLocalGet(async (keys: string | string[] | null) => {
      if (options.readError) {
        throw new Error('storage unavailable')
      }

      if (Array.isArray(keys)) {
        return Object.fromEntries(
          keys.map((key) => [key, key === STORAGE_KEY ? options.token : undefined]),
        )
      }

      if (typeof keys === 'string') {
        return { [keys]: keys === STORAGE_KEY ? options.token : undefined }
      }

      return { [STORAGE_KEY]: options.token }
    }),
    storageLocalSet: async () => {},
    clearTabRuntimeState: () => {},
    detachDebugger: async () => {},
    getDialogStatus: () => ({}),
  })
  runtime.registerChromeListeners()

  return {
    listener: installedListeners[0]!,
    openOptionsPageCalls: () => openOptionsPageCalls,
    restore: () => {
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
    },
  }
}

describe('extension background connection', () => {
  test('connects with persisted relay port and publishes state only after open', async () => {
    const originalGlobals = {
      chrome: globalThis.chrome,
      WebSocket: globalThis.WebSocket,
    }

    const listenerRegistry = {
      runtimeInstalled: [] as Array<() => void>,
      runtimeStartup: [] as Array<() => void>,
      runtimeMessage: [] as Array<
        (message: unknown, sender: unknown, sendResponse: (value: unknown) => void) => boolean
      >,
      tabsRemoved: [] as Array<(tabId: number) => void>,
      storageChanged: [] as Array<
        (changes: Record<string, { newValue?: unknown }>, areaName: string) => void
      >,
      debuggerEvent: [] as Array<
        (source: { tabId?: number }, method: string, params: unknown) => void
      >,
    }

    const storageValues = {
      autobrowserToken: 'saved-token',
      autobrowserRelayPort: 49002,
    }

    defineGlobalValue('chrome', {
      runtime: {
        id: 'ext-id',
        getManifest: () => ({ version: '1.2.3' }),
        lastError: undefined,
        onInstalled: {
          addListener: (listener: () => void) => listenerRegistry.runtimeInstalled.push(listener),
        },
        onStartup: {
          addListener: (listener: () => void) => listenerRegistry.runtimeStartup.push(listener),
        },
        onMessage: {
          addListener: (
            listener: (
              message: unknown,
              sender: unknown,
              sendResponse: (value: unknown) => void,
            ) => boolean,
          ) => listenerRegistry.runtimeMessage.push(listener),
        },
        openOptionsPage: async () => {},
      },
      storage: {
        local: {
          set: async () => {},
          get: async (keys: string | string[] | null) => {
            if (Array.isArray(keys)) {
              return Object.fromEntries(
                keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
              )
            }

            if (typeof keys === 'string') {
              return { [keys]: storageValues[keys as keyof typeof storageValues] }
            }

            return storageValues
          },
        },
        onChanged: {
          addListener: (
            listener: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void,
          ) => listenerRegistry.storageChanged.push(listener),
        },
      },
      tabs: {
        onRemoved: {
          addListener: (listener: (tabId: number) => void) =>
            listenerRegistry.tabsRemoved.push(listener),
        },
      },
      debugger: {
        onEvent: {
          addListener: (
            listener: (source: { tabId?: number }, method: string, params: unknown) => void,
          ) => listenerRegistry.debuggerEvent.push(listener),
        },
      },
    })

    defineGlobalValue('WebSocket', MockWebSocket)

    const state = createExtensionState(57978)

    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({
        handleRequestPaused: async () => {},
        handleEvent: async () => {},
      }),
      listTabs: async () => [
        {
          id: 11,
          handle: 't1',
          title: 'active',
          url: 'https://example.com/active',
          active: true,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
        {
          id: 22,
          handle: 't2',
          title: 'target',
          url: 'https://example.com/target',
          active: false,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
      ],
      handleCommand: async () => ({ ok: true }),
      sendDebuggerCommand: async <TResult = unknown>(
        _tabId: number,
        _method: string,
        _params: Record<string, unknown> = {},
      ): Promise<TResult> => ({}) as TResult,
      storageLocalGet: async <T extends Record<string, unknown> = Record<string, unknown>>(
        keys: string | string[] | null,
      ): Promise<T> => {
        if (Array.isArray(keys)) {
          return storageValue<T>(
            Object.fromEntries(
              keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
            ),
          )
        }

        if (typeof keys === 'string') {
          return storageValue<T>({ [keys]: storageValues[keys as keyof typeof storageValues] })
        }

        return storageValue<T>(storageValues)
      },
      storageLocalSet: async () => {},
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      expect(MockWebSocket.instances).toHaveLength(0)

      runtime.initialize()
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(1)

      state.targeting.pageEpochs.set(11, 4)

      const socket = MockWebSocket.instances[0]!
      expect(socket.url).toContain('ws://127.0.0.1:49002/ws')
      expect(socket.url).toContain('token=saved-token')
      expect(socket.sentMessages).toHaveLength(0)

      socket.dispatch('open')
      await flushMicrotasks()
      expect(socket.sentMessages).toHaveLength(3)

      const helloMessage = JSON.parse(socket.sentMessages[0]!) as {
        type?: string
        version?: string
      }
      const heartbeatMessage = JSON.parse(socket.sentMessages[1]!) as {
        type?: string
      }
      const stateMessage = JSON.parse(socket.sentMessages[2]!) as {
        type?: string
        activeTabId?: unknown
        pageEpochs?: Record<string, unknown>
      }

      expect(helloMessage.type).toBe('extension.hello')
      expect(helloMessage.version).toBe('1.2.3')
      expect(heartbeatMessage.type).toBe('heartbeat')
      expect(stateMessage.type).toBe('state')
      expect(stateMessage.pageEpochs).toEqual({
        11: 4,
        22: 1,
      })
    } finally {
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances = []
    }
  })

  test('keeps retrying with capped exponential backoff instead of stopping permanently', async () => {
    const originalGlobals = {
      chrome: globalThis.chrome,
      WebSocket: globalThis.WebSocket,
    }

    defineGlobalValue('chrome', {
      runtime: {
        id: 'test-extension-id',
        getManifest: () => ({ version: '1.2.3' }),
        onInstalled: {
          addListener: () => {},
        },
        onStartup: {
          addListener: () => {},
        },
        onMessage: {
          addListener: () => {},
        },
        openOptionsPage: async () => {},
      },
      debugger: {
        onEvent: {
          addListener: () => {},
        },
      },
      storage: {
        local: {
          set: async () => {},
          get: async (keys: string | string[] | null) => {
            if (Array.isArray(keys)) {
              return Object.fromEntries(
                keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
              )
            }

            if (typeof keys === 'string') {
              return { [keys]: keys === STORAGE_KEY ? 'test-token' : 57978 }
            }

            return {
              [STORAGE_KEY]: 'test-token',
              [RELAY_PORT_STORAGE_KEY]: 57978,
            }
          },
        },
        onChanged: {
          addListener: () => {},
        },
      },
      tabs: {
        onRemoved: {
          addListener: () => {},
        },
      },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances = []

    const state = createExtensionState(57978)
    state.connection.reconnectAttempts = 6
    const cancelledCommands: string[] = []

    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({
        handleRequestPaused: async () => {},
        handleEvent: async () => {},
      }),
      listTabs: async () => [
        {
          id: 11,
          handle: 't1',
          title: 'active',
          url: 'https://example.com/active',
          active: true,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
      ],
      handleCommand: async () => ({ ok: true }),
      cancelCommand: (id) => {
        cancelledCommands.push(id)
        return true
      },
      sendDebuggerCommand: async <TResult = unknown>(
        _tabId: number,
        _method: string,
        _params: Record<string, unknown> = {},
      ): Promise<TResult> => ({}) as TResult,
      storageLocalGet: async <T extends Record<string, unknown> = Record<string, unknown>>(
        keys: string | string[] | null,
      ): Promise<T> => {
        if (Array.isArray(keys)) {
          return storageValue<T>(
            Object.fromEntries(
              keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
            ),
          )
        }

        if (typeof keys === 'string') {
          return storageValue<T>({ [keys]: keys === STORAGE_KEY ? 'test-token' : 57978 })
        }

        return storageValue<T>({
          [STORAGE_KEY]: 'test-token',
          [RELAY_PORT_STORAGE_KEY]: 57978,
        })
      },
      storageLocalSet: async () => {},
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(MockWebSocket.instances).toHaveLength(1)

      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()

      socket.dispatch('message', {
        data: JSON.stringify({ type: 'command', id: 'stuck-command', command: 'eval', args: {} }),
      })
      socket.dispatch('message', {
        data: JSON.stringify({
          type: 'command',
          id: 'queued-command',
          command: 'snapshot',
          args: {},
        }),
      })
      socket.dispatch('close', { code: 1006, reason: 'relay closed', wasClean: false })

      expect(cancelledCommands).toEqual(['queued-command', 'stuck-command'])
      expect(state.connection.shouldReconnect).toBe(true)
      expect(state.connection.reconnectTimer).not.toBeNull()

      expect(MockWebSocket.instances).toHaveLength(1)
    } finally {
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances = []
    }
  })

  function createAsyncCancelConnection(options: {
    handleCommand: Parameters<typeof createConnectionRuntime>[0]['handleCommand']
    cancelCommand: NonNullable<Parameters<typeof createConnectionRuntime>[0]['cancelCommand']>
  }) {
    const originalGlobals = { chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }
    defineGlobalValue('chrome', {
      runtime: {
        id: 'test-extension-id',
        getManifest: () => ({ version: '1.2.3' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      debugger: { onEvent: { addListener: () => {} } },
      storage: {
        local: {
          set: async () => {},
          get: async (keys: string | string[] | null) => {
            if (Array.isArray(keys)) {
              return Object.fromEntries(
                keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
              )
            }
            if (typeof keys === 'string') {
              return { [keys]: keys === STORAGE_KEY ? 'test-token' : 57978 }
            }
            return { [STORAGE_KEY]: 'test-token', [RELAY_PORT_STORAGE_KEY]: 57978 }
          },
        },
        onChanged: { addListener: () => {} },
      },
      tabs: { onRemoved: { addListener: () => {} } },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances = []

    const state = createExtensionState(57978)
    state.connection.reconnectAttempts = 6
    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({ handleRequestPaused: async () => {}, handleEvent: async () => {} }),
      listTabs: async () => [],
      handleCommand: options.handleCommand,
      cancelCommand: options.cancelCommand,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalGet: async <T extends Record<string, unknown> = Record<string, unknown>>(
        keys: string | string[] | null,
      ): Promise<T> => {
        if (Array.isArray(keys)) {
          return storageValue<T>(
            Object.fromEntries(
              keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
            ),
          )
        }
        if (typeof keys === 'string') {
          return storageValue<T>({ [keys]: keys === STORAGE_KEY ? 'test-token' : 57978 })
        }
        return storageValue<T>({
          [STORAGE_KEY]: 'test-token',
          [RELAY_PORT_STORAGE_KEY]: 57978,
        })
      },
      storageLocalSet: async () => {},
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    return {
      state,
      runtime,
      restore: () => {
        if (state.connection.reconnectTimer) {
          clearTimeout(state.connection.reconnectTimer)
          state.connection.reconnectTimer = null
        }
        if (state.connection.heartbeatTimer) {
          clearInterval(state.connection.heartbeatTimer)
          state.connection.heartbeatTimer = null
        }
        defineGlobalValue('chrome', originalGlobals.chrome)
        defineGlobalValue('WebSocket', originalGlobals.WebSocket)
        MockWebSocket.instances = []
      },
    }
  }

  test('ws cancel marks the transfer cancelled synchronously and awaits async cancelCommand', async () => {
    const commandGates = new Map<string, () => void>()
    const events: string[] = []
    const cancelResolvers = new Map<string, (value: boolean) => void>()
    const warnings: unknown[][] = []
    const warnSpy = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args)
    })
    const harness = createAsyncCancelConnection({
      handleCommand: async (message) => {
        await new Promise<void>((resolve) => {
          commandGates.set(String(message.id), resolve)
        })
        return { id: message.id }
      },
      cancelCommand: (id) => {
        events.push(`cancel-start:${id}`)
        if (id === 'cancel-reject') {
          return Promise.reject(new Error('cancel failed'))
        }
        return new Promise<boolean>((resolve) => {
          cancelResolvers.set(id, resolve)
        }).then((value) => {
          events.push(`cancel-done:${id}`)
          return value
        })
      },
    })

    try {
      harness.runtime.registerChromeListeners()
      harness.runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()
      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()

      const responsesFor = (id: string) =>
        socket.sentMessages
          .map((raw) => JSON.parse(raw) as { type?: string; id?: string })
          .filter((message) => message.type === 'response' && message.id === id)

      // (a)/(b)：cancel 到达即同步标记取消并抑制回执，不等待异步 cancelCommand resolve
      socket.dispatch('message', {
        data: JSON.stringify({
          type: 'command',
          id: 'cancel-pending',
          command: 'snapshot',
          args: {},
        }),
      })
      await flushMicrotasks()
      socket.dispatch('message', {
        data: JSON.stringify({ type: 'cancel', id: 'cancel-pending' }),
      })
      expect(events).toEqual(['cancel-start:cancel-pending'])
      expect(cancelResolvers.has('cancel-pending')).toBe(true)

      // cancelCommand 仍 pending 时命令先完成：响应被取消效果抑制（旧 await-first 实现会发出响应）
      commandGates.get('cancel-pending')?.()
      await flushMicrotasks()
      expect(responsesFor('cancel-pending')).toHaveLength(0)

      cancelResolvers.get('cancel-pending')?.(true)
      await flushMicrotasks()
      expect(events).toEqual(['cancel-start:cancel-pending', 'cancel-done:cancel-pending'])
      expect(responsesFor('cancel-pending')).toHaveLength(0)

      // cancelCommand reject 仍被 await 与 catch，不产生未处理 rejection
      socket.dispatch('message', {
        data: JSON.stringify({
          type: 'command',
          id: 'cancel-reject',
          command: 'snapshot',
          args: {},
        }),
      })
      await flushMicrotasks()
      socket.dispatch('message', {
        data: JSON.stringify({ type: 'cancel', id: 'cancel-reject' }),
      })
      await flushMicrotasks()
      expect(events).toContain('cancel-start:cancel-reject')
      expect(
        warnings.some(
          (args) =>
            args[0] === 'failed to cancel command' &&
            args[1] === 'cancel-reject' &&
            args[2] instanceof Error,
        ),
      ).toBe(true)
      commandGates.get('cancel-reject')?.()
      await flushMicrotasks()
      expect(responsesFor('cancel-reject')).toHaveLength(0)
    } finally {
      warnSpy.mockRestore()
      harness.restore()
    }
  })

  test('close does not block cleanup and reconnect on a pending async cancelCommand', async () => {
    const events: string[] = []
    const cancelResolvers: Array<(value: boolean) => void> = []
    const harness = createAsyncCancelConnection({
      handleCommand: async () => await new Promise(() => {}),
      cancelCommand: (id) => {
        events.push(`cancel-start:${id}`)
        return new Promise<boolean>((resolve) => {
          cancelResolvers.push(resolve)
        })
      },
    })

    try {
      harness.runtime.registerChromeListeners()
      harness.runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()
      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()

      socket.dispatch('message', {
        data: JSON.stringify({ type: 'command', id: 'close-cancel', command: 'eval', args: {} }),
      })
      await flushMicrotasks()
      socket.dispatch('close', { code: 1006, reason: 'relay closed', wasClean: false })

      // 取消 Promise 仍 pending，但断连清理与重连调度同步完成
      expect(events).toEqual(['cancel-start:close-cancel'])
      expect(harness.state.connection.socket).toBeNull()
      expect(harness.state.connection.connecting).toBe(false)
      expect(harness.state.connection.shouldReconnect).toBe(true)
      expect(harness.state.connection.reconnectTimer).not.toBeNull()
      expect(MockWebSocket.instances).toHaveLength(1)

      cancelResolvers.shift()?.(true)
      await flushMicrotasks()
      expect(events).toEqual(['cancel-start:close-cancel'])
    } finally {
      harness.restore()
    }
  })

  test('registers a keepalive alarm and redials only when the connection is gone', async () => {
    const originalGlobals = { chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }
    const alarmListeners: Array<(alarm: { name?: string }) => void> = []
    const createdAlarms: Array<{ name: string; periodInMinutes?: number | undefined }> = []
    const diagnosticsWrites: Array<Record<string, unknown>> = []

    defineGlobalValue('chrome', {
      runtime: {
        id: 'ext-id',
        getManifest: () => ({ version: '1.2.3' }),
        lastError: undefined,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      storage: {
        local: { set: async () => {}, get: async () => ({}) },
        onChanged: { addListener: () => {} },
      },
      tabs: { onRemoved: { addListener: () => {} } },
      debugger: { onEvent: { addListener: () => {} } },
      alarms: {
        get: async () => undefined,
        create: (name: string, info: { periodInMinutes?: number } = {}) => {
          createdAlarms.push({ name, periodInMinutes: info.periodInMinutes })
        },
        onAlarm: {
          addListener: (listener: (alarm: { name?: string }) => void) =>
            alarmListeners.push(listener),
        },
      },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances.length = 0

    const state = createExtensionState(57978)
    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({ handleRequestPaused: async () => {}, handleEvent: async () => {} }),
      listTabs: async () => [],
      handleCommand: async () => ({ ok: true }),
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalGet: stubStorageLocalGet(async (keys: string | string[] | null) => {
        if (Array.isArray(keys)) {
          return Object.fromEntries(keys.map((key) => [key, key === STORAGE_KEY ? 't' : 57978]))
        }
        if (typeof keys === 'string') return { [keys]: keys === STORAGE_KEY ? 't' : 57978 }
        return { [STORAGE_KEY]: 't', [RELAY_PORT_STORAGE_KEY]: 57978 }
      }),
      storageLocalSet: async (items: Record<string, unknown>) => {
        diagnosticsWrites.push(items)
      },
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      // get-before-create 先 await alarms.get 再决定是否 create，需要等一个微任务
      await flushMicrotasks()
      expect(createdAlarms).toEqual([{ name: 'autobrowser-keepalive', periodInMinutes: 0.5 }])
      expect(alarmListeners).toHaveLength(1)

      runtime.initialize()
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(1)

      // 连接还活着时，alarm 不应把正常连接踢掉重来
      MockWebSocket.instances[0]!.readyState = MockWebSocket.OPEN
      alarmListeners[0]!({ name: 'autobrowser-keepalive' })
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(1)

      // service worker 被回收后连接是 CLOSED，alarm 应把拨号补回来
      MockWebSocket.instances[0]!.readyState = MockWebSocket.CLOSED
      alarmListeners[0]!({ name: 'autobrowser-keepalive' })
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(2)

      // 触发次数要落进诊断，extension info 才能证明 alarm 真的在按时唤醒 worker
      const latest = diagnosticsWrites.at(-1)?.[CONNECTION_DIAGNOSTICS_STORAGE_KEY] as
        | { keepalive?: { alarmFires: number; lastAlarmAt: string | null } }
        | undefined
      expect(latest?.keepalive?.alarmFires).toBe(2)
      expect(typeof latest?.keepalive?.lastAlarmAt).toBe('string')
    } finally {
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
    }
  })

  test('reuses an existing keepalive alarm instead of resetting its schedule on every worker start', async () => {
    const originalGlobals = { chrome: globalThis.chrome }
    const createdAlarms: Array<{ name: string; periodInMinutes?: number | undefined }> = []
    let existingAlarm: { name: string; periodInMinutes?: number } | undefined

    defineGlobalValue('chrome', {
      runtime: {
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      tabs: { onRemoved: { addListener: () => {} } },
      storage: { onChanged: { addListener: () => {} } },
      alarms: {
        get: async (name: string) => (existingAlarm?.name === name ? existingAlarm : undefined),
        create: (name: string, info: { periodInMinutes?: number } = {}) => {
          createdAlarms.push({ name, periodInMinutes: info.periodInMinutes })
        },
        onAlarm: { addListener: () => {} },
      },
    })

    try {
      const state = createExtensionState(57978)
      const listeners = createConnectionChromeListeners({
        state,
        clearTabRuntimeState: () => {},
        detachDebugger: async () => {},
        getDialogStatus: () => ({}),
        getToken: async () => '',
        saveToken: async () => {},
        connect: async () => {},
        requestReconnect: () => {},
        persistDiagnostics: () => {},
      })

      // 已存在且周期一致：不重复 create，避免把下次触发时间推后
      existingAlarm = { name: 'autobrowser-keepalive', periodInMinutes: 0.5 }
      listeners.registerChromeListeners()
      await flushMicrotasks()
      expect(createdAlarms).toEqual([])

      // 已存在但周期不一致：重建
      existingAlarm = { name: 'autobrowser-keepalive', periodInMinutes: 1 }
      listeners.registerChromeListeners()
      await flushMicrotasks()
      expect(createdAlarms).toEqual([{ name: 'autobrowser-keepalive', periodInMinutes: 0.5 }])

      // 不存在：创建
      existingAlarm = undefined
      listeners.registerChromeListeners()
      await flushMicrotasks()
      expect(createdAlarms).toHaveLength(2)
    } finally {
      defineGlobalValue('chrome', originalGlobals.chrome)
    }
  })

  test('opens the options page once on initial install without a saved token', async () => {
    const harness = createInstalledListenerHarness({ token: '' })

    try {
      harness.listener({ reason: 'install' })
      await flushMicrotasks()

      expect(harness.openOptionsPageCalls()).toBe(1)
    } finally {
      harness.restore()
    }
  })

  test('does not open the options page on initial install when a token already exists', async () => {
    const harness = createInstalledListenerHarness({ token: 'existing-token' })

    try {
      harness.listener({ reason: 'install' })
      await flushMicrotasks()

      expect(harness.openOptionsPageCalls()).toBe(0)
    } finally {
      harness.restore()
    }
  })

  test('does not open the options page when an existing install updates', async () => {
    const harness = createInstalledListenerHarness({ token: '' })

    try {
      harness.listener({ reason: 'update' })
      await flushMicrotasks()

      expect(harness.openOptionsPageCalls()).toBe(0)
    } finally {
      harness.restore()
    }
  })

  test('swallows token read failures on install instead of opening the options page', async () => {
    const harness = createInstalledListenerHarness({ token: '', readError: true })

    try {
      harness.listener({ reason: 'install' })
      await flushMicrotasks()

      expect(harness.openOptionsPageCalls()).toBe(0)
    } finally {
      harness.restore()
    }
  })

  test('ignores late events from a superseded socket without disturbing the new connection', async () => {
    const originalGlobals = {
      chrome: globalThis.chrome,
      WebSocket: globalThis.WebSocket,
    }
    const alarmListeners: Array<(alarm: { name?: string }) => void> = []

    defineGlobalValue('chrome', {
      runtime: {
        id: 'ext-id',
        getManifest: () => ({ version: '1.2.3' }),
        lastError: undefined,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      storage: {
        local: { set: async () => {}, get: async () => ({}) },
        onChanged: { addListener: () => {} },
      },
      tabs: { onRemoved: { addListener: () => {} } },
      debugger: { onEvent: { addListener: () => {} } },
      alarms: {
        get: async () => undefined,
        create: () => {},
        onAlarm: {
          addListener: (listener: (alarm: { name?: string }) => void) =>
            alarmListeners.push(listener),
        },
      },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances = []

    const state = createExtensionState(57978)
    const cancelledCommands: string[] = []
    const commandInvocations: string[] = []
    let uploadDisposes = 0
    let playwrightClears = 0

    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: () => {},
      handlePageNavigation: () => {},
      network: lazyValue({ handleRequestPaused: async () => {}, handleEvent: async () => {} }),
      fileUploads: {
        confirm: () => {},
        dispose: () => {
          uploadDisposes += 1
        },
      },
      playwrightCdp: lazyValue(
        stub<ReturnType<typeof createPlaywrightCdpBridge>>({
          handleMessage: async () => true,
          handleDebuggerEvent: () => {},
          handleDebuggerDetach: () => {},
          handleTabRemoved: () => {},
          ownsTab: () => false,
          ownsFetch: () => false,
          clear: () => {
            playwrightClears += 1
          },
        }),
      ),
      listTabs: async () => [],
      handleCommand: async (message) => {
        commandInvocations.push(String(message.id))
        if (message.id === 'stale-command') {
          // 旧连接上挂一条永不完成的命令，用于验证迟到的 close 仍会释放它
          return await new Promise(() => {})
        }
        return { ok: true }
      },
      cancelCommand: (id) => {
        cancelledCommands.push(id)
        return true
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalGet: stubStorageLocalGet(async (keys: string | string[] | null) => {
        if (Array.isArray(keys)) {
          return Object.fromEntries(keys.map((key) => [key, key === STORAGE_KEY ? 't' : 57978]))
        }
        if (typeof keys === 'string') return { [keys]: keys === STORAGE_KEY ? 't' : 57978 }
        return { [STORAGE_KEY]: 't', [RELAY_PORT_STORAGE_KEY]: 57978 }
      }),
      storageLocalSet: async () => {},
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(MockWebSocket.instances).toHaveLength(1)
      const staleSocket = MockWebSocket.instances[0]!
      staleSocket.dispatch('open')
      await flushMicrotasks()

      expect(state.connection.status).toBe('connected')
      expect(state.connection.heartbeatTimer).not.toBeNull()

      staleSocket.dispatch('message', {
        data: JSON.stringify({ type: 'command', id: 'stale-command', command: 'eval', args: {} }),
      })
      expect(commandInvocations).toEqual(['stale-command'])

      // 旧 socket 已 CLOSED 但 close 事件尚未派发：keepalive 先拨了一条新连接
      staleSocket.readyState = MockWebSocket.CLOSED
      alarmListeners[0]?.({ name: 'autobrowser-keepalive' })
      await flushMicrotasks()
      await flushMicrotasks()

      expect(MockWebSocket.instances).toHaveLength(2)
      const currentSocket = MockWebSocket.instances[1]!
      currentSocket.dispatch('open')
      await flushMicrotasks()

      currentSocket.dispatch('message', {
        data: JSON.stringify({
          type: 'heartbeat',
          sentAt: '2026-05-09T11:59:59.000Z',
          receivedAt: '2026-05-09T12:00:00.000Z',
        }),
      })

      expect<unknown>(state.connection.socket).toBe(currentSocket)
      expect(state.connection.status).toBe('connected')
      expect(state.connection.lastHeartbeatAt).toBe('2026-05-09T12:00:00.000Z')

      const heartbeatTimer = state.connection.heartbeatTimer
      expect(heartbeatTimer).not.toBeNull()
      // 模拟新连接上还有一个等待 relay 回执的心跳超时定时器
      state.connection.heartbeatTimeoutTimer = setTimeout(() => {}, 60_000)
      const heartbeatTimeoutTimer = state.connection.heartbeatTimeoutTimer
      state.connection.reconnectAttempts = 4
      state.connection.fileUploadSupported = true

      // 旧 socket 迟到的 close：不得清掉新连接、新心跳、上传/Playwright 状态，也不得安排重连
      staleSocket.dispatch('close', { code: 1006, reason: 'late relay close', wasClean: false })

      expect<unknown>(state.connection.socket).toBe(currentSocket)
      expect(state.connection.status).toBe('connected')
      expect(state.connection.error).toBeNull()
      expect(state.connection.heartbeatTimer).toBe(heartbeatTimer)
      expect(state.connection.heartbeatTimeoutTimer).toBe(heartbeatTimeoutTimer)
      expect(state.connection.lastHeartbeatAt).toBe('2026-05-09T12:00:00.000Z')
      expect(state.connection.lastSocketClose).toBeNull()
      expect(state.connection.reconnectTimer).toBeNull()
      expect(state.connection.reconnectAttempts).toBe(4)
      expect(state.connection.fileUploadSupported).toBe(true)
      expect(MockWebSocket.instances).toHaveLength(2)
      expect(uploadDisposes).toBe(0)
      expect(playwrightClears).toBe(0)
      // 旧 socket 自己的未完成命令仍要释放，不能占住全局 FIFO
      expect(cancelledCommands).toEqual(['stale-command'])

      // 旧 socket 的 message 不能处理命令，也不能更新新连接的心跳与握手能力
      staleSocket.dispatch('message', {
        data: JSON.stringify({
          type: 'command',
          id: 'late-command',
          command: 'snapshot',
          args: {},
        }),
      })
      staleSocket.dispatch('message', {
        data: JSON.stringify({ type: 'hello', capabilities: {} }),
      })
      staleSocket.dispatch('message', {
        data: JSON.stringify({ type: 'heartbeat', receivedAt: '2026-05-09T13:00:00.000Z' }),
      })
      expect(commandInvocations).toEqual(['stale-command'])
      expect(state.connection.fileUploadSupported).toBe(true)
      expect(state.connection.lastHeartbeatAt).toBe('2026-05-09T12:00:00.000Z')

      // 旧 socket 迟到的 open 不能重置重连计数、状态或接管心跳
      staleSocket.dispatch('open')
      expect<unknown>(state.connection.socket).toBe(currentSocket)
      expect(state.connection.status).toBe('connected')
      expect(state.connection.heartbeatTimer).toBe(heartbeatTimer)
      expect(state.connection.reconnectAttempts).toBe(4)

      // 旧 socket 迟到的 error 同样只清理自己
      staleSocket.dispatch('error')
      expect<unknown>(state.connection.socket).toBe(currentSocket)
      expect(state.connection.status).toBe('connected')
      expect(state.connection.error).toBeNull()
      expect(state.connection.heartbeatTimer).toBe(heartbeatTimer)
      expect(state.connection.lastSocketClose).toBeNull()
      expect(MockWebSocket.instances).toHaveLength(2)

      // 新连接仍能正常处理命令
      currentSocket.dispatch('message', {
        data: JSON.stringify({ type: 'command', id: 'new-command', command: 'snapshot', args: {} }),
      })
      await flushMicrotasks()
      expect(commandInvocations).toContain('new-command')
      expect<unknown>(state.connection.socket).toBe(currentSocket)
      expect(playwrightClears).toBe(0)
    } finally {
      state.connection.shouldReconnect = false
      if (state.connection.heartbeatTimer) clearInterval(state.connection.heartbeatTimer)
      if (state.connection.heartbeatTimeoutTimer)
        clearTimeout(state.connection.heartbeatTimeoutTimer)
      if (state.connection.reconnectTimer) clearTimeout(state.connection.reconnectTimer)
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances = []
    }
  })

  test('socket close keeps network request history and page epochs for reconnect recovery', async () => {
    const originalGlobals = { chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }
    defineGlobalValue('chrome', {
      runtime: {
        id: 'test-extension-id',
        getManifest: () => ({ version: '1.2.3' }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      debugger: {
        onEvent: { addListener: () => {} },
      },
      storage: {
        local: {
          set: async () => {},
          get: async (keys: string | string[] | null) => {
            if (Array.isArray(keys)) {
              return Object.fromEntries(
                keys.map((key) => [key, key === STORAGE_KEY ? 'test-token' : 57978]),
              )
            }

            if (typeof keys === 'string') {
              return { [keys]: keys === STORAGE_KEY ? 'test-token' : 57978 }
            }

            return { [STORAGE_KEY]: 'test-token', [RELAY_PORT_STORAGE_KEY]: 57978 }
          },
        },
        onChanged: { addListener: () => {} },
      },
      tabs: {
        onRemoved: { addListener: () => {} },
      },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances = []

    const state = createExtensionState(57978)
    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({
        handleRequestPaused: async () => {},
        handleEvent: async () => {},
      }),
      listTabs: async () => [],
      handleCommand: async () => ({ ok: true }),
      sendDebuggerCommand: async <TResult = unknown>() => ({}) as TResult,
      storageLocalGet: async <T extends Record<string, unknown> = Record<string, unknown>>() =>
        storageValue<T>({ [STORAGE_KEY]: 'test-token', [RELAY_PORT_STORAGE_KEY]: 57978 }),
      storageLocalSet: async () => {},
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()

      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()

      state.network.requests.push({
        id: '1:req',
        tabId: 11,
        url: 'https://example.com/api',
        method: 'GET',
      })
      state.targeting.pageEpochs.set(11, 4)

      socket.dispatch('close', { code: 1006, reason: 'relay closed', wasClean: false })

      // 契约：断连只清理连接/命令/上传状态，不得清网络请求历史或 pageEpochs；
      // 否则重连后同一 tab 的 ref 与 epoch 会突然失效（曾被误判为 service worker 重建）。
      expect(state.network.requests.map((record) => record.id)).toEqual(['1:req'])
      expect(state.targeting.pageEpochs.get(11)).toBe(4)
      expect(state.connection.shouldReconnect).toBe(true)
    } finally {
      state.connection.shouldReconnect = false
      if (state.connection.reconnectTimer) clearTimeout(state.connection.reconnectTimer)
      if (state.connection.heartbeatTimer) clearInterval(state.connection.heartbeatTimer)
      if (state.connection.heartbeatTimeoutTimer)
        clearTimeout(state.connection.heartbeatTimeoutTimer)
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances = []
    }
  })
})
