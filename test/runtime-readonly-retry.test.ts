import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRuntime } from '../src/node/runtime.js'
import { stub } from './test-doubles.js'

function openSocket(send: (message: Record<string, unknown>) => void) {
  return stub<Bun.ServerWebSocket<{}>>({
    readyState: WebSocket.OPEN,
    send(payload: string) {
      send(JSON.parse(payload) as Record<string, unknown>)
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
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('timed out waiting for condition')
}

describe('runtime read-only reconnect retry', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) {
      runtime.detachExtension()
      await runtime.persist()
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createTestRuntime() {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-retry-test-'))
    tempDirs.push(homeDir)
    const runtime = await createRuntime({
      homeDir,
      requestTimeoutMs: 500,
      heartbeatTimeoutMs: 0,
    })
    runtimes.push(runtime)
    return runtime
  }

  test('retries snapshot once on a new connection and records disconnect diagnostics', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first, { extensionId: 'extension-one' })

    const outcome = runtime.dispatchCommand('snapshot')
    await waitFor(() => firstCommands.length === 1)
    runtime.detachExtension(first, {
      reason: 'socket-closed',
      closeCode: 1006,
      closeReason: 'abnormal closure',
    })

    const statusCommands: Array<Record<string, unknown>> = []
    const retryCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      if (message.command === 'command') {
        statusCommands.push(message)
        // 恢复查询没找到迟到结果，随后才允许按白名单重试 snapshot。
        respond(runtime, message.id, { commands: [] })
        return
      }
      retryCommands.push(message)
      respond(runtime, message.id, { elements: [] })
    })
    runtime.attachExtension(second, { extensionId: 'extension-two' })

    await expect(outcome).resolves.toEqual({ elements: [] })
    expect(firstCommands).toHaveLength(1)
    expect(statusCommands).toHaveLength(1)
    expect(statusCommands[0]?.args).toEqual({
      action: 'status',
      commandId: firstCommands[0]?.id,
    })
    expect(retryCommands).toHaveLength(1)
    expect(retryCommands[0]?.id).not.toBe(firstCommands[0]?.id)
    expect(runtime.snapshot().snapshot).toMatchObject({
      connectionGeneration: 2,
      extension: { connectionGeneration: 2 },
      lastDisconnect: {
        reason: 'socket-closed',
        closeCode: 1006,
        closeReason: 'abnormal closure',
        connectionGeneration: 1,
      },
    })
  })

  test('recovers a completed_late click result without replaying the click', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first)

    const outcome = runtime.dispatchCommand('click', { selector: '#submit' })
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      secondCommands.push(message)
      if (message.command === 'command') {
        respond(runtime, message.id, {
          commands: [
            {
              id: originalId,
              state: 'completed_late',
              result: { clicked: true },
            },
          ],
        })
      }
    })
    runtime.attachExtension(second)

    await expect(outcome).resolves.toEqual({ clicked: true })
    // 原 click 只发送一次；新连接只收到 status 查询，没有重放 click。
    expect(firstCommands).toHaveLength(1)
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]?.command).toBe('command')
    expect(secondCommands[0]?.args).toEqual({ action: 'status', commandId: originalId })
    expect(runtime.snapshot().snapshot.lastSuccessAt).toEqual(expect.any(String))
  })

  test('recovers a completed_late result whose value is null', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first)

    const outcome = runtime.dispatchCommand('click', { selector: '#submit' })
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      secondCommands.push(message)
      if (message.command === 'command') {
        // result 明确存在且为 null；必须按字段存在恢复，不能当成“结果已淘汰”。
        respond(runtime, message.id, {
          commands: [{ id: originalId, state: 'completed_late', result: null }],
        })
      }
    })
    runtime.attachExtension(second)

    await expect(outcome).resolves.toBeNull()
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]?.args).toEqual({ action: 'status', commandId: originalId })
  })

  test('does not replay a click when status has no history for its id', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first)

    const outcome = runtime.dispatchCommand('click', { selector: '#submit' })
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      secondCommands.push(message)
      if (message.command === 'command') {
        respond(runtime, message.id, { commands: [] })
      }
    })
    runtime.attachExtension(second)

    await expect(outcome).rejects.toMatchObject({
      code: 'COMMAND_EXECUTION_UNKNOWN',
      details: {
        commandId: originalId,
        lastDisconnect: { reason: 'disconnected', connectionGeneration: 1 },
      },
    })
    expect(firstCommands).toHaveLength(1)
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]?.command).toBe('command')
    expect(secondCommands[0]?.args).toEqual({ action: 'status', commandId: originalId })
    // 恢复查询本身成功返回空历史，不代表原命令成功。
    expect(runtime.snapshot().snapshot.lastSuccessAt).toBeNull()
  })

  test('keeps the previous lastSuccessAt when recovery finds no result', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type !== 'command') return
      firstCommands.push(message)
      if (message.command === 'snapshot') {
        respond(runtime, message.id, { elements: [] })
      }
    })
    runtime.attachExtension(first)

    await runtime.dispatchCommand('snapshot')
    const previousSuccessAt = runtime.snapshot().snapshot.lastSuccessAt
    expect(previousSuccessAt).toEqual(expect.any(String))
    // 拉开时间差，确保恢复查询若误写成功时间会产生可观察变化。
    await new Promise((resolve) => setTimeout(resolve, 10))

    const outcome = runtime.dispatchCommand('click', { selector: '#submit' })
    await waitFor(() => firstCommands.filter((message) => message.command === 'click').length === 1)
    const clickId = String(firstCommands.find((message) => message.command === 'click')?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      secondCommands.push(message)
      if (message.command === 'command') {
        respond(runtime, message.id, { commands: [] })
      }
    })
    runtime.attachExtension(second)

    await expect(outcome).rejects.toMatchObject({
      code: 'COMMAND_EXECUTION_UNKNOWN',
      details: { commandId: clickId },
    })
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]?.command).toBe('command')
    expect(runtime.snapshot().snapshot.lastSuccessAt).toBe(previousSuccessAt)
  })

  test('retries read_page once on a new connection (descriptor readonlyAllowed)', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first, { extensionId: 'extension-one' })

    const outcome = runtime.dispatchCommand('read_page')
    await waitFor(() => firstCommands.length === 1)
    runtime.detachExtension(first, { reason: 'socket-closed', closeCode: 1006 })

    const retryCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      if (message.command === 'command') {
        respond(runtime, message.id, { commands: [] })
        return
      }
      retryCommands.push(message)
      respond(runtime, message.id, { content: 'page text' })
    })
    runtime.attachExtension(second, { extensionId: 'extension-two' })

    await expect(outcome).resolves.toEqual({ content: 'page text' })
    expect(retryCommands).toHaveLength(1)
    expect(retryCommands[0]?.command).toBe('read_page')
    expect(retryCommands[0]?.id).not.toBe(firstCommands[0]?.id)
  })

  test('never replays find when its action has side effects', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first, { extensionId: 'extension-one' })

    const outcome = runtime.dispatchCommand('find', {
      action: 'click',
      strategy: 'text',
      query: 'Submit',
    })
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    runtime.detachExtension(first)

    const secondCommands: Array<Record<string, unknown>> = []
    const second = openSocket((message) => {
      if (message.type !== 'command') return
      secondCommands.push(message)
      if (message.command === 'command') {
        respond(runtime, message.id, { commands: [] })
      }
    })
    runtime.attachExtension(second, { extensionId: 'extension-two' })

    await expect(outcome).rejects.toMatchObject({
      code: 'COMMAND_EXECUTION_UNKNOWN',
      details: { commandId: originalId },
    })
    expect(secondCommands).toHaveLength(1)
    expect(secondCommands[0]?.command).toBe('command')
    expect(secondCommands[0]?.args).toEqual({ action: 'status', commandId: originalId })
  })

  test('only sends the status recovery query when the sender was replaced', async () => {
    const runtime = await createTestRuntime()
    const firstCommands: Array<Record<string, unknown>> = []
    const first = openSocket((message) => {
      if (message.type === 'command') firstCommands.push(message)
    })
    runtime.attachExtension(first, { extensionId: 'extension-one' })

    const outcome = runtime.dispatchCommand('snapshot')
    await waitFor(() => firstCommands.length === 1)
    const originalId = String(firstCommands[0]?.id)
    const replacementCommands: Array<Record<string, unknown>> = []
    runtime.attachExtension(
      openSocket((message) => {
        if (message.type !== 'command') return
        replacementCommands.push(message)
        if (message.command === 'command') {
          respond(runtime, message.id, { commands: [] })
        }
      }),
      {
        extensionId: 'extension-two',
      },
    )

    await expect(outcome).rejects.toMatchObject({
      code: 'COMMAND_EXECUTION_UNKNOWN',
      details: { lastDisconnect: { reason: 'replaced' } },
    })
    // 恢复查询本身只读，replaced 后仍允许；原 snapshot 绝不重放。
    expect(replacementCommands).toHaveLength(1)
    expect(replacementCommands[0]?.command).toBe('command')
    expect(replacementCommands[0]?.args).toEqual({ action: 'status', commandId: originalId })
    expect(replacementCommands.some((message) => message.command === 'snapshot')).toBe(false)
  })
})
