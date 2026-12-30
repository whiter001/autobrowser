import { toTextValue } from '../../src/core/text.js'
import { RECONNECT_MAX_DELAY_MS } from '../../src/core/timeouts.js'
import { RELAY_PORT_STORAGE_KEY, STORAGE_KEY, normalizeRelayPort } from '../shared.js'
import type {
  CommandMessage,
  ErrorWithCode,
  ExtensionState,
  SendDebuggerCommand,
  TabSummary,
} from './types.js'
import { serializeCommandFailure } from './errors.js'
import { getPageEpoch } from './targeting.js'
import { createUploadResponseSender } from './response-upload.js'
import type { createPlaywrightCdpBridge } from './playwright-cdp.js'
import { createDebuggerEventBridge, type NetworkDomain } from './connection-debugger-events.js'
import type { Lazy } from './lazy.js'
import { createConnectionDiagnostics } from './connection-diagnostics.js'
import { createConnectionHeartbeat } from './connection-heartbeat.js'
import { createConnectionChromeListeners } from './connection-listeners.js'
import { getPersistenceTracker } from './state-persistence.js'

interface ConnectionRuntimeDependencies {
  state: ExtensionState
  network: Lazy<NetworkDomain>
  /** 文件上传登记回执的处理入口 */
  fileUploads?: {
    confirm: (transferId: string, ok: boolean, message?: string) => void
    dispose: () => void
  }
  tracing?: Lazy<{
    handleEvent: (source: { tabId?: number }, method: string, params: unknown) => void
    handleDetach: (tabId: number) => void
  }>
  video?: Lazy<{ handleDetach: (tabId: number) => void }>
  playwrightCdp?: Lazy<ReturnType<typeof createPlaywrightCdpBridge>>
  listTabs: () => Promise<TabSummary[]>
  handleCommand: (message: CommandMessage) => Promise<unknown>
  cancelCommand?: (id: string, reason?: string) => boolean | Promise<boolean>
  sendDebuggerCommand: SendDebuggerCommand
  storageLocalGet: <T extends Record<string, unknown> = Record<string, unknown>>(
    keys: string | string[] | null,
  ) => Promise<T>
  storageLocalSet: (items: Record<string, unknown>) => Promise<void>
  clearTabRuntimeState: (tabId: number) => void
  detachDebugger: (tabId: number) => Promise<void>
  handleDebuggerDetach: (tabId: number) => void
  handlePageNavigation: (tabId: number, crossDocument: boolean) => void
  getDialogStatus: () => Record<string, unknown>
}

/**
 * 创建与 relay 的连接运行时：管理握手、心跳、重连以及连接状态广播。
 */
export function createConnectionRuntime({
  state,
  network,
  fileUploads,
  tracing,
  video,
  playwrightCdp,
  listTabs,
  handleCommand,
  cancelCommand = () => false,
  sendDebuggerCommand,
  storageLocalGet,
  storageLocalSet,
  clearTabRuntimeState,
  detachDebugger,
  handleDebuggerDetach,
  handlePageNavigation,
  getDialogStatus,
}: ConnectionRuntimeDependencies) {
  const RECONNECT_BASE_DELAY_MS = 1_000
  const RECONNECT_MAX_EXPONENT = 6
  const persistenceTracker = getPersistenceTracker(state)

  const debuggerEvents = createDebuggerEventBridge({
    state,
    network,
    tracing,
    video,
    playwrightCdp,
    sendDebuggerCommand,
    handlePageNavigation,
    handleDebuggerDetach,
  })
  const diagnostics = createConnectionDiagnostics({
    state,
    storageLocalSet,
    clearHeartbeatTimers: () => heartbeat.clearHeartbeatTimers(),
  })
  const heartbeat = createConnectionHeartbeat({
    state,
    setConnectionError: diagnostics.setConnectionError,
    setConnectionStatus: diagnostics.setConnectionStatus,
  })
  const { clearHeartbeatTimers, isCurrentSocket, startHeartbeat } = heartbeat
  const { persistDiagnostics, setConnectionError, setConnectionStatus, recordSocketClose } =
    diagnostics

  async function publishState(socket: WebSocket): Promise<void> {
    if (!isCurrentSocket(socket) || socket.readyState !== WebSocket.OPEN) {
      return
    }

    const tabs = await listTabs()
    const pageEpochs = Object.fromEntries(
      tabs.map((tab) => [tab.id, typeof tab.id === 'number' ? getPageEpoch(state, tab.id) : 0]),
    )

    // listTabs 是异步的：期间连接可能已被替换，避免向旧 socket 推送过期状态
    if (!isCurrentSocket(socket) || socket.readyState !== WebSocket.OPEN) {
      return
    }

    socket.send(
      JSON.stringify({
        type: 'state',
        tabs,
        activeTabId: tabs.find((tab) => tab.active)?.id || null,
        targetTabId: state.targeting.targetTabId,
        pageEpochs,
      }),
    )
  }

  async function getToken(): Promise<string> {
    try {
      const result = await storageLocalGet(STORAGE_KEY)
      persistenceTracker.recordRestoreSuccess(STORAGE_KEY)
      return toTextValue(result?.[STORAGE_KEY] || '')
    } catch (error) {
      persistenceTracker.recordRestoreFailure(STORAGE_KEY, error)
      throw error
    }
  }

  async function getRelayPort(): Promise<number> {
    try {
      const result = await storageLocalGet(RELAY_PORT_STORAGE_KEY)
      persistenceTracker.recordRestoreSuccess(RELAY_PORT_STORAGE_KEY)
      return normalizeRelayPort(result?.[RELAY_PORT_STORAGE_KEY])
    } catch (error) {
      persistenceTracker.recordRestoreFailure(RELAY_PORT_STORAGE_KEY, error)
      throw error
    }
  }

  async function saveToken(token: string): Promise<void> {
    try {
      await storageLocalSet({
        [STORAGE_KEY]: token.trim(),
      })
      persistenceTracker.recordWriteSuccess(STORAGE_KEY)
    } catch (error) {
      persistenceTracker.recordWriteFailure(STORAGE_KEY, error)
      throw error
    }
    state.connection.token = token.trim()
    requestReconnect()
  }

  function requestReconnect(): void {
    // 显式重连入口（用户 / 选项页 / 扩展 reconnect 命令）：清掉被顶替标记，允许重新拨号
    state.connection.displaced = false
    if (state.connection.socket && state.connection.socket.readyState < WebSocket.CLOSING) {
      state.connection.suppressCloseError = true
      clearHeartbeatTimers()
      try {
        state.connection.socket.close()
        return
      } catch (error) {
        console.warn('failed to close relay socket before reconnect', error)
      }
    }

    void reconnect()
  }

  async function connect() {
    if (typeof chrome === 'undefined' || !chrome.runtime) {
      return
    }
    if (
      state.connection.connecting ||
      (state.connection.socket &&
        state.connection.socket.readyState !== WebSocket.CLOSED &&
        state.connection.socket.readyState !== WebSocket.CLOSING)
    ) {
      return
    }

    state.connection.connecting = true
    // 每次连接尝试分配新的关联 id：命令历史与诊断快照都带上它，diagnose 才能把两者关联到同一次连接
    state.connection.connectionId = `conn_${crypto.randomUUID()}`
    setConnectionStatus('connecting')

    try {
      state.connection.token = state.connection.token || (await getToken())
      if (!state.connection.token) {
        setConnectionStatus('missing-token')
        setConnectionError('missing token; save it in the options page')
        return
      }

      const socket = new WebSocket(
        // version 用于 relay 侧做 CLI/扩展版本错配诊断；不带它时旧扩展仍能正常连接
        `ws://127.0.0.1:${state.connection.relayPort}/ws?token=${encodeURIComponent(state.connection.token)}&extensionId=${encodeURIComponent(chrome.runtime.id)}&version=${encodeURIComponent(chrome.runtime.getManifest().version)}`,
      )

      state.connection.socket = socket
      let supportsResponseUpload = false
      const responseSender = createUploadResponseSender(socket, {
        relayPort: () => state.connection.relayPort,
        token: () => state.connection.token,
        supportsUpload: () => supportsResponseUpload,
      })
      const activeCommands = new Map<string, { cancelled: boolean }>()

      socket.addEventListener('open', () => {
        if (!isCurrentSocket(socket)) {
          // 已被新连接取代：旧 socket 迟到的 open 不能重置新连接的重连计数或接管心跳
          try {
            socket.close()
          } catch (error) {
            console.warn('failed to close superseded relay socket on open', error)
          }
          return
        }

        state.connection.lastHeartbeatAt = null
        state.connection.lastHeartbeatSentAt = null
        // 连接成功，重置重试计数
        state.connection.reconnectAttempts = 0
        if (state.connection.reconnectTimer) {
          clearTimeout(state.connection.reconnectTimer)
          state.connection.reconnectTimer = null
        }
        setConnectionStatus('connected')
        socket.send(
          JSON.stringify({
            type: 'extension.hello',
            extensionId: chrome.runtime.id,
            version: chrome.runtime.getManifest().version,
            capabilities: { playwrightRun: 1 },
          }),
        )

        void publishState(socket).catch((error) => {
          console.error('failed to publish initial extension state', error)
        })

        startHeartbeat(socket)
      })

      socket.addEventListener('message', async (event) => {
        // 旧 socket 的 message 不能更新新连接的握手/心跳，也不能再处理命令
        if (!isCurrentSocket(socket)) {
          return
        }

        let message
        try {
          message = JSON.parse(event.data)
        } catch (error) {
          console.warn('received invalid JSON from server', error)
          socket.send(
            JSON.stringify({
              type: 'response',
              id: null,
              ok: false,
              error: { message: 'invalid JSON from server' },
            }),
          )
          return
        }

        if (message?.type === 'hello') {
          supportsResponseUpload = message.capabilities?.responseUpload === 1
          state.connection.fileUploadSupported = message.capabilities?.fileUpload === 1
          return
        }

        if (message?.type === 'file.upload.ready') {
          // relay 确认（或拒绝）了文件上传登记，扩展据此决定是否开始上传字节
          const transferId = typeof message.transferId === 'string' ? message.transferId : ''
          const detail = message.error as { message?: unknown } | undefined
          fileUploads?.confirm(
            transferId,
            message.ok === true,
            typeof detail?.message === 'string' ? detail.message : undefined,
          )
          return
        }

        if (message?.type === 'heartbeat') {
          state.connection.lastHeartbeatAt =
            typeof message.receivedAt === 'string' ? message.receivedAt : new Date().toISOString()

          if (state.connection.heartbeatTimeoutTimer) {
            clearTimeout(state.connection.heartbeatTimeoutTimer)
            state.connection.heartbeatTimeoutTimer = null
          }

          return
        }

        if (message?.type === 'displaced') {
          // 被另一个扩展实例顶替：服务端会在关闭前发这条通知。
          // 标记 displaced 并停止自动重连，否则本实例会立刻把对方顶替回来形成无限互踢；
          // 只有用户显式 reconnect 才清除该标记重新拨号。
          state.connection.displaced = true
          state.connection.suppressCloseError = true
          console.warn(
            `autobrowser: connection displaced by another extension instance${typeof message.reason === 'string' && message.reason ? `: ${message.reason}` : ''}`,
          )
          setConnectionStatus('disconnected')
          // 复用既有连接诊断码，避免新增错误码触发 error-actions 契约；displaced 标记用于区分被顶替
          setConnectionError('displaced by another extension connection', 'SOCKET_CLOSED')
          return
        }

        if (message?.type === 'cdp.control' || message?.type === 'cdp.command') {
          if (playwrightCdp) await playwrightCdp().handleMessage(socket, message)
          return
        }

        if (message?.type === 'cancel' && typeof message.id === 'string') {
          // 先同步标记并撤掉未发送响应以立即抑制回执，再 await 队列取消（内部等 ready）覆盖恢复窗口内尚未落位的排队项。
          const transfer = activeCommands.get(message.id)
          if (transfer) transfer.cancelled = true
          responseSender.cancel(message.id)
          try {
            await cancelCommand(
              message.id,
              typeof message.reason === 'string' ? message.reason : undefined,
            )
          } catch (error) {
            console.warn('failed to cancel command', message.id, error)
          }
          return
        }

        if (message?.type !== 'command') {
          return
        }

        const transfer = { cancelled: false }
        activeCommands.set(message.id, transfer)
        try {
          // connectionId 只在扩展内部附加，不改变 relay↔扩展的 wire 协议字段
          const commandMessage = state.connection.connectionId
            ? { ...message, connectionId: state.connection.connectionId }
            : message
          const result = await handleCommand(commandMessage)
          if (transfer.cancelled) return
          await responseSender.send(
            { type: 'response', id: message.id, ok: true, result },
            message.deadlineAt,
          )
        } catch (error) {
          if (transfer.cancelled) return
          const err = error as ErrorWithCode
          // 命令执行可能跨过一次连接替换；旧 socket 的失败不能写进新连接的全局诊断
          if (isCurrentSocket(socket)) {
            state.connection.lastCommandError = {
              command: String(message.command || ''),
              message: err.message,
              code: err.code || 'EXTENSION_COMMAND_ERROR',
              at: new Date().toISOString(),
            }
            persistDiagnostics()
          }
          try {
            await responseSender.send(
              { type: 'response', id: message.id, ...serializeCommandFailure(error) },
              message.deadlineAt,
            )
          } catch (sendError) {
            // 失败必须闭环；不能在断线/拥塞后再次裸 send 巨型响应或留下拒绝未处理。
            console.warn('failed to deliver command response', sendError)
            responseSender.dispose()
            try {
              socket.close()
            } catch {
              // 发送器已释放所有任务和定时器，关闭失败不应造成未处理拒绝。
            }
          }
        } finally {
          activeCommands.delete(message.id)
        }

        try {
          await publishState(socket)
        } catch (error) {
          console.error('failed to publish extension state', error)
        }
      })

      socket.addEventListener('close', (event) => {
        const isCurrent = isCurrentSocket(socket)

        // 无论新旧连接，这条 socket 自己的发送器和命令都必须释放，
        // 否则旧连接挂起的任务会一直占着全局 FIFO
        responseSender.dispose()
        // 先取消队尾再取消运行项，避免 cancel 触发 pump 时在断连窗口启动下一条命令。
        for (const [id, transfer] of [...activeCommands].reverse()) {
          transfer.cancelled = true
          // relay 已断开，无法再发 cancel；必须主动释放全局 FIFO，否则旧任务会阻塞重连后的命令。
          // 队列恢复完成前本会话新入队项还没落进 itemsById：等 ready 后真正取消，且不阻塞断连清理与重连。
          // 同步调用保持原有语义；同步抛错与返回 Promise 的拒绝各自兜住，不打断断连清理。
          try {
            void Promise.resolve(cancelCommand(id)).catch((error: unknown) => {
              console.warn('failed to cancel command on disconnect', id, error)
            })
          } catch (error) {
            console.warn('failed to cancel command on disconnect', id, error)
          }
        }
        activeCommands.clear()

        if (!isCurrent) {
          // 旧 socket 迟到的 close：不得置空新 socket、清掉新心跳/上传/Playwright 状态，
          // 也不得再安排一次重连
          return
        }

        // 断线后未完成的文件上传登记必须失效，否则扩展会一直等 relay 的回执
        fileUploads?.dispose()
        if (playwrightCdp?.isInitialized()) playwrightCdp().clear()
        clearHeartbeatTimers()
        state.connection.socket = null
        state.connection.connecting = false
        recordSocketClose({
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
        })
        if (state.connection.displaced) {
          // 被顶替的 close 可能带 1000，recordSocketClose 不会改状态，这里显式收敛为断开态，
          // 且不自动重连，避免和顶替方互相踢
          setConnectionStatus('disconnected')
          return
        }
        if (state.connection.shouldReconnect) {
          void reconnect()
        }
      })

      socket.addEventListener('error', () => {
        responseSender.dispose()

        if (!isCurrentSocket(socket)) {
          // 旧 socket 的错误只关掉自己，不能覆盖新连接状态或清掉新心跳
          try {
            socket.close()
          } catch (error) {
            console.warn('failed to close superseded relay socket after websocket error', error)
          }
          return
        }

        fileUploads?.dispose()
        clearHeartbeatTimers()
        state.connection.connecting = false
        setConnectionError('relay websocket error')
        try {
          socket.close()
        } catch (error) {
          console.warn('failed to close relay socket after websocket error', error)
        }
      })
    } catch (error) {
      const err = error as ErrorWithCode
      setConnectionStatus('error')
      setConnectionError(err.message, err.code)
      throw error
    } finally {
      state.connection.connecting = false
    }
  }

  async function reconnect() {
    if (!state.connection.shouldReconnect) {
      return
    }

    if (state.connection.reconnectTimer) {
      clearTimeout(state.connection.reconnectTimer)
      state.connection.reconnectTimer = null
    }

    const attempts = Math.min(state.connection.reconnectAttempts, RECONNECT_MAX_EXPONENT)
    const delayMs = Math.min(
      RECONNECT_BASE_DELAY_MS * Math.pow(2, attempts),
      RECONNECT_MAX_DELAY_MS,
    )
    state.connection.reconnectAttempts = Math.min(attempts + 1, RECONNECT_MAX_EXPONENT)

    // 指数退避只影响重试间隔，不会把连接逻辑永久关掉；达到上限后保持最大间隔继续重试。
    state.connection.reconnectTimer = setTimeout(async () => {
      state.connection.reconnectTimer = null
      if (!state.connection.socket || state.connection.socket.readyState === WebSocket.CLOSED) {
        await connect().catch((error) => {
          console.error('failed to reconnect autobrowser extension', error)
        })
      }
    }, delayMs)
  }

  function initialize(): void {
    Promise.all([getToken(), getRelayPort()])
      .then(([token, relayPort]) => {
        state.connection.token = token
        state.connection.relayPort = relayPort
        debuggerEvents.setupDebuggerEventListeners()
        return connect()
      })
      .catch((error) => {
        console.error('failed to initialize autobrowser extension', error)
        const message = error instanceof Error ? error.message : String(error)
        setConnectionStatus('error')
        setConnectionError(message, 'STARTUP_ERROR')
      })
  }

  const { registerChromeListeners } = createConnectionChromeListeners({
    state,
    playwrightCdp,
    clearTabRuntimeState,
    detachDebugger,
    getDialogStatus,
    getToken,
    saveToken,
    connect,
    requestReconnect,
    persistDiagnostics,
  })

  return {
    initialize,
    registerChromeListeners,
    reconnect: requestReconnect,
  }
}
