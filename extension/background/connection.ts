import {
  CONNECTION_DIAGNOSTICS_STORAGE_KEY,
  RELAY_PORT_STORAGE_KEY,
  STORAGE_KEY,
  normalizeRelayPort,
  type ConnectionStatus,
  type DiagnosticsState,
} from '../shared.js'
import type {
  CommandMessage,
  DialogState,
  ErrorWithCode,
  ExtensionState,
  TabSummary,
} from './types.js'
import { serializeCommandFailure } from './errors.js'
import { getPageEpoch } from './targeting.js'
import { createUploadResponseSender } from './response-upload.js'
import type { createPlaywrightCdpBridge } from './playwright-cdp.js'

interface NetworkDomain {
  handleRequestPaused: (tabId: number, params: unknown) => Promise<void>
  handleEvent: (source: { tabId?: number }, method: string, params: unknown) => Promise<void>
}

interface ConnectionRuntimeDependencies {
  state: ExtensionState
  network: NetworkDomain
  /** 文件上传登记回执的处理入口 */
  fileUploads?: {
    confirm: (transferId: string, ok: boolean, message?: string) => void
    dispose: () => void
  }
  tracing?: {
    handleEvent: (source: { tabId?: number }, method: string, params: unknown) => void
    handleDetach: (tabId: number) => void
  }
  video?: { handleDetach: (tabId: number) => void }
  playwrightCdp?: ReturnType<typeof createPlaywrightCdpBridge>
  listTabs: () => Promise<TabSummary[]>
  handleCommand: (message: CommandMessage) => Promise<unknown>
  cancelCommand?: (id: string) => boolean
  sendDebuggerCommand: <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<TResult>
  storageLocalGet: <T extends Record<string, unknown> = Record<string, unknown>>(
    keys: string | string[] | null,
  ) => Promise<T>
  storageLocalSet: (items: Record<string, unknown>) => Promise<void>
  clearTabRuntimeState: (tabId: number) => void
  detachDebugger: (tabId: number) => Promise<void>
  handleDebuggerDetach: (tabId: number) => void
  handlePageNavigation: (tabId: number) => void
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
  const HEARTBEAT_INTERVAL_MS = 30_000
  const HEARTBEAT_TIMEOUT_MS = 10_000
  const RECONNECT_BASE_DELAY_MS = 1_000
  const RECONNECT_MAX_DELAY_MS = 60_000
  const RECONNECT_MAX_EXPONENT = 6
  // Chrome 允许的最小周期就是 0.5 分钟；用它做 MV3 service worker 的保活唤醒
  const KEEPALIVE_ALARM_NAME = 'autobrowser-keepalive'
  const KEEPALIVE_ALARM_PERIOD_MINUTES = 0.5

  function pushBounded<T>(list: T[], item: T, maxSize: number): void {
    list.push(item)
    if (list.length > maxSize) {
      list.splice(0, list.length - maxSize)
    }
  }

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

  function stringifyRemoteValue(value: unknown): string {
    if (!value) {
      return ''
    }

    const remoteValue = value as {
      value?: unknown
      unserializableValue?: string
      description?: string
      type?: string
    }

    if (Object.prototype.hasOwnProperty.call(remoteValue, 'value')) {
      if (typeof remoteValue.value === 'string') {
        return remoteValue.value
      }

      try {
        return JSON.stringify(remoteValue.value)
      } catch (error) {
        console.debug('failed to stringify remote value', error)
        return String(remoteValue.value)
      }
    }

    if (remoteValue.unserializableValue) {
      return remoteValue.unserializableValue
    }

    return remoteValue.description || remoteValue.type || ''
  }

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

  function setupDebuggerEventListeners() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      tracing?.handleEvent(source, method, params)
      const navigationParams = params as {
        frame?: { parentId?: string | null }
      }

      if (
        typeof source?.tabId === 'number' &&
        ((method === 'Page.frameNavigated' && !navigationParams.frame?.parentId) ||
          method === 'Page.navigatedWithinDocument')
      ) {
        handlePageNavigation(source.tabId)
      }

      if (method === 'Runtime.consoleAPICalled') {
        const consoleParams = params as {
          type?: string
          args?: unknown[]
        }

        // 控制台消息可能含巨型数组（如 rAF 每帧打印的动画数据），逐项 stringify 开销过大，
        // 这里直接限制每个参数的字符串长度

        const messageText = Array.isArray(consoleParams.args)
          ? consoleParams.args
              .map((item: unknown) => {
                try {
                  const text = stringifyRemoteValue(item)
                  return text.length > 500 ? text.slice(0, 500) + '...' : text
                } catch {
                  return ''
                }
              })
              .join(' ')
          : ''

        pushBounded(
          state.session.consoleMessages,
          {
            type: String(consoleParams.type || ''),
            text: messageText,
            timestamp: Date.now(),
            tabId: typeof source?.tabId === 'number' ? source.tabId : null,
            pageEpoch: typeof source?.tabId === 'number' ? getPageEpoch(state, source.tabId) : null,
          },
          500,
        )
      }

      if (method === 'Runtime.exceptionThrown') {
        const exceptionParams = params as {
          exceptionDetails?: {
            exception?: { description?: string }
            text?: string
            url?: string
            lineNumber?: number
            columnNumber?: number
          }
        }

        pushBounded(
          state.session.pageErrors,
          {
            error:
              exceptionParams.exceptionDetails?.exception?.description ||
              exceptionParams.exceptionDetails?.text ||
              '',
            url: exceptionParams.exceptionDetails?.url || null,
            line: exceptionParams.exceptionDetails?.lineNumber,
            column: exceptionParams.exceptionDetails?.columnNumber,
            timestamp: Date.now(),
            tabId: typeof source?.tabId === 'number' ? source.tabId : null,
            pageEpoch: typeof source?.tabId === 'number' ? getPageEpoch(state, source.tabId) : null,
          },
          100,
        )
      }

      if (method === 'Page.javascriptDialogOpening') {
        const dialogParams = params as {
          type?: string
          message?: string
          defaultPrompt?: string
          url?: string
        }

        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        const dialogState: DialogState = {
          open: true,
          type: String(dialogParams.type || ''),
          message: String(dialogParams.message || ''),
          defaultPrompt: String(dialogParams.defaultPrompt || ''),
          url: dialogParams.url ? String(dialogParams.url) : null,
          openedAt: new Date().toISOString(),
        }
        if (tabId !== null) {
          state.session.dialogs.set(tabId, dialogState)
        }

        if (
          ['alert', 'beforeunload'].includes(dialogState.type) &&
          tabId !== null &&
          state.session.dialogAutoAccept !== false
        ) {
          void sendDebuggerCommand(tabId, 'Page.handleJavaScriptDialog', {
            accept: true,
          })
            .then(() => {
              state.session.dialogs.delete(tabId)
              state.session.lastDialog = {
                tabId,
                type: dialogState.type,
                message: dialogState.message,
                handledBy: 'auto-accept',
                accepted: true,
                openedAt: dialogState.openedAt,
                handledAt: new Date().toISOString(),
              }
            })
            .catch((error) => {
              // auto-accept 失败时同样清理 dialog，避免状态残留影响后续命令诊断
              state.session.dialogs.delete(tabId)
              state.session.lastDialog = {
                tabId,
                type: dialogState.type,
                message: dialogState.message,
                handledBy: 'auto-accept',
                accepted: false,
                openedAt: dialogState.openedAt,
                handledAt: new Date().toISOString(),
              }
              console.error('failed to auto accept dialog', error)
            })
        }
      }

      if (method === 'Page.javascriptDialogClosed') {
        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        if (tabId !== null) {
          const openDialog = state.session.dialogs.get(tabId)
          if (openDialog) {
            // 未被自动 accept 或 dialog 命令处理时，把关闭事件记为 page-closed。
            // auto-accept/dialog 命令的写入路径若后到会覆盖这里，最终记录保持一致
            state.session.dialogs.delete(tabId)
            state.session.lastDialog = {
              tabId,
              type: openDialog.type,
              message: openDialog.message,
              handledBy: 'page-closed',
              accepted: false,
              openedAt: openDialog.openedAt,
              handledAt: new Date().toISOString(),
            }
          } else {
            state.session.dialogs.delete(tabId)
          }
        }
      }

      if (method === 'Fetch.requestPaused') {
        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        if (tabId !== null && !playwrightCdp?.ownsTab(tabId)) {
          void network.handleRequestPaused(tabId, params).catch((error) => {
            console.error('failed to handle paused network request', error)
          })
        }
      }

      if (
        method === 'Network.requestWillBeSent' ||
        method === 'Network.responseReceived' ||
        method === 'Network.loadingFinished' ||
        method === 'Network.loadingFailed'
      ) {
        void network.handleEvent(source, method, params).catch((error) => {
          console.error('failed to record network event', error)
        })
      }

      playwrightCdp?.handleDebuggerEvent(source, method, params)
    })

    chrome.debugger.onDetach?.addListener((source) => {
      if (typeof source?.tabId !== 'number') {
        return
      }

      tracing?.handleDetach(source.tabId)
      video?.handleDetach(source.tabId)
      playwrightCdp?.handleDebuggerDetach(source)
      handleDebuggerDetach(source.tabId)
    })
  }

  async function getToken(): Promise<string> {
    const result = await storageLocalGet(STORAGE_KEY)
    return String(result?.[STORAGE_KEY] || '')
  }

  async function getRelayPort(): Promise<number> {
    const result = await storageLocalGet(RELAY_PORT_STORAGE_KEY)
    return normalizeRelayPort(result?.[RELAY_PORT_STORAGE_KEY])
  }

  async function saveToken(token: string): Promise<void> {
    await storageLocalSet({
      [STORAGE_KEY]: token.trim(),
    })
    state.connection.token = token.trim()
    requestReconnect()
  }

  function requestReconnect(): void {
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

    reconnect()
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
          // 被另一个扩展实例顶替：服务端会在关闭前发这条通知，记日志即可，无需其它处理
          console.warn(
            `autobrowser: connection displaced by another extension instance${typeof message.reason === 'string' && message.reason ? `: ${message.reason}` : ''}`,
          )
          return
        }

        if (message?.type === 'cdp.control' || message?.type === 'cdp.command') {
          await playwrightCdp?.handleMessage(socket, message)
          return
        }

        if (message?.type === 'cancel' && typeof message.id === 'string') {
          cancelCommand(message.id)
          const transfer = activeCommands.get(message.id)
          if (transfer) transfer.cancelled = true
          responseSender.cancel(message.id)
          return
        }

        if (message?.type !== 'command') {
          return
        }

        const transfer = { cancelled: false }
        activeCommands.set(message.id, transfer)
        try {
          const result = await handleCommand(message)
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
          cancelCommand(id)
        }
        activeCommands.clear()

        if (!isCurrent) {
          // 旧 socket 迟到的 close：不得置空新 socket、清掉新心跳/上传/Playwright 状态，
          // 也不得再安排一次重连
          return
        }

        // 断线后未完成的文件上传登记必须失效，否则扩展会一直等 relay 的回执
        fileUploads?.dispose()
        playwrightCdp?.clear()
        clearHeartbeatTimers()
        state.connection.socket = null
        state.connection.connecting = false
        recordSocketClose({
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
        })
        if (state.connection.shouldReconnect) {
          reconnect()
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

  function registerChromeListeners(): void {
    chrome.runtime.onInstalled.addListener((details) => {
      // 只有首次安装且尚未配置 token 时才引导打开设置页；更新、chrome_update、
      // 解包扩展重载都会走到这里，不能抢用户当前焦点
      if (details?.reason !== 'install') {
        return
      }

      void getToken().then(
        (token) => {
          if (token) {
            return
          }
          chrome.runtime.openOptionsPage().catch(() => {})
        },
        (error) => {
          console.warn('failed to read token during install; skip opening options page', error)
        },
      )
    })

    chrome.runtime.onStartup.addListener(() => {
      connect().catch((error) => {
        console.error('failed to connect autobrowser extension on startup', error)
      })
    })

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === 'autobrowser.setToken') {
        saveToken(String(message.token || '')).then(
          () => sendResponse({ ok: true }),
          (error) => sendResponse({ ok: false, error: error.message }),
        )
        return true
      }

      if (message?.type === 'autobrowser.getStatus') {
        sendResponse({
          ok: true,
          connected: Boolean(
            state.connection.socket && state.connection.socket.readyState === WebSocket.OPEN,
          ),
          connectionStatus: state.connection.status,
          connectionError: state.connection.error,
          lastSocketClose: state.connection.lastSocketClose,
          lastCommandError: state.connection.lastCommandError,
          lastHeartbeatAt: state.connection.lastHeartbeatAt,
          lastHeartbeatSentAt: state.connection.lastHeartbeatSentAt,
          dialog: getDialogStatus(),
          token: state.connection.token || '',
          relayPort: state.connection.relayPort,
        })
        return false
      }

      return false
    })

    chrome.tabs.onRemoved.addListener((tabId) => {
      playwrightCdp?.handleTabRemoved(tabId)
      clearTabRuntimeState(tabId)
      detachDebugger(tabId).catch(() => {})
    })

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') {
        return
      }

      let needsReconnect = false

      if (changes[STORAGE_KEY]) {
        state.connection.token = String(changes[STORAGE_KEY].newValue || '')
        needsReconnect = true
      }

      if (changes[RELAY_PORT_STORAGE_KEY]) {
        state.connection.relayPort = normalizeRelayPort(changes[RELAY_PORT_STORAGE_KEY].newValue)
        needsReconnect = true
      }

      if (needsReconnect) {
        requestReconnect()
      }
    })

    ensureKeepaliveAlarm()
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm?.name !== KEEPALIVE_ALARM_NAME) {
        return
      }

      // 记录触发次数：service worker 被回收后，这组计数是唯一能从外部确认
      // "alarm 确实在按时唤醒 worker"的证据（extension info 会带出来）。
      state.connection.keepalive.alarmFires += 1
      state.connection.keepalive.lastAlarmAt = new Date().toISOString()
      persistDiagnostics()
      reconnectIfDisconnected()
    })
  }

  /**
   * MV3 的 service worker 会被浏览器回收，没有 alarm 时只能等下一个用户事件才会重连，
   * 表现出来就是 CLI 长时间停在 "extension: waiting"。注册一个最小周期的 alarm，
   * 让被回收的 worker 也能定期醒来重新拨号。
   */
  function ensureKeepaliveAlarm(): void {
    try {
      chrome.alarms?.create?.(KEEPALIVE_ALARM_NAME, {
        periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
      })
    } catch (error) {
      console.warn('failed to register autobrowser keepalive alarm', error)
    }
  }

  /** 只有当前没有可用连接时才重拨，避免把正常的连接打掉重来 */
  function reconnectIfDisconnected(): void {
    const socket = state.connection.socket
    if (
      socket &&
      socket.readyState !== WebSocket.CLOSED &&
      socket.readyState !== WebSocket.CLOSING
    ) {
      return
    }

    connect().catch((error) => {
      console.error('failed to reconnect autobrowser extension on keepalive', error)
    })
  }

  function initialize(): void {
    Promise.all([getToken(), getRelayPort()])
      .then(([token, relayPort]) => {
        state.connection.token = token
        state.connection.relayPort = relayPort
        setupDebuggerEventListeners()
        return connect()
      })
      .catch((error) => {
        console.error('failed to initialize autobrowser extension', error)
        const message = error instanceof Error ? error.message : String(error)
        setConnectionStatus('error')
        setConnectionError(message, 'STARTUP_ERROR')
      })
  }

  return {
    initialize,
    registerChromeListeners,
    reconnect: requestReconnect,
  }
}
