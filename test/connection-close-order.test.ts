import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRuntime } from '../src/node/runtime.js'
import type { ExtensionMetadata } from '../src/node/runtime-types.js'
import { createConnectionHeartbeat } from '../extension/background/connection-heartbeat.js'
import { createConnectionRuntime } from '../extension/background/connection.js'
import { lazyValue } from '../extension/background/lazy.js'
import { createExtensionState } from '../extension/background/state.js'
import { RELAY_PORT_STORAGE_KEY, STORAGE_KEY } from '../extension/shared.js'
import {
  EXTENSION_HEARTBEAT_INTERVAL_MS,
  EXTENSION_HEARTBEAT_TIMEOUT_MS,
} from '../src/core/timeouts.js'
import { stub, stubStorageLocalGet } from './test-doubles.js'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met before timeout')
    }
    await delay(5)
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

describe('connection close ordering', () => {
  test('attach switches to the new socket before closing the old one so synchronous close cannot clobber state', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-close-order-'))
    const runtime = await createRuntime({ homeDir, heartbeatTimeoutMs: 0, requestTimeoutMs: 2_000 })
    const socketsById = new Map<string, Bun.ServerWebSocket<ExtensionMetadata>>()
    const server = Bun.serve<ExtensionMetadata>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, server) {
        const id = new URL(request.url).searchParams.get('id')
        if (server.upgrade(request, { data: { extensionId: id } })) return
        return new Response('upgrade required', { status: 400 })
      },
      websocket: {
        open(socket) {
          socketsById.set(socket.data.extensionId ?? '', socket)
          runtime.attachExtension(socket, socket.data)
        },
        message(_socket, message) {
          runtime.handleExtensionMessage(message)
        },
        close(socket, code, reason) {
          runtime.detachExtension(socket, {
            reason: 'socket-closed',
            closeCode: code,
            closeReason: reason,
          })
        },
      },
    })
    let oldClient: WebSocket | null = null
    let newClient: WebSocket | null = null
    try {
      const openClient = (id: string, onMessage?: (ws: WebSocket, raw: string) => void) =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?id=${id}`)
          if (onMessage) {
            ws.addEventListener('message', (event) => onMessage(ws, String(event.data)))
          }
          ws.addEventListener('open', () => resolve(ws))
          ws.addEventListener('error', () => reject(new Error(`failed to connect ${id}`)))
        })

      oldClient = await openClient('old')
      await waitFor(() => socketsById.has('old'))
      const oldSocket = socketsById.get('old')!
      expect(runtime.runtime.extensionSocket).toBe(oldSocket)
      expect(runtime.snapshot().snapshot.connectionGeneration).toBe(1)

      // 让旧连接短暂处于 CLOSING 以挂起一条 connection waiter，再恢复 OPEN 模拟旧连接仍在线
      Object.defineProperty(oldSocket, 'readyState', {
        value: WebSocket.CLOSING,
        configurable: true,
      })
      const waiterCommand = runtime.dispatchCommand('snapshot')
      void waiterCommand.catch(() => {})
      Object.defineProperty(oldSocket, 'readyState', { value: WebSocket.OPEN, configurable: true })

      newClient = await openClient('new', (ws, raw) => {
        const message = JSON.parse(raw) as { type?: string; id?: unknown }
        if (message.type === 'command' && typeof message.id === 'string') {
          ws.send(
            JSON.stringify({ type: 'response', id: message.id, ok: true, result: 'from-new' }),
          )
        }
      })
      await waitFor(() => socketsById.has('new'))
      const newSocket = socketsById.get('new')!

      // 旧 socket 在 attach 内同步 close 后，waiter 仍被新连接正常唤醒
      expect(await waiterCommand).toBe('from-new')

      const snapshot = runtime.snapshot().snapshot
      expect(snapshot.extension?.extensionId).toBe('new')
      expect(snapshot.extension?.connectionGeneration).toBe(2)
      expect(snapshot.connectionGeneration).toBe(2)
      expect(snapshot.lastDisconnect?.reason).toBe('replaced')
      expect(snapshot.lastDisconnect?.connectionGeneration).toBe(1)
      expect(runtime.runtime.extensionSocket).toBe(newSocket)
      expect(runtime.snapshot().extensionConnected).toBe(true)
    } finally {
      oldClient?.close()
      newClient?.close()
      await server.stop(true)
      runtime.detachExtension()
      await runtime.persist()
      await rm(homeDir, { recursive: true, force: true })
    }
  }, 30_000)

  test('heartbeat timeout records heartbeat-timeout instead of socket-closed and settles once', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-heartbeat-timeout-'))
    const runtime = await createRuntime({
      homeDir,
      heartbeatTimeoutMs: 40,
      requestTimeoutMs: 2_000,
    })
    let socketRef: Bun.ServerWebSocket<ExtensionMetadata> | null = null
    let closeCallbacks = 0
    const server = Bun.serve<ExtensionMetadata>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, server) {
        if (server.upgrade(request, { data: { extensionId: 'hb' } })) return
        return new Response('upgrade required', { status: 400 })
      },
      websocket: {
        open(socket) {
          socketRef = socket
          runtime.attachExtension(socket, socket.data)
        },
        message(_socket, message) {
          runtime.handleExtensionMessage(message)
        },
        close(socket, code, reason) {
          closeCallbacks += 1
          runtime.detachExtension(socket, {
            reason: 'socket-closed',
            closeCode: code,
            closeReason: reason,
          })
        },
      },
    })
    let client: WebSocket | null = null
    try {
      client = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`)
        ws.addEventListener('open', () => resolve(ws))
        ws.addEventListener('error', () => reject(new Error('failed to connect')))
      })
      await waitFor(() => socketRef !== null && runtime.runtime.extensionSocket === socketRef)
      await waitFor(
        () => runtime.snapshot().snapshot.lastDisconnect?.reason === 'heartbeat-timeout',
      )

      const snapshot = runtime.snapshot().snapshot
      expect(snapshot.lastDisconnect).toMatchObject({
        reason: 'heartbeat-timeout',
        extensionId: 'hb',
        connectionGeneration: 1,
      })
      expect(snapshot.lastDisconnect?.closeCode).toBeUndefined()
      expect(snapshot.connectionGeneration).toBe(1)
      expect(snapshot.extension).toBeNull()
      expect(runtime.runtime.extensionSocket).toBeNull()
      expect(runtime.snapshot().extensionConnected).toBe(false)
      expect(closeCallbacks).toBe(1)

      // 同步 close 回调不能再改写已记录的断开原因
      await delay(30)
      expect(runtime.snapshot().snapshot.lastDisconnect?.reason).toBe('heartbeat-timeout')
      expect(closeCallbacks).toBe(1)
    } finally {
      client?.close()
      await server.stop(true)
      runtime.detachExtension()
      await runtime.persist()
      await rm(homeDir, { recursive: true, force: true })
    }
  }, 30_000)
})

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  readonly sentMessages: string[] = []
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>()

  constructor(_url: string) {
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

function createDisplacedHarness() {
  const originalGlobals = { chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }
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
  const runtime = createConnectionRuntime({
    state,
    handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
    handlePageNavigation: () => {},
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
    storageLocalSet: async () => {},
    clearTabRuntimeState: () => {},
    detachDebugger: async () => {},
    getDialogStatus: () => ({}),
  })

  return {
    state,
    runtime,
    alarmListeners,
    restore: () => {
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances = []
    },
  }
}

describe('extension displaced handling', () => {
  test('displaced close does not auto reconnect, keepalive alarm does not redial, manual reconnect recovers', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const harness = createDisplacedHarness()
    try {
      harness.runtime.registerChromeListeners()
      harness.runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(MockWebSocket.instances).toHaveLength(1)
      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()
      expect(harness.state.connection.status).toBe('connected')

      socket.dispatch('message', {
        data: JSON.stringify({ type: 'displaced', reason: 'another extension connected' }),
      })
      socket.dispatch('close', { code: 1000, reason: '', wasClean: true })

      expect(harness.state.connection.displaced).toBe(true)
      expect(harness.state.connection.error).toMatchObject({
        message: 'displaced by another extension connection',
        code: 'SOCKET_CLOSED',
      })
      expect(harness.state.connection.status).toBe('disconnected')
      expect(harness.state.connection.socket).toBeNull()
      expect(harness.state.connection.reconnectTimer).toBeNull()
      expect(MockWebSocket.instances).toHaveLength(1)

      // alarm 保活不能把被顶替的实例重新拨号（否则会和顶替方无限互踢）
      harness.alarmListeners[0]?.({ name: 'autobrowser-keepalive' })
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(1)

      // 显式重连（extension reconnect 入口）清除 displaced 并恢复连接
      const scheduled: Array<() => void> = []
      const originalSetTimeout = globalThis.setTimeout
      defineGlobalValue('setTimeout', ((callback: () => void) => {
        scheduled.push(callback)
        return 0
      }) as unknown as typeof setTimeout)
      try {
        harness.runtime.reconnect()
      } finally {
        defineGlobalValue('setTimeout', originalSetTimeout)
      }
      expect(harness.state.connection.displaced).toBe(false)
      expect(scheduled).toHaveLength(1)
      scheduled[0]!()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(MockWebSocket.instances).toHaveLength(2)
      const recovered = MockWebSocket.instances[1]!
      recovered.dispatch('open')
      await flushMicrotasks()
      expect(harness.state.connection.status).toBe('connected')
      expect(harness.state.connection.error).toBeNull()
      expect(harness.state.connection.displaced).toBe(false)
    } finally {
      harness.state.connection.shouldReconnect = false
      if (harness.state.connection.reconnectTimer) {
        clearTimeout(harness.state.connection.reconnectTimer)
      }
      if (harness.state.connection.heartbeatTimer) {
        clearInterval(harness.state.connection.heartbeatTimer)
      }
      if (harness.state.connection.heartbeatTimeoutTimer) {
        clearTimeout(harness.state.connection.heartbeatTimeoutTimer)
      }
      harness.restore()
      warnSpy.mockRestore()
    }
  }, 30_000)
})

describe('extension heartbeat', () => {
  test('startHeartbeat sends an immediate heartbeat, keeps interval heartbeats and closes on timeout', () => {
    const state = createExtensionState(57978)
    const errors: Array<{ message: string; code?: string }> = []
    const statuses: string[] = []
    const heartbeat = createConnectionHeartbeat({
      state,
      setConnectionError: (message, code) => {
        errors.push({ message, ...(code ? { code } : {}) })
      },
      setConnectionStatus: (status) => {
        statuses.push(status)
      },
    })
    const sent: string[] = []
    let closed = 0
    const socket = stub<WebSocket>({
      readyState: WebSocket.OPEN,
      send(message: string) {
        sent.push(message)
      },
      close() {
        closed += 1
        ;(socket as { readyState: number }).readyState = WebSocket.CLOSED
      },
    })
    state.connection.socket = socket

    const intervals: Array<{ callback: () => void; delay: number }> = []
    const timeouts: Array<{ callback: () => void; delay: number }> = []
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    defineGlobalValue('setInterval', ((callback: () => void, delayMs: number) => {
      intervals.push({ callback, delay: delayMs })
      return intervals.length
    }) as unknown as typeof setInterval)
    defineGlobalValue('clearInterval', (() => {}) as unknown as typeof clearInterval)
    defineGlobalValue('setTimeout', ((callback: () => void, delayMs: number) => {
      timeouts.push({ callback, delay: delayMs })
      return timeouts.length
    }) as unknown as typeof setTimeout)
    defineGlobalValue('clearTimeout', (() => {}) as unknown as typeof clearTimeout)

    try {
      heartbeat.startHeartbeat(socket)

      // open 后立刻发首帧心跳，不等 interval
      expect(sent).toHaveLength(1)
      const first = JSON.parse(sent[0]!) as { type?: string; sentAt?: string }
      expect(first.type).toBe('heartbeat')
      const firstSentAt = first.sentAt
      if (typeof firstSentAt !== 'string') {
        throw new Error('missing heartbeat sentAt')
      }
      expect(state.connection.lastHeartbeatSentAt).toBe(firstSentAt)
      expect(intervals).toHaveLength(1)
      expect(intervals[0]?.delay).toBe(EXTENSION_HEARTBEAT_INTERVAL_MS)
      expect(intervals[0]?.delay).toBe(15_000)
      expect(timeouts).toHaveLength(1)
      expect(timeouts[0]?.delay).toBe(EXTENSION_HEARTBEAT_TIMEOUT_MS)
      expect(timeouts[0]?.delay).toBe(30_000)

      // interval 后续心跳：未收到 ack 前不重排超时计时器（由 ack 到达时清除），
      // 避免每 15s 重置导致 30s 超时永远触发不到
      intervals[0]!.callback()
      expect(sent).toHaveLength(2)
      expect(timeouts).toHaveLength(1)

      // 超时判定以真实墙钟为准：把发送时间与最近 ack 都推到阈值之外，模拟真实静默超时
      state.connection.lastHeartbeatSentAt = new Date(
        Date.now() - EXTENSION_HEARTBEAT_TIMEOUT_MS - 1_000,
      ).toISOString()
      state.connection.lastHeartbeatAt = null
      // 心跳超时：置 disconnected 错误并关闭 socket
      timeouts[0]!.callback()
      expect(statuses.at(-1)).toBe('disconnected')
      expect(errors.at(-1)).toEqual({
        message: 'relay heartbeat timeout',
        code: 'HEARTBEAT_TIMEOUT',
      })
      expect(closed).toBe(1)
      expect(state.connection.suppressCloseError).toBe(true)
    } finally {
      defineGlobalValue('setInterval', originalSetInterval)
      defineGlobalValue('clearInterval', originalClearInterval)
      defineGlobalValue('setTimeout', originalSetTimeout)
      defineGlobalValue('clearTimeout', originalClearTimeout)
    }
  })
})
