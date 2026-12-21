import type { ConnectionStatus, DiagnosticsState } from '../shared.js'
import { PERSISTENCE_KEYS, getPersistenceTracker } from './state-persistence.js'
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
  const persistenceTracker = getPersistenceTracker(state)
  // 键名来自持久化协议清单；shared.ts 导出的常量是同一份值的别名
  const storageKey = PERSISTENCE_KEYS.connectionDiagnostics.key

  function persistDiagnostics(): void {
    void storageLocalSet({
      [storageKey]: {
        status: state.connection.status,
        connectionError: state.connection.error,
        lastSocketClose: state.connection.lastSocketClose,
        lastCommandError: state.connection.lastCommandError,
        lastHeartbeatAt: state.connection.lastHeartbeatAt,
        lastHeartbeatSentAt: state.connection.lastHeartbeatSentAt,
        keepalive: state.connection.keepalive,
        connectionId: state.connection.connectionId,
        updatedAt: new Date().toISOString(),
      } satisfies DiagnosticsState,
    }).then(
      () => {
        persistenceTracker.recordWriteSuccess(storageKey)
      },
      (error: unknown) => {
        // 诊断写入失败不阻塞连接主流程，但要进入共享错误记录供 diagnose / command list 读取
        persistenceTracker.recordWriteFailure(storageKey, error)
        console.error('failed to persist plugin diagnostics', error)
      },
    )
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
