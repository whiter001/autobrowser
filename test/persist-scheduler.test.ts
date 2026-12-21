import { describe, expect, test } from 'bun:test'
import { createPersistScheduler } from '../src/node/persist-scheduler.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function waitForTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('persist scheduler', () => {
  test('coalesces consecutive synchronous schedules while idle into one latest-state write', async () => {
    let state = 0
    const written: number[] = []
    const scheduler = createPersistScheduler(
      async () => {
        written.push(state)
      },
      (error) => {
        throw error
      },
    )

    state = 1
    scheduler.schedule()
    state = 2
    scheduler.schedule()
    state = 3
    scheduler.schedule()

    expect(written).toEqual([])
    await waitForTurn()
    expect(written).toEqual([3])
  })

  test('merges multiple schedules during an in-flight write into one trailing write', async () => {
    let state = 'v0'
    const written: string[] = []
    const started = deferred<void>()
    const release = deferred<void>()
    const scheduler = createPersistScheduler(
      async () => {
        written.push(state)
        if (written.length === 1) {
          started.resolve(undefined)
          await release.promise
        }
      },
      (error) => {
        throw error
      },
    )

    state = 'v1'
    scheduler.schedule()
    await started.promise
    expect(written).toEqual(['v1'])

    state = 'v2'
    scheduler.schedule()
    state = 'v3'
    scheduler.schedule()
    state = 'latest'
    scheduler.schedule()
    release.resolve(undefined)
    await waitForTurn()

    expect(written).toEqual(['v1', 'latest'])
  })

  test('logs background write failures without rejecting and keeps scheduling', async () => {
    const errors: unknown[] = []
    const errorSeen = deferred<void>()
    const recovered = deferred<void>()
    let attempts = 0
    const scheduler = createPersistScheduler(
      async () => {
        attempts += 1
        if (attempts === 1) throw new Error('disk full')
        recovered.resolve(undefined)
      },
      (error) => {
        errors.push(error)
        errorSeen.resolve(undefined)
      },
    )

    scheduler.schedule()
    await errorSeen.promise
    scheduler.schedule()
    await recovered.promise

    expect(attempts).toBe(2)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('disk full')
  })

  test('flush joins an in-flight write and resolves only after the latest state is written', async () => {
    let state = 'initial'
    const written: string[] = []
    const started = deferred<void>()
    const release = deferred<void>()
    const scheduler = createPersistScheduler(
      async () => {
        written.push(state)
        if (written.length === 1) {
          started.resolve(undefined)
          await release.promise
        }
      },
      (error) => {
        throw error
      },
    )

    state = 'first'
    scheduler.schedule()
    await started.promise
    state = 'latest'
    const flushing = scheduler.flush()
    release.resolve(undefined)
    await flushing

    expect(written).toEqual(['first', 'latest'])
  })

  test('flush propagates its write failure instead of treating it as a background error', async () => {
    const errors: unknown[] = []
    const scheduler = createPersistScheduler(
      async () => {
        throw new Error('write failed')
      },
      (error) => {
        errors.push(error)
      },
    )

    await expect(scheduler.flush()).rejects.toThrow('write failed')
    expect(errors).toEqual([])
  })

  test('flush resolves only after the drain loop is idle with no trailing write in flight', async () => {
    let state = 'v0'
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()]
    const started = [deferred<void>(), deferred<void>(), deferred<void>()]
    const completed: string[] = []
    let writes = 0
    const scheduler = createPersistScheduler(
      async () => {
        const index = writes
        writes += 1
        const value = state
        started[index]!.resolve(undefined)
        await gates[index]!.promise
        completed.push(value)
      },
      (error) => {
        throw error
      },
    )

    state = 'v1'
    scheduler.schedule()
    await started[0]!.promise

    // flush 的请求会与已排队的后台调度合并进第 2 轮写入
    state = 'v2'
    const flushed = scheduler.flush()
    gates[0]!.resolve(undefined)
    await started[1]!.promise

    // 覆盖 flush 的那轮写入还在进行时又有新的后台调度：必须补写第 3 轮最新状态
    state = 'v3'
    scheduler.schedule()

    let flushSettled = false
    void flushed.then(() => {
      flushSettled = true
    })
    gates[1]!.resolve(undefined)
    await waitForTurn()

    // 此时第 3 轮写入尚未完成。flush 若在这一刻 resolve，调用方立刻读盘会撞上正在覆盖的半截文件。
    expect(flushSettled).toBe(false)
    expect(completed).toEqual(['v1', 'v2'])

    await started[2]!.promise
    gates[2]!.resolve(undefined)
    await flushed

    expect(completed).toEqual(['v1', 'v2', 'v3'])
  })

  test('flush still settles within bounded trailing writes while scheduling stays continuous', async () => {
    let writes = 0
    let continuous = true
    const scheduler = createPersistScheduler(
      async () => {
        writes += 1
        await Bun.sleep(1)
        // 每轮写入期间都有新的调度到达：模拟命令流水 / 扩展反复重连持续触发 schedulePersist()
        if (continuous) scheduler.schedule()
      },
      (error) => {
        throw error
      },
    )

    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      // 持续调度下 dirty 永远为 true：flush 必须在有界轮数/时间内返回，不能等「彻底排空」
      const settledInTime = await Promise.race([
        scheduler.flush().then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), 3000)
        }),
      ])
      expect(settledInTime).toBe(true)
      // 期间确实发生了多轮写入：覆盖 flush 的一轮 + 有界跟随的补写
      expect(writes).toBeGreaterThanOrEqual(3)
    } finally {
      continuous = false
      if (timeout) clearTimeout(timeout)
      // 停掉持续调度后把队列里剩下的 flush 等完，避免留下悬挂的 drain
      await scheduler.flush().catch(() => {})
    }
  }, 10_000)

  test('older flush waiters keep their own budget while new flush calls keep arriving', async () => {
    let pushes = 0
    let keepPushing = true
    const pending: Array<Promise<void>> = []
    const scheduler = createPersistScheduler(
      async () => {
        await Bun.sleep(1)
        if (keepPushing) {
          pushes += 1
          // 每轮写入期间都再追加一次显式 flush：新等待者不能把更早那个 flush 的等待预算重置掉
          pending.push(scheduler.flush())
        }
      },
      (error) => {
        throw error
      },
    )

    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      const settledInTime = await Promise.race([
        scheduler.flush().then(() => true),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), 3000)
        }),
      ])
      expect(settledInTime).toBe(true)
      expect(pushes).toBeGreaterThanOrEqual(2)
    } finally {
      keepPushing = false
      if (timeout) clearTimeout(timeout)
      await Promise.allSettled([...pending, scheduler.flush()])
    }
  }, 10_000)

  test('keeps both background logging and flush rejection when a coalesced write fails', async () => {
    const errors: unknown[] = []
    const scheduler = createPersistScheduler(
      async () => {
        throw new Error('shared failure')
      },
      (error) => {
        errors.push(error)
      },
    )

    scheduler.schedule()
    await expect(scheduler.flush()).rejects.toThrow('shared failure')
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('shared failure')
  })
})
