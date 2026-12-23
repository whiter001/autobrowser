import { describe, expect, test } from 'bun:test'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { createWaitFeature } from '../extension/background/page-observe-wait.js'
import type { CommandExecutionContext } from '../extension/background/operation-types.js'
import { stub } from './test-doubles.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { createPageInput } from './fixtures/page-input-helpers.js'

describe('command router eval cancellation', () => {
  test('applies the concise result budget and leaves detailed eval without an explicit per-command byte cap', async () => {
    const { router, evalCalls } = createMinimalRouter()

    await router.handleCommand({ command: 'eval', args: { script: '1 + 1' } })
    await router.handleCommand({
      command: 'eval',
      args: { script: '1 + 1', responseFormat: 'detailed' },
    })

    expect(evalCalls.map((call) => call.maxResultBytes)).toEqual([32_768, undefined])
  })

  test('forwards eval args and pagination options to the page input domain', async () => {
    const { router, evalCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'eval',
      args: { script: 'args.keyword', args: { keyword: 'shoes' }, offset: 2, limit: 5 },
    })

    expect(evalCalls).toHaveLength(1)
    expect(evalCalls[0]).toMatchObject({
      options: { args: { keyword: 'shoes' }, offset: 2, limit: 5 },
    })
  })

  test('terminates a running eval and lets subsequent tab commands run', async () => {
    let releaseEval!: (value: unknown) => void
    let evalEntered!: () => void
    const evalStarted = new Promise<void>((resolve) => {
      evalEntered = resolve
    })
    const evalGate = new Promise((resolve) => {
      releaseEval = resolve
    })

    const { router, cdpCalls, evalCalls, snapshotCalls } = createMinimalRouter({
      evaluateScript: async () => {
        evalEntered()
        return await evalGate
      },
    })

    const evalPromise = router.handleCommand({
      command: 'eval',
      id: 'eval-running',
      args: { tabId: 1, script: 'while (true) {}' },
    })
    await evalStarted
    expect(evalCalls).toHaveLength(1)

    expect(router.cancelCommand('eval-running')).toBe(true)
    // 运行中的 eval 使用 pin 后的真实 tabId 定向中断
    expect(cdpCalls).toEqual([{ tabId: 1, method: 'Runtime.terminateExecution', params: {} }])

    // 队列已脱钩：同 tab 的后继命令无需等待被中断的 eval
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)

    releaseEval({ province: '江西', timepoints: 24 })
    await evalPromise.catch(() => {})
    await Bun.sleep(0)

    const status = await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'eval-running' },
    })
    expect(status).toMatchObject({
      commands: [
        {
          id: 'eval-running',
          state: 'completed_late',
          result: { province: '江西', timepoints: 24 },
        },
      ],
    })
  })

  test('does not terminate an eval that is still queued', async () => {
    let releaseBlocker!: () => void
    let blockerEntered!: () => void
    const blockerStarted = new Promise<void>((resolve) => {
      blockerEntered = resolve
    })
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })

    const { router, cdpCalls, evalCalls } = createMinimalRouter({
      navigateTo: async () => {
        blockerEntered()
        await blockerGate
        return { navigated: true }
      },
    })

    const blocker = router.handleCommand({
      command: 'goto',
      id: 'blocker',
      args: { tabId: 1, url: 'https://example.com' },
    })
    await blockerStarted

    const queuedEval = router.handleCommand({
      command: 'eval',
      id: 'eval-queued',
      args: { tabId: 1, script: '1 + 1' },
    })
    // 给调度完整的执行机会：eval 仍应停在队列里，未真正开始
    await Bun.sleep(5)
    expect(evalCalls).toHaveLength(0)

    const cancelled = await router.handleCommand({
      command: 'command',
      args: { action: 'cancel', commandId: 'eval-queued' },
    })
    expect(cancelled).toMatchObject({ commandId: 'eval-queued', cancelled: true })
    expect(cdpCalls).toEqual([])

    releaseBlocker()
    await blocker
    await queuedEval.catch(() => {})
  })

  test('does not terminate a cancelled non-eval command', async () => {
    let releaseBlocker!: () => void
    let blockerEntered!: () => void
    const blockerStarted = new Promise<void>((resolve) => {
      blockerEntered = resolve
    })
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })

    const { router, cdpCalls } = createMinimalRouter({
      navigateTo: async () => {
        blockerEntered()
        await blockerGate
        return { navigated: true }
      },
    })

    const blocker = router.handleCommand({
      command: 'goto',
      id: 'goto-running',
      args: { tabId: 1, url: 'https://example.com' },
    })
    await blockerStarted

    expect(router.cancelCommand('goto-running')).toBe(true)
    expect(cdpCalls).toEqual([])

    releaseBlocker()
    await blocker.catch(() => {})
  })
})

describe('command router wait cancellation', () => {
  test('cancelling a running wait releases the tab queue and never completes late', async () => {
    const { waitWithTimeout } = createWaitFeature(stub<PageObserveDependencies>({}))
    let waitStarted!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    let waitSettled!: (error: unknown) => void
    const waitSettledPromise = new Promise<unknown>((resolve) => {
      waitSettled = resolve
    })
    const { router, snapshotCalls } = createMinimalRouter({
      waitWithTimeout: async (tabId, ms, context) => {
        waitStarted()
        try {
          return await waitWithTimeout(tabId as number, ms, context)
        } catch (error) {
          waitSettled(error)
          throw error
        }
      },
    })

    const pending = router.handleCommand({
      command: 'wait',
      id: 'wait-running',
      args: { tabId: 1, type: 'time', ms: 10_000 },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(router.cancelCommand('wait-running')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    const settled = await Promise.race([
      waitSettledPromise,
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(settled).toMatchObject({ code: 'COMMAND_CANCELLED' })

    // 队列已和被取消的 wait 脱钩：同 tab 后继命令立即运行。
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)

    await Bun.sleep(20)
    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'wait-running' },
    })) as { commands: Array<Record<string, unknown>> }
    const entry = status.commands.find((command) => command.id === 'wait-running')
    expect(entry?.state).not.toBe('completed_late')
    expect(entry?.result).toBeUndefined()
  })

  test('media waitFor forwards the command context to the selector wait', async () => {
    let waitContext: CommandExecutionContext | undefined
    let waitStarted!: () => void
    let releaseWait!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    const { router } = createMinimalRouter({
      mediaList: async () => ({ media: [] }),
      waitSelector: async (_tabId, _frame, context) => {
        waitContext = context
        waitStarted()
        await waitGate
      },
    })

    const pending = router.handleCommand({
      command: 'media',
      id: 'media-wait',
      args: { tabId: 1, action: 'list', waitFor: 'article', selector: 'article' },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(waitContext?.cancelled).toBe(false)
    expect(router.cancelCommand('media-wait')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(waitContext?.cancelled).toBe(true)
    releaseWait()
    await Bun.sleep(0)
  })

  test('reload waitFor forwards the command context to the selector wait', async () => {
    let waitContext: CommandExecutionContext | undefined
    let waitStarted!: () => void
    let releaseWait!: () => void
    const waitStartedPromise = new Promise<void>((resolve) => {
      waitStarted = resolve
    })
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve
    })
    const { router } = createMinimalRouter({
      waitSelector: async (_tabId, _frame, context) => {
        waitContext = context
        waitStarted()
        await waitGate
      },
    })

    const pending = router.handleCommand({
      command: 'reload',
      id: 'reload-wait',
      args: { tabId: 1, waitFor: 'selector', selector: '#done' },
    })
    const outcome = pending.catch((error) => error)
    await waitStartedPromise
    expect(waitContext?.cancelled).toBe(false)
    expect(router.cancelCommand('reload-wait')).toBe(true)
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(waitContext?.cancelled).toBe(true)
    releaseWait()
    await Bun.sleep(0)
  })
})

describe('batch cancellation lifecycle', () => {
  for (const mode of ['cancel', 'reset', 'deadline'] as const) {
    test(`${mode} stops nested steps and retries after an in-flight operation`, async () => {
      let release!: () => void
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      let calls = 0
      const { router, navigateCalls } = createMinimalRouter({
        snapshotTab: async () => {
          calls++
          started()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          throw new Error('late failure')
        },
      })
      const pending = router.handleCommand({
        id: 'cancel-batch',
        command: 'batch',
        ...(mode === 'deadline' ? { deadlineAt: new Date(Date.now() + 40).toISOString() } : {}),
        args: {
          continueOnError: true,
          retries: 1,
          steps: [
            {
              command: 'batch',
              args: {
                continueOnError: true,
                retries: 2,
                steps: ['snapshot', { command: 'goto', args: { url: 'https://nested.example' } }],
              },
            },
            { command: 'goto', args: { url: 'https://outer.example' } },
          ],
        },
      })
      const outcome = pending.catch((error) => error)
      await entered
      if (mode === 'cancel') expect(router.cancelCommand('cancel-batch')).toBe(true)
      if (mode === 'reset') {
        await router.handleCommand({
          command: 'command',
          args: { action: 'reset', queueKey: 'default' },
        })
      }
      if (mode === 'deadline') {
        // 等 deadline 真正结算后再释放卡住的 snapshot，避免高并发下定时器晚于固定 sleep
        expect(await outcome).toMatchObject({ code: 'COMMAND_DEADLINE_EXCEEDED', retryable: false })
        release()
      } else {
        release()
        expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      }
      await Bun.sleep(10)
      expect(calls).toBe(1)
      expect(navigateCalls).toHaveLength(0)
      await expect(router.handleCommand({ command: 'status' })).resolves.toMatchObject({
        connected: true,
      })
    })
  }

  test('cancel during retry delay never starts another attempt or next step', async () => {
    let calls = 0
    const { router, navigateCalls } = createMinimalRouter({
      snapshotTab: async () => {
        calls++
        throw new Error('retry me')
      },
    })
    const pending = router.handleCommand({
      id: 'retry-delay',
      command: 'batch',
      args: {
        retries: 2,
        retryDelayMs: 40,
        continueOnError: true,
        steps: ['snapshot', { command: 'goto', args: { url: 'https://next.example' } }],
      },
    })
    const outcome = pending.catch((error) => error)
    await Bun.sleep(10)
    expect(calls).toBe(1)
    expect(router.cancelCommand('retry-delay')).toBe(true)
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(60)
    expect(calls).toBe(1)
    expect(navigateCalls).toHaveLength(0)
  })

  test('cancelled successful step cannot start the following step', async () => {
    let release!: () => void
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const { router, navigateCalls } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { done: true }
      },
    })
    const outcome = router
      .handleCommand({
        id: 'success-cancel',
        command: 'batch',
        args: {
          steps: ['snapshot', { command: 'goto', args: { url: 'https://next.example' } }],
        },
      })
      .catch((error) => error)
    await entered
    router.cancelCommand('success-cancel')
    release()
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(10)
    expect(navigateCalls).toHaveLength(0)
  })
})

describe('command router batch queue keys', () => {
  async function listCommandHistory(
    router: ReturnType<typeof createMinimalRouter>['router'],
  ): Promise<Array<Record<string, unknown>>> {
    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }
    return result.commands
  }

  test('serializes a batch on the same tab behind an external command on that tab', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const { router, clickCalls } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        if (selector === '#slow') await slowGate
        return { found: true, selector }
      },
    })

    const slow = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 5 },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow'])

    const batch = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#in-batch', tabId: 5 } }] },
    })
    // batch 排在 tab:5 FIFO 上，不能在慢命令执行窗口内交错启动
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow'])
    const stillWaiting = await Promise.race([
      batch.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 20)),
    ])
    expect(stillWaiting).toBe('waiting')

    releaseSlow()
    await Promise.all([slow, batch])
    expect(clickCalls.map((call) => call.selector)).toEqual(['#slow', '#in-batch'])
  })

  test('does not serialize batches targeting different tabs', async () => {
    const releaseBySelector = new Map<string, () => void>()
    let notifyBothStarted!: () => void
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve
    })
    let started = 0
    const { router, clickCalls } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        started += 1
        if (started === 2) notifyBothStarted()
        await new Promise<void>((resolve) => {
          releaseBySelector.set(String(selector), resolve)
        })
        return { found: true, selector }
      },
    })

    const batchA = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#a', tabId: 5 } }] },
    })
    const batchB = router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'click', args: { selector: '#b', tabId: 6 } }] },
    })
    const startedOutcome = await Promise.race([
      bothStarted.then(() => 'both'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 250)),
    ])
    expect(startedOutcome).toBe('both')
    expect(clickCalls.map((call) => String(call.selector)).sort()).toEqual(['#a', '#b'])

    for (const release of releaseBySelector.values()) release()
    await Promise.all([batchA, batchB])
  })

  test('derives the queue key from batch step targets instead of the global target tab', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.targetTabId = 9

    await router.handleCommand({
      command: 'batch',
      id: 'batch-tab-5',
      args: { steps: [{ command: 'click', args: { selector: '#x', tabId: 5 } }] },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-cross-tab',
      args: {
        steps: [
          { command: 'click', args: { selector: '#x', tabId: 5 } },
          { command: 'click', args: { selector: '#y', tabId: 6 } },
        ],
      },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-control-only',
      args: { steps: [{ command: 'status' }] },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-explicit-outer',
      args: {
        tabId: 5,
        steps: [{ command: 'click', args: { selector: '#x', tabId: 6 } }],
      },
    })
    state.targeting.tabIdsByHandle.set('t1', 7)
    await router.handleCommand({
      command: 'batch',
      id: 'batch-handle',
      args: { steps: [{ command: 'click', args: { selector: '#x', handle: 't1' } }] },
    })

    const history = await listCommandHistory(router)
    const keyOf = (id: string) => history.find((entry) => entry.id === id)?.key
    expect(keyOf('batch-tab-5')).toBe('tab:5')
    expect(keyOf('batch-cross-tab')).toBe('default')
    expect(keyOf('batch-control-only')).toBe('default')
    expect(keyOf('batch-explicit-outer')).toBe('tab:5')
    expect(keyOf('batch-handle')).toBe('tab:7')
  })

  test('runs nested batch steps without deadlocking on the outer batch queue', async () => {
    const { router, clickCalls } = createMinimalRouter()
    let timer: ReturnType<typeof setTimeout> | undefined
    let outcome: unknown
    try {
      outcome = await Promise.race([
        router.handleCommand({
          command: 'batch',
          args: {
            steps: [
              {
                command: 'batch',
                args: { steps: [{ command: 'click', args: { selector: '#nested', tabId: 5 } }] },
              },
            ],
          },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('nested batch timed out')), 2_000)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    expect(outcome).toMatchObject({ summary: { succeeded: 1, failed: 0 } })
    expect(clickCalls.map((call) => call.selector)).toEqual(['#nested'])
  })

  test('does not inherit a nested batch tabId into its steps when deriving the queue key', async () => {
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: typeof input === 'number' ? input : 9 }),
    })
    state.targeting.targetTabId = 9

    await router.handleCommand({
      command: 'batch',
      id: 'batch-nested-tab',
      args: {
        steps: [
          {
            command: 'batch',
            args: { tabId: 5, steps: [{ command: 'click', args: { selector: '#n' } }] },
          },
        ],
      },
    })
    await router.handleCommand({
      command: 'batch',
      id: 'batch-nested-explicit',
      args: {
        steps: [
          {
            command: 'batch',
            args: {
              tabId: 5,
              steps: [{ command: 'click', args: { selector: '#m', tabId: 5 } }],
            },
          },
        ],
      },
    })

    const history = await listCommandHistory(router)
    const keyOf = (id: string) => history.find((entry) => entry.id === id)?.key
    // 嵌套 batch 的 tabId 不会传给子步骤：内层 click 无显式目标时与执行一致地落到全局目标 tab 9
    expect(keyOf('batch-nested-tab')).toBe('tab:9')
    expect(clickCalls.find((call) => call.selector === '#n')?.tabId).toBe(9)
    // 内层 click 自身带 tabId 时仍按该 tab 归组
    expect(keyOf('batch-nested-explicit')).toBe('tab:5')
    expect(clickCalls.find((call) => call.selector === '#m')?.tabId).toBe(5)
  })
})

describe('command deadline authority contract', () => {
  async function listCommandHistory(
    router: ReturnType<typeof createMinimalRouter>['router'],
  ): Promise<Array<Record<string, unknown>>> {
    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }
    return result.commands
  }

  test('running command settles at the relay deadline as failed with no zombie and no duplicate terminal', async () => {
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const deadlineAt = new Date(Date.now() + 25).toISOString()
    const { router } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await snapshotGate
        return { late: true }
      },
    })

    const outcome = router
      .handleCommand({
        command: 'snapshot',
        id: 'deadline-router',
        deadlineAt,
        args: { tabId: 1 },
      })
      .catch((error: unknown) => error)
    await entered
    const error = await outcome
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'deadline-router',
        command: 'snapshot',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    expect(router.cancelCommand('deadline-router')).toBe(false)

    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'deadline-router',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
        deadlineAt,
        deadlineSource: 'relay',
      }),
    )
    expect(history.some((entry) => entry.state === 'running')).toBe(false)

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'deadline-router' },
    })) as { command: Record<string, unknown> }
    expect(report.command).toMatchObject({
      id: 'deadline-router',
      state: 'failed',
      errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      deadlineAt,
      deadlineSource: 'relay',
    })

    // 迟到结果不能改写已结算的终态
    releaseSnapshot()
    await Bun.sleep(0)
    const afterLate = await listCommandHistory(router)
    expect(afterLate.filter((entry) => entry.id === 'deadline-router')).toEqual([
      expect.objectContaining({ state: 'failed', errorCode: 'COMMAND_DEADLINE_EXCEEDED' }),
    ])
  })

  test('relay timeout cancel reason settles the queue item with the deadline error', async () => {
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const { router } = createMinimalRouter({
      snapshotTab: async () => {
        started()
        await snapshotGate
        return { late: true }
      },
    })
    const outcome = router
      .handleCommand({
        command: 'snapshot',
        id: 'relay-timeout-cancel',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        args: { tabId: 1 },
      })
      .catch((error: unknown) => error)
    await entered
    await expect(
      router.cancelCommandAfterReady('relay-timeout-cancel', 'relay timeout'),
    ).resolves.toBe(true)
    expect(await outcome).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'relay-timeout-cancel', deadlineSource: 'relay' },
    })
    await expect(
      router.cancelCommandAfterReady('relay-timeout-cancel', 'relay timeout'),
    ).resolves.toBe(false)
    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'relay-timeout-cancel',
        state: 'failed',
        errorCode: 'COMMAND_DEADLINE_EXCEEDED',
      }),
    )
    releaseSnapshot()
    await Bun.sleep(0)
  })

  test('extension consumes the relay deadlineAt instead of recomputing from args', async () => {
    let releaseEval!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseEval = resolve
    })
    const { router } = createMinimalRouter({
      evaluateScript: async () => {
        await gate
        return 'late'
      },
    })
    // 参数 timeoutMs=150s 若被扩展重算会得到 ~155s 预算；relay 只给了 25ms，必须以 relay 为准。
    const deadlineAt = new Date(Date.now() + 25).toISOString()
    const error = await router
      .handleCommand({
        command: 'eval',
        id: 'relay-deadline-wins',
        deadlineAt,
        args: { tabId: 1, script: '1', timeoutMs: 150_000 },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: { commandId: 'relay-deadline-wins', deadlineAt, deadlineSource: 'relay' },
    })
    const history = await listCommandHistory(router)
    expect(history).toContainEqual(
      expect.objectContaining({
        id: 'relay-deadline-wins',
        state: 'failed',
        deadlineAt,
        deadlineSource: 'relay',
      }),
    )
    releaseEval()
    await Bun.sleep(0)
  })

  test('missing deadlineAt falls back to the local default and records the source for diagnosis', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'local-fallback', args: { tabId: 1 } })
    const history = await listCommandHistory(router)
    const entry = history.find((candidate) => candidate.id === 'local-fallback')
    expect(entry).toMatchObject({ state: 'completed', deadlineSource: 'local-fallback' })
    const deadlineMs = Date.parse(String(entry?.deadlineAt))
    const enqueuedMs = Date.parse(String(entry?.enqueuedAt))
    // 本地回落使用 core/timeouts 的默认请求预算（100s），不再是按参数重算的预算
    expect(Math.abs(deadlineMs - enqueuedMs - 100_000)).toBeLessThan(1_000)

    const relayDeadlineAt = new Date(Date.now() + 10_000).toISOString()
    await router.handleCommand({
      command: 'snapshot',
      id: 'relay-source',
      deadlineAt: relayDeadlineAt,
      args: { tabId: 1 },
    })
    const afterRelay = await listCommandHistory(router)
    expect(afterRelay).toContainEqual(
      expect.objectContaining({
        id: 'relay-source',
        state: 'completed',
        deadlineAt: relayDeadlineAt,
        deadlineSource: 'relay',
      }),
    )
  })

  test('an already-expired deadline rejects before pre-enqueue I/O and never enqueues', async () => {
    let getTargetTabCalls = 0
    const { router, snapshotCalls } = createMinimalRouter({
      getTargetTab: async () => {
        getTargetTabCalls += 1
        return { id: 1 }
      },
    })
    const deadlineAt = new Date(Date.now() - 1).toISOString()
    const error = await router
      .handleCommand({
        command: 'snapshot',
        id: 'pre-enqueue-expired',
        deadlineAt,
        args: {},
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'pre-enqueue-expired',
        command: 'snapshot',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    // 入队前已到期：目标解析/守卫的 I/O 不启动，命令也不执行、不进入 FIFO 历史
    expect(getTargetTabCalls).toBe(0)
    expect(snapshotCalls).toHaveLength(0)
    const history = await listCommandHistory(router)
    expect(history.filter((entry) => entry.id === 'pre-enqueue-expired')).toEqual([])
  })

  test('pre-enqueue I/O hanging past the deadline rejects instead of enqueueing', async () => {
    let getTargetTabCalls = 0
    const { router, snapshotCalls } = createMinimalRouter({
      // 模拟入队前目标解析的 Chrome I/O 永久挂起：不靠真实计时复现挂起，而是用短 deadline 触发守卫
      getTargetTab: () => {
        getTargetTabCalls += 1
        return new Promise<{ id: number }>(() => {})
      },
    })
    const deadlineAt = new Date(Date.now() + 25).toISOString()
    const error = await router
      .handleCommand({
        command: 'snapshot',
        id: 'pre-enqueue-hanging',
        deadlineAt,
        args: {},
      })
      .catch((caught: unknown) => caught)
    expect(getTargetTabCalls).toBe(1)
    expect(error).toMatchObject({
      code: 'COMMAND_DEADLINE_EXCEEDED',
      retryable: false,
      details: {
        commandId: 'pre-enqueue-hanging',
        command: 'snapshot',
        deadlineAt,
        deadlineSource: 'relay',
      },
    })
    expect(snapshotCalls).toHaveLength(0)
    const history = await listCommandHistory(router)
    expect(history.filter((entry) => entry.id === 'pre-enqueue-hanging')).toEqual([])
    // 未入队但失败有独立留痕，diagnose 仍能按 commandId 查到
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'pre-enqueue-hanging' },
    })) as { command: Record<string, unknown> }
    expect(report.command).toMatchObject({
      id: 'pre-enqueue-hanging',
      state: 'failed',
      errorCode: 'COMMAND_DEADLINE_EXCEEDED',
    })
  })

  test('a parent cancellation interrupts a hanging pre-enqueue step without enqueueing it', async () => {
    let getTargetTabCalls = 0
    let enteredPreEnqueue!: () => void
    const hanging = new Promise<void>((resolve) => {
      enteredPreEnqueue = resolve
    })
    const { router, snapshotCalls } = createMinimalRouter({
      getTargetTab: () => {
        getTargetTabCalls += 1
        enteredPreEnqueue()
        return new Promise<{ id: number }>(() => {})
      },
    })
    const outcome = router
      .handleCommand({
        command: 'batch',
        id: 'batch-pre-cancel',
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        args: { steps: [{ command: 'snapshot', args: {} }] },
      })
      .catch((caught: unknown) => caught)
    await hanging
    expect(router.cancelCommand('batch-pre-cancel')).toBe(true)
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(5)
    expect(snapshotCalls).toHaveLength(0)
    const history = await listCommandHistory(router)
    expect(history.filter((entry) => entry.command === 'snapshot')).toEqual([])
  })
})

describe('command router eval result precheck', () => {
  test('a cyclic eval result fails the queue item and releases the tab FIFO', async () => {
    const cyclic: Record<string, unknown> = { name: 'vue' }
    cyclic.self = cyclic
    const pageInput = createPageInput(cyclic)
    const { router, snapshotCalls } = createMinimalRouter({
      evaluateScript: async (_tabId, script) =>
        await pageInput.evaluateScript(1, String(script), null),
    })

    const error = await router
      .handleCommand({
        command: 'eval',
        id: 'eval-cyclic',
        args: { tabId: 1, script: 'elemStore' },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'EVAL_RESULT_UNSERIALIZABLE',
      details: { reason: 'circular' },
    })

    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'eval-cyclic' },
    })) as { commands: Array<Record<string, unknown>> }
    expect(status.commands).toContainEqual(
      expect.objectContaining({ id: 'eval-cyclic', state: 'failed' }),
    )

    // 队列项已结算，同 tab 的后继命令不再被永久堵在 FIFO 里
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)
  })

  test('detailed eval (no maxResultBytes) rejects cyclic results the same way', async () => {
    const cyclic: Record<string, unknown> = { name: 'vue' }
    cyclic.self = cyclic
    const pageInput = createPageInput(cyclic)
    const { router } = createMinimalRouter({
      evaluateScript: async (_tabId, script) =>
        await pageInput.evaluateScript(1, String(script), null),
    })

    const error = await router
      .handleCommand({
        command: 'eval',
        id: 'eval-cyclic-detailed',
        args: { tabId: 1, script: 'elemStore', responseFormat: 'detailed' },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'EVAL_RESULT_UNSERIALIZABLE' })
  })

  test('a too-complex eval result fails the queue item and releases the tab FIFO', async () => {
    let deep: Record<string, unknown> = { leaf: true }
    for (let index = 0; index < 200; index += 1) deep = { child: deep }
    const pageInput = createPageInput(deep)
    const { router, snapshotCalls } = createMinimalRouter({
      evaluateScript: async (_tabId, script) =>
        await pageInput.evaluateScript(1, String(script), null),
    })

    const error = await router
      .handleCommand({
        command: 'eval',
        id: 'eval-too-complex',
        args: { tabId: 1, script: 'deep' },
      })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'EVAL_RESULT_TOO_COMPLEX',
      details: { reason: 'depth', maxDepth: 128 },
    })

    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'eval-too-complex' },
    })) as { commands: Array<Record<string, unknown>> }
    expect(status.commands).toContainEqual(
      expect.objectContaining({ id: 'eval-too-complex', state: 'failed' }),
    )

    // 预检拒绝不能留下永远 running 的队列项，同 tab 后继命令仍能继续
    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toMatchObject({ snapshotId: 'snapshot-1' })
    expect(snapshotCalls).toHaveLength(1)
  })
})
