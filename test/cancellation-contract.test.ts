import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createCommandQueue,
  type CommandExecutionContext,
} from '../extension/background/command-queue.js'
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
  afterEach(() => {
    setSystemTime()
  })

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

  test('a queued command exactly at its deadline is cancelled before execution', async () => {
    const fixed = Date.parse('2026-01-01T00:00:00.000Z')
    setSystemTime(new Date(fixed))
    const queue = createCommandQueue()
    let ran = false

    const pending = queue.enqueue(
      'tab:1',
      async () => {
        ran = true
      },
      { id: 'at-deadline', deadlineAt: new Date(fixed).toISOString() },
    )

    await expect(pending).rejects.toMatchObject({
      code: 'COMMAND_CANCELLED',
      message: 'command at-deadline cancelled: deadline elapsed before execution',
    })
    expect(ran).toBe(false)
    expect(queue.list()).toContainEqual(
      expect.objectContaining({
        id: 'at-deadline',
        state: 'cancelled',
        error: 'deadline elapsed before execution',
      }),
    )
  })

  test('operation context deadline at exact boundary aborts only the signal', async () => {
    const fixed = Date.parse('2026-01-01T00:00:00.000Z')
    setSystemTime(new Date(fixed))
    const operation = createOperationContext('boundary', new Date(fixed).toISOString())
    expect(operation.context.cancelled).toBe(false)

    await Bun.sleep(5)
    expect(operation.context.cancelled).toBe(true)
    expect(() => operation.context.throwIfCancelled()).toThrow(
      'command boundary cancelled: deadline elapsed',
    )
    operation.dispose()
  })

  test('running deadline aborts the signal without settling the queue item', async () => {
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
      },
    )
    await waitFor(() => context !== undefined)
    await Bun.sleep(40)
    expect(context.cancelled).toBe(true)
    expect(() => context.throwIfCancelled()).toThrow('deadline elapsed')
    // 现状差异：deadline 只 abort context.signal，队列项仍保持 running，等任务自己返回。
    expect(queue.list()).toContainEqual(
      expect.objectContaining({ id: 'deadline-running', state: 'running' }),
    )
    expect(finished).toBe(false)

    taskGate.resolve()
    await expect(pending).resolves.toBe('late')
    await Bun.sleep(0)
    // 任务未检查取消就返回：记为 completed，而不是 cancelled/failed。
    expect(queue.list()).toContainEqual(
      expect.objectContaining({ id: 'deadline-running', state: 'completed' }),
    )
  })

  test('a queued command behind a blocker is not cancelled until the blocker finishes', async () => {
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

    // 现状差异：队尾项的 deadline 要等它排到队首时才检查，过期期间仍显示 queued。
    expect(queue.list()).toContainEqual(
      expect.objectContaining({ id: 'expired-queued', state: 'queued' }),
    )

    blockerGate.resolve()
    await blocker
    expect(await outcome).toMatchObject({
      code: 'COMMAND_CANCELLED',
      message: 'command expired-queued cancelled: deadline elapsed before execution',
    })
    expect(ran).toBe(false)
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
