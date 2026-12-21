/**
 * MV3 状态持久化协议单一真源。
 *
 * MV3 Service Worker 会被浏览器随时回收，扩展内存态全部消失，只有 chrome.storage.local 能跨重启存活。
 * 各模块以前各自硬编码键名、各自决定恢复时机与失败处理，容易出现「半恢复状态」且诊断分散。
 * 这里统一登记：
 * - 所有持久化键的键名、版本、写入/恢复时机、失败处理、体量上限与截断策略、冲突策略；
 * - 恢复顺序：先恢复影响后续命令正确性的状态（命令历史与工作区归属），再恢复连接配置，最后是采集缓冲；
 * - 每个内存运行期状态在 SW 重启后的处置结论（必须重建 / 可丢弃 / 保持现状）与理由；
 * - 所有持久化点共用的错误记录（最后一次失败的错误码/消息/时间），可被 diagnose / command list 读取。
 *
 * 本模块保持纯函数、不依赖 chrome API 与运行时类型，避免被 options/connect 页面引入时拖入后台依赖。
 */

/** 恢复阶段：数字越小越先恢复。 */
export type PersistenceRestorePhase = 1 | 2 | 3

/**
 * SW 重启后的处置结论。
 * - rebuild：必须重建（持久化配置/归属，重启后恢复）；
 * - discard：可丢弃（仅内存的采集/会话缓冲，重启后显式清空并诊断标注）；
 * - keep：保持现状（按需读取、懒重建，或交由后续波次处理）。
 */
export type RestartDisposition = 'rebuild' | 'discard' | 'keep'

export type PersistenceKeyId =
  | 'commandHistory'
  | 'workspaces'
  | 'token'
  | 'relayPort'
  | 'connectionDiagnostics'
  | 'initScripts'
  | 'savedStates'
  | 'harCheckpoint'

export interface PersistenceKeySpec {
  id: PersistenceKeyId
  /** storage.local 键名：对外部依赖稳定，只收敛不修改。 */
  key: string
  /**
   * 载荷版本号：旧版本或未知版本按恢复失败/空处理，不做猜测性迁移。
   * 目前只有 initScripts 在载荷中写入 version（并从本清单读取）；其余键沿用原载荷结构
   * （键名自带 .v1 或历史上就没有版本字段），不为了版本号改变已有持久化格式。
   */
  version: number
  /** 恢复顺序阶段；同一阶段内按 RESTORE_ORDER 顺序。 */
  restorePhase: PersistenceRestorePhase
  /** 写入时机：为什么必须在这个时机写。 */
  writeTiming: string
  /** 恢复时机：重启后由哪个入口首次读取。 */
  restoreTiming: string
  /** 恢复失败的处理方式：不静默吞掉，落到共享诊断。 */
  restoreFailure: string
  /** 体量上限（沿用现有实现，不为了「重建一切」扩大持久化体量）。 */
  maxSize: string
  /** 截断策略（沿用现有实现）。 */
  truncation: string
  /** 冲突策略：多写者/并发写/旧记录并存时如何收敛。 */
  conflictPolicy: string
  /** SW 重启后处置结论。 */
  restartDisposition: RestartDisposition
  /** 为什么必须持久化 / 为什么可以保持现状。 */
  rationale: string
}

/**
 * 持久化键清单。
 *
 * 键名与版本只在这里出现；各模块从本清单读取自己的键名与版本，不再各自硬编码。
 */
export const PERSISTENCE_KEYS = {
  commandHistory: {
    id: 'commandHistory',
    key: 'autobrowser.command-history.v1',
    version: 1,
    restorePhase: 1,
    writeTiming: '命令入队、结算、失败留痕与迟到结果写入时，微任务合并后串行 drain 落盘',
    restoreTiming:
      '后台启动后首次 enqueue / command list / command status / cancel / diagnose 调用 queue.ready()',
    restoreFailure:
      '不阻塞队列：记入共享诊断 lastRestoreError（并在 command list diagnostics 保留队列级 lastRestoreError），按空历史继续接受新命令',
    maxSize: '命令历史 500 条 + 未入队失败 200 条 + 淘汰 id 1000 条 + 迟到结果 25 份',
    truncation: 'FIFO 淘汰最老条目并记入淘汰清单；迟到结果超限只裁掉 result 并标 resultEvicted',
    conflictPolicy: '扩展后台是唯一写者；同一队列内串行 drain，后写快照覆盖先写（last-write-wins）',
    restartDisposition: 'rebuild',
    rationale:
      '命令历史是 relay / agent 按 commandId 查询状态与 diagnose 的唯一依据；重启前 queued/running 的条目必须恢复并标记 interrupted，不能让 command status 返回空或永远 running',
  },
  workspaces: {
    id: 'workspaces',
    key: 'autobrowser.workspaces.v1',
    version: 1,
    restorePhase: 1,
    writeTiming: '归属/租约/目标/分组展示层每次变更后，经 persistChain 串行整份写入',
    restoreTiming: '重启后首次 workspace 相关命令或 decorateTabs 调用 ensureLoaded()',
    restoreFailure:
      '读取失败时拒绝写盘并抛 WORKSPACE_STORAGE_UNAVAILABLE（保留磁盘旧归属），同时记入共享诊断 lastRestoreError；下次调用重试读取',
    maxSize: '无硬上限：workspaces + attachments + groups 展示层状态整份写入（受打开标签数量约束）',
    truncation: '无截断：归属信息必须完整，截断会导致跨 workspace 抢占或误释放',
    conflictPolicy:
      '扩展后台是唯一写者；persistChain 串行写，后写覆盖先写（last-write-wins）；读取成功前禁止覆盖磁盘',
    restartDisposition: 'rebuild',
    rationale:
      'workspace 归属与租约决定后续命令的目标 tab 与 TAB_BUSY 判定；必须在命令解析前恢复，否则多 AI 会互相抢占页面',
  },
  token: {
    id: 'token',
    key: 'autobrowserToken',
    version: 1,
    restorePhase: 2,
    writeTiming: 'options / connect 页面保存 token 或扩展侧 saveToken 时写入',
    restoreTiming: '连接初始化 initialize() 时 getToken() 读取',
    restoreFailure:
      '不阻塞启动：连接进入 error 状态并记入共享诊断 lastRestoreError，沿用现有 STARTUP_ERROR 处理',
    maxSize: '单个 token 字符串',
    truncation: '写入时 trim；不截断',
    conflictPolicy: '后写覆盖先写（last-write-wins），并监听 storage.onChanged 同步到内存并重连',
    restartDisposition: 'keep',
    rationale: '连接凭据由用户配置，重启后按需读取；它是配置而不是运行期快照，保持现状即可',
  },
  relayPort: {
    id: 'relayPort',
    key: 'autobrowserRelayPort',
    version: 1,
    restorePhase: 2,
    writeTiming: 'options / connect 页面保存 relayPort 时写入',
    restoreTiming: '连接初始化 initialize() 时 getRelayPort() 读取',
    restoreFailure:
      '不阻塞启动：回落到 DEFAULT_RELAY_PORT 并记入共享诊断 lastRestoreError（沿用现有 STARTUP_ERROR 处理）',
    maxSize: '单个端口数字',
    truncation: '非法值经 normalizeRelayPort 归一化为默认端口',
    conflictPolicy: '后写覆盖先写（last-write-wins），并监听 storage.onChanged 同步到内存并重连',
    restartDisposition: 'keep',
    rationale: 'relay 端口由用户配置，重启后按需读取；保持现状即可',
  },
  connectionDiagnostics: {
    id: 'connectionDiagnostics',
    key: 'autobrowserConnectionDiagnostics',
    version: 1,
    restorePhase: 2,
    writeTiming: '连接状态、错误、断连、心跳与 keepalive alarm 变化时 fire-and-forget 写入',
    restoreTiming: '不主动恢复进内存；由 extension info / options / connect 页面按需读取',
    restoreFailure: '写入失败不阻塞连接主流程：记入共享诊断并保留 console.error 日志',
    maxSize: '单份诊断对象（状态/错误/断连/心跳/keepalive/connectionId），无数组',
    truncation: '无截断',
    conflictPolicy: 'fire-and-forget 后写覆盖先写（last-write-wins）',
    restartDisposition: 'keep',
    rationale:
      '诊断快照是给 CLI/设置页读取的观测数据，不需要在启动时恢复进内存；重启后新状态自然覆盖',
  },
  initScripts: {
    id: 'initScripts',
    key: 'autobrowser.initScripts',
    version: 1,
    restorePhase: 2,
    writeTiming: 'script add / remove / remove-all / 浏览器启动清理 tab 作用域脚本后 await 写入',
    restoreTiming:
      '重启后首次 script list/add/remove 或 debugger attach 的 replayForTab 调用 ensureHydrated()',
    restoreFailure:
      '不阻塞命令：记入共享诊断 lastRestoreError 并保留 console.warn，按空脚本清单继续',
    maxSize: '无硬上限：脚本配置整份写入（含源码）',
    truncation: '无截断；恢复时严格校验 scope/targetTabId，损坏或非法记录整条丢弃（fail closed）',
    conflictPolicy: '整份覆盖（last-write-wins），单扩展后台写',
    restartDisposition: 'rebuild',
    rationale:
      '脚本配置必须跨重启保留；CDP identifier 属于旧调试会话一律丢弃，重新 attach 时由 replayForTab 重新注册，优先走重放恢复而不是存会话快照',
  },
  savedStates: {
    id: 'savedStates',
    key: 'autobrowserSavedStates',
    version: 1,
    restorePhase: 2,
    writeTiming: 'session state save 时整份写入（旧记录读改写）',
    restoreTiming: 'session state load / save 时按需读取',
    restoreFailure: '保留现有抛错语义（用户可见命令失败），同时记入共享诊断 lastRestoreError',
    maxSize: '无硬上限：按名称保存的 cookies + localStorage 快照整份写入',
    truncation: '无截断',
    conflictPolicy: '整份读改写，后写覆盖先写（last-write-wins）；仅扩展后台写',
    restartDisposition: 'keep',
    rationale: '保存的登录态是用户数据，按需从磁盘读取即可，无需启动时恢复进内存；保持现状',
  },
  harCheckpoint: {
    id: 'harCheckpoint',
    key: 'autobrowser.harCheckpoint',
    version: 1,
    restorePhase: 3,
    writeTiming: 'HAR start / stop 时写入，录制中每 500ms 调度一次 checkpoint',
    restoreTiming: 'network har status / recover 时按需读取（不自动恢复进内存）',
    restoreFailure:
      '读取失败向上抛出并记入共享诊断 lastRestoreError；写入失败保留 lastCheckpointError 并记入共享诊断 lastPersistError',
    maxSize: '整份 JSON 上限 4MiB；单条 postData/responseBody 上限 16KiB',
    truncation:
      '从最新往最旧填充：总量超限丢弃最老请求、body 超限截断并标 *Truncated，recovery 记录裁剪说明',
    conflictPolicy:
      'checkpointWrites 串行写，旧 stop 的慢写不会覆盖新 capture（last-write-wins 按写入顺序）',
    restartDisposition: 'keep',
    rationale:
      'checkpoint 是 HAR 跨重启的恢复副本；保持现状：磁盘副本保留，内存 HAR 标记清空后由 har status 的 stale 标记与 recover 路径按需重建导出',
  },
} as const satisfies Record<PersistenceKeyId, PersistenceKeySpec>

export interface PersistenceRestorePhaseSpec {
  phase: PersistenceRestorePhase
  name: string
  description: string
  keys: readonly PersistenceKeyId[]
}

/**
 * 恢复顺序约定：先恢复影响后续命令正确性的状态，再恢复连接/可重放配置，最后才是采集缓冲。
 * 各模块的恢复仍是按需懒触发，但诊断与测试按这个顺序解释「哪些状态先就绪」。
 */
export const RESTORE_PHASES = [
  {
    phase: 1,
    name: '正确性优先',
    description: '命令历史与工作区归属决定后续命令的状态查询与目标解析，必须在命令执行前可恢复',
    keys: ['commandHistory', 'workspaces'],
  },
  {
    phase: 2,
    name: '连接与可重放配置',
    description: '连接凭据/端口、连接诊断快照、可重放注入脚本与按需读取的保存登录态',
    keys: ['token', 'relayPort', 'connectionDiagnostics', 'initScripts', 'savedStates'],
  },
  {
    phase: 3,
    name: '采集缓冲与恢复副本',
    description: 'HAR checkpoint 属于采集恢复副本，不参与命令正确性，最后读取',
    keys: ['harCheckpoint'],
  },
] as const satisfies readonly PersistenceRestorePhaseSpec[]

/** 所有持久化键的恢复顺序（按阶段展开）。 */
export const RESTORE_ORDER: readonly PersistenceKeyId[] = RESTORE_PHASES.flatMap((phase) => [
  ...phase.keys,
])

/** 按恢复顺序返回键清单。 */
export function orderedPersistenceKeys(): PersistenceKeySpec[] {
  return RESTORE_ORDER.map((id) => PERSISTENCE_KEYS[id])
}

export type RuntimeStateDisposition = 'rebuild' | 'discard' | 'keep'

export interface RuntimeStateSpec {
  id: string
  disposition: RuntimeStateDisposition
  /** 为什么必须重建 / 为什么可以丢弃 / 为什么保持现状 */
  reason: string
  /** 重启后如何避免半恢复状态 */
  afterRestart: string
}

/**
 * 内存运行期状态在 SW 重启后的处置结论（最小重建集合）。
 *
 * 原则：能靠重新 attach / 重新订阅 / 懒初始化重建的就不存快照；纯采集缓冲直接丢弃并显式清空，
 * 不为「重建一切」扩大持久化体量。
 */
export const RUNTIME_STATE_SPECS = [
  {
    id: 'dialogs',
    disposition: 'rebuild',
    reason:
      '对话框状态来自页面实时 CDP 事件；重新 attach 启用 Page 域后由 Page.javascriptDialogOpening 重建。持久化旧对话框会在页面已关闭对话框时错误阻塞后续命令',
    afterRestart: '重新 attach 时启用 Page 域并接收事件重建；重启后内存为空，不留下过期阻塞',
  },
  {
    id: 'consolePageErrors',
    disposition: 'discard',
    reason:
      'console 消息（500 条）与 page errors（100 条）是有界采集缓冲，只服务诊断查询；持久化会放大存储体量且跨重启已无现场意义',
    afterRestart:
      '显式清空 consoleMessages/pageErrors，并在 persistence.discardedOnRestart 标注因 SW 重启丢失',
  },
  {
    id: 'emulation',
    disposition: 'discard',
    reason:
      'CDP 仿真覆盖随 debugger 会话失效；重启后浏览器已恢复默认，保留旧记录会与真实状态不一致（半恢复），因此清空并由调用方重新下发 emulation 命令',
    afterRestart: '显式清空 emulation/mediaEmulation；不持久化，meta 不再回显过期覆盖',
  },
  {
    id: 'networkRoutes',
    disposition: 'discard',
    reason:
      '路由规则依赖当前 debugger 会话的 Fetch 拦截；重启后旧会话已断开，持久化会让 route list 看似生效实际未拦截',
    afterRestart:
      '显式清空 routes；重新 attach 时 refreshInterceptors 按空规则关闭 Fetch，需调用方重新 route',
  },
  {
    id: 'networkRequests',
    disposition: 'discard',
    reason:
      '请求列表是有界采集缓冲（全局硬上限 10000 条），只服务诊断与 HAR 导出；HAR 恢复由 harCheckpoint 单独负责，缓冲本身不持久化',
    afterRestart: '显式清空 requests/requestMap/requestIndex；诊断标注因 SW 重启丢失',
  },
  {
    id: 'harRecordingFlags',
    disposition: 'discard',
    reason:
      'harRecording/harStartedAt/harMaxRequests/harMaxBodyBytes 只描述当前 SW 内的 capture 会话；重启后内存 capture 已不存在，磁盘 checkpoint 保留即可',
    afterRestart:
      '显式重置为默认 false/null/默认上限；har status 继续用 stale 标记说明「checkpoint 看起来在录、实际没有 capture」并给出 recover/start 路径',
  },
  {
    id: 'initScripts',
    disposition: 'rebuild',
    reason:
      '注入脚本配置必须持久化；CDP identifier 属于旧会话不能存快照，重启后先恢复配置再在重新 attach 时 replayForTab 重新注册',
    afterRestart: '从 storage.local 恢复配置；attach 时 replay 重建注册',
  },
  {
    id: 'workspaces',
    disposition: 'rebuild',
    reason:
      'workspace 归属与租约影响后续命令的目标正确性和 TAB_BUSY 判定，必须在命令解析前恢复；恢复失败拒绝写盘并报 WORKSPACE_STORAGE_UNAVAILABLE',
    afterRestart: '首次 workspace 命令 ensureLoaded 恢复；恢复失败保留共享诊断',
  },
  {
    id: 'targetingFrames',
    disposition: 'keep',
    reason:
      'tab handle 由 tabId 单向派生，selectedFrames/pageEpochs/elementRefFrames/frame world 缓存均按需懒初始化并在 attach/导航时重建；重启后为空即天然失效（旧 ref 仍按 epoch 规则判定），无需额外持久化或清理',
    afterRestart: '保持现状：内存懒重建，不持久化',
  },
  {
    id: 'activeVideo',
    disposition: 'keep',
    reason:
      'activeVideos/resultWaiters 是当前 SW 的录制控制态，不持久化；offscreen document 才是会话真源，SW 重启后由 background 启动握手（autobrowser.video.list）与 offscreen 重新对账：存活且 tab 仍存在的录制重建 activeVideos，其余孤儿会话由 autobrowser.video.discard 终止并记录诊断',
    afterRestart: '保持现状：内存重建；启动握手恢复存活录制并清理孤儿会话，不留下无主录制',
  },
] as const satisfies readonly RuntimeStateSpec[]

/** 可丢弃（仅内存）的运行期状态 id：重启后显式清空，并在诊断里标注因 SW 重启丢失。 */
export function discardedRuntimeStateIds(): string[] {
  return RUNTIME_STATE_SPECS.filter((spec) => spec.disposition === 'discard').map((spec) => spec.id)
}

export type PersistenceOperation = 'write' | 'restore'

export interface PersistenceFailureRecord {
  /** 发生失败的 storage 键名（或调用方传入的键名）。 */
  key: string
  operation: PersistenceOperation
  /** 稳定错误码：存储异常自带 code 时沿用，否则按操作给出 PERSISTENCE_WRITE_FAILED / PERSISTENCE_RESTORE_FAILED。 */
  code: string
  message: string
  at: string
}

export interface PersistenceKeyDiagnostics {
  lastPersistError: string | null
  lastPersistErrorCode: string | null
  lastPersistErrorAt: string | null
  lastRestoreError: string | null
  lastRestoreErrorCode: string | null
  lastRestoreErrorAt: string | null
}

export interface PersistenceDiagnosticsSnapshot {
  /** 所有持久化点共用的最后一次写失败（非阻塞、可被 diagnose / command list 读取）。 */
  lastPersistError: string | null
  lastPersistErrorCode: string | null
  lastPersistErrorAt: string | null
  lastPersistKey: string | null
  lastPersistFailure: PersistenceFailureRecord | null
  /** 所有持久化点共用的最后一次恢复失败。 */
  lastRestoreError: string | null
  lastRestoreErrorCode: string | null
  lastRestoreErrorAt: string | null
  lastRestoreKey: string | null
  lastRestoreFailure: PersistenceFailureRecord | null
  lastPersistedAt: string | null
  writeFailureCount: number
  restoreFailureCount: number
  /** 按 storage 键名分组的最近错误，保持各模块既有诊断字段可对齐。 */
  keys: Record<string, PersistenceKeyDiagnostics>
  /** 本次后台上下文（SW 启动）的标识，用于关联命令历史与诊断缓冲。 */
  bootId: string
  bootedAt: string
  /** 每次 SW 启动都被显式清空、因此「因 SW 重启丢失」的可丢弃运行期状态。 */
  discardedOnRestart: string[]
}

export interface PersistenceTracker {
  recordWriteSuccess: (key: string) => void
  recordWriteFailure: (key: string, error: unknown) => PersistenceFailureRecord
  recordRestoreSuccess: (key: string) => void
  recordRestoreFailure: (key: string, error: unknown) => PersistenceFailureRecord
  snapshot: () => PersistenceDiagnosticsSnapshot
}

const PERSISTENCE_WRITE_FAILED = 'PERSISTENCE_WRITE_FAILED'
const PERSISTENCE_RESTORE_FAILED = 'PERSISTENCE_RESTORE_FAILED'

function failureCode(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
  }
  return fallback
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function emptyKeyDiagnostics(): PersistenceKeyDiagnostics {
  return {
    lastPersistError: null,
    lastPersistErrorCode: null,
    lastPersistErrorAt: null,
    lastRestoreError: null,
    lastRestoreErrorCode: null,
    lastRestoreErrorAt: null,
  }
}

/**
 * 所有持久化点共用的错误记录器。
 *
 * 写入/恢复失败不抛错、不阻塞命令主流程，只记录最近一次失败（错误码/消息/时间/键名）供诊断读取；
 * 同一个键下一次成功后清除该键的错误，避免历史失败永久掩盖已恢复状态。
 */
export function createPersistenceTracker(): PersistenceTracker {
  const keyStates = new Map<string, PersistenceKeyDiagnostics>()
  let lastPersistFailure: PersistenceFailureRecord | null = null
  let lastRestoreFailure: PersistenceFailureRecord | null = null
  let lastPersistedAt: string | null = null
  let writeFailureCount = 0
  let restoreFailureCount = 0
  const bootId = `boot_${crypto.randomUUID()}`
  const bootedAt = new Date().toISOString()
  const discardedOnRestart = discardedRuntimeStateIds()

  function keyState(key: string): PersistenceKeyDiagnostics {
    let state = keyStates.get(key)
    if (!state) {
      state = emptyKeyDiagnostics()
      keyStates.set(key, state)
    }
    return state
  }

  function recordWriteSuccess(key: string): void {
    const state = keyState(key)
    state.lastPersistError = null
    state.lastPersistErrorCode = null
    state.lastPersistErrorAt = null
    // 只清除同一个键的全局最后失败：别的键仍未恢复的失败必须继续可见
    if (lastPersistFailure?.key === key) lastPersistFailure = null
    lastPersistedAt = new Date().toISOString()
  }

  function recordWriteFailure(key: string, error: unknown): PersistenceFailureRecord {
    const at = new Date().toISOString()
    const record: PersistenceFailureRecord = {
      key,
      operation: 'write',
      code: failureCode(error, PERSISTENCE_WRITE_FAILED),
      message: failureMessage(error),
      at,
    }
    const state = keyState(key)
    state.lastPersistError = record.message
    state.lastPersistErrorCode = record.code
    state.lastPersistErrorAt = at
    lastPersistFailure = record
    writeFailureCount += 1
    return record
  }

  function recordRestoreSuccess(key: string): void {
    const state = keyState(key)
    state.lastRestoreError = null
    state.lastRestoreErrorCode = null
    state.lastRestoreErrorAt = null
    if (lastRestoreFailure?.key === key) lastRestoreFailure = null
  }

  function recordRestoreFailure(key: string, error: unknown): PersistenceFailureRecord {
    const at = new Date().toISOString()
    const record: PersistenceFailureRecord = {
      key,
      operation: 'restore',
      code: failureCode(error, PERSISTENCE_RESTORE_FAILED),
      message: failureMessage(error),
      at,
    }
    const state = keyState(key)
    state.lastRestoreError = record.message
    state.lastRestoreErrorCode = record.code
    state.lastRestoreErrorAt = at
    lastRestoreFailure = record
    restoreFailureCount += 1
    return record
  }

  function snapshot(): PersistenceDiagnosticsSnapshot {
    const keys: Record<string, PersistenceKeyDiagnostics> = {}
    for (const [key, value] of keyStates) keys[key] = { ...value }
    return {
      lastPersistError: lastPersistFailure?.message ?? null,
      lastPersistErrorCode: lastPersistFailure?.code ?? null,
      lastPersistErrorAt: lastPersistFailure?.at ?? null,
      lastPersistKey: lastPersistFailure?.key ?? null,
      lastPersistFailure: lastPersistFailure ? { ...lastPersistFailure } : null,
      lastRestoreError: lastRestoreFailure?.message ?? null,
      lastRestoreErrorCode: lastRestoreFailure?.code ?? null,
      lastRestoreErrorAt: lastRestoreFailure?.at ?? null,
      lastRestoreKey: lastRestoreFailure?.key ?? null,
      lastRestoreFailure: lastRestoreFailure ? { ...lastRestoreFailure } : null,
      lastPersistedAt,
      writeFailureCount,
      restoreFailureCount,
      keys,
      bootId,
      bootedAt,
      discardedOnRestart: [...discardedOnRestart],
    }
  }

  return {
    recordWriteSuccess,
    recordWriteFailure,
    recordRestoreSuccess,
    recordRestoreFailure,
    snapshot,
  }
}

interface PersistenceTrackerHost {
  persistence?: PersistenceTracker | undefined
}

/** 取 state 上挂载的共享记录器；测试手工构造的局部 state 没有该字段时按需补挂。 */
export function getPersistenceTracker(state: PersistenceTrackerHost): PersistenceTracker {
  if (state.persistence) return state.persistence
  const tracker = createPersistenceTracker()
  state.persistence = tracker
  return tracker
}
