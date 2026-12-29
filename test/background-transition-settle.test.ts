import { describe, expect, test } from 'bun:test'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import {
  BACKGROUND_TAB_TRANSITION_WARNING,
  buildTransitionSettleExpression,
  parseTransitionSettleResult,
} from '../extension/background/page-transition-settle.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'
import { createObserveState } from './fixtures/page-observe-harness.js'

const settleExpression = buildTransitionSettleExpression()

type SettleExpressionResult = {
  visibilityState?: string
  hidden?: boolean
  finishedAnimations?: number
}

/** 直接执行页面表达式字符串，只用 mock document 模拟 getAnimations/visibilityState。 */
async function runSettleExpression(document: unknown): Promise<SettleExpressionResult> {
  const evaluate = new Function('document', `return ${settleExpression}`) as (
    document: unknown,
  ) => Promise<SettleExpressionResult>
  return await evaluate(document)
}

function createMockAnimation(options: {
  name: string
  playState?: string
  duration?: number
  iterations?: number
  className?: string
  finishThrows?: boolean
  finished: string[]
}) {
  const animation = {
    id: options.name,
    playState: options.playState ?? 'running',
    effect: {
      getComputedTiming: () => ({
        duration: options.duration ?? 300,
        iterations: options.iterations ?? 1,
      }),
      ...(options.className ? { target: { className: options.className } } : {}),
    },
    finish: () => {
      options.finished.push(options.name)
      if (options.finishThrows) throw new Error('finish failed')
      animation.playState = 'finished'
    },
  }
  return animation
}

describe('background transition settle expression', () => {
  test('visible foreground page is a no-op and never touches animations', async () => {
    const finished: string[] = []
    let getAnimationsCalls = 0
    const animation = createMockAnimation({ name: 'fade', finished })
    const document = {
      hidden: false,
      visibilityState: 'visible',
      getAnimations: () => {
        getAnimationsCalls += 1
        return [animation]
      },
    }

    const result = await runSettleExpression(document)

    expect(result).toEqual({ visibilityState: 'visible', hidden: false, finishedAnimations: 0 })
    expect(finished).toEqual([])
    expect(getAnimationsCalls).toBe(0)
  })

  test('hidden page finishes finite animations, skips infinite/idle ones and survives finish errors', async () => {
    const finished: string[] = []
    const animations = [
      createMockAnimation({ name: 'finite', finished }),
      createMockAnimation({ name: 'infinite-duration', duration: Infinity, finished }),
      createMockAnimation({ name: 'infinite-iterations', iterations: Infinity, finished }),
      createMockAnimation({ name: 'idle', playState: 'idle', finished }),
      createMockAnimation({ name: 'already-finished', playState: 'finished', finished }),
      createMockAnimation({ name: 'throwing', finishThrows: true, finished }),
      createMockAnimation({ name: 'after-throw', finished }),
    ]
    const document = {
      hidden: true,
      visibilityState: 'hidden',
      getAnimations: () => animations,
    }

    const result = await runSettleExpression(document)

    expect(result).toEqual({ visibilityState: 'hidden', hidden: true, finishedAnimations: 2 })
    // throwing 的 finish 被调用但抛错不计入成功数；无限循环/idle/finished 绝不能调用 finish
    expect(finished).toEqual(['finite', 'throwing', 'after-throw'])
    expect(animations[1]!.playState).toBe('running')
    expect(animations[2]!.playState).toBe('running')
    expect(animations[3]!.playState).toBe('idle')
  })

  test('falls back to getAnimations() without options when subtree is unsupported', async () => {
    const finished: string[] = []
    const calls: Array<Record<string, unknown> | undefined> = []
    const animation = createMockAnimation({ name: 'finite', finished })
    const document = {
      hidden: true,
      visibilityState: 'hidden',
      getAnimations: (options?: Record<string, unknown>) => {
        calls.push(options)
        if (options) throw new Error('subtree unsupported')
        return [animation]
      },
    }

    const result = await runSettleExpression(document)

    expect(result).toEqual({ visibilityState: 'hidden', hidden: true, finishedAnimations: 1 })
    expect(calls[0]).toEqual({ subtree: true })
    expect(calls[1]).toBeUndefined()
    expect(finished).toEqual(['finite'])
  })

  test('second light pass only finishes running/paused leave animations', async () => {
    const finished: string[] = []
    let getAnimationsCalls = 0
    const leave = createMockAnimation({
      name: 'a1',
      className: 'fade-transform-leave-active',
      finished,
    })
    const enter = createMockAnimation({
      name: 'a2',
      className: 'fade-transform-enter-active',
      finished,
    })
    const pausedLeave = createMockAnimation({
      name: 'a3',
      playState: 'paused',
      className: 'el-dialog-leave-to',
      finished,
    })
    const document = {
      hidden: true,
      visibilityState: 'hidden',
      getAnimations: () => {
        getAnimationsCalls += 1
        return getAnimationsCalls === 1 ? [] : [leave, enter, pausedLeave]
      },
    }

    const result = await runSettleExpression(document)

    expect(result).toEqual({ visibilityState: 'hidden', hidden: true, finishedAnimations: 2 })
    expect(finished).toEqual(['a1', 'a3'])
    expect(enter.playState).toBe('running')
  })

  test('returns a safe object when getAnimations is unavailable', async () => {
    const result = await runSettleExpression({ hidden: true, visibilityState: 'hidden' })

    expect(result).toEqual({ visibilityState: 'hidden', hidden: true, finishedAnimations: 0 })
  })

  test('resolves with a safe object instead of rejecting when document reads throw', async () => {
    const document = {
      hidden: false,
      getAnimations: () => [],
    }
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get() {
        throw new Error('blocked')
      },
    })

    const result = await runSettleExpression(document)

    expect(result).toEqual({ visibilityState: '', hidden: false, finishedAnimations: 0 })
  })

  test('parseTransitionSettleResult normalizes missing or malformed page payloads', () => {
    expect(parseTransitionSettleResult(null)).toBeNull()
    expect(parseTransitionSettleResult('hidden')).toBeNull()
    expect(parseTransitionSettleResult({})).toEqual({
      visibilityState: '',
      hidden: false,
      finishedAnimations: 0,
    })
    expect(
      parseTransitionSettleResult({
        visibilityState: 'hidden',
        hidden: true,
        finishedAnimations: 4,
      }),
    ).toEqual({ visibilityState: 'hidden', hidden: true, finishedAnimations: 4 })
    expect(parseTransitionSettleResult({ finishedAnimations: 'x' })).toEqual({
      visibilityState: '',
      hidden: false,
      finishedAnimations: 0,
    })
  })
})

describe('snapshotTab and find pre-settle integration', () => {
  function createObserveForSettle(options: {
    settleRejects?: boolean
    settleValue?: unknown
    mainValue?: unknown
  }) {
    const calls: Array<{
      expression: string
      evaluateOptions: Record<string, unknown> | undefined
    }> = []
    const mainValue = options.mainValue ?? {
      pageEpoch: 1,
      title: 'Title',
      url: 'https://example.test/',
      readyState: 'complete',
      elements: [{ ref: '@e1#p1', tag: 'button', role: 'button', name: 'Save' }],
      signatures: ['@e1#p1~button~Save~Save'],
    }
    const domain = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (
            _tabId: unknown,
            expression: string,
            evaluateOptions?: Record<string, unknown>,
          ) => {
            calls.push({ expression, evaluateOptions })
            if (expression === settleExpression) {
              if (options.settleRejects) throw new Error('settle failed')
              return {
                tab: stubTab(1),
                response: { result: {} },
                value: options.settleValue ?? null,
              }
            }
            return { tab: stubTab(1), response: { result: {} }, value: mainValue }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { domain, calls }
  }

  test('runs settle before the snapshot expression with the same frame and a short timeout', async () => {
    const { domain, calls } = createObserveForSettle({})

    const result = (await domain.snapshotTab(1, null)) as Record<string, unknown>

    expect(calls).toHaveLength(2)
    expect(calls[0]!.expression).toBe(settleExpression)
    expect(calls[0]!.evaluateOptions).toEqual({ frameSelector: 'top', timeoutMs: 3000 })
    expect(calls[1]!.expression).not.toBe(settleExpression)
    expect(calls[1]!.evaluateOptions).toEqual({ frameSelector: 'top' })
    expect(result.elements).toHaveLength(1)
    expect(result).not.toHaveProperty('visibilityState')
    expect(result).not.toHaveProperty('backgroundTab')
    expect(result).not.toHaveProperty('warnings')
  })

  test('settle failure or timeout never blocks the snapshot', async () => {
    const { domain, calls } = createObserveForSettle({ settleRejects: true })

    const result = (await domain.snapshotTab(1, null)) as Record<string, unknown>

    expect(calls).toHaveLength(2)
    expect(result.elements).toHaveLength(1)
    expect(result).not.toHaveProperty('visibilityState')
    expect(result).not.toHaveProperty('warnings')
  })

  test('background settle result adds visibilityState, backgroundTab and warning to concise snapshot', async () => {
    const { domain } = createObserveForSettle({
      settleValue: { visibilityState: 'hidden', hidden: true, finishedAnimations: 3 },
      mainValue: {
        pageEpoch: 1,
        title: 'Title',
        url: 'https://example.test/',
        readyState: 'complete',
        elements: [{ ref: '@e1#p1', tag: 'button', role: 'button', name: 'Save' }],
        signatures: [],
        warnings: ['existing warning'],
      },
    })

    const result = (await domain.snapshotTab(1, null)) as Record<string, unknown>

    expect(result.visibilityState).toBe('hidden')
    expect(result.backgroundTab).toBe(true)
    expect(result.warnings).toEqual(['existing warning', BACKGROUND_TAB_TRANSITION_WARNING])
    expect(BACKGROUND_TAB_TRANSITION_WARNING).toContain('background')
    expect(BACKGROUND_TAB_TRANSITION_WARNING).toContain('set focus on')
  })

  test('visible settle result reports visibilityState without background warning', async () => {
    const { domain } = createObserveForSettle({
      settleValue: { visibilityState: 'visible', hidden: false, finishedAnimations: 0 },
    })

    const result = (await domain.snapshotTab(1, null)) as Record<string, unknown>

    expect(result.visibilityState).toBe('visible')
    expect(result).not.toHaveProperty('backgroundTab')
    expect(result).not.toHaveProperty('warnings')
  })

  test('changed concise snapshot keeps its diff-only field whitelist even when the tab is hidden', async () => {
    const { domain } = createObserveForSettle({
      settleValue: { visibilityState: 'hidden', hidden: true, finishedAnimations: 1 },
      mainValue: {
        pageEpoch: 1,
        elements: [],
        signatures: [],
        full: false,
        unchangedCount: 1,
      },
    })

    const result = (await domain.snapshotTab(1, null, { changed: true })) as Record<string, unknown>

    expect(result).toEqual({
      pageEpoch: 1,
      elements: [],
      full: false,
      unchangedCount: 1,
    })
  })

  test('find pre-settles with a short timeout and ignores settle failures', async () => {
    const { domain, calls } = createObserveForSettle({
      settleRejects: true,
      mainValue: { found: true, match: { ref: '@e1#p1', role: 'button', name: 'Save' } },
    })

    const result = await domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button', name: 'Save' }),
      '#frame',
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]!.expression).toBe(settleExpression)
    expect(calls[0]!.evaluateOptions).toEqual({ frameSelector: '#frame', timeoutMs: 3000 })
    expect(calls[1]!.expression).not.toBe(settleExpression)
    expect(calls[1]!.evaluateOptions).toEqual({ frameSelector: '#frame' })
    expect(result.match).toEqual({ ref: '@e1#p1', role: 'button', name: 'Save' })
    expect(result).not.toHaveProperty('visibilityState')
    expect(result).not.toHaveProperty('warnings')
  })
})

describe('transition settle synthetic end events', () => {
  test('finishes CSS transition/animation and dispatches matching end events on target', async () => {
    const received: Array<{ type: string; propertyName?: string; animationName?: string }> = []
    const target = {
      className: 'fade-transform-leave-active',
      dispatchEvent: (event: { type: string; propertyName?: string; animationName?: string }) => {
        received.push({
          type: event.type,
          ...(event.propertyName !== undefined ? { propertyName: event.propertyName } : {}),
          ...(event.animationName !== undefined ? { animationName: event.animationName } : {}),
        })
        return true
      },
    }
    const makeCssAnim = (extra: Record<string, unknown>) => ({
      playState: 'running',
      ...extra,
      effect: {
        target,
        getComputedTiming: () => ({
          duration: typeof extra.duration === 'number' ? extra.duration : 500,
          iterations: 1,
        }),
      },
      finish() {
        ;(this as { playState: string }).playState = 'finished'
      },
    })
    const animations = [
      makeCssAnim({ transitionProperty: 'opacity' }),
      makeCssAnim({ animationName: 'fadeOut' }),
      makeCssAnim({ transitionProperty: 'transform', duration: Infinity }),
    ]
    const document = {
      hidden: true,
      visibilityState: 'hidden',
      getAnimations: () => animations,
    }

    const result = await runSettleExpression(document)

    expect(result.finishedAnimations).toBe(2)
    expect(received.map((item) => item.type)).toEqual(['transitionend', 'animationend'])
    expect(received[0]).toMatchObject({ type: 'transitionend', propertyName: 'opacity' })
    expect(received[1]).toMatchObject({ type: 'animationend', animationName: 'fadeOut' })
  })
})
