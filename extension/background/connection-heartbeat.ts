import type { ConnectionStatus } from '../shared.js'
import type { ExtensionState } from './types.js'

const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_TIMEOUT_MS = 10_000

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

      if (state.connection.heartbeatTimeoutTimer) {
        clearTimeout(state.connection.heartbeatTimeoutTimer)
      }

      state.connection.heartbeatTimeoutTimer = setTimeout(() => {
        if (!isCurrentSocket(socket)) {
          return
        }

        if (socket.readyState !== WebSocket.OPEN) {
          return
        }

        setConnectionError('relay heartbeat timeout', 'HEARTBEAT_TIMEOUT')
        setConnectionStatus('disconnected')
        state.connection.suppressCloseError = true
        try {
          socket.close()
        } catch (closeError) {
          console.warn('failed to close relay socket after heartbeat timeout', closeError)
        }
      }, HEARTBEAT_TIMEOUT_MS)
    }

    state.connection.heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS)
  }

  return { clearHeartbeatTimers, isCurrentSocket, startHeartbeat }
}
