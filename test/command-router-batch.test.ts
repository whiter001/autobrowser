import { describe, expect, test } from 'bun:test'
import { MAX_BATCH_NODES, resolveCommandExecutionPlan } from '../src/core/command-budget.js'
import { NAVIGATION_DEFAULT_TIMEOUT_MS } from '../src/core/timeouts.js'
import { serializeCommandFailure } from '../extension/background/errors.js'
import type { CommandExecutionContext } from '../extension/background/command-queue.js'
import {
  createMinimalRouter,
  EMPTY_META,
  explicitTabMeta,
  fallbackTabMeta,
} from './fixtures/minimal-router.js'

describe('command router batch handling', () => {
  test('executes batch steps in sequence with a single command entry point', async () => {
    const { router, snapshotCalls, navigateCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'batch',
      args: {
        steps: [{ command: 'snapshot' }, { command: 'goto', args: { url: 'https://example.com' } }],
      },
    })

    expect(snapshotCalls).toHaveLength(1)
    expect(navigateCalls).toHaveLength(1)
    expect(result).toEqual({
      steps: [
        {
          index: 1,
          command: 'snapshot',
          args: {},
          label: null,
          response: {
            ok: true,
            result: {
              snapshotId: 'snapshot-1',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta(),
            },
          },
        },
        {
          index: 2,
          command: 'goto',
          args: { url: 'https://example.com' },
          label: null,
          response: {
            ok: true,
            result: {
              navigated: true,
              url: 'https://example.com',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta({ url: 'https://example.com' }),
            },
          },
        },
      ],
      summary: {
        total: 2,
        completed: 2,
        succeeded: 2,
        failed: 0,
        skippedCount: 0,
        retried: 0,
        continueOnError: false,
        retries: 0,
        retryDelayMs: 0,
      },
      meta: EMPTY_META,
    })
  })

  test('routes feed collection through the page observer', async () => {
    const { router, feedCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'feed',
      args: { tabId: 1 },
    })

    expect(feedCalls).toHaveLength(1)
    expect(feedCalls[0]).toMatchObject({
      tabId: 1,
      options: {
        selector: 'article',
        limit: 30,
        dedupe: 'url',
        maxScrolls: 20,
        pauseMs: 900,
        stallRounds: 3,
      },
      frameSelector: null,
    })
    expect(result).toEqual({
      pageEpoch: 1,
      selector: 'article',
      limit: 30,
      dedupe: 'url',
      maxScrolls: 20,
      pauseMs: 900,
      stallRounds: 3,
      scrolls: 0,
      stopReason: 'stalled',
      count: 0,
      items: [],
      meta: explicitTabMeta(),
    })
  })

  test('routes stable selector waits through the page observer', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'wait',
      args: {
        selector: 'article',
        state: 'stable',
        timeout: 1000,
      },
    })

    expect(result).toEqual({
      waited: true,
      condition: 'selector-stable',
      selector: 'article',
      state: 'stable',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('stops batch execution on the first failure and preserves partial steps', async () => {
    const { router, snapshotCalls, navigateCalls } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'batch',
        args: {
          steps: [{ command: 'snapshot' }, { command: 'goto', args: { url: 'chrome://settings' } }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'BATCH_STEP_FAILED',
      details: {
        steps: [
          {
            index: 1,
            command: 'snapshot',
            response: {
              ok: true,
              result: { snapshotId: 'snapshot-1' },
            },
          },
          {
            index: 2,
            command: 'goto',
            response: {
              ok: false,
              error: {
                message: 'cannot access chrome:// and edge:// urls',
                code: 'EXTENSION_COMMAND_ERROR',
                retryable: false,
              },
            },
          },
        ],
        failedStep: {
          index: 2,
          command: 'goto',
          response: {
            ok: false,
            error: {
              message: 'cannot access chrome:// and edge:// urls',
              code: 'EXTENSION_COMMAND_ERROR',
              retryable: false,
            },
          },
        },
        summary: {
          total: 2,
          completed: 2,
          succeeded: 1,
          failed: 1,
          retried: 0,
          continueOnError: false,
          retries: 0,
          retryDelayMs: 0,
        },
      },
    })

    expect(snapshotCalls).toHaveLength(1)
    expect(navigateCalls).toHaveLength(1)
  })

  test('continues batch execution when requested and retries failed steps', async () => {
    const { router, snapshotCalls, navigateCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        retries: 1,
        steps: [{ command: 'goto', args: { url: 'chrome://settings' } }, { command: 'snapshot' }],
      },
    })

    expect(result).toEqual({
      steps: [
        {
          index: 1,
          command: 'goto',
          args: { url: 'chrome://settings' },
          label: null,
          response: {
            ok: false,
            error: {
              message: 'cannot access chrome:// and edge:// urls',
              code: 'EXTENSION_COMMAND_ERROR',
              retryable: false,
              suggestedAction:
                "The extension failed without a specific error code, so its effects are unknown. Inspect 'status', 'command list', the error details and the current page before deciding whether to retry; do not replay side-effecting commands automatically.",
            },
          },
        },
        {
          index: 2,
          command: 'snapshot',
          args: {},
          label: null,
          response: {
            ok: true,
            result: {
              snapshotId: 'snapshot-1',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta(),
            },
          },
        },
      ],
      summary: {
        total: 2,
        completed: 2,
        succeeded: 1,
        failed: 1,
        skippedCount: 0,
        retried: 1,
        continueOnError: true,
        retries: 1,
        retryDelayMs: 0,
      },
      meta: EMPTY_META,
    })

    expect(snapshotCalls).toHaveLength(1)
    expect(navigateCalls).toHaveLength(2)
  })

  test('keeps AI guidance fields on batch step errors', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [{ command: 'click', args: { selector: '#missing' } }, { command: 'snapshot' }],
      },
    })

    const failedStep = (result as { steps: Array<{ response: { ok: boolean; error?: unknown } }> })
      .steps[0]!
    expect(failedStep.response).toEqual({
      ok: false,
      error: {
        message: 'element not found: #missing',
        code: 'ELEMENT_NOT_FOUND',
        retryable: true,
        suggestedAction: 'check the selector and selected frame',
        ref: '#missing',
      },
    })
  })

  test('gates batch steps on a when condition with truthy', async () => {
    const { router } = createMinimalRouter()

    const hit = await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          {
            command: 'click',
            args: { selector: '#btn' },
            when: { step: 1, path: 'snapshotId', truthy: true },
          },
        ],
      },
    })

    expect(hit).toEqual({
      steps: [
        {
          index: 1,
          command: 'snapshot',
          args: {},
          label: null,
          response: {
            ok: true,
            result: {
              snapshotId: 'snapshot-1',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta(),
            },
          },
        },
        {
          index: 2,
          command: 'click',
          args: { selector: '#btn' },
          label: null,
          response: {
            ok: true,
            result: {
              found: true,
              selector: '#btn',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta(),
            },
          },
        },
      ],
      summary: {
        total: 2,
        completed: 2,
        succeeded: 2,
        failed: 0,
        skippedCount: 0,
        retried: 0,
        continueOnError: true,
        retries: 0,
        retryDelayMs: 0,
      },
      meta: EMPTY_META,
    })

    // truthy 不命中：引用路径不存在 → 跳过
    const missRouter = createMinimalRouter()
    const miss = await missRouter.router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          {
            command: 'click',
            args: { selector: '#btn' },
            when: { step: 1, path: 'missing', truthy: true },
          },
        ],
      },
    })

    expect(miss).toEqual({
      steps: [
        {
          index: 1,
          command: 'snapshot',
          args: {},
          label: null,
          response: {
            ok: true,
            result: {
              snapshotId: 'snapshot-1',
              targetFallback: 'fell back to last non-active tab',
              meta: fallbackTabMeta(),
            },
          },
        },
        {
          index: 2,
          command: 'click',
          args: { selector: '#btn' },
          label: null,
          skipped: true,
          reason: 'skipped: when condition not met (references step 1)',
        },
      ],
      summary: {
        total: 2,
        completed: 1,
        succeeded: 1,
        failed: 0,
        skippedCount: 1,
        retried: 0,
        continueOnError: true,
        retries: 0,
        retryDelayMs: 0,
      },
      meta: EMPTY_META,
    })
  })

  test('supports equals and exists predicates on snapshot result paths', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 1, path: 'meta.tabId', equals: 1 } },
          { command: 'snapshot', when: { step: 1, path: 'meta', exists: true } },
          { command: 'snapshot', when: { step: 1, path: 'elements', exists: true } },
        ],
      },
    })) as {
      steps: Array<{
        index: number
        command: string
        args: Record<string, unknown>
        label: string | null
        skipped?: true
        reason?: string
      }>
      summary: { completed: number; skippedCount: number }
    }

    expect(result.steps.map((step) => step.skipped ?? false)).toEqual([false, false, false, true])
    expect(result.steps[3]).toEqual({
      index: 4,
      command: 'snapshot',
      args: {},
      label: null,
      skipped: true,
      reason: 'skipped: when condition not met (references step 1)',
    })
    expect(result.summary).toMatchObject({ completed: 3, skippedCount: 1 })

    // equals 不命中 → 跳过
    const miss = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 1, path: 'meta.tabId', equals: 2 } },
        ],
      },
    })) as { steps: Array<{ command?: string; skipped?: true }>; summary: Record<string, unknown> }

    expect(miss.steps[1]).toMatchObject({
      index: 2,
      command: 'snapshot',
      skipped: true,
      reason: 'skipped: when condition not met (references step 1)',
    })
    expect(miss.summary).toMatchObject({
      completed: 1,
      succeeded: 1,
      failed: 0,
      skippedCount: 1,
    })
  })

  test('resolves when paths into array elements with dot notation', async () => {
    const { router } = createMinimalRouter({
      snapshotTab: async () => ({ snapshotId: 's', elements: [{ ref: '@e1' }] }),
    })

    const hit = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 1, path: 'elements.0.ref', equals: '@e1' } },
        ],
      },
    })) as { steps: Array<{ skipped?: true }> }

    expect(hit.steps[1]).toMatchObject({ index: 2, command: 'snapshot' })
    expect(hit.steps[1]).not.toHaveProperty('skipped')

    const miss = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 1, path: 'elements.0.ref', equals: '@e2' } },
        ],
      },
    })) as { steps: Array<{ skipped?: true }> }

    expect(miss.steps[1]).toMatchObject({ index: 2, skipped: true })
  })

  test('references earlier steps by id in a when condition', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot', id: 'snap' },
          {
            command: 'click',
            args: { selector: '#btn' },
            when: { step: 'snap', path: 'snapshotId', truthy: true },
          },
        ],
      },
    })) as {
      steps: Array<{ id?: string; skipped?: true; response?: { ok: boolean } }>
    }

    expect(result.steps[0]).toMatchObject({ index: 1, id: 'snap' })
    expect(result.steps[1]).toMatchObject({ index: 2, response: { ok: true } })
    expect(result.steps[1]).not.toHaveProperty('skipped')
  })

  test('skips a when step whose referenced step failed', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        retries: 1,
        steps: [
          { command: 'goto', args: { url: 'chrome://settings' } },
          { command: 'snapshot', when: { step: 1, path: 'snapshotId', truthy: true } },
          { command: 'snapshot' },
        ],
      },
    })) as {
      steps: Array<{ skipped?: true; reason?: string }>
      summary: Record<string, unknown>
    }

    expect(result.steps[1]).toMatchObject({
      index: 2,
      skipped: true,
      reason: 'skipped: when condition not met (references step 1)',
    })
    expect(result.steps[2]).not.toHaveProperty('skipped')
    expect(result.summary).toMatchObject({
      total: 3,
      completed: 2,
      succeeded: 1,
      failed: 1,
      skippedCount: 1,
      retried: 1,
      continueOnError: true,
    })
  })

  test('terminates remaining steps when skipRemainingOnFailure is set', async () => {
    const { router, snapshotCalls, navigateCalls } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'snapshot' },
          {
            command: 'goto',
            args: { url: 'chrome://settings' },
            skipRemainingOnFailure: true,
          },
          { command: 'snapshot' },
          { command: 'snapshot' },
        ],
      },
    })) as {
      steps: Array<{ command?: string; skipped?: true; reason?: string }>
      summary: Record<string, unknown>
    }

    expect(snapshotCalls).toHaveLength(1)
    expect(navigateCalls).toHaveLength(1)
    expect(result.steps[2]).toMatchObject({
      index: 3,
      command: 'snapshot',
      skipped: true,
      reason: 'terminated: step 2 failed with skipRemainingOnFailure',
    })
    expect(result.steps[3]).toMatchObject({ index: 4, skipped: true })
    expect(result.summary).toEqual({
      total: 4,
      completed: 2,
      succeeded: 1,
      failed: 1,
      skippedCount: 2,
      retried: 0,
      continueOnError: true,
      retries: 0,
      retryDelayMs: 0,
      terminated: true,
    })
  })

  test('ignores skipRemainingOnFailure unless continueOnError is set', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'batch',
        args: {
          steps: [
            { command: 'snapshot' },
            {
              command: 'goto',
              args: { url: 'chrome://settings' },
              skipRemainingOnFailure: true,
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'BATCH_STEP_FAILED' })
  })

  test('rejects invalid batch when conditions', async () => {
    const { router } = createMinimalRouter()

    const cases: Array<{ steps: Array<Record<string, unknown>>; message: string }> = [
      {
        steps: [{ command: 'snapshot' }, { command: 'snapshot', when: { step: 1 } }],
        message:
          'invalid command arguments for batch: step 2: when must declare exactly one of equals, truthy, or exists',
      },
      {
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 0, path: 'x', truthy: true } },
        ],
        message:
          'invalid command arguments for batch: step 2: when.step must be a step id string or a positive integer',
      },
      {
        steps: [{ command: 'snapshot' }, { command: 'snapshot', when: { step: 1, truthy: 'yes' } }],
        message: 'invalid command arguments for batch: step 2: when.truthy must be a boolean',
      },
      {
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 'nope', path: 'x', truthy: true } },
        ],
        message:
          'invalid command arguments for batch: step 2: when.step must reference an earlier step: nope',
      },
      {
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 5, path: 'x', truthy: true } },
        ],
        message:
          'invalid command arguments for batch: step 2: when.step must reference an earlier step: 5',
      },
    ]

    for (const { steps, message } of cases) {
      await expect(
        router.handleCommand({ command: 'batch', args: { steps } }),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
      await expect(router.handleCommand({ command: 'batch', args: { steps } })).rejects.toThrow(
        message,
      )
    }
  })

  test('rejects time waits without an explicit duration', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'wait',
        args: { type: 'time' },
      }),
    ).rejects.toThrow('wait type "time" requires a positive ms duration')
  })

  test('waits the explicit duration for time waits', async () => {
    const { router, waitTimeoutCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'wait',
      args: { type: 'time', ms: 50 },
    })

    expect(waitTimeoutCalls).toEqual([50])
  })

  for (const command of ['goto', 'open']) {
    for (const waitFor of ['url', 'selector']) {
      test(`${command} reuses existing ${waitFor} observation after navigating`, async () => {
        const { router, navigateCalls, waitUrlCalls, waitSelectorCalls } = createMinimalRouter()
        const result = await router.handleCommand({
          command,
          args: {
            url: 'https://example.com',
            waitFor,
            waitUrl: '#ready',
            selector: 'article',
            timeoutMs: 45000,
          },
        })
        expect(navigateCalls).toHaveLength(1)
        expect(navigateCalls[0]?.url).toBe('https://example.com')
        if (waitFor === 'url') {
          expect(waitUrlCalls).toEqual([{ url: '#ready', timeout: 45000 }])
          expect(waitSelectorCalls).toHaveLength(0)
        } else {
          expect(waitSelectorCalls).toEqual([
            { selector: 'article', state: 'visible', timeout: 45000 },
          ])
          expect(waitUrlCalls).toHaveLength(0)
        }
        expect(result).toHaveProperty('wait.waited', true)
      })
    }
  }

  for (const command of ['goto', 'open']) {
    for (const waitFor of ['url', 'selector']) {
      test(`${command} ${waitFor} wait defaults to navigation timeout and returns matching execution proof`, async () => {
        const { router, waitUrlCalls, waitSelectorCalls } = createMinimalRouter()
        const result = await router.handleCommand({
          command,
          args: { url: 'https://example.com', waitFor, waitUrl: '#ready', selector: 'article' },
        })
        expect((waitFor === 'url' ? waitUrlCalls : waitSelectorCalls)[0]?.timeout).toBe(
          NAVIGATION_DEFAULT_TIMEOUT_MS,
        )
        expect(result).toHaveProperty(
          'wait',
          expect.objectContaining({
            type: waitFor,
            value: waitFor === 'url' ? '#ready' : 'article',
            completed: true,
          }),
        )
      })
    }
    test(`${command} wait failure retains completed navigation and final URL in a failed response`, async () => {
      const { router } = createMinimalRouter({
        navigateTo: async () => ({ navigated: true, url: 'https://example.com/final' }),
        waitSelector: async () => {
          throw Object.assign(new Error('selector timeout'), {
            code: 'TIMEOUT',
            details: { selector: 'article' },
          })
        },
      })
      try {
        await router.handleCommand({
          command,
          args: { url: 'https://example.com', waitFor: 'selector', selector: 'article' },
        })
        throw new Error('expected wait failure')
      } catch (error) {
        const response = serializeCommandFailure(error)
        expect(response).toMatchObject({
          ok: false,
          error: { code: 'TIMEOUT', details: { selector: 'article' } },
          result: {
            navigated: true,
            url: 'https://example.com/final',
            navigationResult: { navigated: true, url: 'https://example.com/final' },
            wait: { completed: false },
          },
        })
      }
      const batch = await router.handleCommand({
        command: 'batch',
        args: {
          continueOnError: true,
          steps: [
            {
              command,
              args: { url: 'https://example.com', waitFor: 'selector', selector: 'article' },
            },
          ],
        },
      })
      expect(batch).toHaveProperty(
        'steps.0.response',
        expect.objectContaining({
          ok: false,
          result: expect.objectContaining({ url: 'https://example.com/final' }),
        }),
      )
    })
  }

  test('reload can wait for a resulting url pattern', async () => {
    const { router, waitUrlCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'reload',
      args: { waitUntil: 'none', waitFor: 'url', url: '#/outNet', timeoutMs: 5000 },
    })

    expect(result).toEqual({
      wait: { waited: true, condition: 'url', url: '#/outNet' },
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
    expect(waitUrlCalls).toEqual([{ url: '#/outNet', timeout: 5000 }])
  })
})

describe('batch step queue ownership and parent cancellation', () => {
  test('multi-target batch steps enter each target tab FIFO behind external commands', async () => {
    const events: string[] = []
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let step1Started!: () => void
    const step1Entered = new Promise<void>((resolve) => {
      step1Started = resolve
    })
    const { router } = createMinimalRouter({
      clickSelector: async (tabId, selector) => {
        const name = String(selector)
        events.push(`start:${name}`)
        if (name === '#s1') {
          step1Started()
          await step1Gate
        }
        events.push(`end:${name}`)
        return { found: true, tabId, selector }
      },
    })

    const batch = router.handleCommand({
      command: 'batch',
      args: {
        steps: [
          { command: 'click', args: { selector: '#s1', tabId: 5 } },
          { command: 'click', args: { selector: '#s2', tabId: 6 } },
        ],
      },
    })
    await step1Entered

    const ext5 = router.handleCommand({
      command: 'click',
      args: { selector: '#ext5', tabId: 5 },
    })
    const ext6 = router.handleCommand({
      command: 'click',
      args: { selector: '#ext6', tabId: 6 },
    })
    await ext6
    // 外部 tab5 命令排在同 tab 的步骤 1 之后；步骤 2 必须等步骤 1 完成
    await Bun.sleep(10)
    expect(events).toContain('end:#ext6')
    expect(events).not.toContain('start:#ext5')
    expect(events).not.toContain('start:#s2')
    expect(events.indexOf('start:#s1')).toBeGreaterThanOrEqual(0)

    releaseStep1()
    await batch
    await ext5

    expect(events.indexOf('start:#s2')).toBeGreaterThan(events.indexOf('end:#s1'))
    expect(events.indexOf('start:#ext5')).toBeGreaterThan(events.indexOf('end:#s1'))
    expect(events.indexOf('end:#s2')).toBeGreaterThan(events.indexOf('start:#s2'))
  })

  test('cancelling a multi-target batch cancels steps still queued behind a slow tab command', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowStarted!: () => void
    const slowEntered = new Promise<void>((resolve) => {
      slowStarted = resolve
    })
    const clicked: string[] = []
    const { router } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        const name = String(selector)
        clicked.push(name)
        if (name === '#slow') {
          slowStarted()
          await slowGate
        }
        return { found: true, selector }
      },
    })

    const slow = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 5 },
    })
    await slowEntered

    const batch = router.handleCommand({
      command: 'batch',
      id: 'cancelled-multi-batch',
      args: {
        steps: [
          { command: 'click', args: { selector: '#queued-step', tabId: 5 } },
          { command: 'click', args: { selector: '#other-tab', tabId: 6 } },
        ],
      },
    })
    const batchOutcome = batch.catch((error) => error)
    await Bun.sleep(10)
    expect(clicked).toEqual(['#slow'])

    const cancelled = await router.handleCommand({
      command: 'command',
      args: { action: 'cancel', commandId: 'cancelled-multi-batch' },
    })
    expect(cancelled).toMatchObject({ commandId: 'cancelled-multi-batch', cancelled: true })

    // 慢命令仍未释放：外层 batch 与排队步骤必须已被取消传播结束，不能傻等外部命令
    const outcome = await Promise.race([
      batchOutcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 1000)),
    ])
    expect(outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(clicked).toEqual(['#slow'])

    releaseSlow()
    await slow
    await Bun.sleep(10)
    // 被取消的排队步骤不会在慢命令释放后补跑
    expect(clicked).toEqual(['#slow'])
    void batch
  })

  test('a single-target batch keeps its steps atomic on the tab FIFO', async () => {
    const order: string[] = []
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowStarted!: () => void
    const slowEntered = new Promise<void>((resolve) => {
      slowStarted = resolve
    })
    let releaseStep1!: () => void
    const step1Gate = new Promise<void>((resolve) => {
      releaseStep1 = resolve
    })
    let step1Started!: () => void
    const step1Entered = new Promise<void>((resolve) => {
      step1Started = resolve
    })
    const { router } = createMinimalRouter({
      clickSelector: async (_tabId, selector) => {
        const name = String(selector)
        order.push(name)
        if (name === '#slow') {
          slowStarted()
          await slowGate
        }
        if (name === '#s1') {
          step1Started()
          await step1Gate
        }
        return { found: true, selector }
      },
    })

    const slow = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 5 },
    })
    await slowEntered
    const batch = router.handleCommand({
      command: 'batch',
      args: {
        steps: [
          { command: 'click', args: { selector: '#s1', tabId: 5 } },
          { command: 'click', args: { selector: '#s2', tabId: 5 } },
        ],
      },
    })
    await Bun.sleep(10)
    expect(order).toEqual(['#slow'])
    releaseSlow()
    await slow
    await step1Entered

    const external = router.handleCommand({
      command: 'click',
      args: { selector: '#ext', tabId: 5 },
    })
    await Bun.sleep(10)
    // 步骤 2 与外部命令都必须等整个 batch 原子块结束（步骤 1 仍占着 tab:5 槽）
    expect(order).toEqual(['#slow', '#s1'])
    releaseStep1()
    await batch
    await external
    expect(order).toEqual(['#slow', '#s1', '#s2', '#ext'])
  })

  test('workspace implicit-target batch steps enter the resolved workspace tab FIFO', async () => {
    const order: string[] = []
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let slowStarted!: () => void
    const slowEntered = new Promise<void>((resolve) => {
      slowStarted = resolve
    })
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      listTabs: async () => [
        {
          id: 1,
          handle: 't1',
          title: 'A',
          url: 'https://a.example',
          active: false,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
        {
          id: 2,
          handle: 't2',
          title: 'B',
          url: 'https://b.example',
          active: false,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
      ],
      clickSelector: async (tabId, selector) => {
        const name = String(selector)
        order.push(`${name}@${String(tabId)}`)
        if (name === '#slow') {
          slowStarted()
          await slowGate
        }
        return { found: true, selector }
      },
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })
    const slow = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 1 },
    })
    await slowEntered
    const batch = router.handleCommand({
      command: 'batch',
      args: {
        workspace: 'ai-a',
        steps: [
          { command: 'click', args: { selector: '#w1' } },
          { command: 'click', args: { selector: '#w2' } },
        ],
      },
    })
    await Bun.sleep(20)
    // 步骤按 workspace 解析出的 tab:1 进入 FIFO，必须排在占用 tab:1 的慢命令之后
    expect(order).toEqual(['#slow@1'])
    releaseSlow()
    await slow
    await batch
    expect(order).toEqual(['#slow@1', '#w1@1', '#w2@1'])
  })

  test('cancelling a parent batch cascades to nested running child steps', async () => {
    let childContext: CommandExecutionContext | undefined
    let childStarted!: () => void
    const childStartedPromise = new Promise<void>((resolve) => {
      childStarted = resolve
    })
    let releaseChild!: () => void
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve
    })
    const { router, waitSelectorCalls, navigateCalls } = createMinimalRouter({
      waitSelector: async (_tabId, _frame, context) => {
        childContext = context
        childStarted()
        await childGate
      },
    })

    const parent = router.handleCommand({
      id: 'parent-nested-batch',
      command: 'batch',
      args: {
        steps: [
          {
            command: 'batch',
            args: {
              steps: [
                { command: 'wait', args: { selector: '#nested', state: 'stable', timeout: 1000 } },
              ],
            },
          },
          { command: 'goto', args: { url: 'https://after.example' } },
        ],
      },
    })
    const outcome = parent.catch((error: unknown) => error)
    await childStartedPromise

    expect(router.cancelCommand('parent-nested-batch')).toBe(true)
    expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(childContext?.cancelled).toBe(true)
    expect(waitSelectorCalls.map((call) => call.selector)).toEqual(['#nested'])
    expect(navigateCalls).toHaveLength(0)

    releaseChild()
    await Bun.sleep(10)
    expect(navigateCalls).toHaveLength(0)
  })
})

describe('batch queue ownership scan bounds', () => {
  test('oversized batch short-circuits the queue scan before rejecting', async () => {
    const { router } = createMinimalRouter()
    let commandReads = 0
    const steps = Array.from({ length: 50_000 }, () => ({
      get command() {
        commandReads += 1
        return 'snapshot'
      },
    }))

    await expect(router.handleCommand({ command: 'batch', args: { steps } })).rejects.toMatchObject(
      {
        code: 'INVALID_COMMAND_ARGS',
        message: expect.stringContaining('too many batch steps'),
      },
    )

    // 扫描在 MAX_BATCH_NODES 处短路（每步最多读取两次 command）；旧实现会先无上限扫完 50k 步。
    expect(commandReads).toBeLessThanOrEqual(MAX_BATCH_NODES * 2)
  })

  test('queue scan and budget plan agree at the MAX_BATCH_NODES boundary', async () => {
    // 根 batch 记 1 个节点；每步记 1 个节点。空嵌套 batch 自身预算为 0，避免总预算先于节点上限触发。
    const boundaryArgs = (stepCount: number) => ({
      steps: [
        { command: 'goto', args: { url: 'chrome://settings', tabId: 1 } },
        ...Array.from({ length: stepCount - 1 }, () => ({ command: 'batch', args: { steps: [] } })),
      ],
    })

    const acceptedArgs = boundaryArgs(MAX_BATCH_NODES - 1)
    expect(resolveCommandExecutionPlan('batch', acceptedArgs).budgetMs).toBe(100_000)
    const acceptedId = 'batch-scan-9999'
    const accepted = createMinimalRouter()
    await expect(
      accepted.router.handleCommand({ id: acceptedId, command: 'batch', args: acceptedArgs }),
    ).rejects.toMatchObject({ code: 'BATCH_STEP_FAILED' })
    const acceptedStatus = (await accepted.router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: acceptedId },
    })) as { commands: Array<{ id?: string; key?: string; state?: string }> }
    // 扫描完整走完 10000 节点并归入 tab:1；若扫描提前短路会把失败记到 default。
    expect(acceptedStatus.commands).toContainEqual(
      expect.objectContaining({ id: acceptedId, key: 'tab:1', state: 'failed' }),
    )

    const rejectedArgs = boundaryArgs(MAX_BATCH_NODES)
    let budgetError: { code?: unknown; message?: string } = {}
    try {
      resolveCommandExecutionPlan('batch', rejectedArgs)
    } catch (caught) {
      budgetError = caught as { code?: unknown; message?: string }
    }
    expect(budgetError.code).toBe('INVALID_COMMAND_ARGS')
    expect(budgetError.message).toBe(
      'invalid command arguments for batch: batch exceeds 16 nesting levels or 10000 commands',
    )

    let persistedFailures: Array<Record<string, unknown>> = []
    const rejected = createMinimalRouter({
      commandQueueStorage: {
        get: async () => ({}),
        set: async (items) => {
          const snapshot = items['autobrowser.command-history.v1'] as
            | { failures?: Array<Record<string, unknown>> }
            | undefined
          if (snapshot?.failures) persistedFailures = snapshot.failures
        },
      },
    })
    const rejectedId = 'batch-scan-10000'
    const routerError = await rejected.router
      .handleCommand({ id: rejectedId, command: 'batch', args: rejectedArgs })
      .then(
        () => null,
        (error: unknown) => error,
      )
    // 预算拒绝与路由拒绝同码同文案；失败记录落在 default key 证明扫描也在同一节点越界短路。
    expect(routerError).toMatchObject({
      code: budgetError.code,
      message: budgetError.message,
    })
    await Bun.sleep(0)
    expect(persistedFailures).toContainEqual(
      expect.objectContaining({
        id: rejectedId,
        key: 'default',
        errorCode: budgetError.code,
      }),
    )
  })
})
