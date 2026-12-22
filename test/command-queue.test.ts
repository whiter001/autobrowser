import { describe, expect, test } from 'bun:test'
import { createCommandQueue } from '../extension/background/command-queue.js'

function flush(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('command queue', () => {
  test('serializes tasks with the same key in FIFO order', async () => {
    const queue = createCommandQueue()
    const order: string[] = []

    const tasks = ['a', 'b', 'c'].map((name) =>
      queue.enqueue('same', async () => {
        order.push(`${name}-start`)
        await flush()
        order.push(`${name}-end`)
        return name
      }),
    )

    const results = await Promise.all(tasks)

    expect(results).toEqual(['a', 'b', 'c'])
    // 同 key 严格串行：上一个任务 end 之后下一个任务才 start
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end', 'c-start', 'c-end'])
  })

  test('runs tasks with different keys concurrently while same-key stays serial', async () => {
    const queue = createCommandQueue()
    const activeByKey = new Map<string, number>()
    const maxActiveByKey = new Map<string, number>()
    let overallMax = 0

    const run = (key: string) =>
      queue.enqueue(key, async () => {
        const active = (activeByKey.get(key) || 0) + 1
        activeByKey.set(key, active)
        maxActiveByKey.set(key, Math.max(maxActiveByKey.get(key) || 0, active))
        overallMax = Math.max(
          overallMax,
          Array.from(activeByKey.values()).reduce((sum, count) => sum + count, 0),
        )
        await flush()
        activeByKey.set(key, (activeByKey.get(key) || 0) - 1)
        return key
      })

    await Promise.all([run('A'), run('A'), run('A'), run('B'), run('B'), run('C')])

    // 同 key 永不重叠
    expect(maxActiveByKey.get('A')).toBe(1)
    expect(maxActiveByKey.get('B')).toBe(1)
    // 不同 key 可并行：全部串行时 overallMax 只能是 1
    expect(overallMax).toBeGreaterThan(1)
  })

  test('a rejected task does not block later tasks with the same key', async () => {
    const queue = createCommandQueue()
    const order: string[] = []

    const first = queue.enqueue('same', async () => {
      order.push('first')
      throw new Error('boom')
    })
    const second = queue.enqueue('same', async () => {
      order.push('second')
      return 'ok'
    })

    await expect(first).rejects.toThrow('boom')
    await expect(second).resolves.toBe('ok')
    expect(order).toEqual(['first', 'second'])
  })

  test('queue stays usable after a rejected task for repeated enqueues', async () => {
    const queue = createCommandQueue()

    await expect(queue.enqueue('k', async () => 'first')).resolves.toBe('first')
    await expect(queue.enqueue('k', async () => Promise.reject(new Error('x')))).rejects.toThrow(
      'x',
    )
    await expect(queue.enqueue('k', async () => 'after')).resolves.toBe('after')
  })

  test('cancels a stuck running task and starts the next task', async () => {
    const queue = createCommandQueue()
    const stuck = queue.enqueue('tab:1', () => new Promise(() => {}), { id: 'stuck' })
    const next = queue.enqueue('tab:1', async () => 'recovered', { id: 'next' })

    expect(queue.list()).toEqual([
      expect.objectContaining({ id: 'stuck', state: 'running' }),
      expect.objectContaining({ id: 'next', state: 'queued' }),
    ])
    expect(queue.cancel('stuck')).toBe(true)
    await expect(stuck).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await expect(next).resolves.toBe('recovered')
    expect(queue.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'stuck', state: 'cancelled' }),
        expect.objectContaining({ id: 'next', state: 'completed' }),
      ]),
    )
  })

  test('cancelled history entries carry COMMAND_CANCELLED while deadline keeps its own code', async () => {
    const queue = createCommandQueue()
    const gate = createDeferred()
    let runningStarted!: () => void
    const started = new Promise<void>((resolve) => {
      runningStarted = resolve
    })
    const running = queue.enqueue(
      'tab:1',
      async () => {
        runningStarted()
        await gate.promise
        return 'late'
      },
      { id: 'cancel-running' },
    )
    await started
    const queued = queue.enqueue('tab:1', async () => 'never', { id: 'cancel-queued' })

    expect(queue.cancel('cancel-queued')).toBe(true)
    expect(queue.cancel('cancel-running')).toBe(true)
    await expect(queued).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await expect(running).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    for (const id of ['cancel-queued', 'cancel-running']) {
      const entry = queue.list().find((candidate) => candidate.id === id)
      expect(entry).toMatchObject({
        state: 'cancelled',
        errorCode: 'COMMAND_CANCELLED',
      })
    }

    // deadline 路径的稳定错误码不因取消项补 errorCode 而改变
    const expired = queue.enqueue('tab:2', async () => 'never', {
      id: 'deadline-entry',
      deadlineAt: new Date(Date.now() - 1).toISOString(),
      deadlineSource: 'relay',
    })
    await expect(expired).rejects.toMatchObject({ code: 'COMMAND_DEADLINE_EXCEEDED' })
    expect(queue.list().find((candidate) => candidate.id === 'deadline-entry')).toMatchObject({
      state: 'failed',
      errorCode: 'COMMAND_DEADLINE_EXCEEDED',
    })
    gate.resolve()
    // 取消后底层任务迟到结束会把历史改写成 completed_late/failed_late；改写必须沿用取消的错误码，
    // 否则真实环境里「取消一条正在跑的命令」在 diagnose 里又退回只有文本没有分类
    await Bun.sleep(5)
    expect(queue.list().find((candidate) => candidate.id === 'cancel-running')).toMatchObject({
      errorCode: 'COMMAND_CANCELLED',
    })
  })

  test('deadline settles a running task to failed and aborts its context', async () => {
    const queue = createCommandQueue()
    let context!: Parameters<Parameters<typeof queue.enqueue>[1]>[0]
    const pending = queue.enqueue(
      'tab:1',
      async (value) => {
        context = value
        await new Promise(() => {})
      },
      {
        id: 'context',
        deadlineAt: new Date(Date.now() + 20).toISOString(),
        deadlineSource: 'relay',
      },
    )
    expect(context.cancelled).toBe(false)
    let aborts = 0
    context.signal.addEventListener('abort', () => {
      aborts += 1
    })
    // 等 deadline 真正结算（高并发下定时器可能晚于固定 sleep）
    await expect(pending).rejects.toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { deadlineSource: 'relay' },
    })
    expect(context.cancelled).toBe(true)
    expect(context.signal.aborted).toBe(true)
    expect(aborts).toBe(1)
    expect(() => context.throwIfCancelled()).toThrow(/exceeded its command deadline/)
    // deadline 已把运行项结算为终态并移出队列，不会留下永远 running 的僵尸项
    expect(queue.reset('tab:1')).toBe(0)
    expect(queue.list()).toEqual([
      expect.objectContaining({
        id: 'context',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    ])
    expect(context.cancelled).toBe(true)
  })

  test('does not start a queued command after its deadline', async () => {
    const queue = createCommandQueue()
    let ran = false
    await expect(
      queue.enqueue(
        'tab:1',
        async () => {
          ran = true
        },
        { id: 'expired', deadlineAt: new Date(Date.now() - 1).toISOString() },
      ),
    ).rejects.toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { deadlineAt: expect.any(String), deadlineSource: 'relay' },
    })
    expect(ran).toBe(false)
  })

  test('deadline settlement only reports COMMAND_DEADLINE_EXCEEDED, never legacy COMMAND_TIMEOUT', async () => {
    const queue = createCommandQueue()
    const running = queue.enqueue('tab:1', async () => new Promise(() => {}), {
      id: 'running-deadline',
      deadlineAt: new Date(Date.now() + 10).toISOString(),
      deadlineSource: 'relay',
    })
    const runningError = (await running.catch((error: unknown) => error)) as { code?: string }
    expect(runningError.code).toBe('COMMAND_DEADLINE_EXCEEDED')
    expect(runningError.code).not.toBe('COMMAND_TIMEOUT')

    const queued = queue.enqueue('tab:2', async () => 'never', {
      id: 'queued-deadline',
      deadlineAt: new Date(Date.now() - 1).toISOString(),
      deadlineSource: 'relay',
    })
    const queuedError = (await queued.catch((error: unknown) => error)) as { code?: string }
    expect(queuedError.code).toBe('COMMAND_DEADLINE_EXCEEDED')
    expect(queuedError.code).not.toBe('COMMAND_TIMEOUT')
  })

  test('keeps a late result available after the caller deadline', async () => {
    const queue = createCommandQueue()
    let finish!: (result: unknown) => void
    const pending = queue.enqueue('tab:1', () => new Promise((resolve) => (finish = resolve)), {
      id: 'late-result',
    })

    expect(queue.cancel('late-result')).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    finish({ province: '江西', timepoints: 24 })
    await flush(0)

    expect(queue.list()).toEqual([
      expect.objectContaining({
        id: 'late-result',
        state: 'completed_late',
        result: { province: '江西', timepoints: 24 },
      }),
    ])
  })

  test('keeps command and workspace metadata on active and terminal entries', async () => {
    const queue = createCommandQueue()
    let release!: () => void
    const pending = queue.enqueue(
      'tab:1',
      () => new Promise<void>((resolve) => (release = resolve)),
      {
        id: 'meta-running',
        command: 'click',
        workspace: 'ai-a',
      },
    )
    const queued = queue.enqueue('tab:1', async () => 'next', {
      id: 'meta-queued',
      command: 'snapshot',
    })

    expect(queue.list()).toEqual([
      expect.objectContaining({
        id: 'meta-running',
        state: 'running',
        command: 'click',
        workspace: 'ai-a',
      }),
      // 未启用 workspace 的命令只记录 command，workspace 归一为 null
      expect.objectContaining({
        id: 'meta-queued',
        state: 'queued',
        command: 'snapshot',
        workspace: null,
      }),
    ])

    release()
    await pending
    await queued
    expect(queue.list()).toEqual([
      expect.objectContaining({
        id: 'meta-running',
        state: 'completed',
        command: 'click',
        workspace: 'ai-a',
      }),
      expect.objectContaining({
        id: 'meta-queued',
        state: 'completed',
        command: 'snapshot',
        workspace: null,
      }),
    ])
  })

  test('keeps more than 100 commands for multi-agent status queries', async () => {
    const queue = createCommandQueue()
    for (let index = 0; index < 101; index += 1) {
      await queue.enqueue('tab:1', async () => index, { id: `cmd-${index}` })
    }

    const ids = queue.list().map((entry) => entry.id)
    // 多 AI 共用一个扩展时，101 条以内的记录都还必须能按 id 查询
    expect(ids).toHaveLength(101)
    expect(ids[0]).toBe('cmd-0')
    expect(queue.wasEvicted('cmd-0')).toBe(false)
    expect(queue.diagnostics()).toMatchObject({
      historyLimit: 500,
      lateResultLimit: 25,
      restoredCount: 0,
      evictedCount: 0,
      lastPersistError: null,
    })
  })

  test('evicts the oldest metadata beyond 500 entries and reports it', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()
    for (let index = 0; index < 505; index += 1) {
      await queue.enqueue('tab:1', async () => index, { id: `cmd-${index}`, command: 'snapshot' })
    }
    await flush(0)

    const entries = queue.list()
    expect(entries).toHaveLength(500)
    expect(entries[0]).toMatchObject({ id: 'cmd-5', state: 'completed' })
    expect(queue.wasEvicted('cmd-0')).toBe(true)
    expect(queue.wasEvicted('cmd-4')).toBe(true)
    expect(queue.wasEvicted('cmd-5')).toBe(false)
    expect(queue.diagnostics()).toMatchObject({ evictedCount: 5, restoredCount: 0 })

    // 淘汰清单和累计计数随历史一起持久化，重启后仍能区分“已淘汰”和“未知 id”
    const restored = createCommandQueue({ storage })
    await restored.ready()
    expect(restored.list()).toHaveLength(500)
    expect(restored.wasEvicted('cmd-4')).toBe(true)
    expect(restored.wasEvicted('cmd-5')).toBe(false)
    expect(restored.diagnostics()).toMatchObject({ evictedCount: 5, restoredCount: 500 })
  })

  test('keeps only the newest 25 late results and marks older ones as evicted', async () => {
    const queue = createCommandQueue()
    for (let index = 0; index < 30; index += 1) {
      const id = `late-${index}`
      const pending = queue.enqueue(
        'tab:1',
        () =>
          new Promise<unknown>((resolve) => {
            setTimeout(() => resolve({ index }), 0)
          }),
        { id },
      )
      expect(queue.cancel(id)).toBe(true)
      await pending.catch(() => {})
      await flush(5)
    }
    await flush(10)

    const entries = queue.list()
    const evicted = entries.filter((entry) => entry.resultEvicted)
    const kept = entries.filter((entry) => entry.result !== undefined)
    expect(evicted).toHaveLength(5)
    expect(kept).toHaveLength(25)
    // 最早的 5 份结果被裁掉，但记录本身（id/state/时间戳）保留
    expect(evicted.map((entry) => entry.id)).toEqual([
      'late-0',
      'late-1',
      'late-2',
      'late-3',
      'late-4',
    ])
    expect(evicted[0]).toMatchObject({ state: 'completed_late' })
    expect(evicted[0]).not.toHaveProperty('result')
    expect(evicted[0]?.finishedAt).toBeString()
    expect(kept.map((entry) => entry.id)).toEqual(
      Array.from({ length: 25 }, (_, index) => `late-${index + 5}`),
    )
    // 最新一份结果原样保留，且没有被误标为已裁
    expect(kept.at(-1)).toMatchObject({ id: 'late-29', result: { index: 29 } })
    expect(kept.at(-1)?.resultEvicted).toBeUndefined()
    expect(queue.diagnostics().lateResultLimit).toBe(25)
  })

  test('preserves requestedAt and receivedAt across active, terminal, persist and restore', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()
    let release!: () => void
    const pending = queue.enqueue(
      'tab:1',
      () => new Promise<void>((resolve) => (release = resolve)),
      {
        id: 'timed',
        requestedAt: '2026-11-17T07:24:24.893Z',
        receivedAt: '2026-11-17T07:24:24.900Z',
      },
    )
    // storage 模式下入队要等恢复完成，先 ready 再看 running 条目
    await queue.ready()
    await flush(0)
    expect(queue.list()[0]).toMatchObject({
      id: 'timed',
      requestedAt: '2026-11-17T07:24:24.893Z',
      receivedAt: '2026-11-17T07:24:24.900Z',
    })

    release()
    await pending
    await flush(0)
    expect(queue.list()[0]).toMatchObject({
      id: 'timed',
      state: 'completed',
      requestedAt: '2026-11-17T07:24:24.893Z',
      receivedAt: '2026-11-17T07:24:24.900Z',
    })

    const restored = createCommandQueue({ storage })
    await restored.ready()
    expect(restored.list()[0]).toMatchObject({
      id: 'timed',
      requestedAt: '2026-11-17T07:24:24.893Z',
      receivedAt: '2026-11-17T07:24:24.900Z',
    })
  })

  test('records persist failures without breaking command outcomes', async () => {
    const storage = {
      get: async () => ({}),
      set: async () => {
        throw new Error('quota exceeded')
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    await expect(queue.enqueue('tab:1', async () => 'done', { id: 'write-fails' })).resolves.toBe(
      'done',
    )
    await flush(0)
    expect(queue.diagnostics()).toMatchObject({ lastPersistError: 'quota exceeded' })
    expect(queue.list()).toEqual([
      expect.objectContaining({ id: 'write-fails', state: 'completed' }),
    ])
  })

  test('recovers after a storage write failure on the next scheduled write', async () => {
    const stored: Record<string, unknown> = {}
    let writes = 0
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        writes += 1
        if (writes === 1) throw new Error('quota exceeded')
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    queue.recordFailure({ id: 'before-recovery', key: 'tab:1', command: 'click', error: 'first' })
    await flush(0)
    expect(queue.diagnostics()).toMatchObject({
      lastPersistError: 'quota exceeded',
      lastPersistedAt: null,
    })

    queue.recordFailure({ id: 'after-recovery', key: 'tab:1', command: 'click', error: 'second' })
    await flush(0)
    expect(queue.diagnostics().lastPersistError).toBeNull()
    expect(queue.diagnostics().lastPersistedAt).toBeString()
    expect(stored['autobrowser.command-history.v1']).toMatchObject({
      failures: [
        expect.objectContaining({ id: 'before-recovery' }),
        expect.objectContaining({ id: 'after-recovery' }),
      ],
    })

    // 写失败后队列仍然可用，后续命令结果与持久化都不受影响
    await expect(
      queue.enqueue('tab:1', async () => 'done', { id: 'after-recovery-command' }),
    ).resolves.toBe('done')
    await flush(0)
    expect(queue.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'after-recovery-command', state: 'completed' }),
      ]),
    )
    expect(queue.diagnostics().lastPersistError).toBeNull()
  })

  test('records restore failures without breaking the queue', async () => {
    const storage = {
      get: async () => {
        throw new Error('storage unavailable')
      },
      set: async () => {},
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    // 读取历史失败要留下诊断，但队列本身仍要可用
    expect(queue.diagnostics().lastRestoreError).toBe('storage unavailable')
    await expect(queue.enqueue('tab:1', async () => 'done', { id: 'restore-fails' })).resolves.toBe(
      'done',
    )
    expect(queue.list()).toEqual([
      expect.objectContaining({ id: 'restore-fails', state: 'completed' }),
    ])
    expect(queue.diagnostics().lastRestoreError).toBe('storage unavailable')
  })

  test('restores history written before evictedIds and resultEvicted existed', async () => {
    const legacy: Record<string, unknown> = {
      'autobrowser.command-history.v1': {
        commands: Array.from({ length: 3 }, (_, index) => ({
          id: `old-${index}`,
          key: 'tab:1',
          state: 'completed',
          enqueuedAt: '2026-01-01T00:00:00.000Z',
          startedAt: '2026-01-01T00:00:00.000Z',
          deadlineAt: null,
          finishedAt: '2026-01-01T00:00:01.000Z',
          error: null,
        })),
      },
    }
    const storage = {
      get: async () => legacy,
      set: async () => {},
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    expect(queue.list().map((entry) => entry.id)).toEqual(['old-0', 'old-1', 'old-2'])
    expect(queue.wasEvicted('old-0')).toBe(false)
    expect(queue.diagnostics()).toMatchObject({
      evictedCount: 0,
      restoredCount: 3,
      lastRestoreError: null,
    })
  })

  test('persists and restores command and workspace metadata', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()
    await queue.enqueue('tab:1', async () => 'done', {
      id: 'persisted',
      command: 'fill',
      workspace: 'ai-b',
    })
    await flush(0)

    const restored = createCommandQueue({ storage })
    await restored.ready()
    expect(restored.list()).toEqual([
      expect.objectContaining({
        id: 'persisted',
        state: 'completed',
        command: 'fill',
        workspace: 'ai-b',
      }),
    ])
  })

  test('restores legacy entries that have no command or workspace metadata', async () => {
    const legacy: Record<string, unknown> = {
      'autobrowser.command-history.v1': {
        commands: [
          {
            id: 'legacy',
            key: 'tab:1',
            state: 'completed',
            enqueuedAt: '2026-01-01T00:00:00.000Z',
            startedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: null,
            finishedAt: '2026-01-01T00:00:01.000Z',
            error: null,
          },
        ],
      },
    }
    const storage = {
      get: async () => legacy,
      set: async () => {},
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    const entry = queue.list()[0]!
    expect(entry).toMatchObject({ id: 'legacy', key: 'tab:1', state: 'completed' })
    expect(entry.command).toBeUndefined()
    expect(entry.workspace).toBeUndefined()
  })

  test('records failures that never entered the FIFO without touching the command history', async () => {
    const queue = createCommandQueue()

    queue.recordFailure({
      id: 'cmd-pre-queue',
      key: 'tab:7',
      command: 'click',
      workspace: 'ai-a',
      requestedAt: '2026-11-17T07:24:24.893Z',
      receivedAt: '2026-11-17T07:24:24.900Z',
      error: 'page has an open confirm dialog',
      errorCode: 'MODAL_OPEN',
    })

    // 失败历史独立保存，不进命令历史（command list 的语义不变）
    expect(queue.list()).toEqual([])
    expect(queue.failures()).toEqual([
      expect.objectContaining({
        id: 'cmd-pre-queue',
        key: 'tab:7',
        command: 'click',
        workspace: 'ai-a',
        state: 'failed',
        error: 'page has an open confirm dialog',
        errorCode: 'MODAL_OPEN',
        requestedAt: '2026-11-17T07:24:24.893Z',
        receivedAt: '2026-11-17T07:24:24.900Z',
      }),
    ])
    expect(queue.failures()[0]?.finishedAt).toBeString()
    expect(queue.wasEvicted('cmd-pre-queue')).toBe(false)
  })

  test('bounds the failure history and reports evicted ids', async () => {
    const queue = createCommandQueue()
    for (let index = 0; index < 205; index += 1) {
      queue.recordFailure({ id: `fail-${index}`, key: 'tab:1', command: 'click', error: 'boom' })
    }

    expect(queue.failures()).toHaveLength(200)
    expect(queue.failures()[0]?.id).toBe('fail-5')
    expect(queue.wasEvicted('fail-0')).toBe(true)
    expect(queue.wasEvicted('fail-5')).toBe(false)
  })

  test('coalesces synchronous failure records into one full storage write', async () => {
    const stored: Record<string, unknown> = {}
    let writes = 0
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        writes += 1
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    queue.recordFailure({ id: 'fail-1', key: 'tab:1', command: 'click', error: 'first' })
    queue.recordFailure({ id: 'fail-2', key: 'tab:1', command: 'click', error: 'second' })
    queue.recordFailure({ id: 'fail-3', key: 'tab:1', command: 'click', error: 'third' })
    expect(writes).toBe(0)
    await flush(0)

    expect(writes).toBe(1)
    const persisted = stored['autobrowser.command-history.v1'] as {
      commands: unknown[]
      failures: unknown[]
      evictedIds: string[]
      evictedCount: number
    }
    expect(persisted.commands).toEqual([])
    expect(persisted.failures).toEqual(queue.failures())
    expect((persisted.failures as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      'fail-1',
      'fail-2',
      'fail-3',
    ])
    expect(persisted.evictedIds).toEqual([])
    expect(persisted.evictedCount).toBe(0)
    expect(queue.diagnostics().lastPersistError).toBeNull()
    expect(queue.diagnostics().lastPersistedAt).toBeString()
  })

  test('defers writes until restoration completes so early failures keep stored history', async () => {
    const gate = createDeferred()
    const stored: Record<string, unknown> = {
      'autobrowser.command-history.v1': {
        commands: [
          {
            id: 'old1',
            key: 'tab:1',
            command: 'snapshot',
            state: 'completed',
            enqueuedAt: '2026-01-01T00:00:00.000Z',
            startedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: null,
            finishedAt: '2026-01-01T00:00:01.000Z',
            error: null,
          },
        ],
        failures: [],
        evictedIds: ['old-evicted-1', 'old-evicted-2'],
        evictedCount: 9,
      },
    }
    const writes: Array<Record<string, unknown>> = []
    const storage = {
      get: async () => {
        await gate.promise
        return stored
      },
      set: async (items: Record<string, unknown>) => {
        writes.push(items)
      },
    }
    // 模拟 SW 刚启动、storage.get 仍挂起：故意不等待 queue.ready() 就直接记入队前失败
    const queue = createCommandQueue({ storage })
    queue.recordFailure({
      id: 'fail1',
      key: 'tab:2',
      command: 'click',
      error: 'page has an open confirm dialog',
      errorCode: 'MODAL_OPEN',
    })
    await flush(0)
    // 恢复完成前不得落盘：此时快照里的空 history/evictedIds 会覆盖磁盘上的旧历史
    expect(writes).toEqual([])

    gate.resolve()
    await queue.ready()
    await flush(0)

    expect(writes).toHaveLength(1)
    const payload = writes[0]!['autobrowser.command-history.v1'] as {
      commands: Array<{ id: string }>
      failures: Array<{ id: string }>
      evictedIds: string[]
      evictedCount: number
    }
    // 最终落盘同时保留旧命令历史、旧淘汰记录与新失败
    expect(payload.commands.map((entry) => entry.id)).toEqual(['old1'])
    expect(payload.failures.map((entry) => entry.id)).toEqual(['fail1'])
    expect(payload.evictedIds).toEqual(['old-evicted-1', 'old-evicted-2'])
    expect(payload.evictedCount).toBe(9)
    expect(queue.list().map((entry) => entry.id)).toEqual(['old1'])
    expect(queue.failures().map((entry) => entry.id)).toEqual(['fail1'])
    expect(queue.wasEvicted('old-evicted-1')).toBe(true)
  })

  test('still persists an early failure after a failed storage restore', async () => {
    const gate = createDeferred()
    const writes: Array<Record<string, unknown>> = []
    const storage = {
      get: async (): Promise<Record<string, unknown>> => {
        await gate.promise
        throw new Error('storage unavailable')
      },
      set: async (items: Record<string, unknown>) => {
        writes.push(items)
      },
    }
    const queue = createCommandQueue({ storage })
    queue.recordFailure({ id: 'fail-1', key: 'tab:1', command: 'click', error: 'boom' })
    gate.resolve()
    await queue.ready()
    await flush(0)

    // 读取失败只进诊断：写入照常进行，不能因为等待恢复而卡死
    expect(queue.diagnostics().lastRestoreError).toBe('storage unavailable')
    expect(writes).toHaveLength(1)
    const payload = writes[0]!['autobrowser.command-history.v1'] as {
      failures: Array<{ id: string }>
    }
    expect(payload.failures.map((entry) => entry.id)).toEqual(['fail-1'])
    await expect(
      queue.enqueue('tab:1', async () => 'done', { id: 'after-failed-restore' }),
    ).resolves.toBe('done')
    await flush(0)
  })

  test('coalesces changes during an in-flight write into one trailing latest snapshot', async () => {
    const stored: Record<string, unknown> = {}
    const gate = createDeferred()
    const firstWriteStarted = createDeferred()
    let writes = 0
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        writes += 1
        if (writes === 1) {
          firstWriteStarted.resolve()
          await gate.promise
        }
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    queue.recordFailure({ id: 'first', key: 'tab:1', command: 'click', error: 'first' })
    await firstWriteStarted.promise
    expect(writes).toBe(1)

    // 首次写入被阻塞期间继续变更：只能标 dirty，不能并发触发写入
    queue.recordFailure({ id: 'second', key: 'tab:1', command: 'click', error: 'second' })
    await queue.enqueue('tab:1', async () => 'done', { id: 'queued', command: 'click' })
    queue.recordFailure({ id: 'third', key: 'tab:1', command: 'click', error: 'third' })
    queue.recordFailure({ id: 'fourth', key: 'tab:1', command: 'click', error: 'fourth' })
    await flush(0)
    expect(writes).toBe(1)

    gate.resolve()
    await flush(0)

    expect(writes).toBe(2)
    const persisted = stored['autobrowser.command-history.v1'] as {
      commands: unknown[]
      failures: unknown[]
      evictedIds: string[]
      evictedCount: number
    }
    // trailing 写入的是执行点最新完整快照，与内存中的 list()/failures() 一致
    expect(persisted.commands).toEqual(queue.list())
    expect(persisted.failures).toEqual(queue.failures())
    expect((persisted.failures as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
      'first',
      'second',
      'third',
      'fourth',
    ])
    expect(persisted.commands).toEqual([
      expect.objectContaining({ id: 'queued', state: 'completed' }),
    ])
    expect(persisted.evictedIds).toEqual([])
    expect(persisted.evictedCount).toBe(0)
    expect(queue.diagnostics().lastPersistError).toBeNull()
  })

  test('persists and restores the failure history', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()
    queue.recordFailure({
      id: 'cmd-failed',
      key: 'tab:3',
      command: 'tab.select',
      error: 'tab not found: t99',
      errorCode: 'STALE_TAB_HANDLE',
    })
    await flush(0)

    const restored = createCommandQueue({ storage })
    await restored.ready()
    expect(restored.failures()).toEqual([
      expect.objectContaining({
        id: 'cmd-failed',
        key: 'tab:3',
        command: 'tab.select',
        state: 'failed',
        errorCode: 'STALE_TAB_HANDLE',
      }),
    ])
    // 失败历史不混进命令历史
    expect(restored.list()).toEqual([])
  })

  test('restores terminal history and marks pre-restart work as interrupted', async () => {
    const stored: Record<string, unknown> = {
      'autobrowser.command-history.v1': {
        commands: [
          {
            id: 'before-restart',
            key: 'tab:1',
            state: 'running',
            enqueuedAt: '2026-01-01T00:00:00.000Z',
            startedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: null,
            finishedAt: null,
            error: null,
          },
          {
            id: 'late-before-restart',
            key: 'tab:1',
            state: 'completed_late',
            enqueuedAt: '2026-01-01T00:00:00.000Z',
            startedAt: '2026-01-01T00:00:00.000Z',
            deadlineAt: null,
            finishedAt: '2026-01-01T00:00:01.000Z',
            error: null,
            result: { preserved: true },
          },
        ],
      },
    }
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()

    expect(queue.list()).toEqual([
      expect.objectContaining({ id: 'before-restart', state: 'interrupted' }),
      expect.objectContaining({
        id: 'late-before-restart',
        state: 'completed_late',
        result: { preserved: true },
      }),
    ])

    await expect(queue.enqueue('tab:1', async () => 'done', { id: 'after-restart' })).resolves.toBe(
      'done',
    )
    await queue.ready()
    await flush(0)
    const restored = createCommandQueue({ storage })
    await restored.ready()
    expect(restored.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'before-restart', state: 'interrupted' }),
        expect.objectContaining({ id: 'after-restart', state: 'completed' }),
      ]),
    )
  })

  test('removes a queued task when its parent signal aborts before it starts', async () => {
    const queue = createCommandQueue()
    let releaseBlocker!: () => void
    const blocker = queue.enqueue(
      'tab:1',
      () =>
        new Promise<void>((resolve) => {
          releaseBlocker = resolve
        }),
      { id: 'blocker' },
    )
    const parent = new AbortController()
    let ran = false
    const queued = queue.enqueue(
      'tab:1',
      async () => {
        ran = true
        return 'x'
      },
      { id: 'child', parentSignal: parent.signal },
    )
    parent.abort()
    await expect(queued).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(ran).toBe(false)
    expect(queue.list().some((entry) => entry.id === 'child' && entry.state === 'queued')).toBe(
      false,
    )
    expect(queue.list().find((entry) => entry.id === 'child')?.error).toBe(
      'parent command cancelled while queued',
    )
    releaseBlocker()
    await blocker
  })

  test('aborts a running task context when its parent signal aborts', async () => {
    const queue = createCommandQueue()
    const parent = new AbortController()
    let context!: Parameters<Parameters<typeof queue.enqueue>[1]>[0]
    let finish!: () => void
    const pending = queue.enqueue(
      'tab:1',
      async (taskContext) => {
        context = taskContext
        await new Promise<void>((resolve) => {
          finish = resolve
        })
      },
      { id: 'running-child', parentSignal: parent.signal },
    )
    await flush(0)
    expect(context.cancelled).toBe(false)
    parent.abort()
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(context.cancelled).toBe(true)
    expect(context.signal.aborted).toBe(true)
    finish()
  })

  test('rejects without executing when the parent signal is already aborted', async () => {
    const queue = createCommandQueue()
    const parent = new AbortController()
    parent.abort()
    let ran = false
    await expect(
      queue.enqueue(
        'tab:1',
        async () => {
          ran = true
          return 'x'
        },
        { id: 'never', parentSignal: parent.signal },
      ),
    ).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(ran).toBe(false)
    expect(queue.list().some((entry) => entry.id === 'never' && entry.state === 'cancelled')).toBe(
      true,
    )
  })

  test('a later parent abort after completion does not affect other tasks or leak signal state', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const queue = createCommandQueue({ storage })
    await queue.ready()
    const parent = new AbortController()
    await expect(
      queue.enqueue('tab:1', async () => 'done', {
        id: 'finished-child',
        parentSignal: parent.signal,
      }),
    ).resolves.toBe('done')
    await flush(0)
    const next = queue.enqueue('tab:1', async () => 'unrelated', { id: 'unrelated' })
    parent.abort()
    await expect(next).resolves.toBe('unrelated')
    await flush(0)

    const persisted = stored['autobrowser.command-history.v1']
    const text = JSON.stringify(persisted)
    expect(text).not.toContain('signal')
    expect(text).not.toContain('parentSignal')
    expect(text).toContain('finished-child')
    const commands = (persisted as { commands?: unknown }).commands
    expect(JSON.parse(JSON.stringify(commands))).toEqual(commands)
    for (const entry of commands as Array<Record<string, unknown>>) {
      expect(entry).not.toHaveProperty('task')
      expect(entry).not.toHaveProperty('operation')
      expect(entry).not.toHaveProperty('parentSignal')
    }
  })
})
