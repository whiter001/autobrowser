export interface PersistScheduler {
  /** 请求一次后台持久化；同一轮同步调度与写入期间的多次调度都会合并。 */
  schedule: () => void
  /**
   * 立即执行一次写入并等待落盘，串行于后台写入，写失败向调用方抛出。
   * 返回时保证覆盖本次请求的那次写入已成功；若期间没有持续调度，还会等到 drain 彻底空闲，
   * 否则最多再多跟随 FLUSH_TRAILING_ROUNDS 轮补写就兜底返回（返回后读盘仍是完整且不旧于本次调用时刻的状态）。
   */
  flush: () => Promise<void>
}

interface FlushWaiter {
  resolve: () => void
  reject: (error: unknown) => void
}

interface CoveredFlushWaiter extends FlushWaiter {
  /** 覆盖该 flush 的那轮写入的轮次号：从覆盖成功起最多跟随 FLUSH_TRAILING_ROUNDS 轮 */
  coveredAtRound: number
}

/**
 * flush 在「覆盖它那次写入成功」之后，最多再跟随的补写轮数。
 *
 * 常见情形（写入期间合并进来的那一次补写）等一轮就到空闲；这里给两轮，容忍补写期间又到的调度。
 * 必须有界：持续调度（命令流水 / 扩展反复重连不停 schedulePersist）时 dirty 一直为 true，
 * 若 flush 非等「队列彻底排空」才 resolve，调用方（如 exportSnapshot 的 await persist()）会永远挂住。
 * 兜底返回时仍满足「完整」（目标文件由原子替换保证，任何时刻读到的都是完整 JSON）且
 * 「不旧于 flush 调用时刻」（覆盖本次请求的写入已成功），只是可能不是之后最新的版本。
 */
const FLUSH_TRAILING_ROUNDS = 2

/**
 * 单飞的后台写盘调度器。
 *
 * - 空闲时连续同步 schedule 合并成一次写入（延迟到微任务再启动）。
 * - 写入期间收到的任意多次 schedule 只置 dirty；当前写完后最多补写一次最新状态。
 * - flush 在包含自己请求的那次写入成功后，最多再跟随 FLUSH_TRAILING_ROUNDS 轮补写：
 *   期间没有新调度就一直等到队列排空才 resolve（调用方拿到最新状态）；持续调度下按上限兜底 resolve，
 *   不会挂死调用方。
 * - 失败语义按本次写入的等待者分流：只有后台调度时交给 onError，有显式等待者时 reject 给调用方。
 */
export function createPersistScheduler(
  write: () => Promise<void>,
  onError: (error: unknown) => void,
): PersistScheduler {
  let dirty = false
  let backgroundDirty = false
  let running = false
  let kickScheduled = false
  /** 已进行的写入轮次，单调递增：flush 的补写预算按「自己那轮之后的轮数」计算 */
  let round = 0
  /** 还没被任何一轮写入覆盖的 flush 等待者 */
  let pendingFlush: FlushWaiter[] = []
  /** 已被成功写入覆盖、等待队列空闲（或达到补写上限）后再 resolve 的 flush 等待者 */
  let coveredFlush: CoveredFlushWaiter[] = []

  function kick(): void {
    if (running || kickScheduled) return
    kickScheduled = true
    queueMicrotask(() => {
      kickScheduled = false
      void drain()
    })
  }

  function reportBackgroundError(error: unknown): void {
    try {
      onError(error)
    } catch {
      // 错误回调自身失败也不能让后台循环产生未处理拒绝。
    }
  }

  function schedule(): void {
    dirty = true
    backgroundDirty = true
    kick()
  }

  function flush(): Promise<void> {
    dirty = true
    const result = new Promise<void>((resolve, reject) => {
      pendingFlush.push({ resolve, reject })
    })
    kick()
    return result
  }

  function settleCoveredFlush(force = false): void {
    if (coveredFlush.length === 0) return
    // 每个 flush 用自己的覆盖轮次计时：后续不断到来的新 flush / 新调度不会重置它的预算。
    const settled = force
      ? coveredFlush
      : coveredFlush.filter((waiter) => round - waiter.coveredAtRound >= FLUSH_TRAILING_ROUNDS)
    if (settled.length === 0) return
    coveredFlush = coveredFlush.filter((waiter) => !settled.includes(waiter))
    for (const waiter of settled) waiter.resolve()
  }

  async function drain(): Promise<void> {
    if (running) return
    running = true
    try {
      while (dirty) {
        dirty = false
        round += 1
        const hadBackground = backgroundDirty
        backgroundDirty = false
        // 本轮只结算「本轮开始前就排队的 flush」：写入期间新来的 flush 会把 dirty 置回 true，
        // 必须由下一轮写入覆盖，不能跟本轮混在一起结算。
        const roundWaiters = pendingFlush
        pendingFlush = []
        let failed = false
        try {
          await write()
        } catch (error) {
          failed = true
          // 同一次合并写里可能既有后台调度又有显式 flush：两者各自的失败语义都要保留。
          if (hadBackground) reportBackgroundError(error)
          for (const waiter of roundWaiters) waiter.reject(error)
        }
        if (!failed) {
          // 这些 flush 的「不旧于调用时刻」已由本轮成功写入覆盖
          for (const waiter of roundWaiters) {
            coveredFlush.push({ ...waiter, coveredAtRound: round })
          }
        }
        // 每轮结束都结算已到预算的 flush（含写失败但轮次照常前进的情况）：
        // 队列仍在忙（持续调度）时按「覆盖本次请求的写入已成功」兜底 resolve，
        // 此时读盘是完整且不旧于 flush 调用时刻的版本，只是可能略旧于仍在排队的后续状态。
        settleCoveredFlush()
      }
      // 队列已排空（没有 dirty、也没有进行中的写入）：resolve 所有剩余 flush。
      // 注意这里必须等 while 退出而不是单轮写完后立刻 resolve：
      // 若后续还有补写正在覆盖目标文件，调用方立刻读盘会读到新旧混合状态（直接覆盖写时代甚至半截 JSON）。
      settleCoveredFlush(true)
    } finally {
      running = false
    }
  }

  return { schedule, flush }
}
