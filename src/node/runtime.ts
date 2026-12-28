import { ResponseAssembler } from '../core/response-transfer.js'
import { DEFAULT_HEARTBEAT_TIMEOUT_MS } from '../core/timeouts.js'
import type { BuildInfo } from '../core/build-info.js'
import { readRuntimeBuildInfo } from './build-info.js'
import { createExtensionConnection } from './runtime-connection.js'
import { createRuntimeTransfer } from './runtime-transfer.js'
import {
  createPendingRequestReleaser,
  createExtensionCommandDispatcher,
} from './runtime-commands.js'
import { createExtensionMessageHandler } from './runtime-messages.js'
import { createPlaywrightRunDispatcher } from './runtime-playwright.js'
import { createCommandDispatcher, rejectPendingRequests } from './runtime-recovery.js'
import { createRuntimePersistence, loadRuntimeState } from './runtime-state.js'
import { createPlaywrightTransportHub } from './playwright-transport.js'
import { TabRunLock } from './tab-run-lock.js'
import type { ResponseUploadProgress } from './response-upload.js'
import type { FileUploadProgress } from './file-upload.js'
import type {
  ExtensionMetadata,
  PendingRequest,
  RuntimeOptions,
  RuntimeState,
  Snapshot,
  TabInfo,
} from './runtime-types.js'

export type { ExtensionInfo, RuntimeOptions, Snapshot, TabInfo } from './runtime-types.js'

/**
 * 核心运行时接口，负责管理浏览器扩展连接、状态持久化和命令分发。
 */
export interface Runtime {
  /** 当前运行时的配置和状态信息 */
  runtime: RuntimeState
  /** 将当前运行时状态持久化到磁盘 */
  persist: () => Promise<void>
  /** 导出当前快照数据 */
  exportSnapshot: () => Promise<unknown>
  /** 设置运行时的错误状态 */
  setError: (message: string) => void
  /** 记录最后执行的命令（会进行脱敏处理） */
  setLastCommand: (command: string, args: unknown) => void
  /** 更新当前打开的标签页列表 */
  setTabs: (tabs?: TabInfo[]) => void
  /** 关联一个新的浏览器扩展 WebSocket 连接 */
  attachExtension: (
    socket: Bun.ServerWebSocket<ExtensionMetadata>,
    meta?: ExtensionMetadata,
  ) => void
  /** 断开浏览器扩展连接并清理状态；传入 socket 时仅当它是当前连接才断开（防重连竞态） */
  detachExtension: (
    socket?: Bun.ServerWebSocket<ExtensionMetadata>,
    details?: { reason?: string; closeCode?: number; closeReason?: string },
  ) => void
  /** 处理来自扩展的原始消息（RPC 响应、事件、心跳） */
  handleExtensionMessage: (rawMessage: unknown) => void
  /** 查询大响应已持久化的字节偏移 */
  responseUploadOffset: (transferId: string) => ResponseUploadProgress
  /** 写入一段大响应数据，完成后复用普通响应流程 */
  uploadResponse: (transferId: string, request: Request) => Promise<ResponseUploadProgress>
  /** 查询文件上传已确认的字节偏移 */
  fileUploadOffset: (transferId: string) => FileUploadProgress
  /** 写入一段文件数据，字节收齐后原子落盘到 CLI 指定的路径 */
  uploadFile: (transferId: string, request: Request) => Promise<FileUploadProgress>
  /** 向扩展分发命令并等待响应 */
  dispatchCommand: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  /** 获取当前运行时的状态摘要 */
  snapshot: () => {
    token: string
    relayPort: number
    ipcPort: number
    startedAt: string
    snapshot: Snapshot
    extensionConnected: boolean
    buildInfo: BuildInfo
  }
}

/**
 * 创建并初始化 autobrowser 运行时。
 * 它会尝试从 state.json 恢复之前的状态（包括 token、最后一条命令、页面 Epoch 等）。
 *
 * 这里只做编排与共享状态归属：runtime / snapshot / pendingRequests 等可变状态
 * 由本函数唯一创建，再按职责注入状态持久化、消息处理、命令下发、Playwright run、
 * 迟到结果恢复等独立模块，避免拆出多份副本。
 * @param options 运行配置选项
 */
export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
  const buildInfo = await readRuntimeBuildInfo()

  const { runtime, snapshot } = await loadRuntimeState(options)
  const {
    persistNow,
    persist,
    schedulePersist,
    setError,
    setLastCommand,
    applyTabs,
    setTabs,
    recordSuccess,
  } = createRuntimePersistence({ runtime, snapshot })

  // pendingRequests maps CLI commands to extension responses
  const pendingRequests = new Map<string, PendingRequest>()
  const responseAssembler = new ResponseAssembler()
  const tabRunLock = new TabRunLock()
  const playwrightTransports = createPlaywrightTransportHub(() => runtime.extensionSocket)

  // 大响应与文件上传的偏移、SHA-256 校验与 HTTP 分段处理都在传输模块内收口
  let handleExtensionMessage: (rawMessage: unknown) => void = () => {}
  const transfer = await createRuntimeTransfer({
    homeDir: runtime.homeDir,
    pendingRequests,
    releaseResponseAssembler: (requestId) => responseAssembler.release(requestId),
    getSocket: () => runtime.extensionSocket,
    onResponseReady: (response) => handleExtensionMessage(response),
  })

  const releasePendingRequest = createPendingRequestReleaser({
    pendingRequests,
    responseAssembler,
    transfer,
  })

  // 扩展连接的生命周期（接管、心跳超时、等待队列）在连接模块内收口
  const connection = createExtensionConnection({
    runtime,
    snapshot,
    heartbeatTimeoutMs,
    onConnectionLost: (reason) => {
      responseAssembler.clear()
      transfer.clear()
      playwrightTransports.rejectAll(
        reason === 'replaced' ? 'extension connection replaced' : 'extension disconnected',
      )
      rejectPendingRequests(
        pendingRequests,
        reason === 'replaced' ? 'extension connection replaced' : 'extension disconnected',
        {
          connectionGeneration: snapshot.connectionGeneration,
          lastDisconnect: snapshot.lastDisconnect,
        },
      )
    },
    onConnectionChanged: () => schedulePersist(),
  })

  const messageHandler = createExtensionMessageHandler({
    runtime,
    snapshot,
    pendingRequests,
    responseAssembler,
    connection,
    transfer,
    playwrightTransports,
    applyTabs,
    schedulePersist,
    setError,
    releasePendingRequest,
  })
  handleExtensionMessage = messageHandler.handleExtensionMessage

  const { dispatchExtensionCommand } = createExtensionCommandDispatcher({
    snapshot,
    pendingRequests,
    connection,
    releasePendingRequest,
    requestTimeoutMs: runtime.requestTimeoutMs,
    setLastCommand,
    recordSuccess,
  })

  const dispatchPlaywrightRun = createPlaywrightRunDispatcher({
    runtime,
    snapshot,
    connection,
    tabRunLock,
    playwrightTransports,
    requestTimeoutMs: runtime.requestTimeoutMs,
    setLastCommand,
    recordSuccess,
    dispatchExtensionCommand,
  })

  const { dispatchCommand } = createCommandDispatcher({
    snapshot,
    requestTimeoutMs: runtime.requestTimeoutMs,
    connection,
    tabRunLock,
    dispatchExtensionCommand,
    dispatchPlaywrightRun,
    recordSuccess,
  })

  await persistNow()

  async function exportSnapshot(): Promise<unknown> {
    const state = {
      token: runtime.token,
      relayPort: runtime.relayPort,
      ipcPort: runtime.ipcPort,
      startedAt: runtime.startedAt,
      snapshot,
    }
    await persist()
    return state
  }

  return {
    runtime,
    persist,
    exportSnapshot,
    setError,
    setLastCommand,
    setTabs,
    attachExtension: (socket, meta) => {
      runtime.extensionCapabilities = {}
      connection.attach(socket, meta)
    },
    detachExtension: connection.detach,
    handleExtensionMessage,
    responseUploadOffset: transfer.responseUploadOffset,
    uploadResponse: transfer.uploadResponse,
    fileUploadOffset: transfer.fileUploadOffset,
    uploadFile: transfer.uploadFile,
    dispatchCommand,
    snapshot: () => ({
      token: runtime.token,
      relayPort: runtime.relayPort,
      ipcPort: runtime.ipcPort,
      startedAt: runtime.startedAt,
      snapshot,
      extensionConnected: runtime.extensionSocket?.readyState === WebSocket.OPEN,
      buildInfo,
    }),
  }
}
