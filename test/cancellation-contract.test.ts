import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createCommandQueue,
  type CommandExecutionContext,
} from '../extension/background/command-queue.js'
import { serializeCommandError } from '../extension/background/errors.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import { createRuntime } from '../src/node/runtime.js'
import { stub } from './test-doubles.js'

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function openSocket(onCommand: (message: Record<string, unknown>) => void) {
  return stub<Bun.ServerWebSocket<{}>>({
    readyState: WebSocket.OPEN,
    send(payload: string) {
      const message = JSON.parse(payload) as Record<string, unknown>
      if (message.type === 'command') onCommand(message)
      return 1
    },
    close() {},
  })
}

function respond(
  runtime: Awaited<ReturnType<typeof createRuntime>>,
  id: unknown,
  result: unknown,
): void {
  queueMicrotask(() => {
    runtime.handleExtensionMessage({ type: 'response', id, ok: true, result })
  })
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (check()) return
    await Bun.sleep(1)
  }
  throw new Error('timed out waiting for condition')
}

describe('queue cancellation and deadline contract', () => {
  test('cancels a queued command before it executes and leaves the running head intact', async () => {
    const queue = createCommandQueue()
    const headGate = createDeferred()
    let headStarted!: () => void
    const headStartedPromise = new Promise<void>((resolve) => {
      headStarted = resolve
    })

    const head = queue.enqueue(
      'tab:1',
      async () => {
        headStarted()
        await headGate.promise
        return 'head'
      },
      { id: 'head' },
    )
    await headStartedPromise

    let queuedRan = false
    const queued = queue.enqueue(
      'tab:1',
      async () => {
        queuedRan = true
        return 'queued'
      },
      { id: 'queued' },
    )
    const queuedOutcome = queued.catch((error: unknown) => error)

    expect(queue.cancel('queued')).toBe(true)
    expect(await queuedOutcome).toMatchObject({
      code: 'COMMAND_CANCELLED',
      message: 'command queued cancelled: caller deadline elapsed while queued',
    })
    expect(queuedRan).toBe(false)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'queued',
        state: 'cancelled',
        error: 'caller deadline elapsed while queued',
      }),
    )
    expect(queue.list()).toContainEqual(expect.objectContaining({ id: 'head', state: 'running' }))

    headGate.resolve()
    await expect(head).resolves.toBe('head')
  })

  test('cancels a running command, aborts its context, and keeps the late completion', async () => {
    const queue = createCommandQueue()
    const taskGate = createDeferred()
    let context!: CommandExecutionContext
    const pending = queue.enqueue(
      'tab:1',
      async (taskContext) => {
        context = taskContext
        await taskGate.promise
        return { late: true }
      },
      { id: 'running' },
    )
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => context !== undefined)
    expect(context.cancelled).toBe(false)

    expect(queue.cancel('running')).toBe(true)
    expect(await outcome).toMatchObject({
      code: 'COMMAND_CANCELLED',
      message: 'command running cancelled: caller deadline elapsed while running',
    })
    expect(context.cancelled).toBe(true)
    expect(context.signal.reason).toMatchObject({
      code: 'COMMAND_CANCELLED',
      message: 'command running cancelled: caller deadline elapsed while running',
    })
    expect(() => context.throwIfCancelled()).toThrow('caller deadline elapsed while running')
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'running',
        state: 'cancelled',
        error: 'caller deadline elapsed while running',
      }),
    )

    taskGate.resolve()
    await Bun.sleep(0)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'running',
        state: 'completed_late',
        result: { late: true },
      }),
    )
  })

  test('a queued command exactly at its deadline fails with the deadline error before execution', async () => {
    const queue = createCommandQueue()
    let ran = false
    const deadlineAt = new Date(Date.now()).toISOString()

    const pending = queue.enqueue(
      'tab:1',
      async () => {
        ran = true
      },
      { id: 'at-deadline', deadlineAt, deadlineSource: 'relay' },
    )

    await expect(pending).rejects.toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'at-deadline',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    expect(ran).toBe(false)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'at-deadline',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    )
  })

  test('deadline boundary: 1ms before the deadline still starts, then settles as failed', async () => {
    let started = false
    let queue = createCommandQueue()
    let taskGate = createDeferred()
    let deadlineAt = ''
    let outcome: Promise<unknown> = Promise.resolve()
    // 1ms 边界恰好跨毫秒刻度时会被判为到期（合法的边界竞争）；重试到落在一个刻度内，
    // 不依赖全局 fake 时间，避免污染并发测试文件。
    for (let attempt = 0; attempt < 50 && !started; attempt += 1) {
      queue = createCommandQueue()
      taskGate = createDeferred()
      deadlineAt = new Date(Date.now() + 1).toISOString()
      const pending = queue.enqueue(
        'tab:1',
        async () => {
          started = true
          await taskGate.promise
          return 'late'
        },
        {
          id: 'one-ms-before',
          deadlineAt,
        },
      )
      outcome = pending.catch((error: unknown) => error)
      if (!started) {
        taskGate.resolve()
        await outcome
      }
    }
    // 差 1ms：还没到期，允许开始执行；随后计时器到点按同一 deadline 结算。
    expect(started).toBe(true)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({ id: 'one-ms-before', state: 'running' }),
    )
    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'one-ms-before', deadlineAt, deadlineSource: 'relay' },
    })
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'one-ms-before',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    )
    taskGate.resolve()
    await Bun.sleep(0)
  })

  test('operation context deadline aborts the signal with the deadline error', async () => {
    const deadlineAt = new Date(Date.now() + 20).toISOString()
    const operation = createOperationContext('boundary', deadlineAt)
    expect(operation.context.cancelled).toBe(false)

    await Bun.sleep(30)
    expect(operation.context.cancelled).toBe(true)
    let caught: unknown
    try {
      operation.context.throwIfCancelled()
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'boundary',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    operation.dispose()
  })

  test('running deadline settles the queue item as failed, aborts the signal and leaves no zombie', async () => {
    const queue = createCommandQueue()
    const taskGate = createDeferred()
    let context!: CommandExecutionContext
    let finished = false
    const pending = queue.enqueue(
      'tab:1',
      async (taskContext) => {
        context = taskContext
        await taskGate.promise
        finished = true
        return 'late'
      },
      {
        id: 'deadline-running',
        deadlineAt: new Date(Date.now() + 20).toISOString(),
        deadlineSource: 'relay',
      },
    )
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => context !== undefined)
    // 下一个同键命令排队：deadline 结算后必须释放 FIFO，不能卡在僵尸项后面。
    const next = queue.enqueue('tab:1', async () => 'next', { id: 'after-deadline' })

    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'deadline-running',
        deadlineAt: expect.any(String),
        deadlineSource: 'relay',
      },
    })
    expect(context.cancelled).toBe(true)
    expect(context.signal.aborted).toBe(true)
    expect(() => context.throwIfCancelled()).toThrow(/exceeded its command deadline/)
    expect(await next).toBe('next')
    // 运行项转入 failed 终态，队列里没有 running 僵尸项
    expect(queue.list()).not.toContainEqual(expect.objectContaining({ state: 'running' }))
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'deadline-running',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
        deadlineSource: 'relay',
      }),
    )
    expect(finished).toBe(false)

    // 迟到结果不再改写终态（同一 commandId 只能有一个终态）
    taskGate.resolve()
    await Bun.sleep(0)
    expect(queue.list().filter((entry) => entry.id === 'deadline-running')).toEqual([
      expect.objectContaining({
        id: 'deadline-running',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    ])
    expect(queue.cancel('deadline-running')).toBe(false)
  })

  test('deadline expiry settles exactly once: late failure cannot produce a second terminal state', async () => {
    const queue = createCommandQueue()
    let rejectTask!: (error: Error) => void
    const pending = queue.enqueue(
      'tab:1',
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectTask = reject
        }),
      {
        id: 'single-terminal',
        command: 'eval',
        deadlineAt: new Date(Date.now() + 15).toISOString(),
      },
    )
    const outcome = pending.catch((error: unknown) => error)
    expect(await outcome).toMatchObject({ code: 'COMMAND_DEADLINE_EXCEEDED', retryable: false })
    const afterDeadline = queue.list()
    expect(afterDeadline).toEqual([
      expect.objectContaining({
        id: 'single-terminal',
        command: 'eval',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    ])
    rejectTask(new Error('late failure'))
    await Bun.sleep(0)
    expect(queue.list()).toEqual(afterDeadline)
    expect(queue.cancel('single-terminal')).toBe(false)
  })

  test('command deadline error has a stable shape and is never auto-replayable', async () => {
    const queue = createCommandQueue()
    const deadlineAt = new Date(Date.now() + 10).toISOString()
    const pending = queue.enqueue('tab:1', () => new Promise(() => {}), {
      id: 'shape',
      deadlineAt,
      deadlineSource: 'local-fallback',
    })
    const error = await pending.catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      message: expect.stringContaining('shape'),
      retryable: false,
      details: {
        commandId: 'shape',
        deadlineAt,
        deadlineSource: 'local-fallback',
      },
    })
    expect(serializeCommandError(error)).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'shape',
        deadlineAt,
        deadlineSource: 'local-fallback',
      },
    })
  })

  test('relay timeout cancel settles through the same deadline path as the local timer', async () => {
    const queue = createCommandQueue()
    const taskGate = createDeferred()
    let context!: CommandExecutionContext
    const pending = queue.enqueue(
      'tab:1',
      async (taskContext) => {
        context = taskContext
        await taskGate.promise
        return 'late'
      },
      {
        id: 'relay-timeout-cancel',
        command: 'eval',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        deadlineSource: 'relay',
      },
    )
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => context !== undefined)
    expect(queue.expireDeadline('relay-timeout-cancel')).toBe(true)
    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'relay-timeout-cancel', deadlineSource: 'relay' },
    })
    expect(context.cancelled).toBe(true)
    // 同一条结算路径：不会重复结算，迟到结果不改写终态
    expect(queue.expireDeadline('relay-timeout-cancel')).toBe(false)
    taskGate.resolve()
    await Bun.sleep(0)
    expect(queue.list().filter((entry) => entry.id === 'relay-timeout-cancel')).toEqual([
      expect.objectContaining({
        id: 'relay-timeout-cancel',
        command: 'eval',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
        deadlineSource: 'relay',
      }),
    ])
  })

  test('parent cancel/deadline cascades to unexecuted child steps through parentSignal', async () => {
    for (const mode of ['cancel', 'deadline'] as const) {
      const queue = createCommandQueue()
      const blockerGate = createDeferred()
      const blocker = queue.enqueue('tab:1', () => blockerGate.promise, {
        id: `blocker-${mode}`,
      })
      let childRan = false
      let laterStepRan = false
      let childOutcome: Promise<unknown> | undefined
      const parent = queue.enqueue(
        'batch',
        async (parentContext) => {
          const child = queue.enqueue(
            'tab:1',
            async () => {
              childRan = true
              return 'child'
            },
            {
              id: `child-${mode}`,
              parentSignal: parentContext.signal,
              deadlineAt: parentContext.deadlineAt,
              ...(parentContext.deadlineSource !== undefined
                ? { deadlineSource: parentContext.deadlineSource }
                : {}),
            },
          )
          childOutcome = child.catch((error: unknown) => error)
          await child
          parentContext.throwIfCancelled()
          laterStepRan = true
          return 'parent'
        },
        {
          id: `parent-${mode}`,
          ...(mode === 'deadline'
            ? {
                deadlineAt: new Date(Date.now() + 25).toISOString(),
                deadlineSource: 'relay' as const,
              }
            : {}),
        },
      )
      const parentOutcome = parent.catch((error: unknown) => error)
      await waitFor(() =>
        queue.list().some((entry) => entry.id === `child-${mode}` && entry.state === 'queued'),
      )
      if (mode === 'cancel') expect(queue.cancel(`parent-${mode}`)).toBe(true)
      expect(await parentOutcome).toMatchObject(
        mode === 'deadline'
          ? { code: 'COMMAND_DEADLINE_EXCEEDED', retryable: false }
          : { code: 'COMMAND_CANCELLED' },
      )
      expect(childOutcome).toBeDefined()
      expect(await childOutcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(childRan).toBe(false)
      expect(laterStepRan).toBe(false)
      // 父与子都不留 running/queued 僵尸项（同一 tab 上的 blocker 仍在运行属正常排队）
      expect(
        queue
          .list()
          .some(
            (entry) =>
              (entry.id === `parent-${mode}` || entry.id === `child-${mode}`) &&
              (entry.state === 'running' || entry.state === 'queued'),
          ),
      ).toBe(false)
      expect(queue.list()).toContainEqual(
        expect.objectContaining({
          id: `child-${mode}`,
          state: 'cancelled',
          error: 'parent command cancelled while queued',
        }),
      )
      blockerGate.resolve()
      await blocker
      await Bun.sleep(0)
    }
  })

  test('a queued command behind a blocker settles with the deadline error once it reaches the head', async () => {
    const queue = createCommandQueue()
    const blockerGate = createDeferred()
    const blocker = queue.enqueue('tab:1', () => blockerGate.promise, { id: 'blocker' })
    let ran = false
    const expired = queue.enqueue(
      'tab:1',
      async () => {
        ran = true
      },
      {
        id: 'expired-queued',
        deadlineAt: new Date(Date.now() + 20).toISOString(),
      },
    )
    const outcome = expired.catch((error: unknown) => error)
    await Bun.sleep(40)

    // 排队项要等排到队首才检查 deadline；过期期间仍显示 queued（队列不推进），
    // 到达队首时以统一 deadline 错误结算，而不是域取消。
    expect(queue.list()).toContainEqual(
      expect.objectContaining({ id: 'expired-queued', state: 'queued' }),
    )

    blockerGate.resolve()
    await blocker
    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'expired-queued', deadlineSource: 'relay' },
    })
    expect(ran).toBe(false)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'expired-queued',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    )
  })
})

describe('extension reload restoration contract', () => {
  test('restores running and queued commands as interrupted and accepts new commands', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      get: async () => stored,
      set: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
    }
    const first = createCommandQueue({ storage })
    await first.ready()
    const running = first.enqueue('tab:1', () => new Promise(() => {}), {
      id: 'running-before-reload',
      command: 'snapshot',
    })
    const queued = first.enqueue('tab:1', async () => 'never', {
      id: 'queued-before-reload',
      command: 'snapshot',
    })
    await Bun.sleep(5)

    const reloaded = createCommandQueue({ storage })
    await reloaded.ready()
    expect(reloaded.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'running-before-reload',
          state: 'interrupted',
          error: 'extension restarted before the command result was delivered',
        }),
        expect.objectContaining({
          id: 'queued-before-reload',
          state: 'interrupted',
          error: 'extension restarted before the command result was delivered',
        }),
      ]),
    )
    await expect(
      reloaded.enqueue('tab:1', async () => 'after-reload', { id: 'after-reload' }),
    ).resolves.toBe('after-reload')

    // 旧队列实例仍在测试进程里：主动取消以清理挂起的 Promise；重启后的历史已标记 interrupted。
    expect(first.cancel('running-before-reload')).toBe(true)
    expect(first.cancel('queued-before-reload')).toBe(true)
    await expect(running).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await expect(queued).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
  })
})

describe('relay connection disconnect and reconnect recovery contract', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = []
  const tempDirs: string[] = []

  async function createTestRuntime(requestTimeoutMs: number) {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-cancel-contract-'))
    tempDirs.push(homeDir)
    const runtime = await createRuntime({ homeDir, requestTimeoutMs, heartbeatTimeoutMs: 0 })
    runtimes.push(runtime)
    return runtime
  }

  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) {
      runtime.detachExtension()
      await runtime.persist()
    }
    await Promise.all(
      tempDirs.splice(0).map(async (dir) => {
        await rm(dir, { recursive: true, force: true })
      }),
    )
  })

  test('relay deadline timeout reports the stable non-retryable error and sends one cancel', async () => {
    const runtime = await createTestRuntime(40)
    const sent: Array<Record<string, unknown>> = []
    const socket = stub<Bun.ServerWebSocket<{}>>({
      readyState: WebSocket.OPEN,
      send(payload: string) {
        sent.push(JSON.parse(payload) as Record<string, unknown>)
        return 1
      },
    })
    runtime.attachExtension(socket)

    const error = await runtime
      .dispatchCommand('click', { selector: '#submit' })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: expect.any(String),
        command: 'click',
        deadlineAt: expect.any(String),
        deadlineSource: 'relay',
      },
    })
    const command = sent.find((message) => message.type === 'command')
    expect(command).toMatchObject({
      command: 'click',
      deadlineSource: 'relay',
      deadlineAt: expect.any(String),
    })
    expect(sent.filter((message) => message.type === 'cancel')).toEqual([
      { type: 'cancel', id: command?.id, reason: 'relay timeout' },
    ])
  })

  test('connection disconnect rejects an in-flight command as unknown without replay', async () => {
    const runtime = await createTestRuntime(100)
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => firstCommands.push(message))
    runtime.attachExtension(first)

    const outcome = runtime
      .dispatchCommand('click', { selector: '#submit' })
      .catch((error: unknown) => error)
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    expect(await outcome).toMatchObject({
      code: 'COMMAND_EXECUTION_UNKNOWN',
      details: { commandId: originalId },
    })
    expect(firstCommands).toHaveLength(1)
  })

  test('reconnect recovers a completed_late result without replaying the original command', async () => {
    const runtime = await createTestRuntime(500)
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => firstCommands.push(message))
    runtime.attachExtension(first)

    const outcome = runtime.dispatchCommand('click', { selector: '#submit' })
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      secondCommands.push(message)
      if (message.command === 'command') {
        respond(runtime, message.id, {
          commands: [
            {
              id: originalId,
              state: 'completed_late',
              result: { recovered: true },
            },
          ],
        })
      }
    })
    runtime.attachExtension(second)

    await expect(outcome).resolves.toEqual({ recovered: true })
    expect(firstCommands).toHaveLength(1)
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]).toMatchObject({
      command: 'command',
      args: { action: 'status', commandId: originalId },
    })
  })
})
