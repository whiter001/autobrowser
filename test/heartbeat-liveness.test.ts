import { describe, expect, test } from 'bun:test'
import { createConnectionHeartbeat } from '../extension/background/connection-heartbeat.js'
import { createExtensionState } from '../extension/background/state.js'
import { createExtensionConnection } from '../src/node/runtime-connection.js'
import type { ExtensionMetadata, RuntimeState, Snapshot } from '../src/node/runtime-types.js'
import { EXTENSION_HEARTBEAT_TIMEOUT_MS } from '../src/core/timeouts.js'
import { stub } from './test-doubles.js'

function defineGlobalValue(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

interface ScheduledTimeout {
  callback: () => void
  delay: number
  cleared: boolean
}

/** 用可控的 setTimeout/clearTimeout 替换全局计时器，便于手动触发回调并观察重排延迟。 */
function interceptTimeouts(): {
  scheduled: ScheduledTimeout[]
  restore: () => void
} {
  const scheduled: ScheduledTimeout[] = []
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  defineGlobalValue('setTimeout', ((callback: () => void, delayMs?: number) => {
    scheduled.push({ callback, delay: delayMs ?? 0, cleared: false })
    return scheduled.length
  }) as unknown as typeof setTimeout)
  defineGlobalValue('clearTimeout', ((handle: unknown) => {
    if (typeof handle === 'number' && scheduled[handle - 1]) {
      scheduled[handle - 1]!.cleared = true
    }
  }) as unknown as typeof clearTimeout)
  return {
    scheduled,
    restore: () => {
      defineGlobalValue('setTimeout', originalSetTimeout)
      defineGlobalValue('clearTimeout', originalClearTimeout)
    },
  }
}

function createRelayHarness(heartbeatTimeoutMs: number) {
  const runtime: RuntimeState = {
    homeDir: '',
    relayPort: 0,
    ipcPort: 0,
    requestTimeoutMs: 1_000,
    token: 'token',
    startedAt: new Date().toISOString(),
    extensionSocket: null,
    extensionId: null,
    extensionCapabilities: {},
  }
  const snapshot: Snapshot = {
    extension: null,
    tabs: [],
    activeTabId: null,
    targetTabId: null,
    pageEpochs: {},
    lastCommand: null,
    lastError: null,
    lastSuccessAt: null,
    connectionGeneration: 0,
    lastDisconnect: null,
  }
  const connection = createExtensionConnection({
    runtime,
    snapshot,
    heartbeatTimeoutMs,
    onConnectionLost: () => {},
    onConnectionChanged: () => {},
  })
  return { runtime, snapshot, connection }
}

function createRelaySocket() {
  let closeCalls = 0
  const sent: string[] = []
  const socket = stub<Bun.ServerWebSocket<ExtensionMetadata>>({
    readyState: WebSocket.OPEN,
    send(payload: string) {
      sent.push(payload)
      return 1
    },
    close() {
      closeCalls += 1
      ;(socket as { readyState: number }).readyState = WebSocket.CLOSED
    },
  })
  return { socket, sent, closeCalls: () => closeCalls }
}

describe('relay heartbeat timeout liveness guard', () => {
  test('re-checks wall-clock silence before detaching so an early timer does not kill a healthy connection', () => {
    const timeouts = interceptTimeouts()
    const originalNow = Date.now
    let nowMs = 1_000
    Date.now = () => nowMs
    try {
      const { runtime, snapshot, connection } = createRelayHarness(1_000)
      const { socket, closeCalls } = createRelaySocket()
      connection.attach(socket, { extensionId: 'ext' })

      expect(timeouts.scheduled).toHaveLength(1)
      expect(timeouts.scheduled[0]?.delay).toBe(1_000)

      // 事件循环阻塞后计时器先于排队的心跳消息触发：真实静默只有 500ms，不 detach，按剩余 500ms 重排
      nowMs = 1_500
      timeouts.scheduled[0]!.callback()
      expect(runtime.extensionSocket).toBe(socket)
      expect(snapshot.lastDisconnect).toBeNull()
      expect(closeCalls()).toBe(0)
      expect(timeouts.scheduled).toHaveLength(2)
      expect(timeouts.scheduled[1]?.delay).toBe(500)
      expect(timeouts.scheduled[1]?.cleared).toBe(false)

      // 随后心跳到达：刷新墙钟并重置超时计时（旧的重排计时器被清理）
      nowMs = 1_800
      connection.handleHeartbeat('sent-at')
      expect(timeouts.scheduled[1]?.cleared).toBe(true)
      expect(timeouts.scheduled[2]?.delay).toBe(1_000)

      // 从最近一次心跳起真实静默满 1000ms 才 detach + close
      nowMs = 2_800
      timeouts.scheduled[2]!.callback()
      expect(runtime.extensionSocket).toBeNull()
      expect(snapshot.lastDisconnect).toMatchObject({
        reason: 'heartbeat-timeout',
        extensionId: 'ext',
      })
      expect(closeCalls()).toBe(1)
    } finally {
      Date.now = originalNow
      timeouts.restore()
    }
  })

  test('a stale timer for a replaced socket cannot detach the new connection and detach clears its timer', () => {
    const timeouts = interceptTimeouts()
    const originalNow = Date.now
    Date.now = () => 5_000
    try {
      const { runtime, snapshot, connection } = createRelayHarness(1_000)
      const first = createRelaySocket()
      const second = createRelaySocket()
      connection.attach(first.socket, { extensionId: 'one' })
      connection.attach(second.socket, { extensionId: 'two' })

      // 接管新连接时旧连接的超时计时器必须被清理
      expect(timeouts.scheduled[0]?.cleared).toBe(true)
      expect(runtime.extensionSocket).toBe(second.socket)

      // 旧 socket 的迟到回调不能踢掉当前连接
      timeouts.scheduled[0]!.callback()
      expect(runtime.extensionSocket).toBe(second.socket)
      expect(snapshot.lastDisconnect?.reason).toBe('replaced')
      expect(second.closeCalls()).toBe(0)

      connection.detach()
      expect(timeouts.scheduled[1]?.cleared).toBe(true)
    } finally {
      Date.now = originalNow
      timeouts.restore()
    }
  })
})

describe('extension heartbeat ack timeout guard', () => {
  test('reschedules on early timers and refreshed acks, only closes after confirmed silence', () => {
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

    let closed = 0
    const sent: string[] = []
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

    try {
      heartbeat.startHeartbeat(socket)
      expect(sent).toHaveLength(1)
      expect(timeouts).toHaveLength(1)
      expect(timeouts[0]?.delay).toBe(EXTENSION_HEARTBEAT_TIMEOUT_MS)
      expect(timeouts[0]?.delay).toBe(30_000)

      // 计时器提前触发：距上次发送才 5s（< 30s），按剩余约 25s 重排，不关闭
      state.connection.lastHeartbeatSentAt = new Date(Date.now() - 5_000).toISOString()
      timeouts[0]!.callback()
      expect(closed).toBe(0)
      expect(statuses).toEqual([])
      expect(timeouts).toHaveLength(2)
      expect(timeouts[1]!.delay).toBeGreaterThan(0)
      expect(timeouts[1]!.delay).toBeLessThanOrEqual(EXTENSION_HEARTBEAT_TIMEOUT_MS)

      // 计时器晚到但 ack 已更新：距发送已超 30s，但最近一次收到 relay 心跳才 5s 前，重排而不是误杀
      state.connection.lastHeartbeatSentAt = new Date(Date.now() - 40_000).toISOString()
      state.connection.lastHeartbeatAt = new Date(Date.now() - 5_000).toISOString()
      timeouts[1]!.callback()
      expect(closed).toBe(0)
      expect(statuses).toEqual([])
      expect(timeouts).toHaveLength(3)
      expect(timeouts[2]!.delay).toBeGreaterThan(0)
      expect(timeouts[2]!.delay).toBeLessThanOrEqual(EXTENSION_HEARTBEAT_TIMEOUT_MS)

      // 确认发送与最近 ack 都已超过阈值，才按原逻辑关闭并记录 HEARTBEAT_TIMEOUT
      state.connection.lastHeartbeatAt = new Date(Date.now() - 40_000).toISOString()
      timeouts[2]!.callback()
      expect(closed).toBe(1)
      expect(statuses.at(-1)).toBe('disconnected')
      expect(errors.at(-1)).toEqual({
        message: 'relay heartbeat timeout',
        code: 'HEARTBEAT_TIMEOUT',
      })
      expect(state.connection.suppressCloseError).toBe(true)
    } finally {
      defineGlobalValue('setInterval', originalSetInterval)
      defineGlobalValue('clearInterval', originalClearInterval)
      defineGlobalValue('setTimeout', originalSetTimeout)
      defineGlobalValue('clearTimeout', originalClearTimeout)
    }
  })
})
