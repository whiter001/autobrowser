import {
  cleanupStaleTempFiles,
  createToken,
  DEFAULT_IPC_PORT,
  DEFAULT_RELAY_PORT,
  getHomeDir,
  getStatePath,
  getTokenPath,
  readJsonFile,
  writeJsonFile,
} from './protocol.js'
import { createPersistScheduler } from './persist-scheduler.js'
import { isRecord } from '../core/record.js'
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../core/timeouts.js'
import type { RuntimeOptions, RuntimeState, Snapshot, TabInfo } from './runtime-types.js'

/**
 * 运行时状态初始化、持久化与命令脱敏。
 *
 * snapshot / runtime 是跨模块共享的可变状态，由 createRuntime 唯一持有并注入各模块；
 * 这里只负责它们的读写规则（恢复稳定字段、脱敏后落盘），不再另存副本。
 */

export function createDefaultSnapshot(): Snapshot {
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

/** 命令参数脱敏：lastCommand 会持久化到 state.json，只保留排障所需的结构信息。 */
export function redactCommandArgs(command: string, args: unknown): unknown {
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

export function normalizeLastCommand(value: unknown): Snapshot['lastCommand'] {
  if (!isRecord(value) || typeof value.command !== 'string' || !value.command) {
    return null
  }

  return {
    command: value.command,
    args: redactCommandArgs(value.command, value.args),
    at: typeof value.at === 'string' ? value.at : new Date().toISOString(),
  }
}

export function normalizePageEpochs(value: unknown): Record<number, number> {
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

export interface LoadedRuntimeState {
  runtime: RuntimeState
  snapshot: Snapshot
}

/**
 * 从 state.json / token 恢复运行时状态。
 * 只恢复稳定字段（lastCommand / lastError / lastSuccessAt / pageEpochs），不恢复过期的标签页列表。
 */
export async function loadRuntimeState(options: RuntimeOptions): Promise<LoadedRuntimeState> {
  const homeDir = options.homeDir || getHomeDir()
  const relayPort = options.relayPort || DEFAULT_RELAY_PORT
  const ipcPort = options.ipcPort || DEFAULT_IPC_PORT
  const requestTimeoutMs = options.requestTimeoutMs || DEFAULT_REQUEST_TIMEOUT_MS

  const persistedState = await readJsonFile<{
    token?: string
    snapshot?: Snapshot
  } | null>(getStatePath(homeDir), null)

  const tokenFile = await readJsonFile<{ token: string } | null>(getTokenPath(homeDir), null)

  const persistedToken = options.token || persistedState?.token || tokenFile?.token

  // 清理上一次崩溃（如 SIGKILL）可能残留的 .tmp 文件，避免状态目录堆积垃圾
  await cleanupStaleTempFiles(homeDir)

  const snapshot = createDefaultSnapshot()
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

  if (persistedState?.snapshot && typeof persistedState.snapshot === 'object') {
    snapshot.lastCommand = normalizeLastCommand(persistedState.snapshot.lastCommand)
    snapshot.lastError = persistedState.snapshot.lastError ?? null
    snapshot.lastSuccessAt =
      typeof persistedState.snapshot.lastSuccessAt === 'string'
        ? persistedState.snapshot.lastSuccessAt
        : null
    snapshot.pageEpochs = normalizePageEpochs(persistedState.snapshot.pageEpochs)
  }

  return { runtime, snapshot }
}

export interface RuntimePersistence {
  /** 立即写入当前状态（启动时初始化磁盘状态） */
  persistNow: () => Promise<void>
  /** 等待包含当前请求的落盘完成 */
  persist: () => Promise<void>
  /** 调度一次后台合并落盘 */
  schedulePersist: () => void
  setError: (message: string) => void
  setLastCommand: (command: string, args: unknown) => void
  applyTabs: (tabs?: TabInfo[]) => void
  setTabs: (tabs?: TabInfo[]) => void
  recordSuccess: () => void
}

/**
 * 状态持久化：token 只在首次写盘或值变化时落盘，避免心跳等高频 persist 反复 chmod；
 * 其余字段通过 persistScheduler 合并写入。
 */
export function createRuntimePersistence(state: {
  runtime: RuntimeState
  snapshot: Snapshot
}): RuntimePersistence {
  const { runtime, snapshot } = state

  let lastPersistedToken: string | null = null

  async function persistNow(): Promise<void> {
    await writeJsonFile(getStatePath(runtime.homeDir), {
      token: runtime.token,
      relayPort: runtime.relayPort,
      ipcPort: runtime.ipcPort,
      startedAt: runtime.startedAt,
      snapshot,
    })
    if (lastPersistedToken !== runtime.token) {
      await writeJsonFile(getTokenPath(runtime.homeDir), { token: runtime.token })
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

  function recordSuccess(): void {
    snapshot.lastSuccessAt = new Date().toISOString()
    schedulePersist()
  }

  return {
    persistNow,
    persist,
    schedulePersist,
    setError,
    setLastCommand,
    applyTabs,
    setTabs,
    recordSuccess,
  }
}
