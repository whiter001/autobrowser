export interface PersistScheduler {
  /** 请求一次后台持久化；同一轮同步调度与写入期间的多次调度都会合并。 */
  schedule: () => void
  /** 立即执行一次写入并等待落盘，串行于后台写入，写失败向调用方抛出。 */
  flush: () => Promise<void>
}

interface FlushWaiter {
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * 单飞的后台写盘调度器。
 *
 * - 空闲时连续同步 schedule 合并成一次写入（延迟到微任务再启动）。
 * - 写入期间收到的任意多次 schedule 只置 dirty；当前写完后最多补写一次最新状态。
 * - flush 会等到包含自己请求的那次写入完成；失败语义按本次写入的等待者分流：
 *   只有后台调度时交给 onError，有显式等待者时 reject 给调用方。
 */
export function createPersistScheduler(
  write: () => Promise<void>,
  onError: (error: unknown) => void,
): PersistScheduler {
  let dirty = false
  let backgroundDirty = false
  let running = false
  let kickScheduled = false
  let pendingWaiters: FlushWaiter[] = []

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
      pendingWaiters.push({ resolve, reject })
    })
    kick()
    return result
  }

  async function drain(): Promise<void> {
    if (running) return
    running = true
    try {
      while (dirty || pendingWaiters.length > 0) {
        dirty = false
        const hadBackground = backgroundDirty
        backgroundDirty = false
        const waiters = pendingWaiters
        pendingWaiters = []
        try {
          await write()
        } catch (error) {
          // 同一次合并写里可能既有后台调度又有显式 flush：两者各自的失败语义都要保留。
          if (hadBackground) reportBackgroundError(error)
          for (const waiter of waiters) waiter.reject(error)
          continue
        }
        for (const waiter of waiters) waiter.resolve()
      }
    } finally {
      running = false
    }
  }

  return { schedule, flush }
}
