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
