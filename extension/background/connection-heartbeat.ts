import type { ConnectionStatus } from '../shared.js'
import {
  EXTENSION_HEARTBEAT_INTERVAL_MS,
  EXTENSION_HEARTBEAT_TIMEOUT_MS,
} from '../../src/core/timeouts.js'
import type { ExtensionState } from './types.js'

export interface ConnectionHeartbeatDependencies {
  state: ExtensionState
  setConnectionError: (message: string, code?: string) => void
  setConnectionStatus: (status: ConnectionStatus) => void
}

/**
 * 连接心跳管理：只处理当前 socket 的定时心跳与超时关闭，
 * 诊断状态通过回调写入连接运行时。
 */
export function createConnectionHeartbeat({
  state,
  setConnectionError,
  setConnectionStatus,
}: ConnectionHeartbeatDependencies) {
  function clearHeartbeatTimers(): void {
    if (state.connection.heartbeatTimer) {
      clearInterval(state.connection.heartbeatTimer)
      state.connection.heartbeatTimer = null
    }

    if (state.connection.heartbeatTimeoutTimer) {
      clearTimeout(state.connection.heartbeatTimeoutTimer)
      state.connection.heartbeatTimeoutTimer = null
    }
  }

  /**
   * socket 是否仍是 state.connection.socket 上的当前连接。
   * 旧 socket 的延迟事件（close/error/open/message）只能清理自身资源，
   * 不能改写新连接的心跳、全局状态或重连调度。
   */
  function isCurrentSocket(socket: WebSocket): boolean {
    return state.connection.socket === socket
  }

  /** 解析 ISO 时间戳为毫秒；缺失或非法返回 null。 */
  function parseTimestampMs(value: string | null): number | null {
    if (!value) {
      return null
    }
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  /**
   * 安排一次 ack 超时检查。延迟裁剪到 [0, EXTENSION_HEARTBEAT_TIMEOUT_MS]，
   * 避免计时器提前触发或时钟偏移时算出负值/超长等待。
   */
  function scheduleAckTimeout(socket: WebSocket, delayMs: number): void {
    if (state.connection.heartbeatTimeoutTimer) {
      clearTimeout(state.connection.heartbeatTimeoutTimer)
    }
    const clampedDelayMs = Math.min(Math.max(delayMs, 0), EXTENSION_HEARTBEAT_TIMEOUT_MS)
    const timer = setTimeout(() => {
      handleAckTimeout(socket, timer)
    }, clampedDelayMs)
    state.connection.heartbeatTimeoutTimer = timer
  }

  function handleAckTimeout(socket: WebSocket, timer: ReturnType<typeof setTimeout>): void {
    if (!isCurrentSocket(socket)) {
      return
    }
    // 只清理仍是当前登记的句柄，避免旧 socket 的迟到回调清掉新连接的计时器引用
    if (state.connection.heartbeatTimeoutTimer === timer) {
      state.connection.heartbeatTimeoutTimer = null
    }
    if (socket.readyState !== WebSocket.OPEN) {
      return
    }

    const now = Date.now()
    // 计时器只在收到 relay ack 时清除，期间后续心跳发送不会重置它，因此它度量的是
    // 「连续无 ack 的时长」。回调仍按墙钟复核一次，容忍提前触发/时钟抖动；
    // 只有真正连续超时未收到 ack 才关闭，避免 SW 卡顿后误杀健康连接。
    const receivedAtMs = parseTimestampMs(state.connection.lastHeartbeatAt)
    const sentAtMs = parseTimestampMs(state.connection.lastHeartbeatSentAt)
    const referenceMs = receivedAtMs ?? sentAtMs
    if (referenceMs !== null) {
      const elapsedMs = now - referenceMs
      if (elapsedMs < EXTENSION_HEARTBEAT_TIMEOUT_MS) {
        scheduleAckTimeout(socket, EXTENSION_HEARTBEAT_TIMEOUT_MS - elapsedMs)
        return
      }
    }

    // 确认超过阈值未收到 relay 心跳，才按原逻辑关闭连接
    setConnectionError('relay heartbeat timeout', 'HEARTBEAT_TIMEOUT')
    setConnectionStatus('disconnected')
    state.connection.suppressCloseError = true
    try {
      socket.close()
    } catch (closeError) {
      console.warn('failed to close relay socket after heartbeat timeout', closeError)
    }
  }

  function startHeartbeat(socket: WebSocket): void {
    clearHeartbeatTimers()

    const sendHeartbeat = () => {
      if (!isCurrentSocket(socket)) {
        return
      }

      if (socket.readyState !== WebSocket.OPEN) {
        return
      }

      const sentAt = new Date().toISOString()
      state.connection.lastHeartbeatSentAt = sentAt

      try {
        socket.send(
          JSON.stringify({
            type: 'heartbeat',
            sentAt,
          }),
        )
      } catch (error) {
        console.warn('failed to send relay heartbeat', error)
        setConnectionError('relay heartbeat send failed', 'HEARTBEAT_SEND_FAILED')
        setConnectionStatus('disconnected')
        state.connection.suppressCloseError = true
        try {
          socket.close()
        } catch (closeError) {
          console.warn('failed to close relay socket after heartbeat send failure', closeError)
        }
        return
      }

      // 已有未结算的 ack 计时器时不重置：否则每 15s 重排会让 30s 超时永远触发不到；
      // 收到 relay heartbeat 时 connection.ts 会 clear 并置空该计时器，下一次发送再重新起算。
      if (!state.connection.heartbeatTimeoutTimer) {
        scheduleAckTimeout(socket, EXTENSION_HEARTBEAT_TIMEOUT_MS)
      }
    }

    state.connection.heartbeatTimer = setInterval(sendHeartbeat, EXTENSION_HEARTBEAT_INTERVAL_MS)
    // open 后立刻发一次心跳：产生一次 WebSocket 活动与 ack 往返，刷新 MV3 service worker 空闲计时，
    // 不必等满一个心跳周期；定时器已先登记，send 失败触发 close 时 clearHeartbeatTimers 能清掉它
    sendHeartbeat()
  }

  return { clearHeartbeatTimers, isCurrentSocket, startHeartbeat }
}
