import { describe, expect, test } from 'bun:test'
import { lazyValue } from '../extension/background/lazy.js'
import { createCodedError } from '../extension/background/errors.js'
import { createFindCommandHandler } from '../extension/background/handlers/find.js'
import { createToolError } from '../src/core/tool-error.js'
import { FIND_MAX_TIMEOUT_MS } from '../src/core/timeouts.js'
import type { CommandExecutionContext } from '../extension/background/operation-types.js'
import type { PageInputDomain, PageObserveDomain } from '../extension/background/command-domains.js'
import type {
  FindSemanticTargetOptions,
  SemanticTargetResult,
} from '../extension/background/page-observe-find.js'
import type { CommandArgs, FrameSelector, TabInput } from '../extension/background/types.js'
import { stub } from './test-doubles.js'

type FindStep = () => Promise<SemanticTargetResult>

function elementNotFound(message = 'no role match found: button'): FindStep {
  return async () => {
    throw createToolError('ELEMENT_NOT_FOUND', message, {
      details: { strategy: 'role', query: 'button' },
    })
  }
}

function withinNotFound(): FindStep {
  return async () => {
    throw createToolError('WITHIN_SCOPE_NOT_FOUND', 'within layer matched nothing', {
      details: { layer: 1, selector: '.el-dialog', candidates: [] },
    })
  }
}

function ambiguous(): FindStep {
  return async () => {
    throw createToolError('AMBIGUOUS_TARGET', 'multiple targets matched', {
      details: { candidates: [{ ref: '@e1#p1' }, { ref: '@e2#p1' }] },
    })
  }
}

function locateEmpty(): FindStep {
  return async () => ({ found: false, empty: true, emptyReason: 'NO_MATCH', pageEpoch: 1 })
}

function matchFound(): FindStep {
  return async () => ({
    found: true,
    pageEpoch: 1,
    match: { ref: '@e1#p1', tag: 'button', role: 'button', name: '确定', text: '确定' },
  })
}

function createFindHarness(steps: FindStep[]) {
  const calls: Array<{
    options: FindSemanticTargetOptions
    tabId: TabInput
    frame: FrameSelector
  }> = []
  const clickSelectors: string[] = []
  const pageObserve = lazyValue(
    stub<PageObserveDomain>({
      findSemanticTarget: async (
        tabId: TabInput,
        options: FindSemanticTargetOptions,
        frameSelector: FrameSelector,
      ) => {
        const step = steps[Math.min(calls.length, steps.length - 1)]!
        calls.push({ options, tabId, frame: frameSelector })
        return await step()
      },
    }),
  )
  const pageInput = lazyValue(
    stub<PageInputDomain>({
      clickSelector: stub<PageInputDomain['clickSelector']>(
        async (_tabId: unknown, selector: string) => {
          clickSelectors.push(selector)
          return { clicked: selector }
        },
      ),
    }),
  )
  const handler = createFindCommandHandler({ pageInput, pageObserve })
  const run = (args: CommandArgs, context?: CommandExecutionContext) =>
    handler(1, args, null, context)
  return { run, calls, clickSelectors }
}

function createTestContext(
  options: {
    signal?: AbortSignal
    deadlineAt?: string | null
    preCancelled?: boolean
  } = {},
): CommandExecutionContext {
  const signal = options.signal ?? new AbortController().signal
  const preCancelled = options.preCancelled === true
  return {
    get cancelled() {
      return preCancelled || signal.aborted
    },
    signal,
    deadlineAt: options.deadlineAt ?? null,
    throwIfCancelled() {
      if (preCancelled || signal.aborted) {
        throw createCodedError('command cancelled', 'COMMAND_CANCELLED')
      }
    },
  }
}

async function captureError(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise
  } catch (error) {
    return error as Record<string, unknown>
  }
  throw new Error('expected promise to reject')
}

describe('find handler auto-wait retries', () => {
  test('retries ELEMENT_NOT_FOUND until the target appears', async () => {
    const h = createFindHarness([elementNotFound(), matchFound()])
    const result = await h.run({
      strategy: 'role',
      role: 'button',
      query: 'button',
      action: 'locate',
      timeoutMs: 300,
    })

    expect(result).toMatchObject({ found: true, match: { ref: '@e1#p1' } })
    expect(h.calls).toHaveLength(2)
    expect(h.calls[0]!.options).toMatchObject({ strategy: 'role', role: 'button' })
  }, 20_000)

  test('retries locate empty and WITHIN_SCOPE_NOT_FOUND until hit', async () => {
    const emptyThenHit = createFindHarness([locateEmpty(), matchFound()])
    const locateResult = await emptyThenHit.run({
      strategy: 'text',
      query: '确定',
      action: 'locate',
      timeoutMs: 300,
    })
    expect(locateResult).toMatchObject({ found: true, match: { name: '确定' } })
    expect(emptyThenHit.calls).toHaveLength(2)

    const withinThenHit = createFindHarness([withinNotFound(), matchFound()])
    const withinResult = await withinThenHit.run({
      strategy: 'role',
      role: 'button',
      query: '确定',
      within: '.el-dialog',
      action: 'click',
      timeoutMs: 300,
    })
    expect(withinResult).toMatchObject({ found: true, action: 'click' })
    expect(withinThenHit.calls).toHaveLength(2)
    expect(withinThenHit.clickSelectors).toEqual(['@e1#p1'])
  }, 20_000)

  test('timeoutMs 0 performs only a single query and keeps locate empty protocol', async () => {
    const h = createFindHarness([locateEmpty()])
    const result = await h.run({
      strategy: 'text',
      query: '不存在',
      action: 'locate',
      timeoutMs: 0,
    })

    expect(result).toMatchObject({ found: false, empty: true, emptyReason: 'NO_MATCH' })
    expect(h.calls).toHaveLength(1)
  })

  test('AMBIGUOUS_TARGET fails immediately without retrying', async () => {
    const h = createFindHarness([ambiguous()])
    const error = await captureError(
      h.run({
        strategy: 'role',
        role: 'button',
        query: '删除',
        action: 'locate',
        timeoutMs: 2_000,
      }),
    )

    expect(error.code).toBe('AMBIGUOUS_TARGET')
    expect(h.calls).toHaveLength(1)
  })

  test('click keeps waiting then fails ELEMENT_NOT_FOUND without clicking while locate returns empty', async () => {
    const clickHarness = createFindHarness([elementNotFound()])
    const clickError = await captureError(
      clickHarness.run(
        { strategy: 'role', role: 'button', query: '确定', action: 'click', timeoutMs: 150 },
        createTestContext(),
      ),
    )

    expect(clickError.code).toBe('ELEMENT_NOT_FOUND')
    expect(clickError.retryable).toBe(true)
    expect(clickError.details).toMatchObject({ timeoutMs: 150 })
    expect(String(clickError.suggestedAction)).toContain('--timeout')
    expect(clickHarness.clickSelectors).toEqual([])
    expect(clickHarness.calls.length).toBeGreaterThanOrEqual(2)

    const locateHarness = createFindHarness([locateEmpty()])
    const locateResult = await locateHarness.run(
      { strategy: 'text', query: '不存在', action: 'locate', timeoutMs: 150 },
      createTestContext(),
    )
    expect(locateResult).toMatchObject({
      found: false,
      empty: true,
      emptyReason: 'NO_MATCH',
    })
    expect(locateHarness.calls.length).toBeGreaterThanOrEqual(2)
  }, 20_000)

  test('an already-cancelled context stops before the first query', async () => {
    const h = createFindHarness([matchFound()])
    const error = await captureError(
      h.run(
        { strategy: 'role', role: 'button', query: '确定', action: 'locate', timeoutMs: 500 },
        createTestContext({ preCancelled: true }),
      ),
    )

    expect(error.code).toBe('COMMAND_CANCELLED')
    expect(h.calls).toHaveLength(0)
  })

  test('aborting the context signal interrupts the retry wait promptly', async () => {
    const controller = new AbortController()
    const h = createFindHarness([elementNotFound()])
    const timer = setTimeout(() => controller.abort(), 30)
    const startedAt = Date.now()
    try {
      const error = await captureError(
        h.run(
          { strategy: 'role', role: 'button', query: '确定', action: 'locate', timeoutMs: 2_000 },
          createTestContext({ signal: controller.signal }),
        ),
      )
      expect(error.code).toBe('COMMAND_CANCELLED')
      expect(h.calls).toHaveLength(1)
      expect(Date.now() - startedAt).toBeLessThan(1_000)
    } finally {
      clearTimeout(timer)
    }
  }, 20_000)

  test('context deadlineAt caps the wait window', async () => {
    const h = createFindHarness([elementNotFound()])
    const error = await captureError(
      h.run(
        { strategy: 'role', role: 'button', query: '确定', action: 'locate', timeoutMs: 5_000 },
        createTestContext({ deadlineAt: new Date(Date.now() - 1_000).toISOString() }),
      ),
    )

    expect(error.code).toBe('ELEMENT_NOT_FOUND')
    expect(h.calls).toHaveLength(1)
  })

  test('rejects an invalid timeoutMs with INVALID_COMMAND_ARGS before querying', async () => {
    for (const timeoutMs of [-1, 1.5, FIND_MAX_TIMEOUT_MS + 1, '100']) {
      const h = createFindHarness([matchFound()])
      const error = await captureError(
        h.run({ strategy: 'role', role: 'button', query: '确定', action: 'locate', timeoutMs }),
      )
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(h.calls).toHaveLength(0)
    }
  })
})
