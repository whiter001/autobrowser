import { describe, expect, test } from 'bun:test'
import { createOperationContext } from '../extension/background/operation-context.js'
import { evaluateWithPageCancellation } from '../extension/background/page-observe-cancellation.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  TabInput,
} from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

interface EvaluateCall {
  tabId: TabInput
  expression: string
  options: EvaluateInTabContextOptions | undefined
}

function evaluationResult<T>(value: T) {
  return { tab: stubTab(7), response: { result: {} }, value }
}

describe('evaluateWithPageCancellation', () => {
  test('预取消不启动原 evaluate，也不发取消探针', async () => {
    const operation = createOperationContext('pre-cancelled', null)
    const calls: EvaluateCall[] = []
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
        calls.push({ tabId, expression, options })
        return evaluationResult('unexpected')
      },
    )
    operation.cancel('cancel before start')

    await expect(
      evaluateWithPageCancellation({
        evaluateInTabContext,
        tabId: 7,
        frameSelector: 'frame-1',
        context: operation.context,
        buildExpression: () => '"result"',
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(calls).toHaveLength(0)
    operation.dispose()
  })

  test('运行中取消立即返回 COMMAND_CANCELLED，探针同 tab/frame 且无 commandContext，迟到结果不交付', async () => {
    const operation = createOperationContext('running-cancel', null)
    const calls: EvaluateCall[] = []
    let operationId = ''
    let releaseOriginal!: (value: ReturnType<typeof evaluationResult<string>>) => void
    const originalGate = new Promise<ReturnType<typeof evaluationResult<string>>>((resolve) => {
      releaseOriginal = resolve
    })
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
        calls.push({ tabId, expression, options })
        if (calls.length === 1) return await originalGate
        return evaluationResult(true)
      },
    )

    const pending = evaluateWithPageCancellation<string>({
      evaluateInTabContext,
      tabId: 7,
      frameSelector: 'frame-1',
      context: operation.context,
      buildExpression: (id) => {
        operationId = id
        return '(async () => "late")()'
      },
      options: { timeoutMs: 60_000, terminateOnTimeout: false },
    })
    const outcome = pending.catch((error: unknown) => error)
    const startedAt = Date.now()
    operation.cancel('relay deadline')

    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(Date.now() - startedAt).toBeLessThan(250)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.tabId).toBe(7)
    expect(calls[0]?.options?.frameSelector).toBe('frame-1')
    expect(calls[0]?.options?.commandContext).toBe(operation.context)
    expect(calls[0]?.options?.timeoutMs).toBe(60_000)
    expect(calls[1]?.tabId).toBe(7)
    expect(calls[1]?.options?.frameSelector).toBe('frame-1')
    expect(calls[1]?.options?.commandContext).toBeUndefined()
    expect(calls[1]?.options?.timeoutMs).toBe(2_000)
    expect(calls[1]?.expression).toContain(JSON.stringify(operationId))

    releaseOriginal(evaluationResult('late'))
    await Bun.sleep(0)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    operation.dispose()
  })

  test('取消探针失败被吞掉，不覆盖取消错误也不产生未处理拒绝', async () => {
    const operation = createOperationContext('probe-failure', null)
    let calls = 0
    const evaluateInTabContext = stub<EvaluateInTabContext>(async () => {
      calls += 1
      if (calls === 1) return await new Promise<ReturnType<typeof evaluationResult>>(() => {})
      throw new Error('context destroyed')
    })
    const pending = evaluateWithPageCancellation({
      evaluateInTabContext,
      tabId: 7,
      frameSelector: null,
      context: operation.context,
      buildExpression: () => 'null',
    })

    operation.cancel('stop now')
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(0)
    expect(calls).toBe(2)
    operation.dispose()
  })

  test('abort 与原 evaluate 启动竞争时仍发探针并处理原 Promise 的迟到拒绝', async () => {
    const operation = createOperationContext('startup-race', null)
    const calls: EvaluateCall[] = []
    let rejectOriginal!: (error: Error) => void
    const original = new Promise<ReturnType<typeof evaluationResult>>((_resolve, reject) => {
      rejectOriginal = reject
    })
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
        calls.push({ tabId, expression, options })
        if (calls.length === 1) {
          operation.cancel('cancel during startup')
          return await original
        }
        return evaluationResult(true)
      },
    )
    const pending = evaluateWithPageCancellation({
      evaluateInTabContext,
      tabId: 7,
      frameSelector: 'frame-race',
      context: operation.context,
      buildExpression: () => 'null',
    })

    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.options?.frameSelector).toBe('frame-race')
    rejectOriginal(new Error('late evaluation failure'))
    await Bun.sleep(0)
    operation.dispose()
  })

  test('正常结果原样交付，每次操作使用不同 ID，完成后移除 abort listener', async () => {
    const calls: EvaluateCall[] = []
    const ids: string[] = []
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
        calls.push({ tabId, expression, options })
        return evaluationResult({ ok: true })
      },
    )
    const operation = createOperationContext('normal', null)
    const run = async () =>
      await evaluateWithPageCancellation<{ ok: boolean }>({
        evaluateInTabContext,
        tabId: 7,
        frameSelector: null,
        context: operation.context,
        buildExpression: (id) => {
          ids.push(id)
          return '({ ok: true })'
        },
      })

    const first = await run()
    const second = await run()
    expect(first.value).toEqual({ ok: true })
    expect(second.value).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/)
    expect(ids[0]).not.toBe(ids[1])
    expect(calls[0]?.expression).toContain('installPageCancellation(')
    expect(calls[0]?.expression).toContain('cleanupPageCancellation(')

    operation.cancel('after completion')
    await Bun.sleep(0)
    expect(calls).toHaveLength(2)
    operation.dispose()
  })
})
