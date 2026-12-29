import { describe, expect, test } from 'bun:test'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import { computeStableRefIndexes } from '../extension/background/page-observe-helpers.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'
import { createObserveState } from './fixtures/page-observe-harness.js'
import { buildTransitionSettleExpression } from '../extension/background/page-transition-settle.js'

// snapshot/find 前会先求值一次后台过渡预冲刷表达式；这里只记录主表达式，预冲刷由专门测试覆盖。
const transitionSettleExpression = buildTransitionSettleExpression()

describe('page observe semantic find', () => {
  function createObserveForFind(evaluateValue: unknown, expressions: string[]) {
    return createPageObserveDomain(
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
          async (_tabId: unknown, expression: string) => {
            if (expression !== transitionSettleExpression) expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: evaluateValue,
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
  }

  test('embeds strategy matchers for each supported strategy', async () => {
    const cases: Array<[string, string]> = [
      ['placeholder', "getAttribute('placeholder')"],
      ['alt', "getAttribute('alt')"],
      ['title', "getAttribute('title')"],
      ['test-id', '[data-testid]'],
      ['exact-name', "strategy === 'exact-name'"],
    ]

    for (const [strategy, expectedFragment] of cases) {
      const expressions: string[] = []
      const pageObserve = createObserveForFind(
        { found: true, match: { ref: '@e1#p1' } },
        expressions,
      )
      await pageObserve.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy, query: 'x' }),
        null,
      )
      expect(expressions[0]).toContain(expectedFragment)
    }
  })

  test('embeds position and candidates count when provided', async () => {
    const expressions: string[] = []
    const pageObserve = createObserveForFind({ found: true, match: { ref: '@e1#p1' } }, expressions)
    await pageObserve.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'text',
        query: 'x',
        position: 'nth=2',
        candidates: 3,
      }),
      null,
    )
    expect(expressions[0]).toContain('const position = "nth=2";')
    expect(expressions[0]).toContain('const candidatesCount = 3;')
  })

  test('returns candidates unchanged in candidates mode', async () => {
    const expressions: string[] = []
    const candidates = [{ ref: '@e1#p1' }, { ref: '@e2#p1' }]
    const pageObserve = createObserveForFind({ found: true, candidates }, expressions)
    const result = (await pageObserve.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'x', candidates: 2 }),
      null,
    )) as { found: boolean; candidates?: unknown[] }
    expect(result.found).toBe(true)
    expect(result.candidates).toEqual(candidates)
  })

  test('rejects when the page reports an out-of-range nth position', async () => {
    const expressions: string[] = []
    const pageObserve = createObserveForFind(
      {
        found: false,
        reason: 'nth position out of range: nth=5 (only 3 matches found)',
      },
      expressions,
    )
    await expect(
      pageObserve.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button', position: 'nth=5' }),
        null,
      ),
    ).rejects.toThrow('nth position out of range')
  })
})
class MockRefNode {
  private readonly attributes = new Map<string, string>()
  readonly id: string

  constructor(id: string) {
    this.id = id
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }
}

const parseMockElementRef = (value: string | null): number | null => {
  const match = /^e(\d+)$/.exec(String(value || '').trim())
  return match ? Number(match[1]) : null
}
describe('page observe stable ref allocation', () => {
  test('reuses existing refs across snapshot passes and never rewrites them', () => {
    const first = new MockRefNode('first')
    const second = new MockRefNode('second')
    first.setAttribute('data-autobrowser-ref', 'e1')
    second.setAttribute('data-autobrowser-ref', 'e2')

    const firstPass = computeStableRefIndexes(
      [first, second],
      [first, second],
      'data-autobrowser-ref',
      'e',
      parseMockElementRef,
    )
    const secondPass = computeStableRefIndexes(
      [first, second],
      [first, second],
      'data-autobrowser-ref',
      'e',
      parseMockElementRef,
    )

    // 同 epoch 两次 snapshot：同元素同 ref，属性未被重写
    expect(firstPass.get(first)).toBe(1)
    expect(firstPass.get(second)).toBe(2)
    expect(secondPass.get(first)).toBe(1)
    expect(secondPass.get(second)).toBe(2)
    expect(first.getAttribute('data-autobrowser-ref')).toBe('e1')
    expect(second.getAttribute('data-autobrowser-ref')).toBe('e2')
  })

  test('assigns new elements from the page-wide max index + 1', () => {
    const existing = new MockRefNode('existing')
    existing.setAttribute('data-autobrowser-ref', 'e5')
    const fresh = new MockRefNode('fresh')

    const indexes = computeStableRefIndexes(
      [existing],
      [fresh],
      'data-autobrowser-ref',
      'e',
      parseMockElementRef,
    )

    expect(indexes.get(fresh)).toBe(6)
    expect(fresh.getAttribute('data-autobrowser-ref')).toBe('e6')
  })

  test('leaves role-filtered-out elements untouched while their refs still count for numbering', () => {
    const kept = new MockRefNode('kept')
    const filteredOut = new MockRefNode('filteredOut')
    kept.setAttribute('data-autobrowser-ref', 'e1')
    filteredOut.setAttribute('data-autobrowser-ref', 'e2')
    const fresh = new MockRefNode('fresh')

    // filteredOut 只在 refNodes（全页带 ref 的节点）里、不在候选里，模拟角色过滤未入选
    const indexes = computeStableRefIndexes(
      [kept, filteredOut],
      [kept, fresh],
      'data-autobrowser-ref',
      'e',
      parseMockElementRef,
    )

    expect(indexes.get(kept)).toBe(1)
    expect(indexes.get(fresh)).toBe(3)
    expect(indexes.has(filteredOut)).toBe(false)
    // 未入选元素的旧 ref 属性保留不动
    expect(filteredOut.getAttribute('data-autobrowser-ref')).toBe('e2')
  })

  test('does not reuse the number of a removed element while higher refs remain', () => {
    const kept = new MockRefNode('kept')
    const removed = new MockRefNode('removed')
    const higher = new MockRefNode('higher')
    const fresh = new MockRefNode('fresh')
    kept.setAttribute('data-autobrowser-ref', 'e1')
    removed.setAttribute('data-autobrowser-ref', 'e2')
    higher.setAttribute('data-autobrowser-ref', 'e3')

    // removed 从 DOM 消失（不再出现在 refNodes / 候选里），e2 编号不被回收
    const indexes = computeStableRefIndexes(
      [kept, higher],
      [kept, higher, fresh],
      'data-autobrowser-ref',
      'e',
      parseMockElementRef,
    )

    // 新元素从现存最大编号 +1 起编（e3 + 1），被删元素的 e2 不复用
    expect(indexes.get(fresh)).toBe(4)
    expect(fresh.getAttribute('data-autobrowser-ref')).toBe('e4')
  })

  test('assigns frame refs with the f prefix under the same rules', () => {
    const existingFrame = new MockRefNode('existingFrame')
    existingFrame.setAttribute('data-autobrowser-frame', 'f1')
    const newFrame = new MockRefNode('newFrame')
    const parseFrameRef = (value: string | null): number | null => {
      const match = /^f(\d+)$/.exec(String(value || '').trim())
      return match ? Number(match[1]) : null
    }

    const indexes = computeStableRefIndexes(
      [existingFrame],
      [existingFrame, newFrame],
      'data-autobrowser-frame',
      'f',
      parseFrameRef,
    )

    expect(indexes.get(existingFrame)).toBe(1)
    expect(indexes.get(newFrame)).toBe(2)
    expect(newFrame.getAttribute('data-autobrowser-frame')).toBe('f2')
  })

  test('injects the stable ref allocator instead of the page-wide cleanup', async () => {
    const expressions: string[] = []
    const pageObserve = createPageObserveDomain(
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
          async (_tabId: unknown, expression: string) => {
            if (expression !== transitionSettleExpression) expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: { pageEpoch: 1, elements: [], signatures: [] },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageObserve.snapshotTab(1, null)

    expect(expressions).toHaveLength(1)
    // 新逻辑：全页最大编号扫描 + 复用/续号，不再整页 removeAttribute 清理重编号
    expect(expressions[0]).toContain('computeStableRefIndexes(')
    expect(expressions[0]).toContain("deepQuerySelectorAll(document, '[' + refAttribute + ']')")
    expect(expressions[0]).not.toContain('removeAttribute(refAttribute)')
    expect(expressions[0]).not.toContain('element.removeAttribute')
  })
})
describe('page observe snapshot byte cap', () => {
  test('truncates oversized snapshots from the elements tail with counts', async () => {
    const bigElements = Array.from({ length: 60 }, (_, index) => ({
      ref: `@e${index + 1}#p1`,
      tag: 'button',
      role: 'button',
      text: 'x'.repeat(4000),
      name: 'x'.repeat(4000),
    }))

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: {} },
          value: {
            pageEpoch: 1,
            title: '',
            url: '',
            readyState: 'complete',
            text: '',
            elements: bigElements,
            signatures: [],
          },
        })),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = (await pageObserve.snapshotTab(1, null)) as {
      truncated: boolean
      totalElements: number
      returnedElements: number
      elements: unknown[]
    }

    expect(result.truncated).toBe(true)
    expect(result.totalElements).toBe(60)
    expect(result.returnedElements).toBeLessThan(60)
    expect(result.elements).toHaveLength(result.returnedElements)
    // concise 截断后整包仍必须不超过 32KiB
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(32_768)
  })

  test('does not attach truncation fields when the snapshot fits', async () => {
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: {} },
          value: {
            pageEpoch: 1,
            elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
            signatures: [],
          },
        })),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = (await pageObserve.snapshotTab(1, null)) as Record<string, unknown>

    expect(result).not.toHaveProperty('truncated')
    expect(result).not.toHaveProperty('totalElements')
    expect(result).not.toHaveProperty('returnedElements')
  })
})
