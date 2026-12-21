import { PERSISTENCE_KEYS } from './background/state-persistence.js'

// 键名统一从持久化协议清单读取（单一真源），对外仍以原有常量名导出，保持所有依赖方不变。
export const STORAGE_KEY = PERSISTENCE_KEYS.token.key
export const RELAY_PORT_STORAGE_KEY = PERSISTENCE_KEYS.relayPort.key
export const CONNECTION_DIAGNOSTICS_STORAGE_KEY = PERSISTENCE_KEYS.connectionDiagnostics.key
export const DEFAULT_RELAY_PORT = 57978
export const DEFAULT_IPC_PORT = 57979

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'missing-token'
  | 'error'

export interface ConnectionErrorInfo {
  message: string
  at: string
  code?: string
}

export interface SocketCloseInfo {
  code: number
  reason: string
  wasClean: boolean
  at: string
}

export interface CommandErrorInfo {
  command: string
  message: string
  at: string
  code?: string
}

export interface DiagnosticsState {
  status: ConnectionStatus
  connectionError: ConnectionErrorInfo | null
  lastSocketClose: SocketCloseInfo | null
  lastCommandError: CommandErrorInfo | null
  lastHeartbeatAt: string | null
  lastHeartbeatSentAt: string | null
  /** keepalive alarm 统计；旧版本扩展不写该字段 */
  keepalive?: { alarmFires: number; lastAlarmAt: string | null }
  /** 写入这份诊断时的 WebSocket 连接关联 id；旧版本扩展不写该字段 */
  connectionId?: string | null
  updatedAt: string
}

export interface StatusResponse {
  ok: boolean
  connected?: boolean
  connectionStatus?: string
  connectionError?: ConnectionErrorInfo | null
  lastSocketClose?: SocketCloseInfo | null
  lastCommandError?: CommandErrorInfo | null
  lastHeartbeatAt?: string | null
  lastHeartbeatSentAt?: string | null
  token?: string
  relayPort?: number
}

export interface StorageResult {
  [key: string]: unknown
}

/** 页面诊断加载失败时把错误信息写进 #diagnostics；元素不存在则静默跳过。 */
export function renderDiagnosticsError(error: Error): void {
  const diagnosticsEl = document.getElementById('diagnostics')
  if (diagnosticsEl) {
    diagnosticsEl.textContent = error.message
  }
}

export function normalizeRelayPort(value: unknown): number {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_RELAY_PORT
}

export function formatDiagnostics(status: DiagnosticsState | StatusResponse | null): string {
  if (!status) {
    return '暂无诊断信息'
  }

  const lines: string[] = []
  if ('ok' in status) {
    lines.push(
      `连接状态: ${status.connectionStatus || (status.connected ? 'connected' : 'disconnected')}`,
    )
  } else {
    lines.push(`连接状态: ${status.status}`)
  }

  const connectionError = status.connectionError
  if (connectionError) {
    lines.push(
      `连接错误: ${connectionError.message}${connectionError.code ? ` (${connectionError.code})` : ''} @ ${connectionError.at}`,
    )
  }

  const lastSocketClose = status.lastSocketClose
  if (lastSocketClose) {
    lines.push(
      `最后一次断开: code=${lastSocketClose.code}, clean=${lastSocketClose.wasClean ? 'yes' : 'no'}, reason=${lastSocketClose.reason || '(empty)'} @ ${lastSocketClose.at}`,
    )
  }

  const lastCommandError = status.lastCommandError
  if (lastCommandError) {
    lines.push(
      `命令错误: ${lastCommandError.command} -> ${lastCommandError.message}${lastCommandError.code ? ` (${lastCommandError.code})` : ''} @ ${lastCommandError.at}`,
    )
  }

  const lastHeartbeatAt = status.lastHeartbeatAt
  if (lastHeartbeatAt) {
    lines.push(`最后心跳: ${lastHeartbeatAt}`)
  }

  const lastHeartbeatSentAt = status.lastHeartbeatSentAt
  if (lastHeartbeatSentAt) {
    lines.push(`最后心跳发送: ${lastHeartbeatSentAt}`)
  }

  if ('updatedAt' in status) {
    lines.push(`更新时间: ${status.updatedAt}`)
  }

  return lines.join('\n')
}
