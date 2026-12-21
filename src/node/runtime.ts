import path from 'node:path'
import {
  cleanupStaleTempFiles,
  createId,
  createToken,
  DEFAULT_IPC_PORT,
  DEFAULT_RELAY_PORT,
  getHomeDir,
  getStatePath,
  getTokenPath,
  readJsonFile,
  writeJsonFile,
} from './protocol.js'
import { validateCommandArgs } from '../core/command-spec.js'
import { commandTracksRunLock } from '../core/command-definitions.js'
import { withDiagnosePointer } from '../core/diagnose.js'
import { isRecord } from '../core/record.js'
import { describeErrorCode } from '../core/error-actions.js'
import { runPlaywrightScript } from './playwright-runner.js'
import { createPlaywrightTransportHub } from './playwright-transport.js'
import { TabRunLock } from './tab-run-lock.js'
import { errorRetryable } from '../core/tool-error.js'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  CONNECTION_WAIT_TIMEOUT_MS,
} from '../core/timeouts.js'
import {
  getExtensionDeadlineOffsetMs,
  resolveCommandDeadlineAtMs,
  resolveCommandExecutionPlan,
  type CommandExecutionPlan,
} from '../core/command-budget.js'
import { COMMAND_DEADLINE_EXCEEDED, createCommandDeadlineError } from '../core/command-deadline.js'
import { ResponseAssembler, ResponseTransferError } from '../core/response-transfer.js'
import type { ResponseUploadProgress } from './response-upload.js'
import type { FileUploadProgress } from './file-upload.js'
import {
  createExtensionConnection,
  createExtensionDisconnectedError,
} from './runtime-connection.js'
import { createRuntimeTransfer } from './runtime-transfer.js'
import { createPersistScheduler } from './persist-scheduler.js'
import type {
  ErrorWithCode,
  ExtensionMetadata,
  PendingRequest,
  RuntimeOptions,
  RuntimeState,
  Snapshot,
  TabInfo,
} from './runtime-types.js'

export type { ExtensionInfo, RuntimeOptions, Snapshot, TabInfo } from './runtime-types.js'

/** 扩展每 30s 发一次心跳；超过该时长未收到心跳视为连接已死（半开连接），主动断开 */

function rejectPendingRequests(
  pendingRequests: Map<string, PendingRequest>,
  message: string,
  connectionDetails: { connectionGeneration: number; lastDisconnect: Snapshot['lastDisconnect'] },
): void {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer)
    // 已交给 socket 的命令可能产生副作用，不能让 CLI 把断线当作安全重放信号。
    const error = new Error(`${message}; command execution result is unknown`) as ErrorWithCode
    error.code = 'COMMAND_EXECUTION_UNKNOWN'
    error.details = { commandId: id, ...connectionDetails }
    error.suggestedAction = `Reconnect, then run 'command status ${id}', 'status', and 'extension info'; inspect the target page before deciding whether to retry. Do not blindly replay side-effecting commands.`
    pending.reject(error)
    pendingRequests.delete(id)
  }
}

// 导航类命令的超时几乎都不是"指令没执行"，而是导航已发出、等待阶段没拿到回执。
// 这类命令有副作用（页面已经变了、表单上下文已经失效），不能建议无条件重发。
const NAVIGATION_COMMANDS = new Set(['reload', 'goto', 'open', 'back', 'forward'])
const READ_ONLY_RETRY_COMMANDS = new Set(['snapshot', 'get', 'tab.list', 'status'])

function canRetryAfterDisconnect(command: string, args: Record<string, unknown>): boolean {
  if (READ_ONLY_RETRY_COMMANDS.has(command)) return true
  return command === 'command' && (args.action === 'status' || args.action === 'list')
}

/** 超时后的下一步：按命令类别给出"先核对再决定"的路径，而不是统一的 status 提示。 */
function describeTimeoutAction(command: string, args: Record<string, unknown>, id: string): string {
  if (command === 'network' && args.action === 'har' && args.subaction === 'stop') {
    return "The extension may still be finalizing the HAR. Run 'network har status', then use 'network har recover [output.har]' when checkpoint.recoverable is true; do not restart capture before checking."
  }
  if (
    command === 'tab.attach' ||
    command === 'tab.select' ||
    (command === 'target' && args.action === 'set')
  ) {
    return (
      'The control operation may already be applied even though no result came back. ' +
      "Run 'tab list' and 'status' first to confirm the active/target tab and attachment; do not repeat attach/select — repeating attach renews the lease and may re-occupy the tab."
    )
  }
  if (NAVIGATION_COMMANDS.has(command)) {
    return (
      `The ${command} was already dispatched to the extension, so the page may have navigated even though no result came back. ` +
      "Check the current state first ('get url', then 'eval document.readyState'), inspect 'command list' to see whether the relay cancelled it before it ran, " +
      'and only re-issue the navigation if the page clearly did not move.'
    )
  }
  return `Run 'command status ${id}' to check for a late result, then 'status' and 'command list'. Tab control remains available; use 'tab list', 'target clear', or 'tab close <tN>' to recover before retrying.`
}

function createDefaultSnapshot(): Snapshot {
  return {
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
}

const REDACTED_VALUE = '[redacted]'

function redactCommandArgs(command: string, args: unknown): unknown {
  if (!isRecord(args)) {
    return args
  }

  const redactedArgs: Record<string, unknown> = { ...args }
  const action = typeof redactedArgs.action === 'string' ? redactedArgs.action : ''
  const type = typeof redactedArgs.type === 'string' ? redactedArgs.type : ''
  const redact = (...keys: string[]): void => {
    for (const key of keys) {
      if (key in redactedArgs) {
        redactedArgs[key] = REDACTED_VALUE
      }
    }
  }

  // lastCommand 会持久化到 state.json，这里只保留排障所需的结构信息。
  if (command === 'eval') {
    // args 是注入到脚本里的外部值，常带令牌或搜索词，与脚本源码一起脱敏
    redact('script', 'args')
  }
  if (command === 'run') {
    redact('source')
  }
  if (command === 'fill' || command === 'type') {
    redact('value')
  }
  if (command === 'fillform' && Array.isArray(redactedArgs.fields)) {
    redactedArgs.fields = redactedArgs.fields.map((field) =>
      isRecord(field) && 'value' in field ? { ...field, value: REDACTED_VALUE } : field,
    )
  }
  if (command === 'batch' && Array.isArray(redactedArgs.steps)) {
    redactedArgs.steps = redactedArgs.steps.map((step) =>
      isRecord(step) && typeof step.command === 'string'
        ? // 命令名可能带空白，按 trim 后的名字匹配脱敏规则，否则嵌套步骤会漏脱敏。
          { ...step, args: redactCommandArgs(step.command.trim(), step.args) }
        : step,
    )
  }
  if (command === 'find' && (action === 'fill' || action === 'type')) {
    redact('value')
  }
  if (command === 'keyboard') {
    redact('text')
  }
  if (command === 'dialog') {
    redact('promptText')
  }
  if (command === 'clipboard' && action === 'write') {
    redact('text')
  }
  if (command === 'cookies' && action === 'set') {
    redact('value')
  }
  if (command === 'storage' && action === 'set') {
    redact('value')
  }
  if (command === 'network' && action === 'route') {
    redact('body', 'headers')
  }
  if (command === 'script' && action === 'add') {
    redact('source')
  }
  if (command === 'set' && type === 'headers') {
    redact('headers')
  }
  if (command === 'state' && 'data' in redactedArgs) {
    redact('data')
  }

  return redactedArgs
}

function normalizeLastCommand(value: unknown): Snapshot['lastCommand'] {
  if (!isRecord(value) || typeof value.command !== 'string' || !value.command) {
    return null
  }

  return {
    command: value.command,
    args: redactCommandArgs(value.command, value.args),
    at: typeof value.at === 'string' ? value.at : new Date().toISOString(),
  }
}

function normalizePageEpochs(value: unknown): Record<number, number> {
  if (!isRecord(value)) {
    return {}
  }

  const normalized: Record<number, number> = {}
  for (const [key, epoch] of Object.entries(value)) {
    const tabId = Number(key)
    if (!Number.isInteger(tabId) || tabId <= 0) {
      continue
    }

    if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch <= 0) {
      continue
    }

    normalized[tabId] = Math.floor(epoch)
  }

  return normalized
}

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
  }
}

/**
 * 创建并初始化 autobrowser 运行时。
 * 它会尝试从 state.json 恢复之前的状态（包括 token、最后一条命令、页面 Epoch 等）。
 * @param options 运行配置选项
 */
export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const homeDir = options.homeDir || getHomeDir()
  const relayPort = options.relayPort || DEFAULT_RELAY_PORT
  const ipcPort = options.ipcPort || DEFAULT_IPC_PORT
  const requestTimeoutMs = options.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS

  const persistedState = await readJsonFile<{
    token?: string
    snapshot?: Snapshot
  } | null>(getStatePath(homeDir), null)

  const tokenFile = await readJsonFile<{ token: string } | null>(getTokenPath(homeDir), null)

  const persistedToken = options.token || persistedState?.token || tokenFile?.token

  // 清理上一次崩溃（如 SIGKILL）可能残留的 .tmp 文件，避免状态目录堆积垃圾
  await cleanupStaleTempFiles(homeDir)

  // pendingRequests maps CLI commands to extension responses
  const pendingRequests = new Map<string, PendingRequest>()
  const responseAssembler = new ResponseAssembler()
  const snapshot: Snapshot = createDefaultSnapshot()

  const runtime: RuntimeState = {
    homeDir,
    relayPort,
    ipcPort,
    requestTimeoutMs,
    token: persistedToken || createToken(),
    startedAt: new Date().toISOString(),
    extensionSocket: null,
    extensionId: null,
    extensionCapabilities: {},
  }
  const tabRunLock = new TabRunLock()
  const playwrightTransports = createPlaywrightTransportHub(() => runtime.extensionSocket)

  // Only restore stable state, avoid stale tab lists
  if (persistedState?.snapshot && typeof persistedState.snapshot === 'object') {
    snapshot.lastCommand = normalizeLastCommand(persistedState.snapshot.lastCommand)
    snapshot.lastError = persistedState.snapshot.lastError ?? null
    snapshot.lastSuccessAt =
      typeof persistedState.snapshot.lastSuccessAt === 'string'
        ? persistedState.snapshot.lastSuccessAt
        : null
    snapshot.pageEpochs = normalizePageEpochs(persistedState.snapshot.pageEpochs)
  }

  // token 从不在运行期变化，只在首次写盘或值变化时落盘，避免心跳等高频 persist 反复 chmod
  let lastPersistedToken: string | null = null

  async function persistNow(): Promise<void> {
    await writeJsonFile(getStatePath(homeDir), {
      token: runtime.token,
      relayPort,
      ipcPort,
      startedAt: runtime.startedAt,
      snapshot,
    })
    if (lastPersistedToken !== runtime.token) {
      await writeJsonFile(getTokenPath(homeDir), { token: runtime.token })
      lastPersistedToken = runtime.token
    }
  }

  const persistScheduler = createPersistScheduler(
    () => persistNow(),
    (error) => {
      console.error('[autobrowser] state persist failed:', error)
    },
  )

  function schedulePersist(): void {
    persistScheduler.schedule()
  }

  function persist(): Promise<void> {
    return persistScheduler.flush()
  }

  // 大响应与文件上传的偏移、SHA-256 校验与 HTTP 分段处理都在传输模块内收口
  const transfer = await createRuntimeTransfer({
    homeDir,
    pendingRequests,
    releaseResponseAssembler: (requestId) => responseAssembler.release(requestId),
    getSocket: () => runtime.extensionSocket,
    onResponseReady: (response) => handleExtensionMessage(response),
  })

  /** 统一释放一条挂起命令；传入 timer 时先清定时器（超时回调自身无需再清）。 */
  function releasePendingRequest(id: string, timer?: ReturnType<typeof setTimeout>): void {
    if (timer) clearTimeout(timer)
    pendingRequests.delete(id)
    responseAssembler.release(id)
    transfer.releaseRequest(id)
  }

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

  await persistNow()

  function setError(message: string): void {
    snapshot.lastError = {
      message,
      at: new Date().toISOString(),
    }
    schedulePersist()
  }

  function setLastCommand(command: string, args: unknown): void {
    snapshot.lastCommand = {
      command,
      args: redactCommandArgs(command, args),
      at: new Date().toISOString(),
    }
    schedulePersist()
  }

  function applyTabs(tabs: TabInfo[] = []): void {
    snapshot.tabs = Array.isArray(tabs) ? tabs : []
    snapshot.activeTabId = snapshot.tabs.find((tab: TabInfo) => tab.active)?.id ?? null
  }

  function setTabs(tabs: TabInfo[] = []): void {
    applyTabs(tabs)
    schedulePersist()
  }

  interface ExtensionMessage {
    type?: string
    capabilities?: unknown
    runId?: string
    method?: string
    params?: unknown
    tabs?: TabInfo[]
    activeTabId?: number
    targetTabId?: number | null
    pageEpochs?: Record<string, unknown>
    id?: string
    ok?: boolean
    error?: {
      message?: string
      code?: string
      retryable?: boolean
      details?: unknown
      suggestedAction?: string
    }
    result?: unknown
    sentAt?: string
  }

  function handleExtensionMessage(rawMessage: unknown): void {
    let message: ExtensionMessage
    try {
      message =
        typeof rawMessage === 'string' ? JSON.parse(rawMessage) : (rawMessage as ExtensionMessage)
    } catch {
      setError('received invalid JSON from extension')
      return
    }

    if (message?.type === 'extension.hello') {
      const capabilities = message.capabilities
      runtime.extensionCapabilities =
        isRecord(capabilities) && capabilities.playwrightRun === 1 ? { playwrightRun: 1 } : {}
      return
    }

    if (message?.type === 'state') {
      if (Array.isArray(message.tabs)) {
        applyTabs(message.tabs)
      }

      if (message.activeTabId !== undefined) {
        snapshot.activeTabId = message.activeTabId
      }

      if (message.targetTabId !== undefined) {
        snapshot.targetTabId = message.targetTabId ?? null
      }

      if (message.pageEpochs !== undefined) {
        snapshot.pageEpochs = normalizePageEpochs(message.pageEpochs)
      }

      // 一次 state 消息统一落盘一次（含只有 activeTabId/targetTabId/pageEpochs 的消息）。
      schedulePersist()

      return
    }

    if (message?.type === 'heartbeat') {
      connection.handleHeartbeat(message.sentAt)
      return
    }

    if (message?.type === 'file.upload') {
      // 文件上传登记必须先于 HTTP 分段到达，否则 relay 无从知道该写到哪里
      transfer.handleFileUploadRegistration(message as Record<string, unknown>)
      return
    }

    if (playwrightTransports.handleMessage(message)) return

    if (typeof message?.id !== 'string') return
    const pending = pendingRequests.get(message.id)
    if (!pending) return

    if (message.type === 'response.upload') {
      transfer.handleResponseUploadRegistration(message.id, message as Record<string, unknown>)
      return
    }

    if (typeof message.type === 'string' && message.type.startsWith('response.')) {
      try {
        const response = responseAssembler.accept(message as Record<string, unknown>)
        if (response) handleExtensionMessage(response)
      } catch (error) {
        transfer.rejectTransfer(message.id, error as Error, 'invalid response transfer')
      }
      return
    }
    if (message.type !== 'response') return

    releasePendingRequest(message.id, pending.timer)
    if (typeof message.ok !== 'boolean' || (message.ok === false && !isRecord(message.error))) {
      pending.reject(new ResponseTransferError('Invalid response envelope'))
      return
    }

    if (message.ok === false) {
      const error = new Error(message.error?.message || 'extension command failed') as ErrorWithCode
      error.code = message.error?.code || 'EXTENSION_ERROR'
      error.retryable = message.error?.retryable ?? errorRetryable(error.code)
      // 失败详情里带上 diagnose 指针：拿到 id 就能查当时的现场，不必重新复现。
      error.details = withDiagnosePointer(message.error?.details || null, {
        commandId: message.id,
        code: error.code,
        command: pending.command,
      })
      // 扩展侧没写建议时用错误码表兜底：漏设建议会让 agent 只看到一句报错
      const suggestedAction =
        message.error?.suggestedAction || describeErrorCode(error.code)?.action
      if (suggestedAction !== undefined) error.suggestedAction = suggestedAction
      pending.reject(error)
      return
    }

    // download 的落盘路径由 relay 决定，扩展只负责取字节
    pending.resolve(
      pending.command === 'download' && pending.outputPath && isRecord(message.result)
        ? { ...message.result, path: pending.outputPath }
        : message.result,
    )
  }

  interface CommandPayload {
    type: 'command'
    id: string
    command: string
    args: Record<string, unknown>
    requestedAt: string
    /** relay 权威的绝对截止时间（ISO 字符串，从 epoch ms 换算） */
    deadlineAt: string
    /** 标记 deadline 由 relay 计算下发，扩展只消费不重算 */
    deadlineSource: 'relay'
  }

  /** download 的落盘路径由 relay 自己解析并保存，扩展只能看到命令参数，不能改写路径 */
  function resolveDownloadOutputPath(args: Record<string, unknown>): string {
    const outputPath = args.outputPath
    if (typeof outputPath !== 'string' || !outputPath.trim()) {
      throw new Error('download requires an outputPath')
    }
    return path.resolve(outputPath)
  }

  async function dispatchExtensionCommand(
    command: string,
    args: Record<string, unknown> = {},
    options: {
      trackCommand?: boolean
      budgetMs?: number
      plan?: CommandExecutionPlan | undefined
      updateSuccessState?: boolean
    } = {},
  ): Promise<unknown> {
    const plan = options.plan ?? resolveCommandExecutionPlan(command, args, requestTimeoutMs)
    validateCommandArgs(command, args, { plan })
    const budgetMs = options.budgetMs ?? plan.budgetMs
    const downloadOutputPath = command === 'download' ? resolveDownloadOutputPath(args) : null
    if (options.trackCommand !== false) setLastCommand(command, args)

    const connectionTimeoutMs = Math.min(requestTimeoutMs, CONNECTION_WAIT_TIMEOUT_MS)
    const socket = await connection.waitForConnection(connectionTimeoutMs)

    const id = createId('cmd')
    // relay 是 deadline 的唯一权威：resolveCommandExecutionPlan 给出预算，这里统一换算成
    // 绝对截止时间（epoch ms）并随命令消息下发；download 仍提前 deadlineOffsetMs 给阶段诊断。
    // 重试/恢复路径的 budgetMs 覆盖同样经由同一计划与换算，不在别处另算一份 deadline。
    const effectivePlan: CommandExecutionPlan =
      options.budgetMs === undefined
        ? plan
        : {
            ...plan,
            budgetMs: options.budgetMs,
            deadlineOffsetMs: getExtensionDeadlineOffsetMs(command, options.budgetMs),
          }
    const startedAtMs = Date.now()
    const deadlineAtMs = resolveCommandDeadlineAtMs(effectivePlan, startedAtMs)
    const deadlineAt = new Date(deadlineAtMs).toISOString()
    const payload: CommandPayload = {
      type: 'command',
      id,
      command,
      args,
      requestedAt: new Date(startedAtMs).toISOString(),
      deadlineAt,
      deadlineSource: 'relay',
    }
    // relay 自己的兜底计时器与下发 deadline 同源（命令总预算，而不是扩展侧的 offset 提前量）
    const relayDeadlineAtMs = startedAtMs + budgetMs

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          releasePendingRequest(id)
          try {
            socket.send(JSON.stringify({ type: 'cancel', id, reason: 'relay timeout' }))
          } catch {
            // socket 断开时 detachExtension 会负责清理 pending；取消消息属于尽力而为。
          }
          const timeoutError = createCommandDeadlineError({
            commandId: id,
            command,
            deadlineAt,
            deadlineSource: 'relay',
            phase: 'relay',
            message:
              `command timed out after ${budgetMs}ms: ${command}. ` +
              'The relay cancelled the queued command; a running browser operation may still be finishing.',
          })
          // 超时同样给出 diagnose 指针：命令可能还在跑，先查现场再决定要不要重来。
          timeoutError.details = withDiagnosePointer(
            { commandId: id, command, deadlineAt, deadlineSource: 'relay' },
            {
              commandId: id,
              code: COMMAND_DEADLINE_EXCEEDED,
              command,
            },
          )
          timeoutError.suggestedAction = describeTimeoutAction(command, args, id)
          reject(timeoutError)
        },
        Math.max(0, relayDeadlineAtMs - Date.now()),
      )

      pendingRequests.set(id, {
        resolve,
        reject,
        timer,
        command,
        ...(downloadOutputPath ? { outputPath: downloadOutputPath } : {}),
      })

      try {
        // Bun 的 -1 表示已接收但背压排队，只有 0 表示未发送。
        const sent = socket.send(JSON.stringify(payload))
        if (sent === 0) {
          releasePendingRequest(id, timer)
          reject(
            createExtensionDisconnectedError(
              `extension disconnected while sending command: ${command}`,
            ),
          )
        }
      } catch (error) {
        releasePendingRequest(id, timer)
        reject(
          error instanceof Error
            ? error
            : createExtensionDisconnectedError('failed to send command to extension'),
        )
      }
    })

    // 只有真正拿到扩展结果才算成功。参数校验失败、等待连接失败、超时、
    // 传输失败都在上面的 reject 分支里，不会走到这里。
    // 内部恢复查询只是探测历史，不能把失败的原命令标记为成功，由调用方决定是否记录。
    if (options.updateSuccessState !== false) {
      snapshot.lastSuccessAt = new Date().toISOString()
      schedulePersist()
    }

    return result
  }

  function resolveCommandTabId(args: Record<string, unknown>): number | null {
    const requested = args.tabId ?? args.handle
    if (typeof requested === 'number' && Number.isInteger(requested)) return requested
    if (typeof requested === 'string' && requested.trim()) {
      const byHandle = snapshot.tabs.find((tab) => tab.handle === requested)
      if (byHandle) return byHandle.id
      const numeric = Number(requested)
      if (Number.isInteger(numeric) && numeric > 0) return numeric
      return null
    }
    return (
      snapshot.targetTabId ??
      snapshot.activeTabId ??
      snapshot.tabs.find((tab) => Number.isInteger(tab.id))?.id ??
      null
    )
  }

  async function dispatchPlaywrightRun(args: Record<string, unknown>): Promise<unknown> {
    const plan = validateCommandArgs('run', args, { requestTimeoutMs })
    const budgetMs = plan.budgetMs
    setLastCommand('run', args)
    await connection.waitForConnection(Math.min(requestTimeoutMs, CONNECTION_WAIT_TIMEOUT_MS))
    if (runtime.extensionCapabilities.playwrightRun !== 1) {
      const error = new Error(
        'the connected extension does not support Playwright Page scripts',
      ) as ErrorWithCode
      error.code = 'BROWSER_CAPABILITY_UNSUPPORTED'
      error.suggestedAction =
        "Build and reload the current extension, confirm recovery with 'status', then retry 'run'."
      throw error
    }
    let tabId = resolveCommandTabId(args)
    let autoAttached = false
    if (typeof args.workspace === 'string' && args.workspace.trim()) {
      const assertion = await dispatchExtensionCommand(
        'workspace',
        { action: 'assert', workspace: args.workspace, ...(tabId === null ? {} : { tabId }) },
        { trackCommand: false },
      )
      if (assertion && typeof assertion === 'object' && 'tabId' in assertion) {
        const assertedTabId = (assertion as { tabId?: unknown }).tabId
        if (typeof assertedTabId === 'number') tabId = assertedTabId
        autoAttached = (assertion as { autoAttached?: unknown }).autoAttached === true
      }
    }
    if (tabId === null) {
      const error = new Error('no target tab available for Playwright run') as ErrorWithCode
      error.code = 'STALE_TAB_HANDLE'
      error.suggestedAction = "Run 'tab list', then select a live tab or pass --tab <tN>."
      throw error
    }
    const tab = snapshot.tabs.find((candidate) => candidate.id === tabId) ?? {
      id: tabId,
      title: '',
      url: '',
      active: snapshot.activeTabId === tabId,
      pinned: false,
      status: 'unknown',
      windowId: 0,
    }
    const runId = createId('run')
    const deadline = Date.now() + budgetMs
    const release = await tabRunLock.acquireRun(tabId, runId, budgetMs)
    try {
      const result = await runPlaywrightScript({
        source: args.source as string,
        tab,
        timeoutMs: Math.max(1, deadline - Date.now()),
        runId,
        transport: playwrightTransports.create(runId),
      })
      snapshot.lastSuccessAt = new Date().toISOString()
      schedulePersist()
      if (autoAttached && isRecord(result)) {
        return {
          ...result,
          meta: {
            ...(isRecord(result.meta) ? result.meta : {}),
            autoAttached: true,
            autoAttachedTabId: tabId,
          },
        }
      }
      return result
    } finally {
      release()
    }
  }

  interface LateCommandRecovery {
    result: unknown
  }

  /**
   * 用原命令 id 查询扩展历史，恢复断连前已经完成的迟到结果。
   *
   * 查询本身是只读的，所以即使旧连接被新扩展实例替换也可以发送；但绝不重发原命令。
   * 任何查询失败、id 未命中、结果已淘汰或状态不是 completed_late 都返回 null，
   * 由调用方决定是否还能按只读白名单重试。
   */
  async function recoverLateCommandResult(
    commandId: string,
    budgetMs: number,
  ): Promise<LateCommandRecovery | null> {
    if (!commandId || budgetMs <= 0) return null
    // 恢复必须留在原命令预算内；等待重连的时长也按同一预算封顶。
    const recoveryBudgetMs = Math.min(budgetMs, CONNECTION_WAIT_TIMEOUT_MS)
    const deadline = Date.now() + recoveryBudgetMs
    try {
      await connection.waitForConnection(recoveryBudgetMs)
    } catch {
      return null
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) return null

    try {
      const status = await dispatchExtensionCommand(
        'command',
        { action: 'status', commandId },
        { trackCommand: false, budgetMs: remainingMs, updateSuccessState: false },
      )
      if (!isRecord(status) || !Array.isArray(status.commands)) return null
      const entry = status.commands.find(
        (candidate) => isRecord(candidate) && candidate.id === commandId,
      )
      if (!isRecord(entry) || entry.state !== 'completed_late') return null
      // result 允许为 null/undefined，只能用字段是否存在判断结果是否仍被保留。
      if (!Object.prototype.hasOwnProperty.call(entry, 'result')) return null
      return { result: entry.result }
    } catch {
      return null
    }
  }

  async function dispatchCommand(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (command === 'run') return await dispatchPlaywrightRun(args)
    const tracksTab = commandTracksRunLock(command)
    // workspace 隐式目标由扩展 resolveCommandTab 决定，relay 只能用全局 targetTabId 猜：
    // 猜错会误挡或漏挡；交给扩展在 pin 到真实 tab 后按 PAGE_SCRIPT_ACTIVE 拦截。
    const workspaceImplicitTarget =
      typeof args.workspace === 'string' &&
      args.workspace.trim() !== '' &&
      args.tabId === undefined &&
      args.handle === undefined
    const release = tabRunLock.beginCommand(
      tracksTab && !workspaceImplicitTarget ? resolveCommandTabId(args) : null,
    )
    const startedAt = Date.now()
    let plan: CommandExecutionPlan | null = null
    try {
      try {
        plan = resolveCommandExecutionPlan(command, args, requestTimeoutMs)
        return await dispatchExtensionCommand(command, args, { plan })
      } catch (error) {
        const disconnect = error as ErrorWithCode
        const disconnectDetails = isRecord(disconnect?.details) ? disconnect.details : null
        const lastDisconnect =
          disconnectDetails && isRecord(disconnectDetails.lastDisconnect)
            ? disconnectDetails.lastDisconnect
            : null
        if (disconnect?.code !== 'COMMAND_EXECUTION_UNKNOWN') throw error
        if (plan === null) throw error

        const totalBudgetMs = plan.budgetMs
        const commandId =
          typeof disconnectDetails?.commandId === 'string' ? disconnectDetails.commandId : null
        // 断连不代表命令没执行：先用原 id 查一次迟到结果。恢复查询只读，
        // 即使连接是被新扩展实例替换的也可以发，但原命令本身不会被重发。
        const recovered = commandId
          ? await recoverLateCommandResult(commandId, totalBudgetMs - (Date.now() - startedAt))
          : null
        if (recovered) {
          snapshot.lastSuccessAt = new Date().toISOString()
          schedulePersist()
          return recovered.result
        }

        if (lastDisconnect?.reason === 'replaced' || !canRetryAfterDisconnect(command, args)) {
          throw error
        }
        const remainingMs = totalBudgetMs - (Date.now() - startedAt)
        if (remainingMs <= 0) throw error
        try {
          await connection.waitForConnection(Math.min(remainingMs, CONNECTION_WAIT_TIMEOUT_MS))
        } catch {
          throw error
        }
        // 仅白名单只读命令在重连后重试一次；点击、填写和导航仍保持结果未知。
        return await dispatchExtensionCommand(command, args, {
          trackCommand: false,
          budgetMs: remainingMs,
          plan,
        })
      }
    } finally {
      release()
    }
  }

  async function exportSnapshot(): Promise<unknown> {
    const state = {
      token: runtime.token,
      relayPort,
      ipcPort,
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
      relayPort,
      ipcPort,
      startedAt: runtime.startedAt,
      snapshot,
      extensionConnected: runtime.extensionSocket?.readyState === WebSocket.OPEN,
    }),
  }
}
