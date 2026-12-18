import {
  CONNECTION_DIAGNOSTICS_STORAGE_KEY,
  type ConnectionStatus,
  type DiagnosticsState,
} from '../shared.js'
import type { ExtensionState } from './types.js'

export interface ConnectionDiagnosticsDependencies {
  state: ExtensionState
  storageLocalSet: (items: Record<string, unknown>) => Promise<void>
  clearHeartbeatTimers: () => void
}

/**
 * 连接诊断状态的写入入口：状态字段集中持久化，心跳清理由外部依赖注入，
 * 避免诊断模块反过来 import 连接主运行时。
 */
export function createConnectionDiagnostics({
  state,
  storageLocalSet,
  clearHeartbeatTimers,
}: ConnectionDiagnosticsDependencies) {
  function persistDiagnostics(): void {
    void storageLocalSet({
      [CONNECTION_DIAGNOSTICS_STORAGE_KEY]: {
        status: state.connection.status,
        connectionError: state.connection.error,
        lastSocketClose: state.connection.lastSocketClose,
        lastCommandError: state.connection.lastCommandError,
        lastHeartbeatAt: state.connection.lastHeartbeatAt,
        lastHeartbeatSentAt: state.connection.lastHeartbeatSentAt,
        keepalive: state.connection.keepalive,
        updatedAt: new Date().toISOString(),
      } satisfies DiagnosticsState,
    }).catch((error: Error) => {
      console.error('failed to persist plugin diagnostics', error)
    })
  }

  function setConnectionError(message: string, code?: string): void {
    state.connection.error = {
      message,
      at: new Date().toISOString(),
      ...(code ? { code } : {}),
    }
    persistDiagnostics()
  }

  function setConnectionStatus(status: ConnectionStatus): void {
    state.connection.status = status
    if (status === 'connected') {
      state.connection.error = null
    }
    persistDiagnostics()
  }

  function recordSocketClose(close: { code: number; reason: string; wasClean: boolean }): void {
    clearHeartbeatTimers()
    state.connection.lastSocketClose = {
      code: close.code,
      reason: close.reason,
      wasClean: close.wasClean,
      at: new Date().toISOString(),
    }

    if (!state.connection.suppressCloseError && close.code !== 1000) {
      setConnectionError(
        `relay socket closed: ${close.code}${close.reason ? ` ${close.reason}` : ''}`.trim(),
        'SOCKET_CLOSED',
      )
      setConnectionStatus('disconnected')
    }

    state.connection.suppressCloseError = false
    persistDiagnostics()
  }

  return { persistDiagnostics, setConnectionError, setConnectionStatus, recordSocketClose }
}
