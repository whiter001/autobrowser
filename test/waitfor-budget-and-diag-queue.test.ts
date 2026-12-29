import { describe, expect, test } from 'bun:test'
import {
  getCommandRequestBudgetMs,
  resolveCommandExecutionPlan,
} from '../src/core/command-budget.js'
import { NAVIGATION_DEFAULT_TIMEOUT_MS } from '../src/core/timeouts.js'
import { createToolError } from '../src/core/tool-error.js'
import type { PageObserveDomain } from '../extension/background/command-domains.js'
import {
  classifyCommandControl,
  planCommandQueue,
  resolveBatchQueueKey,
} from '../extension/background/command-router/queue.js'
import { createWaitHandler } from '../extension/background/handlers/wait.js'
import { waitForPageCondition } from '../extension/background/page-observe-wait-condition.js'
import { createExtensionState } from '../extension/background/state.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stub } from './test-doubles.js'

describe('waitFor navigation budget', () => {
  test('default goto/open --wait-for budget is navigation timeout * 2 + transport allowance', () => {
    for (const command of ['goto', 'open']) {
      const plan = resolveCommandExecutionPlan(command, {
        url: 'https://example.com',
        waitFor: 'text',
        text: 'Ready',
      })
      expect(plan.budgetMs).toBe(NAVIGATION_DEFAULT_TIMEOUT_MS * 2 + 5_000)
      expect(plan.budgetMs).toBe(65_000)
      expect(plan.budgetMs).not.toBe(205_000)
      // 未传 timeoutMs 仍标记 timeoutMs 使用了默认值，但不再触发 100s 顶层下限
      expect(plan.defaultsApplied).toContain('timeoutMs')
      expect(plan.defaultsApplied).not.toContain('requestTimeoutMs')
    }
    expect(
      getCommandRequestBudgetMs('goto', {
        url: 'https://example.com',
        waitFor: 'selector',
        selector: '#ready',
      }),
    ).toBe(65_000)
  })

  test('explicit timeoutMs still scales by waitFor multiplier plus transport allowance', () => {
    expect(
      resolveCommandExecutionPlan('goto', {
        url: 'https://example.com',
        waitFor: 'text',
        text: 'x',
        timeoutMs: 60_000,
      }).budgetMs,
    ).toBe(60_000 * 2 + 5_000)
    expect(
      getCommandRequestBudgetMs('open', {
        url: 'https://example.com',
        waitFor: 'url',
        waitUrl: '#ready',
        timeoutMs: 897_500,
      }),
    ).toBe(1_800_000)
    expect(() =>
      getCommandRequestBudgetMs('goto', {
        url: 'https://example.com',
        waitFor: 'url',
        waitUrl: '#ready',
        timeoutMs: 897_501,
      }),
    ).toThrow(/897500.*2x/)
  })

  test('batch sub-steps use the same default waitFor budget without the 100s floor', () => {
    const plan = resolveCommandExecutionPlan('batch', {
      steps: [
        { command: 'goto', args: { url: 'https://example.com', waitFor: 'text', text: 'a' } },
        {
          command: 'open',
          args: { url: 'https://example.com', waitFor: 'selector', selector: '#b' },
        },
      ],
    })
    expect(plan.budgetMs).toBe(2 * 65_000)
  })

  test('extension goto/open/reload waitFor defaults to the navigation timeout (30s)', async () => {
    const { router, waitSelectorCalls, waitUrlCalls } = createMinimalRouter()
    await router.handleCommand({
      command: 'goto',
      args: { url: 'https://example.com', waitFor: 'selector', selector: '#ready' },
    })
    await router.handleCommand({
      command: 'open',
      args: { url: 'https://example.com', waitFor: 'url', waitUrl: '#ready' },
    })
    await router.handleCommand({
      command: 'reload',
      args: { waitFor: 'selector', selector: '#ready' },
    })
    expect(waitSelectorCalls.map((call) => call.timeout)).toEqual([
      NAVIGATION_DEFAULT_TIMEOUT_MS,
      NAVIGATION_DEFAULT_TIMEOUT_MS,
    ])
    expect(waitUrlCalls.map((call) => call.timeout)).toEqual([NAVIGATION_DEFAULT_TIMEOUT_MS])
  })
})

function planFor(command: string, args: { action?: string; subaction?: string } = {}) {
  const classification = classifyCommandControl(command, args.action ?? '', args.subaction ?? '')
  return planCommandQueue({
    command,
    requestId: 'req-1',
    skipQueue: undefined,
    controlCommand: classification.controlCommand,
    networkControl: classification.networkControl,
    diagnosticRead: classification.diagnosticRead,
    batchQueueKey: null,
    tabId: 1,
    resolveCommandQueueKey: (tabTarget) => `tab:${String(tabTarget)}`,
    avoidQueueKey: undefined,
  })
}

describe('read-only diagnostic commands bypass the tab FIFO', () => {
  test('classifyCommandControl marks console/errors/network requests as diagnosticRead', () => {
    expect(classifyCommandControl('console', '', '').diagnosticRead).toBe(true)
    expect(classifyCommandControl('errors', '', '').diagnosticRead).toBe(true)
    expect(classifyCommandControl('network', 'requests', '').diagnosticRead).toBe(true)
    expect(classifyCommandControl('network', 'request', '').diagnosticRead).toBe(true)
    expect(classifyCommandControl('network', 'route', '').diagnosticRead).toBe(false)
    expect(classifyCommandControl('goto', '', '').diagnosticRead).toBe(false)
  })

  test('planCommandQueue skips diagnostics but still queues page commands and route changes', () => {
    for (const command of ['console', 'errors']) {
      expect(planFor(command).runsInQueue).toBe(false)
    }
    for (const action of ['requests', 'request']) {
      expect(planFor('network', { action }).runsInQueue).toBe(false)
    }
    expect(planFor('goto').runsInQueue).toBe(true)
    expect(planFor('click').runsInQueue).toBe(true)
    expect(planFor('wait').runsInQueue).toBe(true)
    expect(planFor('network', { action: 'route' }).runsInQueue).toBe(true)
  })

  test('resolveBatchQueueKey skips diagnosticRead steps when deriving the batch key', () => {
    const state = createExtensionState(9222)
    state.targeting.targetTabId = 9
    const keyWith = (diagnosticStep: Record<string, unknown>) =>
      resolveBatchQueueKey(
        state,
        { steps: [diagnosticStep, { command: 'click', args: { selector: '#x', tabId: 5 } }] },
        null,
      )

    expect(keyWith({ command: 'console', args: {} })).toBe('tab:5')
    expect(keyWith({ command: 'errors', args: {} })).toBe('tab:5')
    expect(keyWith({ command: 'network', args: { action: 'requests' } })).toBe('tab:5')
    // 修改路由仍占用目标 tab：显式 tabId 9 与 click 的 tabId 5 跨 tab → default
    expect(keyWith({ command: 'network', args: { action: 'route', tabId: 9 } })).toBe('default')
    // 只有诊断步骤的 batch 不占用 tab FIFO，落 default
    expect(resolveBatchQueueKey(state, { steps: [{ command: 'console', args: {} }] }, null)).toBe(
      'default',
    )
  })

  test('diagnostics run immediately while a long wait holds tab:<id> FIFO', async () => {
    let releaseWait!: () => void
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    let waitStarted!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    const { router, snapshotCalls } = createMinimalRouter({
      waitWithTimeout: async () => {
        waitStarted()
        await waitGate
      },
    })

    const waitPromise = router.handleCommand({
      command: 'wait',
      id: 'long-wait',
      args: { tabId: 1, type: 'time', ms: 60_000 },
    })
    try {
      await waitStartedPromise
      for (const message of [
        { command: 'errors', args: { tabId: 1 } },
        { command: 'console', args: { tabId: 1 } },
        { command: 'network', args: { action: 'requests', tabId: 1 } },
      ]) {
        const outcome = await Promise.race([
          router.handleCommand(message).then(() => 'settled' as const),
          new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 150)),
        ])
        expect(outcome).toBe('settled')
      }
      // 普通页面命令仍按 tab:1 FIFO 排在长 wait 之后
      const queuedSnapshot = router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
      const queuedOutcome = await Promise.race([
        queuedSnapshot.then(() => 'settled' as const),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 50)),
      ])
      expect(queuedOutcome).toBe('blocked')
      expect(snapshotCalls).toHaveLength(0)
      releaseWait()
      await waitPromise
      await queuedSnapshot
      expect(snapshotCalls).toHaveLength(1)
    } finally {
      releaseWait()
    }
  })
})

describe('WAIT_NOT_CONFIRMED diagnostic hint', () => {
  test('goto --wait-for timeout keeps WAIT_NOT_CONFIRMED and adds diagnostic hint', async () => {
    const { router } = createMinimalRouter({
      waitSelector: async () => {
        throw createToolError('WAIT_NOT_CONFIRMED', 'wait selector timeout: #missing', {
          details: { timeoutMs: 30_000 },
        })
      },
    })
    const error = await router
      .handleCommand({
        command: 'goto',
        args: { url: 'https://example.com', waitFor: 'selector', selector: '#missing' },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
      suggestedAction: expect.stringContaining('errors --all-epochs'),
    })
    const suggestedAction = (error as { suggestedAction?: string }).suggestedAction ?? ''
    expect(suggestedAction).toContain('console --all-epochs')
    expect(suggestedAction).toContain('network requests --all-epochs')
    expect(suggestedAction).toContain('--timeout-ms')
    expect(suggestedAction).toContain('diagnose')
  })

  test('wait text timeout carries the same diagnostic hint', async () => {
    const pageObserve = stub<PageObserveDomain>({
      waitForText: async () =>
        await waitForPageCondition({
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: { outcome: { status: 'timeout' } },
            }
          }),
          tabId: 1,
          frameSelector: null,
          timeout: 30,
          timeoutMessage: 'wait text timeout: Missing',
          definition: { checkSource: 'return null', observeMutations: false },
        }),
    })
    const handleWait = createWaitHandler({ pageObserve })
    const error = await handleWait(1, { type: 'text', text: 'Missing', timeout: 30 }, null).catch(
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
      message: 'wait text timeout: Missing',
      suggestedAction: expect.stringContaining('errors --all-epochs'),
    })
  })

  test('cancellation and deadline errors are not rewritten into WAIT_NOT_CONFIRMED', async () => {
    for (const code of ['COMMAND_CANCELLED', 'COMMAND_DEADLINE_EXCEEDED'] as const) {
      const { router } = createMinimalRouter({
        waitSelector: async () => {
          throw createToolError(code, `${code} while waiting`)
        },
      })
      const error = await router
        .handleCommand({
          command: 'goto',
          args: { url: 'https://example.com', waitFor: 'selector', selector: '#missing' },
        })
        .catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code, message: `${code} while waiting` })
      const details = (error as { details?: Record<string, unknown> }).details ?? {}
      expect(details).not.toHaveProperty('waitType')
      expect((error as { suggestedAction?: string }).suggestedAction ?? '').not.toContain(
        'errors --all-epochs',
      )
    }
  })
})
