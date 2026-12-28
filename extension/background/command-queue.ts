import {
  createCommandDeadlineError,
  type CommandDeadlineSource,
} from '../../src/core/command-deadline.js'
import { createCancellationError, createOperationContext } from './operation-context.js'
import type { CommandExecutionContext, OperationContext } from './operation-types.js'
import {
  PERSISTENCE_KEYS,
  createPersistenceTracker,
  type PersistenceDiagnosticsSnapshot,
  type PersistenceTracker,
} from './state-persistence.js'

export type { CommandExecutionContext } from './operation-types.js'

/** 历史元数据上限：多 AI 共用一个扩展时，500 条以内都必须能按 id 查状态 */
const HISTORY_LIMIT = 500
/** 迟到结果通常是大快照，只保留最新若干份，旧条目仍保留状态与时间戳 */
const LATE_RESULT_LIMIT = 25
/** 淘汰 id 只用于区分“明确淘汰”和“未知 id”，有界保留避免存储无限增长 */
const EVICTED_ID_LIMIT = 1000
/**
 * 未进入 FIFO 的失败历史上限。
 *
 * 入队前失败（对话框阻塞、workspace/目标解析）与控制面 skipQueue 失败不会进命令队列，
 * 但 agent 仍然拿着这些命令的 id 来 diagnose；它们必须另有地方可查。
 */
const FAILURE_HISTORY_LIMIT = 200

interface CommandQueueEntry {
  id: string
  key: string
  /** 命令名（不含参数），便于多 AI 场景判断历史条目来源；旧持久化记录可能缺失 */
  command?: string
  /** 发起命令的 workspace；无 workspace 或旧记录为 null/缺失 */
  workspace?: string | null
  state:
    | 'queued'
    | 'running'
    | 'cancelled'
    | 'completed'
    | 'failed'
    | 'completed_late'
    | 'failed_late'
    | 'interrupted'
  /** relay 侧生成请求的时间，用于拆解 relay→扩展的时间差；旧记录缺失 */
  requestedAt?: string
  /** 扩展收到命令的时间；与 requestedAt/enqueuedAt/startedAt 组合才能拆出接收前、入队前和同 tab 等待；旧记录缺失 */
  receivedAt?: string
  enqueuedAt: string
  startedAt: string | null
  deadlineAt: string | null
  /** deadline 来源：relay 下发或本地默认兜底；便于观测何时走了回落路径 */
  deadlineSource?: CommandDeadlineSource
  finishedAt: string | null
  error: string | null
  /** 终态错误码：取消项固定为 COMMAND_CANCELLED，deadline/失败项带对应错误码；旧记录可能缺失 */
  errorCode?: string | null
  /** 仅迟到完成时保留结果，避免正常历史额外持有大快照 */
  result?: unknown
  /** 迟到结果因超出保留上限被裁掉；条目本身仍可查询 */
  resultEvicted?: boolean
  /** 导航 partial（completed 且 committed:false）只保留极小标记供 diagnose 识别，不存完整 result */
  navigationUncommitted?: true
  /** Page.navigate 立即失败时的 errorText（截断短文本，供 diagnose 提示代理/网络因素） */
  navigationError?: string
  /** 收到该命令时的连接关联 id；旧记录或直连测试可能缺失 */
  connectionId?: string
}

/**
 * 没有进入 FIFO 的失败记录。
 *
 * 只保存安全元数据：命令 id、命令名、workspace、目标 key 与时间，不含任何参数。
 */
interface CommandFailureRecord {
  id: string
  /** 失败时的目标 key（tab:<tabId> 或 default） */
  key: string
  command: string
  workspace?: string | null
  requestedAt?: string
  receivedAt?: string
  error: string | null
  errorCode?: string | null
  /** 收到该命令时的连接关联 id */
  connectionId?: string | null
}

interface CommandQueueDiagnostics {
  historyLimit: number
  lateResultLimit: number
  /** 本次扩展启动时从存储恢复的条目数（已按当前上限裁剪） */
  restoredCount: number
  /** 累计被上限淘汰的条目数，包含恢复时裁剪的部分 */
  evictedCount: number
  /** 所有持久化点共用的最后一次写失败（与共享记录对齐） */
  lastPersistError: string | null
  lastPersistedAt: string | null
  /** 本次启动读取历史失败时的错误信息；非空说明历史为空可能源于恢复失败，而不是没有历史 */
  lastRestoreError: string | null
  /** 共享持久化诊断快照（追加字段）：所有持久化点的错误码/消息/时间与启动标识 */
  persistence: PersistenceDiagnosticsSnapshot
}

export interface CommandQueue {
  enqueue: <TResult>(
    key: string,
    task: (context: CommandExecutionContext) => Promise<TResult>,
    options?: {
      id?: string
      deadlineAt?: string | null
      deadlineSource?: CommandDeadlineSource
      command?: string
      workspace?: string | null
      requestedAt?: string | null
      receivedAt?: string | null
      /** 父命令被取消时联动取消本排队/运行项（batch 子步骤传播取消） */
      parentSignal?: AbortSignal | undefined
      /** 收到命令时的连接关联 id */
      connectionId?: string | null
    },
  ) => Promise<TResult>
  cancel: (id: string) => boolean
  /**
   * relay 因命令级 deadline 到期而取消（cancel 消息 reason='relay timeout'）时使用：
   * 与 deadline 计时器到期走同一条 settle 路径，以 COMMAND_DEADLINE_EXCEEDED 结束队列项。
   */
  expireDeadline: (id: string) => boolean
  reset: (key: string) => number
  list: () => CommandQueueEntry[]
  /** 记录没有进入 FIFO 的失败（入队前失败、控制面 skipQueue 失败） */
  recordFailure: (failure: CommandFailureRecord) => void
  /** 读取没有进入 FIFO 的失败记录；与 list() 分开，避免改变命令历史的语义 */
  failures: () => CommandQueueEntry[]
  diagnostics: () => CommandQueueDiagnostics
  wasEvicted: (id: string) => boolean
  ready: () => Promise<void>
}

export interface CommandQueueStorage {
  get: (keys: string[]) => Promise<Record<string, unknown>>
  set: (items: Record<string, unknown>) => Promise<void>
}

interface CommandQueueOptions {
  storage?: CommandQueueStorage | undefined
  storageKey?: string
  /** 共享持久化错误记录器；缺省时用队列私有记录器（单测/无 state 场景） */
  persistence?: PersistenceTracker | undefined
}

interface PersistedCommandHistory {
  commands?: unknown
  /** 未进入 FIFO 的失败记录；旧版本存储没有这个字段，缺失时按空清单处理 */
  failures?: unknown
  /** 旧版本存储没有这两个字段；缺失时按空清单处理 */
  evictedIds?: unknown
  evictedCount?: unknown
}

interface QueueItem<TResult = unknown> extends CommandQueueEntry {
  task: (context: CommandExecutionContext) => Promise<TResult>
  resolve: (value: TResult) => void
  reject: (reason: Error) => void
  settled: boolean
  /** 结算时确定的终态错误码；迟到结果改写历史时沿用它，避免取消项丢失机器分类 */
  settledErrorCode?: string | undefined
  operation?: ReturnType<typeof createOperationContext>
}

/**
 * 同一 tab 的页面命令保持 FIFO。任务有显式 id，relay 超时后可取消排队项；
 * 运行项通过 AbortSignal 通知具体恢复动作，并与队列脱钩，避免后续控制命令无限堆积。
 */
export function createCommandQueue(options: CommandQueueOptions = {}): CommandQueue {
  const queues = new Map<string, QueueItem[]>()
  const itemsById = new Map<string, QueueItem>()
  /** 子步骤对父 AbortSignal 的清理闭包；不挂到 QueueItem 上，避免影响历史序列化/对象形态 */
  const parentSignalCleanups = new Map<string, () => void>()

  function cleanupParentSignal(id: string): void {
    const cleanup = parentSignalCleanups.get(id)
    if (!cleanup) return
    parentSignalCleanups.delete(id)
    cleanup()
  }
  const history: CommandQueueEntry[] = []
  /** 未进入 FIFO 的失败：与命令历史分开保存，不覆盖原时间线 */
  const failures: CommandQueueEntry[] = []
  const evictedIds: string[] = []
  // 键名从持久化协议清单读取，不再在队列里硬编码
  const storageKey = options.storageKey || PERSISTENCE_KEYS.commandHistory.key
  const persistence = options.persistence ?? createPersistenceTracker()
  const storage = options.storage
  let dirty = false
  let writing = false
  let kickScheduled = false
  let restoredCount = 0
  let evictedCount = 0
  let lastPersistedAt: string | null = null
  let lastRestoreError: string | null = null

  function recordEviction(id: string): void {
    evictedCount += 1
    const existing = evictedIds.indexOf(id)
    if (existing >= 0) evictedIds.splice(existing, 1)
    evictedIds.push(id)
    if (evictedIds.length > EVICTED_ID_LIMIT) {
      evictedIds.splice(0, evictedIds.length - EVICTED_ID_LIMIT)
    }
  }

  /** 恢复新记录与恢复旧存储共用同一套裁剪，保证上限只有一处定义 */
  function trimHistory(): void {
    while (history.length > HISTORY_LIMIT) {
      const oldest = history.shift()
      if (oldest) recordEviction(oldest.id)
    }
    const withResult = history.filter((entry) => entry.result !== undefined)
    for (let index = 0; index < withResult.length - LATE_RESULT_LIMIT; index += 1) {
      const entry = withResult[index]!
      delete entry.result
      entry.resultEvicted = true
    }
  }

  function diagnostics(): CommandQueueDiagnostics {
    const snapshot = persistence.snapshot()
    return {
      historyLimit: HISTORY_LIMIT,
      lateResultLimit: LATE_RESULT_LIMIT,
      restoredCount,
      evictedCount,
      // 与共享记录对齐：任何持久化点的最后一次写失败都在 command list 可见
      lastPersistError: snapshot.lastPersistError,
      lastPersistedAt,
      lastRestoreError,
      persistence: snapshot,
    }
  }

  /**
   * 记录没有进入 FIFO 的失败。
   *
   * 失败历史与命令历史分开：已入队的失败由命令历史负责，这里只补上
   * 入队前失败与控制面 skipQueue 失败，两边不会重复也不会互相覆盖。
   */
  function recordFailure(failure: CommandFailureRecord): void {
    const now = new Date().toISOString()
    const entry: CommandQueueEntry = {
      id: failure.id,
      key: failure.key,
      command: failure.command,
      workspace: failure.workspace ?? null,
      ...(failure.requestedAt !== undefined ? { requestedAt: failure.requestedAt } : {}),
      ...(failure.receivedAt !== undefined ? { receivedAt: failure.receivedAt } : {}),
      state: 'failed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: failure.error ?? null,
      ...(failure.errorCode !== undefined ? { errorCode: failure.errorCode } : {}),
      ...(failure.connectionId ? { connectionId: failure.connectionId } : {}),
    }

    const existing = failures.findIndex((candidate) => candidate.id === entry.id)
    if (existing >= 0) {
      failures[existing] = entry
    } else {
      failures.push(entry)
    }

    while (failures.length > FAILURE_HISTORY_LIMIT) {
      const oldest = failures.shift()
      if (oldest) recordEviction(oldest.id)
    }

    persist()
  }

  function wasEvicted(id: string): boolean {
    return evictedIds.includes(id)
  }

  /** 首次调度延到微任务，让同一轮同步变更合并成一次写入，同时不引入 timer 延迟 */
  function kickDrain(): void {
    if (!storage || writing || kickScheduled) return
    kickScheduled = true
    queueMicrotask(() => {
      kickScheduled = false
      if (writing) return
      void drain()
    })
  }

  function persist(): void {
    if (!storage) return
    dirty = true
    kickDrain()
  }

  async function drain(): Promise<void> {
    if (!storage || writing) return
    writing = true
    try {
      // 恢复完成前的 history/evictedIds 还是空的，此时生成的快照落盘会覆盖磁盘上的旧历史；
      // 所有写路径（enqueue/recordHistory/reset/recordFailure）都经由 persist→drain，故统一在此等恢复。
      // restoration 对读取失败已自行 catch 成诊断并 resolve，不会因此挂起队列。
      await restoration
      while (dirty) {
        dirty = false
        // 每次实际写入时重新生成完整快照，trailing 写入才能覆盖阻塞期间的所有变更
        const snapshot = {
          commands: list(),
          failures: failureEntries(),
          evictedIds: [...evictedIds],
          evictedCount,
        }
        try {
          await storage.set({ [storageKey]: snapshot })
          persistence.recordWriteSuccess(storageKey)
          lastPersistedAt = new Date().toISOString()
        } catch (error) {
          // 存储失败只进入共享诊断，已完成的命令和后续命令都不能因此失败
          persistence.recordWriteFailure(storageKey, error)
        }
      }
    } finally {
      writing = false
      // drain 退出与新的 persist 微任务竞争时，dirty 可能还没被消费，不能静默丢掉
      if (dirty) kickDrain()
    }
  }

  // storage.local 能跨 MV3 worker 重启保留状态；恢复时尚未结束的 Promise 已随旧 worker 消失，
  // 必须明确标为 interrupted，不能让 command status 返回空记录或永远 running。
  const restoration = storage
    ? Promise.resolve()
        // storage.get 既可能返回 rejected promise，也可能同步抛错，都要落到诊断而不是中断队列
        .then(async () => await storage.get([storageKey]))
        .then((stored) => {
          lastRestoreError = null
          persistence.recordRestoreSuccess(storageKey)
          const value = stored[storageKey] as PersistedCommandHistory | undefined
          if (!Array.isArray(value?.commands)) return
          if (Array.isArray(value.evictedIds)) {
            for (const id of value.evictedIds) {
              if (typeof id === 'string') evictedIds.push(id)
            }
            if (evictedIds.length > EVICTED_ID_LIMIT) {
              evictedIds.splice(0, evictedIds.length - EVICTED_ID_LIMIT)
            }
          }
          // 旧版本没有累计计数：先以可查到的淘汰 id 数量兜底
          const storedCount = value.evictedCount
          evictedCount =
            typeof storedCount === 'number' && Number.isFinite(storedCount) && storedCount >= 0
              ? Math.max(storedCount, evictedIds.length)
              : evictedIds.length
          for (const candidate of value.commands) {
            if (!candidate || typeof candidate !== 'object') continue
            const entry = candidate as CommandQueueEntry
            if (typeof entry.id !== 'string' || typeof entry.key !== 'string') continue
            const interrupted = entry.state === 'queued' || entry.state === 'running'
            history.push({
              ...entry,
              state: interrupted ? 'interrupted' : entry.state,
              ...(interrupted
                ? {
                    finishedAt: entry.finishedAt || new Date().toISOString(),
                    error: 'extension restarted before the command result was delivered',
                  }
                : {}),
            })
          }
          // 旧版本按 100 条裁剪过；这里统一按当前上限补齐，并将被裁的 id 计入淘汰清单
          trimHistory()
          restoredCount = history.length
          // 失败历史是后加的字段，旧记录没有它时按空清单处理
          if (Array.isArray(value.failures)) {
            for (const candidate of value.failures) {
              if (!candidate || typeof candidate !== 'object') continue
              const entry = candidate as CommandQueueEntry
              if (typeof entry.id !== 'string' || typeof entry.key !== 'string') continue
              failures.push(entry)
            }
            while (failures.length > FAILURE_HISTORY_LIMIT) {
              const oldest = failures.shift()
              if (oldest) recordEviction(oldest.id)
            }
          }
        })
        // 恢复失败只进诊断，不能让整个队列不可用：后续 enqueue 仍要能执行
        .catch((error: unknown) => {
          lastRestoreError = error instanceof Error ? error.message : String(error)
          persistence.recordRestoreFailure(storageKey, error)
        })
    : Promise.resolve()

  function recordHistory(
    item: QueueItem,
    state: CommandQueueEntry['state'],
    error: string | null = null,
    result?: unknown,
    errorCode?: string,
  ): void {
    // 普通 completed 不持久化完整 result；对未提交导航 partial 只记几字节的布尔/短错误码供 diagnose 归因
    const partialNavMeta =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (() => {
            const record = result as Record<string, unknown>
            if (record.committed !== false) return {}
            return {
              navigationUncommitted: true as const,
              ...(typeof record.navigationError === 'string' && record.navigationError
                ? { navigationError: record.navigationError.slice(0, 200) }
                : {}),
            }
          })()
        : {}
    const entry: CommandQueueEntry = {
      ...partialNavMeta,
      id: item.id,
      key: item.key,
      ...(item.command !== undefined ? { command: item.command } : {}),
      workspace: item.workspace ?? null,
      ...(item.requestedAt !== undefined ? { requestedAt: item.requestedAt } : {}),
      ...(item.receivedAt !== undefined ? { receivedAt: item.receivedAt } : {}),
      state,
      enqueuedAt: item.enqueuedAt,
      startedAt: item.startedAt,
      deadlineAt: item.deadlineAt,
      ...(item.deadlineSource !== undefined ? { deadlineSource: item.deadlineSource } : {}),
      finishedAt: new Date().toISOString(),
      error,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(item.connectionId ? { connectionId: item.connectionId } : {}),
      ...(state === 'completed_late' && result !== undefined ? { result } : {}),
    }
    const existing = history.findIndex((candidate) => candidate.id === item.id)
    if (existing >= 0) history[existing] = entry
    else history.push(entry)
    trimHistory()
    persist()
  }

  function settleCancelled(item: QueueItem, reason: string): void {
    if (item.settled) return
    item.settled = true
    cleanupParentSignal(item.id)
    item.state = 'cancelled'
    item.operation?.cancel(reason)
    itemsById.delete(item.id)
    const error = createCancellationError(item.id, reason)
    // 历史与 reject 复用同一错误对象：取消项的 errorCode 始终与 createCancellationError 一致
    // 同时记到队列项上：取消后底层任务迟到结束会把历史改写成 completed_late/failed_late，
    // 那次改写必须沿用同一个错误码，否则「取消一条正在跑的命令」在 diagnose 里又只剩文本没有分类
    item.settledErrorCode = error.code
    recordHistory(item, 'cancelled', reason, undefined, error.code)
    item.reject(error)
  }

  /**
   * 命令级 deadline 到期的唯一结算路径（运行中、排队中与操作上下文都走这里）。
   *
   * 到期的命令结果未知：必须从 running/queued 转入 failed 终态并回传错误（reject 队列
   * Promise，由连接层回给 relay），不能留下永远 running 的僵尸项；retryable=false
   * 由统一错误工厂保证，避免调用方自动重放副作用命令。item.settled 守卫确保同一
   * commandId 只会结算一次，迟到结果不再改写终态。
   */
  function settleDeadlineExceeded(item: QueueItem, error: Error & { code?: string }): void {
    if (item.settled) return
    item.settled = true
    cleanupParentSignal(item.id)
    item.state = 'failed'
    item.operation?.cancelWithError(error)
    item.operation?.dispose()
    itemsById.delete(item.id)
    const queue = queues.get(item.key)
    const index = queue?.indexOf(item) ?? -1
    if (index >= 0) queue?.splice(index, 1)
    if (!queue?.length) queues.delete(item.key)
    recordHistory(item, 'failed', error.message, undefined, error.code)
    item.reject(error)
    if (queue?.length) pump(item.key)
  }

  function deadlineErrorFor(item: QueueItem, phase: 'running' | 'before-execution') {
    return createCommandDeadlineError({
      commandId: item.id,
      ...(item.command !== undefined ? { command: item.command } : {}),
      deadlineAt: item.deadlineAt,
      deadlineSource: item.deadlineSource ?? 'relay',
      phase,
    })
  }

  function pump(key: string): void {
    const queue = queues.get(key)
    if (!queue?.length || queue[0]?.state === 'running') return

    const item = queue[0]
    if (!item) return
    const deadlineMs = item.deadlineAt ? Date.parse(item.deadlineAt) : Number.NaN
    if (Number.isFinite(deadlineMs) && Date.now() >= deadlineMs) {
      // 排队中就已经到期的命令同样以命令级 deadline 错误结束，不留下排队僵尸项
      settleDeadlineExceeded(item, deadlineErrorFor(item, 'before-execution'))
      return
    }
    item.state = 'running'
    item.startedAt = new Date().toISOString()
    const operation = createOperationContext(item.id, item.deadlineAt, {
      deadlineSource: item.deadlineSource ?? 'relay',
      // deadline 到期时由队列统一结算：abort signal 与终态/reject 走同一条路径
      onDeadline: () => {
        settleDeadlineExceeded(item, deadlineErrorFor(item, 'running'))
      },
    })
    item.operation = operation
    const context: OperationContext = operation.context
    // 同步异常也必须走队列清理路径；取消后即使底层任务迟到，后续步骤也能读到同一状态。
    const execute = async () => {
      context.throwIfCancelled()
      return await item.task(context)
    }
    void execute()
      .then(
        (result) => {
          if (!item.settled) {
            item.settled = true
            itemsById.delete(item.id)
            item.resolve(result)
            recordHistory(item, 'completed', null, result)
          } else if (item.state === 'cancelled') {
            recordHistory(item, 'completed_late', null, result, item.settledErrorCode)
          }
        },
        (error) => {
          if (!item.settled) {
            item.settled = true
            itemsById.delete(item.id)
            item.reject(error instanceof Error ? error : new Error(String(error)))
            recordHistory(item, 'failed', error instanceof Error ? error.message : String(error))
          } else if (item.state === 'cancelled') {
            recordHistory(
              item,
              'failed_late',
              error instanceof Error ? error.message : String(error),
              undefined,
              item.settledErrorCode,
            )
          }
        },
      )
      .finally(() => {
        operation.dispose()
        cleanupParentSignal(item.id)
        const current = queues.get(key)
        if (current && current[0] === item) current.shift()
        if (!current?.length) queues.delete(key)
        else pump(key)
      })
  }

  function enqueue<TResult>(
    key: string,
    task: (context: CommandExecutionContext) => Promise<TResult>,
    requestOptions: {
      id?: string
      deadlineAt?: string | null
      deadlineSource?: CommandDeadlineSource
      command?: string
      workspace?: string | null
      requestedAt?: string | null
      receivedAt?: string | null
      parentSignal?: AbortSignal | undefined
      connectionId?: string | null
    } = {},
  ): Promise<TResult> {
    const id = requestOptions.id || crypto.randomUUID()
    const parentSignal = requestOptions.parentSignal
    return new Promise<TResult>((resolve, reject) => {
      const enqueueRestored = () => {
        const item: QueueItem<TResult> = {
          id,
          key,
          ...(requestOptions.command !== undefined ? { command: requestOptions.command } : {}),
          workspace: requestOptions.workspace ?? null,
          ...(requestOptions.requestedAt != null
            ? { requestedAt: requestOptions.requestedAt }
            : {}),
          ...(requestOptions.receivedAt != null ? { receivedAt: requestOptions.receivedAt } : {}),
          state: 'queued',
          enqueuedAt: new Date().toISOString(),
          startedAt: null,
          deadlineAt: requestOptions.deadlineAt || null,
          ...(requestOptions.deadlineSource !== undefined
            ? { deadlineSource: requestOptions.deadlineSource }
            : {}),
          finishedAt: null,
          error: null,
          ...(requestOptions.connectionId ? { connectionId: requestOptions.connectionId } : {}),
          task,
          resolve,
          reject,
          settled: false,
        }
        // 父命令已取消：不入队、不执行，直接以 COMMAND_CANCELLED 拒绝（仍记入命令历史）
        if (parentSignal?.aborted) {
          settleCancelled(item as QueueItem, 'parent command cancelled')
          return
        }
        const queue = queues.get(key) || []
        queue.push(item as QueueItem)
        queues.set(key, queue)
        itemsById.set(id, item as QueueItem)
        persist()
        if (parentSignal) {
          const onParentAbort = () => {
            cancelWithReason(id, 'parent command cancelled')
          }
          parentSignal.addEventListener('abort', onParentAbort, { once: true })
          parentSignalCleanups.set(id, () => {
            parentSignal.removeEventListener('abort', onParentAbort)
          })
          // 注册监听后若父命令已取消则立即摘除；仍保留 pump 处理同队后续项
          if (parentSignal.aborted) cancelWithReason(id, 'parent command cancelled')
        }
        pump(key)
      }
      if (storage) void restoration.then(enqueueRestored)
      else enqueueRestored()
    })
  }

  function cancelWithReason(id: string, reason: string): boolean {
    const item = itemsById.get(id)
    if (!item) return false
    if (item.state === 'running') {
      const queue = queues.get(item.key)
      if (queue?.[0] === item) queue.shift()
      if (!queue?.length) queues.delete(item.key)
      settleCancelled(item, `${reason} while running`)
      if (queue?.length) pump(item.key)
      return true
    }
    const queue = queues.get(item.key)
    const index = queue?.indexOf(item) ?? -1
    if (index >= 0) queue?.splice(index, 1)
    if (!queue?.length) queues.delete(item.key)
    settleCancelled(item, `${reason} while queued`)
    return true
  }

  function cancel(id: string): boolean {
    return cancelWithReason(id, 'caller deadline elapsed')
  }

  function expireDeadline(id: string): boolean {
    const item = itemsById.get(id)
    if (!item) return false
    const phase = item.state === 'running' ? 'running' : 'before-execution'
    settleDeadlineExceeded(item, deadlineErrorFor(item, phase))
    return true
  }

  function reset(key: string): number {
    const queue = queues.get(key) || []
    queues.delete(key)
    for (const item of queue) settleCancelled(item, 'queue reset')
    return queue.length
  }

  function list(): CommandQueueEntry[] {
    const active = Array.from(itemsById.values()).map(
      ({
        task: _task,
        resolve: _resolve,
        reject: _reject,
        settled: _settled,
        operation: _operation,
        ...entry
      }) => entry,
    )
    return [...active, ...history]
  }

  /** 失败记录副本；调用方拿不到内部数组，避免误改历史。 */
  function failureEntries(): CommandQueueEntry[] {
    return failures.map((entry) => ({ ...entry }))
  }

  return {
    enqueue,
    cancel,
    expireDeadline,
    reset,
    list,
    recordFailure,
    failures: failureEntries,
    diagnostics,
    wasEvicted,
    ready: async () => await restoration,
  }
}
