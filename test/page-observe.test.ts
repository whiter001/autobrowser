import { describe, expect, test } from 'bun:test'
import { AGENT_FRAME_REF_ATTRIBUTE } from '../src/core/agent-handles.js'
import { AGENT_ELEMENT_REF_ATTRIBUTE } from '../src/core/agent-selectors.js'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import { computeStableRefIndexes } from '../extension/background/page-observe-helpers.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import type {
  DialogState,
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  ExtensionState,
  ResolvedFrameTarget,
  ResolvedSelectorTarget,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { asDebuggerCommand, stub, stubDebuggerCommand, stubTab } from './test-doubles.js'
import { serializeCommandError } from '../extension/background/errors.js'

describe('page observe waitForExpression', () => {
  test('wraps expressions so promise-returning functions are awaited', async () => {
    const expressions: string[] = []

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                outcome: {
                  status: 'matched',
                  value: {
                    waited: true,
                    condition: 'fn',
                    expression: 'Promise.resolve(true)',
                  },
                },
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForExpression(1, 'Promise.resolve(true)', 1000, null)

    expect(result).toEqual({
      waited: true,
      condition: 'fn',
      expression: 'Promise.resolve(true)',
    })
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('async () =>')
    expect(expressions[0]).toContain("await Promise.resolve(Function('return (' + ")
  })

  test('maps the page timeout marker to WAIT_NOT_CONFIRMED after one evaluate', async () => {
    let calls = 0
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          calls += 1
          return {
            tab: { id: 1 },
            response: { result: {} },
            value: { outcome: { status: 'timeout' } },
          }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await expect(pageObserve.waitForExpression(1, 'window.ready', 50, null)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })
    expect(calls).toBe(1)
  })
})

describe('page observe selector waits', () => {
  test('waits for a new visible selector signature', async () => {
    let callCount = 0

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
          tab: stubTab(1),
          pageEpoch: 1,
          resolvedSelector: selector,
        }),
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tabId: unknown) => {
          callCount += 1
          return {
            tab: { id: 1 },
            response: { result: {} },
            value: {
              outcome: {
                status: 'matched',
                value: {
                  waited: true,
                  condition: 'selector-new',
                  selector: 'article',
                  state: 'new',
                },
              },
            },
          }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForSelectorState(1, 'article', 'new', 1000, null)

    expect(result).toEqual({
      waited: true,
      condition: 'selector-new',
      selector: 'article',
      state: 'new',
    })
    expect(callCount).toBe(1)
  })
})

export function createObserveState(): ExtensionState {
  return stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({
      selectedFrames: new Map<number, string>(),
      pageEpochs: new Map<number, number>(),
    }),
    session: stub<ExtensionState['session']>({
      dialogs: new Map<number, DialogState>(),
      lastDialog: null as ExtensionState['session']['lastDialog'],
    }),
  })
}

function createObserveForScreenshot(
  evaluateValue: unknown,
  debuggerCalls: Array<{
    method: string
    params?: Record<string, unknown> | undefined
  }>,
  expressions: string[] = [],
  options: {
    rejectScreenshot?: boolean
    mainScroll?: { x: number; y: number }
    frameTarget?: { left: number; top: number; width: number; height: number }
    evaluateOptions?: Array<Record<string, unknown> | undefined>
  } = {},
) {
  return createPageObserveDomain(
    stub<PageObserveDependencies>({
      state: createObserveState(),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
        tab: stubTab(1),
        pageEpoch: 1,
        resolvedSelector: selector,
      }),
      resolveFrameTarget: async () => {
        if (!options.frameTarget) throw new Error('not used')
        return stub<ResolvedFrameTarget>({ tab: stubTab(1), ...options.frameTarget })
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string, evaluateOptions?: Record<string, unknown>) => {
          expressions.push(expression)
          options.evaluateOptions?.push(evaluateOptions)
          // 元素 rect 与主页面滚动是两次独立求值；分开返回才能验证非零滚动确实被叠加。
          const value = expression.includes('window.scrollX')
            ? (options.mainScroll ?? { x: 0, y: 0 })
            : evaluateValue
          return {
            tab: { id: 1 },
            response: { result: {} },
            value,
          }
        },
      ),
      sendDebuggerCommand: asDebuggerCommand(
        async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
          debuggerCalls.push({ method, params })
          if (options.rejectScreenshot && method === 'Page.captureScreenshot') {
            throw new Error('CDP_DEADLINE_EXCEEDED')
          }
          return { data: 'aGk=' }
        },
      ),
    }),
  )
}

describe('page observe element screenshot', () => {
  test('scrolls, waits for frames and lazy images before measuring the element rect', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const expressions: string[] = []
    const pageObserve = createObserveForScreenshot(
      { x: 10.4, y: 20.2, width: 100, height: 50 },
      debuggerCalls,
      expressions,
    )

    await pageObserve.captureScreenshot(1, { element: '#card' }, null)

    // 第二次求值读取主页面滚动偏移，只影响 clip，不应混入懒加载表达式
    expect(expressions).toHaveLength(2)
    expect(expressions[1]).toContain('window.scrollX')
    const expression = expressions.find((entry) => entry.includes('scrollIntoView'))!
    // 必须先滚动到视口中心，再等两帧让懒加载内容完成布局和绘制
    expect(expression).toContain('(async () =>')
    expect(expression).toContain(
      "node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })",
    )
    expect(expression).toContain('requestAnimationFrame(done)')
    expect(expression.match(/await nextFrame\(\)/g)).toHaveLength(2)
    // 目标自身与后代 img 都要等 decode；异常忽略且有 1 秒超时兜底
    expect(expression).toContain("node.tagName === 'IMG'")
    expect(expression).toContain("node.querySelectorAll('img')")
    expect(expression).toContain('image.decode?.()')
    expect(expression).toContain('.catch(() => undefined)')
    expect(expression).toContain('Promise.race([')
    expect(expression).toContain('setTimeout(resolve, 1000)')
  })

  test('captures an element clip in document coordinates after scrolling', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageObserve = createObserveForScreenshot(
      { x: 10.4, y: 20.2, width: 100, height: 50 },
      debuggerCalls,
      [],
      { mainScroll: { x: 12, y: 1646 } },
    )

    const result = (await pageObserve.captureScreenshot(1, { element: '#card' }, null)) as {
      element?: string
    }

    const captureCall = debuggerCalls.find((call) => call.method === 'Page.captureScreenshot')
    const params = captureCall!.params as {
      clip: Record<string, number>
      captureBeyondViewport?: boolean
    }
    // clip 走主页面文档坐标：视口坐标的 rect 必须补上 scrollIntoView 后的滚动偏移
    expect(params.captureBeyondViewport).toBe(false)
    expect(params.clip.scale).toBe(1)
    expect(params.clip.width).toBe(100)
    expect(params.clip.height).toBe(50)
    expect(params.clip.x).toBeCloseTo(22.4)
    expect(params.clip.y).toBeCloseTo(1666.2)
    expect(result.element).toBe('#card')
  })

  test('adds the main page scroll only once for an element inside a frame', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const evaluateOptions: Array<Record<string, unknown> | undefined> = []
    const pageObserve = createObserveForScreenshot(
      { x: 10.4, y: 20.2, width: 100, height: 50 },
      debuggerCalls,
      [],
      {
        mainScroll: { x: 7, y: 1646 },
        frameTarget: { left: 40, top: 120, width: 300, height: 200 },
        evaluateOptions,
      },
    )

    await pageObserve.captureScreenshot(1, { element: '#card' }, '#panel')

    // 滚动偏移必须在主 frame 读取，不能沿用元素所在的 frame（否则读到 frame 内部滚动）
    expect(evaluateOptions[1]?.frameSelector).toBe('top')
    const captureCall = debuggerCalls.find((call) => call.method === 'Page.captureScreenshot')
    const clip = (captureCall!.params as { clip: Record<string, number> }).clip
    // frame 内部滚动已体现在元素 rect 中，这里只补 frame 偏移和一次主页面滚动
    expect(clip.width).toBe(100)
    expect(clip.height).toBe(50)
    expect(clip.x).toBeCloseTo(57.4)
    expect(clip.y).toBeCloseTo(1786.2)
  })

  test('adds the main page scroll to a frame clip', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageObserve = createObserveForScreenshot(null, debuggerCalls, [], {
      mainScroll: { x: 5, y: 900 },
      frameTarget: { left: 40, top: 120, width: 300, height: 200 },
    })

    await pageObserve.captureScreenshot(1, {}, '#panel')

    const captureCall = debuggerCalls.find((call) => call.method === 'Page.captureScreenshot')
    const clip = (captureCall!.params as { clip: Record<string, number> }).clip
    expect(clip.width).toBe(300)
    expect(clip.height).toBe(200)
    expect(clip.x).toBeCloseTo(45)
    expect(clip.y).toBeCloseTo(1020)
  })

  test('never overrides the device metrics on the screenshot path', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageObserve = createObserveForScreenshot(
      { x: 0, y: 0, width: 10, height: 10 },
      debuggerCalls,
    )

    await pageObserve.captureScreenshot(1, { element: '#card' }, null)

    const emulationCalls = debuggerCalls.filter((call) => call.method.startsWith('Emulation.'))
    expect(emulationCalls).toHaveLength(0)
    expect(debuggerCalls.map((call) => call.method)).not.toContain(
      'Emulation.setDeviceMetricsOverride',
    )
    expect(debuggerCalls.map((call) => call.method)).not.toContain(
      'Emulation.clearDeviceMetricsOverride',
    )
  })

  test('does not clean up device metrics when CDP screenshot rejects', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageObserve = createObserveForScreenshot(
      { x: 0, y: 0, width: 10, height: 10 },
      debuggerCalls,
      [],
      { rejectScreenshot: true },
    )

    await expect(pageObserve.captureScreenshot(1, { element: '#card' }, null)).rejects.toThrow(
      'CDP_DEADLINE_EXCEEDED',
    )

    // 截图本就没有临时视口覆盖，失败路径也不能去清用户显式设置的 viewport/device
    expect(debuggerCalls.map((call) => call.method)).not.toContain(
      'Emulation.clearDeviceMetricsOverride',
    )
    expect(debuggerCalls.map((call) => call.method)).not.toContain(
      'Emulation.setDeviceMetricsOverride',
    )
  })

  test('rejects element capture combined with --full', async () => {
    const pageObserve = createObserveForScreenshot(null, [])

    await expect(
      pageObserve.captureScreenshot(1, { element: '#card', full: true }, null),
    ).rejects.toThrow('cannot be combined')
  })

  test('throws a guided error when the element is missing', async () => {
    const pageObserve = createObserveForScreenshot(null, [])

    await expect(
      pageObserve.captureScreenshot(1, { element: '#missing' }, null),
    ).rejects.toMatchObject({
      message: 'element not found: #missing',
      code: 'ELEMENT_NOT_FOUND',
      suggestedAction: expect.stringContaining('selected frame'),
    })
  })
})

describe('page observe snapshot subtree', () => {
  test('scopes the traversal to the resolved target selector', async () => {
    const expressions: string[] = []
    const resolvedSelectors: string[] = []

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => {
          resolvedSelectors.push(selector)
          return { tab: stubTab(1), pageEpoch: 1, resolvedSelector: '#panel' }
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: { pageEpoch: 1, elements: [] },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageObserve.snapshotTab(1, null, { selector: '@e3#p1' })

    expect(resolvedSelectors).toEqual(['@e3#p1'])
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('const targetRootSelector = "#panel";')
    expect(expressions[0]).toContain('deepQuerySelector(document, targetRootSelector)')
    expect(expressions[0]).toContain('deepCollectElementsWithStats(scope)')
    expect(expressions[0]).not.toContain('deepCollectElements(document)')
  })

  test('throws a guided error when the snapshot target is missing', async () => {
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
          tab: stubTab(1),
          pageEpoch: 1,
          resolvedSelector: selector,
        }),
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: {} },
          value: { found: false, pageEpoch: 1 },
        })),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await expect(pageObserve.snapshotTab(1, null, { selector: '#missing' })).rejects.toMatchObject({
      message: 'element not found: #missing',
      code: 'ELEMENT_NOT_FOUND',
    })
  })
})

describe('page observe snapshot modal blocking', () => {
  test('returns modal description without running DOM traversal when a dialog is open', async () => {
    const state = createObserveState()
    state.session.dialogs.set(1, {
      open: true,
      type: 'confirm',
      message: 'Continue?',
      defaultPrompt: 'Yes',
      url: null,
      openedAt: new Date().toISOString(),
    })

    let evaluateCalls = 0
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state,
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          evaluateCalls += 1
          return {
            tab: { id: 1 },
            response: { result: {} },
            value: {},
          }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = (await pageObserve.snapshotTab(1, null)) as Record<string, unknown>

    expect(result).toEqual(
      expect.objectContaining({
        readyState: 'blocked',
        title: null,
        url: null,
        text: '',
        elements: [],
        frames: [],
        headings: [],
        buttons: [],
        modal: {
          open: true,
          type: 'confirm',
          message: 'Continue?',
          defaultPrompt: 'Yes',
        },
      }),
    )
    expect(evaluateCalls).toBe(0)
  })
})

describe('page observe snapshot role filter & incremental', () => {
  test('injects the role filter into the page expression', async () => {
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
            expressions.push(expression)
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

    await pageObserve.snapshotTab(1, null, { roles: ['button', 'link'] })

    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('const roles = ["button","link"];')
    expect(expressions[0]).toContain('!roles.includes(role)')
  })

  test('returns a full snapshot on the first --changed run and strips internal signatures', async () => {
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
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                pageEpoch: 1,
                elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
                signatures: ['@e1#p1~button~Save~Save'],
                full: true,
                unchangedCount: 0,
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = (await pageObserve.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as Record<string, unknown>

    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('const previousSignatures = [];')
    expect(expressions[0]).toContain('const changedMode = true;')
    expect(result).toEqual(
      expect.objectContaining({
        elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
        full: true,
        unchangedCount: 0,
      }),
    )
    expect(result).not.toHaveProperty('signatures')
  })

  test('diffs against the cached signatures on the next --changed run', async () => {
    const expressions: string[] = []
    const mockValues = [
      {
        pageEpoch: 1,
        elements: [
          { ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' },
          { ref: '@e2#p1', role: 'button', text: 'Cancel', name: 'Cancel' },
        ],
        signatures: ['@e1#p1~button~Save~Save', '@e2#p1~button~Cancel~Cancel'],
        full: true,
        unchangedCount: 0,
      },
      {
        pageEpoch: 1,
        elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
        signatures: ['@e1#p1~button~Save~Save', '@e2#p1~button~Cancel~Cancel'],
        full: false,
        unchangedCount: 1,
      },
    ]
    let callCount = 0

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
            expressions.push(expression)
            const value = mockValues[Math.min(callCount, mockValues.length - 1)]
            callCount += 1
            return {
              tab: { id: 1 },
              response: { result: {} },
              value,
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageObserve.snapshotTab(1, null, { changed: true, responseFormat: 'detailed' })

    const second = (await pageObserve.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as Record<string, unknown>

    expect(expressions).toHaveLength(2)
    expect(expressions[1]).toContain(
      'const previousSignatures = ["@e1#p1~button~Save~Save","@e2#p1~button~Cancel~Cancel"];',
    )
    expect(second).toEqual(
      expect.objectContaining({
        elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
        full: false,
        unchangedCount: 1,
      }),
    )
    expect(second).not.toHaveProperty('signatures')
  })

  test('invalidates the incremental cache when the page epoch changes', async () => {
    const expressions: string[] = []
    const state = createObserveState()

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state,
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                pageEpoch: 1,
                elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
                signatures: ['@e1#p1~button~Save~Save'],
                full: true,
                unchangedCount: 0,
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageObserve.snapshotTab(1, null, { changed: true })
    expect(expressions[0]).toContain('const previousSignatures = [];')

    state.targeting.pageEpochs.set(1, 2)
    await pageObserve.snapshotTab(1, null, { changed: true })

    expect(expressions).toHaveLength(2)
    expect(expressions[1]).toContain('const previousSignatures = [];')
  })

  test('does not update the incremental cache while a modal blocks the page', async () => {
    const expressions: string[] = []
    const state = createObserveState()
    state.session.dialogs.set(1, {
      open: true,
      type: 'confirm',
      message: 'Continue?',
      defaultPrompt: 'Yes',
      url: null,
      openedAt: new Date().toISOString(),
    })

    let evaluateCalls = 0
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state,
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            evaluateCalls += 1
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                pageEpoch: 1,
                elements: [],
                signatures: ['@e1#p1~button~Save~Save'],
                full: true,
                unchangedCount: 0,
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const blocked = (await pageObserve.snapshotTab(1, null, {
      changed: true,
      roles: ['button'],
    })) as Record<string, unknown>

    expect(blocked).toEqual(expect.objectContaining({ readyState: 'blocked' }))
    expect(blocked).not.toHaveProperty('full')
    expect(blocked).not.toHaveProperty('unchangedCount')
    expect(blocked).not.toHaveProperty('signatures')
    expect(evaluateCalls).toBe(0)

    // modal 分支不写缓存：对话框关闭后的首次 --changed 仍退化为全量
    state.session.dialogs.delete(1)
    await pageObserve.snapshotTab(1, null, { changed: true })

    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('const previousSignatures = [];')
  })

  test('does not reuse role-filtered signatures for a later full --changed snapshot', async () => {
    const expressions: string[] = []
    const state = createObserveState()

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state,
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                pageEpoch: 1,
                elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
                signatures: ['@e1#p1~button~Save~Save'],
                full: true,
                unchangedCount: 0,
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    // 先跑 role 子集快照，把 button 子集签名写入缓存
    await pageObserve.snapshotTab(1, null, { roles: ['button'], changed: true })
    // 再跑不带 roles 的全量 --changed：若命中 button 子集缓存会把非 button 元素全判为 changed
    await pageObserve.snapshotTab(1, null, { changed: true })

    expect(expressions).toHaveLength(2)
    expect(expressions[0]).toContain('const roles = ["button"];')
    expect(expressions[0]).toContain('const previousSignatures = [];')
    expect(expressions[1]).toContain('const roles = [];')
    expect(expressions[1]).toContain('const previousSignatures = [];')
  })

  test('does not reuse a subtree snapshot signature for the full --changed snapshot', async () => {
    const expressions: string[] = []
    const state = createObserveState()

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state,
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async (_tabId: unknown, _selector: string) => ({
          tab: stubTab(1),
          pageEpoch: 1,
          resolvedSelector: '#panel',
        }),
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                pageEpoch: 1,
                elements: [{ ref: '@e1#p1', role: 'button', text: 'Save', name: 'Save' }],
                signatures: ['@e1#p1~button~Save~Save'],
                full: true,
                unchangedCount: 0,
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageObserve.snapshotTab(1, null, { selector: '#panel', changed: true })
    await pageObserve.snapshotTab(1, null, { changed: true })

    expect(expressions).toHaveLength(2)
    expect(expressions[0]).toContain('const targetRootSelector = "#panel";')
    expect(expressions[0]).toContain('const previousSignatures = [];')
    expect(expressions[1]).toContain('const targetRootSelector = null;')
    expect(expressions[1]).toContain('const previousSignatures = [];')
  })
})

describe('page observe waitForText gone', () => {
  test('waits for text to disappear when gone is set', async () => {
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
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                outcome: {
                  status: 'matched',
                  value: { waited: true, condition: 'text-gone', text: 'Loading' },
                },
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForText(1, 'Loading', 1000, null, true)

    expect(result).toEqual({ waited: true, condition: 'text-gone', text: 'Loading' })
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('deepTextIncludes(document, "Loading")')
    expect(expressions[0]).toContain('return !found')
  })

  test('reads text inside nested open shadow roots and does not treat it as gone', async () => {
    const deepButton = new ObserveNode()
    deepButton.innerText = 'Deep Save'
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = new ObserveDocument([deepButton])
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([innerHost])
    const doc = new ObserveDocument([outerHost])
    doc.body.innerText = 'Light DOM text'
    const h = expressionHarness(doc)

    const found = await h.domain.waitForText(1, 'deep save', 1000, null, false)
    expect(found).toEqual({ waited: true, condition: 'text', text: 'deep save' })
    const lightFound = await h.domain.waitForText(1, 'light dom', 1000, null, false)
    expect(lightFound).toEqual({ waited: true, condition: 'text', text: 'light dom' })

    // shadow root 里仍有文本时，text-gone 不能被 document.body.innerText 误判为已消失
    await expect(h.domain.waitForText(1, 'Deep Save', 100, null, true)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })

    deepButton.innerText = ''
    const gone = await h.domain.waitForText(1, 'Deep Save', 1000, null, true)
    expect(gone).toEqual({ waited: true, condition: 'text-gone', text: 'Deep Save' })
  })

  test('ignores script/style/hidden text and matches nested shadow direct text nodes', async () => {
    const style = new ObserveNode('STYLE')
    style.innerText = '.save::before { content: "Hidden Save" }'
    const script = new ObserveNode('SCRIPT')
    script.innerText = 'const label = "Hidden Save"'
    const hiddenByStyle = new ObserveNode('DIV')
    hiddenByStyle.innerText = 'Hidden Save'
    hiddenByStyle.style.display = 'none'
    const hiddenByAttribute = new ObserveNode('DIV')
    hiddenByAttribute.innerText = 'Hidden Save'
    hiddenByAttribute.hidden = true

    const innerShadow = new ObserveDocument()
    innerShadow.childNodes = [{ nodeType: 3, textContent: 'Direct Shadow Save' }]
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = innerShadow
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([innerHost])

    const doc = new ObserveDocument([style, script, hiddenByStyle, hiddenByAttribute, outerHost])
    const h = expressionHarness(doc)

    // querySelectorAll('*') 会返回这些元素，但源码/隐藏内容不能当作可见文本。
    await expect(h.domain.waitForText(1, 'Hidden Save', 100, null, false)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })
    const gone = await h.domain.waitForText(1, 'Hidden Save', 1000, null, true)
    expect(gone).toEqual({ waited: true, condition: 'text-gone', text: 'Hidden Save' })

    const direct = await h.domain.waitForText(1, 'direct shadow save', 1000, null, false)
    expect(direct).toEqual({ waited: true, condition: 'text', text: 'direct shadow save' })
  })
})

function createWaitCancellationContext() {
  const operation = createOperationContext('wait-cancel-test', null)
  return {
    context: operation.context,
    cancel: (reason = 'relay budget elapsed') => operation.cancel(reason),
    dispose: operation.dispose,
  }
}

function createWaitDependencies(overrides: {
  evaluateInTabContext: EvaluateInTabContext
  sendDebuggerCommand?: SendDebuggerCommand
}) {
  return stub<PageObserveDependencies>({
    state: createObserveState(),
    getTargetTab: async () => stubTab(1),
    resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
      tab: stubTab(1),
      pageEpoch: 1,
      resolvedSelector: selector,
    }),
    resolveFrameTarget: async () => {
      throw new Error('not used')
    },
    evaluateInTabContext: overrides.evaluateInTabContext,
    sendDebuggerCommand: overrides.sendDebuggerCommand ?? stubDebuggerCommand(undefined),
  })
}

function defineGlobalTestValue(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

function installDebuggerEventStub(options: { onAddListener?: () => void } = {}) {
  const originalChrome = globalThis.chrome
  const added: Array<(source: { tabId?: number }, method: string, params?: unknown) => void> = []
  const removed: Array<(source: { tabId?: number }, method: string, params?: unknown) => void> = []
  defineGlobalTestValue('chrome', {
    debugger: {
      onEvent: {
        addListener: (
          listener: (source: { tabId?: number }, method: string, params?: unknown) => void,
        ) => {
          added.push(listener)
          options.onAddListener?.()
        },
        removeListener: (
          listener: (source: { tabId?: number }, method: string, params?: unknown) => void,
        ) => {
          removed.push(listener)
        },
      },
    },
  })
  return {
    added,
    removed,
    restore: () => defineGlobalTestValue('chrome', originalChrome),
  }
}

function installTimerSpy() {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const created: Array<{ id: ReturnType<typeof setTimeout>; delay: number | undefined }> = []
  const cleared: Array<ReturnType<typeof setTimeout>> = []
  const spySetTimeout = (
    callback: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    const id = Reflect.apply(originalSetTimeout, globalThis, [
      callback,
      delay,
      ...args,
    ]) as ReturnType<typeof setTimeout>
    created.push({ id, delay })
    return id
  }
  const spyClearTimeout = (id?: ReturnType<typeof setTimeout>): void => {
    if (id !== undefined) cleared.push(id)
    Reflect.apply(originalClearTimeout, globalThis, [id])
  }
  Reflect.set(globalThis, 'setTimeout', spySetTimeout)
  Reflect.set(globalThis, 'clearTimeout', spyClearTimeout)
  return {
    created,
    cleared,
    restore: () => {
      Reflect.set(globalThis, 'setTimeout', originalSetTimeout)
      Reflect.set(globalThis, 'clearTimeout', originalClearTimeout)
    },
  }
}

describe('page observe wait cancellation', () => {
  test('running time wait rejects promptly with COMMAND_CANCELLED', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    const pageObserve = createPageObserveDomain(
      createWaitDependencies({
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          throw new Error('time wait must not evaluate')
        }),
      }),
    )

    const startedAt = Date.now()
    const pending = pageObserve.waitWithTimeout(1, 5000, context)
    await Bun.sleep(20)
    cancel()
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(Date.now() - startedAt).toBeLessThan(500)
    dispose()
  })

  for (const kind of ['selector', 'text', 'fn'] as const) {
    test(`${kind} polling stops after cancellation and does not evaluate again`, async () => {
      const { context, cancel, dispose } = createWaitCancellationContext()
      const evaluateOptions: Array<EvaluateInTabContextOptions | undefined> = []
      let firstEvaluated!: () => void
      const firstEvaluatedPromise = new Promise<void>((resolve) => {
        firstEvaluated = resolve
      })
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(
            async (_tabId: unknown, _expression: string, options?: EvaluateInTabContextOptions) => {
              evaluateOptions.push(options)
              firstEvaluated()
              return { tab: stubTab(1), response: { result: {} }, value: false }
            },
          ),
        }),
      )

      const pending =
        kind === 'selector'
          ? pageObserve.waitForSelectorState(1, '#done', 'visible', 1000, null, context)
          : kind === 'text'
            ? pageObserve.waitForText(1, 'Done', 1000, null, false, context)
            : pageObserve.waitForExpression(1, 'window.done', 1000, null, context)
      const outcome = pending.catch((error) => error)
      await firstEvaluatedPromise
      const cancelledAt = Date.now()
      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(Date.now() - cancelledAt).toBeLessThan(300)
      expect(evaluateOptions).toHaveLength(2)
      expect(evaluateOptions[0]?.commandContext).not.toBe(context)
      expect(evaluateOptions[0]?.commandContext?.cancelled).toBe(true)
      expect(evaluateOptions[1]?.commandContext).toBeUndefined()

      // 第二次调用是取消探针；超过一个轮询间隔后没有新的条件 evaluate。
      await Bun.sleep(120)
      expect(evaluateOptions).toHaveLength(2)
      dispose()
    })
  }

  test('cancelling load wait cleans up the debugger listener and timer and drops a late event', async () => {
    const debuggerStub = installDebuggerEventStub()
    const timerSpy = installTimerSpy()
    const { context, cancel, dispose } = createWaitCancellationContext()
    const evaluateOptions: Array<EvaluateInTabContextOptions | undefined> = []
    const debuggerCalls: Array<{ method: string; context: unknown }> = []
    let enableStarted!: () => void
    const enableStartedPromise = new Promise<void>((resolve) => {
      enableStarted = resolve
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(
            async (_tabId: unknown, expression: string, options?: EvaluateInTabContextOptions) => {
              expect(expression).toBe('document.readyState')
              evaluateOptions.push(options)
              return { tab: stubTab(1), response: { result: {} }, value: 'interactive' }
            },
          ),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (
              _tabId: number,
              method: string,
              _params?: Record<string, unknown>,
              commandContext?: unknown,
            ) => {
              debuggerCalls.push({ method, context: commandContext })
              enableStarted()
              return undefined
            },
          ),
        }),
      )

      const pending = pageObserve.waitForLoadEvent(1, 4321, context)
      const outcome = pending.catch((error) => error)
      await enableStartedPromise
      expect(evaluateOptions[0]?.commandContext).toBe(context)
      expect(debuggerCalls).toEqual([{ method: 'Page.enable', context }])
      expect(debuggerStub.added).toHaveLength(1)

      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
      const debuggerTimer = timerSpy.created.find((entry) => entry.delay === 4321)
      expect(debuggerTimer).toBeDefined()
      expect(timerSpy.cleared).toContain(debuggerTimer!.id)

      // 迟到的 load 事件不能把已取消的 wait 变成成功。
      debuggerStub.added[0]!({ tabId: 1 }, 'Page.loadEventFired', {})
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    } finally {
      timerSpy.restore()
      debuggerStub.restore()
      dispose()
    }
  })

  test('cancelling networkidle wait cleans up and forwards context to lifecycle commands', async () => {
    const debuggerStub = installDebuggerEventStub()
    const timerSpy = installTimerSpy()
    const { context, cancel, dispose } = createWaitCancellationContext()
    const debuggerCalls: Array<{ method: string; context: unknown }> = []
    let lifecycleStarted!: () => void
    const lifecycleStartedPromise = new Promise<void>((resolve) => {
      lifecycleStarted = resolve
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
            throw new Error('networkidle must not evaluate before subscribing')
          }),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (
              _tabId: number,
              method: string,
              _params?: Record<string, unknown>,
              commandContext?: unknown,
            ) => {
              debuggerCalls.push({ method, context: commandContext })
              if (method === 'Page.setLifecycleEventsEnabled') lifecycleStarted()
              return undefined
            },
          ),
        }),
      )

      const pending = pageObserve.waitForNetworkIdle(1, 4321, context)
      const outcome = pending.catch((error) => error)
      await lifecycleStartedPromise
      expect(debuggerCalls).toContainEqual({ method: 'Page.enable', context })
      expect(debuggerCalls).toContainEqual({
        method: 'Page.setLifecycleEventsEnabled',
        context,
      })
      expect(debuggerStub.added).toHaveLength(1)

      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
      const debuggerTimer = timerSpy.created.find((entry) => entry.delay === 4321)
      expect(debuggerTimer).toBeDefined()
      expect(timerSpy.cleared).toContain(debuggerTimer!.id)

      debuggerStub.added[0]!({ tabId: 1 }, 'Page.lifecycleEvent', { name: 'networkidle' })
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    } finally {
      timerSpy.restore()
      debuggerStub.restore()
      dispose()
    }
  })

  test('pre-cancelled context does not start a wait evaluation', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    let evaluated = 0
    const pageObserve = createPageObserveDomain(
      createWaitDependencies({
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          evaluated += 1
          return { tab: stubTab(1), response: { result: {} }, value: true }
        }),
      }),
    )

    cancel('pre-cancelled')
    await expect(
      pageObserve.waitForSelectorState(1, '#done', 'visible', 1000, null, context),
    ).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(evaluated).toBe(0)
    dispose()
  })

  test('an abort between listener registration and enable never calls enable', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    const debuggerCalls: Array<{ method: string }> = []
    // abort 恰好落在 listener 注册之后、enable 之前
    const debuggerStub = installDebuggerEventStub({
      onAddListener: () => cancel('aborted before enable'),
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
            tab: stubTab(1),
            response: { result: {} },
            value: 'interactive',
          })),
          sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
            debuggerCalls.push({ method })
            return undefined
          }),
        }),
      )

      const pending = pageObserve.waitForLoadEvent(1, 4321, context)
      await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      // 等待已被取消：不能再向页面发送 Page.enable
      expect(debuggerCalls).toEqual([])
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
    } finally {
      debuggerStub.restore()
      dispose()
    }
  })
})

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
            expressions.push(expression)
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
            expressions.push(expression)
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

// 执行真正的注入表达式；只模拟 DOM API，不模拟 snapshot/find 的返回值。
class ObserveNode {
  attributes = new Map<string, string>()
  children: ObserveNode[] = []
  childNodes: Array<{ nodeType?: number; textContent?: string | null }> = []
  shadowRoot: ObserveDocument | null = null
  innerText = ''
  hidden = false
  style: { display?: string; visibility?: string; opacity?: string | number } = {}
  id = ''
  className = ''
  name = ''
  title = ''
  src = ''
  href = ''
  type = 'text'
  value = ''
  checked = false
  disabled = false
  ownerDocument!: ObserveDocument
  /** 显式 tree scope；缺省按 ownerDocument 判定，影子树节点天然落在各自 shadow root */
  treeScope: ObserveDocument | null = null
  reads = new Map<string, number>()
  tagName: string
  constructor(tagName = 'BUTTON') {
    this.tagName = tagName
  }
  checkVisibility() {
    if (this.hidden) return false
    return !(
      this.style.display === 'none' ||
      this.style.visibility === 'hidden' ||
      this.style.opacity === 0 ||
      this.style.opacity === '0'
    )
  }
  getRootNode() {
    return this.treeScope ?? this.ownerDocument ?? null
  }
  getAttribute(key: string) {
    this.reads.set(key, (this.reads.get(key) || 0) + 1)
    return this.attributes.get(key) ?? null
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value)
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 20, height: 10 }
  }
  matches(selector: string): boolean {
    return selector.split(',').some((raw) => {
      let part = raw.trim()
      if (part === '*') return true
      // 简单类选择器：用于 Ant 组件语义节点（如 .ant-select-tree-node-content-wrapper[title]）
      const classMatch = /\.([\w-]+)/.exec(part)
      if (classMatch) {
        if (!this.className.split(/\s+/).includes(classMatch[1]!)) return false
        part = part.replace(/\.[\w-]+/, '')
        if (!part) return true
      }
      if (part.startsWith('#')) return this.id === part.slice(1)
      const attr = /\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]/.exec(part)
      const tag = /^[a-z0-9]+/i.exec(part)?.[0]
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
      if (part.includes(':not'))
        return this.tagName === 'INPUT' ? this.type !== 'hidden' : this.attributes.has('tabindex')
      if (part === 'label[for]') return this.tagName === 'LABEL' && this.attributes.has('for')
      return (
        !attr ||
        (this.attributes.has(attr[1]!) && (!attr[2] || this.attributes.get(attr[1]!) === attr[2]))
      )
    })
  }
  closest(selector: string) {
    return this.matches(selector) ? this : null
  }
  querySelectorAll(selector: string) {
    this.ownerDocument.queries++
    return this.children.filter((node) => node.matches(selector))
  }
}
class ObserveInput extends ObserveNode {
  constructor() {
    super('INPUT')
  }
}
class ObserveAnchor extends ObserveNode {
  constructor() {
    super('A')
    this.setAttribute('href', '/a')
    this.href = '/a'
  }
}
class ObserveFrame extends ObserveNode {
  constructor() {
    super('IFRAME')
  }
}
class ObserveDocument {
  title = ''
  readyState = 'complete'
  body = { innerText: '' }
  childNodes: Array<{ nodeType?: number; textContent?: string | null }> = []
  queries = 0
  /** 测试用：注入脚本在每个 yield 之后调用，用于模拟遍历期间的 DOM 变化 */
  __autobrowserTestHook__?: (yieldIndex: number) => void
  defaultView = {
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  }
  nodes: ObserveNode[]
  constructor(nodes: ObserveNode[] = []) {
    this.nodes = nodes
    this.attach()
  }
  attach() {
    const visit = (nodes: ObserveNode[]) => {
      for (const node of nodes) {
        node.ownerDocument = this
        if (node.children.length) visit(node.children)
      }
    }
    visit(this.nodes)
  }
  querySelectorAll(selector: string) {
    this.queries++
    return this.matching(selector)
  }
  // 单独计数：名称索引若退化为逐 id 选择器查询，这里能直接观测到
  querySelector(selector: string) {
    this.queries++
    return this.matching(selector)[0] ?? null
  }
  private matching(selector: string) {
    this.attach()
    return this.nodes.filter((node) => node.matches(selector))
  }
  getElementById(id: string) {
    this.attach()
    return this.nodes.find((node) => node.id === id) ?? null
  }
}
function expressionHarness(
  document: ObserveDocument,
  options: { transformExpression?: (expression: string) => string } = {},
) {
  const state = createObserveState()
  const documents = new Map<string, ObserveDocument>([['top', document]])
  const payloads: unknown[] = []
  const domain = createPageObserveDomain(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: async (_: unknown, selector: string) =>
        stub<ResolvedSelectorTarget>({ tab: stubTab(1), resolvedSelector: selector }),
      resolveFrameTarget: async () => {
        throw new Error('unused')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_: unknown, expression: string, callOptions?: { frameSelector?: string }) => {
          const frame = callOptions?.frameSelector || state.targeting.selectedFrames.get(1) || 'top'
          const doc = documents.get(frame)!
          const source = options.transformExpression
            ? options.transformExpression(expression)
            : expression
          const value = await new Function(
            'document',
            'location',
            'window',
            'HTMLElement',
            'HTMLInputElement',
            'HTMLAnchorElement',
            'HTMLIFrameElement',
            'getComputedStyle',
            `return ${source}`,
          )(
            doc,
            { href: doc.title },
            { scrollX: 0, scrollY: 0 },
            ObserveNode,
            ObserveInput,
            ObserveAnchor,
            ObserveFrame,
            doc.defaultView.getComputedStyle,
          )
          payloads.push(value)
          return { tab: { id: 1 }, response: { result: {} }, value }
        },
      ),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
  return { domain, state, documents, payloads }
}

/**
 * 仅测试用：把注入脚本里的节点上限改成 0，强制走"首次收集已饱和"的回退分支。
 * 生产代码的 50k 上限不变，这里也不改动任何真实 DOM 规模。
 */
function forceNodeLimitSaturation(expression: string): string {
  const saturated = expression.replace(
    'const nodeLimit = normalizeMaxNodes();',
    'const nodeLimit = 0;',
  )
  expect(saturated).not.toBe(expression)
  return saturated
}

/**
 * 仅测试用：在每个 await yieldToBrowser() 之后调用 fixture 上的 hook，
 * 模拟页面在遍历期间新增/删除/重排节点。hook 挂在 document 实例上，不污染全局。
 */
function injectYieldHook(expression: string): string {
  let index = 0
  return expression.replace(/await yieldToBrowser\(\);/g, () => {
    index += 1
    return (
      'await yieldToBrowser(); ' +
      `if (document.__autobrowserTestHook__) document.__autobrowserTestHook__(${index});`
    )
  })
}

/** 组合多个表达式变换：饱和回退与 yield hook 可同时启用。 */
function combineTransforms(...transforms: Array<(expression: string) => string>) {
  return (expression: string) =>
    transforms.reduce((source, transform) => transform(source), expression)
}

type ObservedSnapshot = {
  elements: Array<Record<string, unknown>>
  frames: Array<{ ref: string }>
  full: boolean
  removedRefs: string[]
  truncated?: boolean
}

type ObservedSnapshotDetail = ObservedSnapshot & {
  headings: Array<{ text: string; tag: string }>
  buttons: Array<{ text: string; tag: string }>
}

/** 一次快照遍历的固定样本：可点击元素、链接、标题与内嵌 frame 各一。 */
function createSnapshotFixture(): ObserveDocument {
  const button = new ObserveNode('BUTTON')
  button.innerText = 'Save'
  const link = new ObserveAnchor()
  link.innerText = 'Docs'
  const heading = new ObserveNode('H2')
  heading.innerText = 'Section'
  const frame = new ObserveFrame()
  frame.name = 'preview'
  return new ObserveDocument([button, link, heading, frame])
}

describe('executed observation expressions', () => {
  test('find deduplicates native and indexed labels by DOM identity for exact names', async () => {
    const input = new ObserveInput()
    input.id = 'control-99'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', input.id)
    label.innerText = 'Control 99'
    Object.assign(input, { labels: [label] })
    const doc = new ObserveDocument([input, label])
    const h = expressionHarness(doc)
    const result = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'textbox',
        name: 'Control 99',
        exact: true,
      }),
      null,
    )
    expect(result.match?.name).toBe('Control 99')
    expect(result.match?.ref).toBe('@e1#p1')
    // 整页 find 在候选时点重新收集一次：初始收集 + 候选收集
    expect(doc.queries).toBe(2)
  })

  test('find retains distinct same-text wrapping and external labels from both sources', async () => {
    for (const nativeIncludesExternal of [false, true]) {
      const input = new ObserveInput()
      input.id = 'control'
      const wrapping = new ObserveNode('LABEL')
      wrapping.innerText = 'Control'
      wrapping.children = [input]
      const external = new ObserveNode('LABEL')
      external.setAttribute('for', input.id)
      external.innerText = 'Control'
      Object.assign(input, { labels: nativeIncludesExternal ? [wrapping, external] : [wrapping] })
      const doc = new ObserveDocument([wrapping, input, external])
      const h = expressionHarness(doc)
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({
          strategy: 'role',
          role: 'textbox',
          name: 'Control Control',
          exact: true,
        }),
        null,
      )
      expect(result.match?.name).toBe('Control Control')
      expect(doc.queries).toBe(2)
    }
  })

  test('snapshot refreshes the DOM at every stage and needs five traversals for a full document', async () => {
    const doc = createSnapshotFixture()
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 整页 snapshot 分阶段刷新：初始收集 + 候选/frame + elementRef + frameRef + 摘要
    expect(doc.queries).toBe(5)
    expect(snapshot.elements.map((element) => element.ref)).toEqual(['@e1#p1', '@e2#p1'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Save', 'Docs'])
    expect(snapshot.elements.map((element) => element.role)).toEqual(['button', 'link'])
    expect(snapshot.headings.map((heading) => heading.text)).toEqual(['Section'])
    expect(snapshot.buttons.map((button) => button.text)).toEqual(['Save'])
    expect(snapshot.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
  })

  test('subtree snapshot keeps scanning the whole document for ref high water', async () => {
    const link = new ObserveAnchor()
    link.innerText = 'Book title'
    const host = new ObserveNode('Z-BOOKCARD')
    host.id = 'card'
    host.children = [link]
    const doc = new ObserveDocument([host])

    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#card',
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 子树 scope 只覆盖自身，ref 高水位仍需扫描整个 document
    expect(doc.queries).toBe(6)
    expect(scoped.elements.map((element) => element.text)).toEqual(['Book title'])
  })

  test('snapshot falls back to full queries when the deep collection is saturated', async () => {
    const doc = createSnapshotFixture()
    const saturated = expressionHarness(doc, {
      transformExpression: forceNodeLimitSaturation,
    })

    const snapshot = (await saturated.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 初始收集已饱和：整轮都走旧的完整查询，不再做无效收集（与旧路径同为 7 次）
    expect(doc.queries).toBe(7)
    expect(snapshot.elements.map((element) => element.ref)).toEqual(['@e1#p1', '@e2#p1'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Save', 'Docs'])
    expect(snapshot.headings.map((heading) => heading.text)).toEqual(['Section'])
    expect(snapshot.buttons.map((button) => button.text)).toEqual(['Save'])
    expect(snapshot.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
  })

  test('snapshot spends one extra collection to notice a mid-run saturation', async () => {
    const buildFixture = () => {
      const doc = createSnapshotFixture()
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后把节点数推过上限：候选阶段的收集才会发现截断
        for (let count = 0; count < 2; count += 1) {
          const button = new ObserveNode('BUTTON')
          button.innerText = `Late ${count}`
          doc.nodes.push(button)
        }
      }
      return doc
    }
    const limitExpression = (expression: string) => {
      const limited = expression.replace(
        'const nodeLimit = normalizeMaxNodes();',
        'const nodeLimit = 5;',
      )
      expect(limited).not.toBe(expression)
      return limited
    }

    const midDoc = buildFixture()
    const midSaturation = expressionHarness(midDoc, {
      transformExpression: combineTransforms(limitExpression, injectYieldHook),
    })
    const midSnapshot = (await midSaturation.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    const legacyDoc = buildFixture()
    const legacy = expressionHarness(legacyDoc, {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const legacySnapshot = (await legacy.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 只有发现截断的那一次收集是额外的：旧路径 7 次 + 1 次探测
    expect(midDoc.queries).toBe(8)
    expect(legacyDoc.queries).toBe(7)
    expect(midSnapshot.elements.map((element) => element.text)).toEqual(
      legacySnapshot.elements.map((element) => element.text),
    )
    expect(midSnapshot.elements.map((element) => element.ref)).toEqual(
      legacySnapshot.elements.map((element) => element.ref),
    )
  })

  test('find falls back to full queries when the deep collection is saturated', async () => {
    const button = new ObserveNode('BUTTON')
    button.innerText = 'Save'
    const plainDoc = new ObserveDocument([button])
    const plain = expressionHarness(plainDoc)
    const plainResult = await plain.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )
    expect(plainDoc.queries).toBe(2)

    const saturatedButton = new ObserveNode('BUTTON')
    saturatedButton.innerText = 'Save'
    const doc = new ObserveDocument([saturatedButton])
    const saturated = expressionHarness(doc, {
      transformExpression: forceNodeLimitSaturation,
    })
    const saturatedResult = await saturated.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )

    // 初始收集已饱和：直接回退旧的完整查询（与旧路径同为 2 次）
    expect(doc.queries).toBe(2)
    expect(saturatedResult.match).toEqual(plainResult.match)
  })

  test('find reuses one candidate collection for interactive and specialised selectors', async () => {
    const input = new ObserveInput()
    input.id = 'field'
    input.value = 'Street'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'field')
    label.innerText = 'Street name'
    const doc = new ObserveDocument([input, label])

    const h = expressionHarness(doc)
    const result = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Street name', exact: true }),
      null,
    )

    expect(result.match?.name).toBe('Street name')
    // 初始收集 + 候选收集；label 策略不再单独扫一次全树（旧路径为 3 次）
    expect(doc.queries).toBe(2)
  })

  test('snapshot refreshes the DOM after the first yield exactly like the legacy query path', async () => {
    const buildFixture = () => {
      const original = new ObserveNode('BUTTON')
      original.innerText = 'Original'
      const removed = new ObserveNode('BUTTON')
      removed.innerText = 'Removed'
      const inserted = new ObserveNode('BUTTON')
      inserted.innerText = 'Inserted'
      const doc = new ObserveDocument([original, removed])
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后：删除旧目标、新增目标并重排
        doc.nodes = [original, inserted]
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 首个 yield 之后的 DOM 变化必须被看到，且与旧查询路径逐字段一致
    expect(optimized.elements.map((element) => element.text)).toEqual(['Original', 'Inserted'])
    expect(optimized.elements.map((element) => element.ref)).toEqual(
      legacy.elements.map((element) => element.ref),
    )
    expect(optimized.elements.map((element) => element.text)).toEqual(
      legacy.elements.map((element) => element.text),
    )
  })

  test('snapshot refreshes ref carriers and summaries after the element loop yield', async () => {
    const buildFixture = () => {
      const buttons = Array.from({ length: 25 }, (_, index) => {
        const button = new ObserveNode('BUTTON')
        button.innerText = `Button ${index}`
        return button
      })
      const doc = new ObserveDocument(buttons)
      const frame = new ObserveFrame()
      doc.nodes.push(frame)
      const late = new ObserveNode('H2')
      late.innerText = 'Late Heading'
      const frameHolder = new ObserveNode('DIV')
      frameHolder.setAttribute(AGENT_FRAME_REF_ATTRIBUTE, 'f3')
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 4) return
        // 元素循环里的 yield 之后新增节点：frame ref 载体与摘要都必须重新收集
        doc.nodes.push(late, frameHolder)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    expect(optimized.elements).toHaveLength(25)
    // 摘要在元素循环之后重新收集，必须看到 yield 期间新增的标题
    expect(optimized.headings.map((heading) => heading.text)).toEqual(['Late Heading'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(
      legacy.headings.map((heading) => heading.text),
    )
    // frame ref 高水位在元素循环之后重新收集，必须被新节点抬到 f3 之后
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(['@f4#p1'])
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(
      legacy.frames.map((frame) => frame.ref),
    )
  })

  test('snapshot refreshes element ref carriers after the frames yield', async () => {
    const buildFixture = () => {
      const button = new ObserveNode('BUTTON')
      button.innerText = 'Original'
      const doc = new ObserveDocument([button])
      const refHolder = new ObserveNode('DIV')
      refHolder.setAttribute(AGENT_ELEMENT_REF_ATTRIBUTE, 'e5')
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 3) return
        // frame 阶段之后的 yield 期间新增带 ref 的节点，元素 ref 高水位必须重新收集
        doc.nodes.push(refHolder)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 高水位被新节点抬到 5：新分配的元素 ref 从 e6 开始
    expect(optimized.elements.map((element) => element.ref)).toEqual(['@e6#p1'])
    expect(optimized.elements.map((element) => element.ref)).toEqual(
      legacy.elements.map((element) => element.ref),
    )
  })

  test('snapshot collects summaries after the frame ref attribute write', async () => {
    const buildFixture = () => {
      const frame = new ObserveFrame()
      const doc = new ObserveDocument([frame])
      const afterRef = new ObserveNode('H2')
      afterRef.innerText = 'After Frame Ref'
      const setAttribute = frame.setAttribute.bind(frame)
      frame.setAttribute = (key: string, value: string) => {
        setAttribute(key, value)
        // 模拟 attributeChangedCallback 触发的同步 DOM 变化
        if (key === AGENT_FRAME_REF_ATTRIBUTE) doc.nodes.push(afterRef)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture()).domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: forceNodeLimitSaturation,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 摘要必须晚于 frame ref 写入，才能看到写入触发的 DOM 变化
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(['After Frame Ref'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(
      legacy.headings.map((heading) => heading.text),
    )
  })

  test('find refreshes candidates after the first yield and keeps the broad text timing', async () => {
    const buildFixture = () => {
      const original = new ObserveNode('BUTTON')
      original.innerText = 'Original'
      const broad = new ObserveNode('DIV')
      broad.innerText = 'Broad Target'
      const doc = new ObserveDocument([original, broad])
      const insertedButton = new ObserveNode('BUTTON')
      insertedButton.innerText = 'Inserted Target'
      const insertedBroad = new ObserveNode('DIV')
      insertedBroad.innerText = 'Broad Target'
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后插入可交互目标与同名纯文本节点
        doc.nodes = [original, broad, insertedButton, insertedBroad]
      }
      return doc
    }

    // 首个 yield 之后插入的可交互目标必须能被找到
    const optimizedHarness = expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    })
    const legacyHarness = expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const optimizedFound = await optimizedHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Inserted Target' }),
      null,
    )
    const legacyFound = await legacyHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Inserted Target' }),
      null,
    )
    expect(optimizedFound.match?.text).toBe('Inserted Target')
    expect(optimizedFound.match).toEqual(legacyFound.match)

    // broad text 兜底仍使用初始收集：yield 之后插入的同名节点不会被它看到
    const optimizedBroadHarness = expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    })
    const legacyBroadHarness = expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const optimizedBroad = await optimizedBroadHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'text',
        query: 'Broad Target',
        requireUnique: true,
      }),
      null,
    )
    const legacyBroad = await legacyBroadHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'text',
        query: 'Broad Target',
        requireUnique: true,
      }),
      null,
    )
    expect(optimizedBroad.match?.text).toBe('Broad Target')
    expect(optimizedBroad.match).toEqual(legacyBroad.match)
  })

  test('ambiguity candidates survive the real command error serializer', async () => {
    const h = expressionHarness(
      new ObserveDocument(Array.from({ length: 25 }, () => new ObserveNode())),
    )
    const error = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({
          strategy: 'role',
          role: 'button',
          requireUnique: true,
        }),
        null,
      )
      .then(
        () => {
          throw new Error('expected ambiguity')
        },
        (error: unknown) => error,
      )
    const serialized = JSON.parse(JSON.stringify(serializeCommandError(error)))
    expect(serialized.code).toBe('AMBIGUOUS_TARGET')
    expect(serialized.details.candidates).toHaveLength(10)
    expect(serialized.details.candidates[0].ref).toBe('@e1#p1')
    expect(serialized.suggestedAction).toContain('--exact')
    expect(new TextEncoder().encode(JSON.stringify(serialized)).length).toBeLessThan(20000)
  })

  test('password values are never read or included in names, text, signatures or payloads', async () => {
    const unlabeled = new ObserveInput(),
      labeled = new ObserveInput(),
      aria = new ObserveInput()
    const nodes = [unlabeled, labeled, aria]
    const secret = 'private-password-do-not-export'
    let valueReads = 0
    for (const node of nodes) {
      node.type = 'password'
      node.setAttribute('type', 'password')
      node.innerText = secret
      Object.defineProperty(node, 'value', {
        configurable: true,
        get: () => {
          valueReads++
          return secret
        },
      })
    }
    labeled.id = 'password'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'password')
    label.innerText = 'Account password'
    aria.setAttribute('aria-label', 'Secret input')
    const h = expressionHarness(new ObserveDocument([...nodes, label]))
    const first = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(first.elements.map((node) => node.value)).toEqual([null, null, null])
    expect(first.elements.map((node) => node.name)).toEqual([
      '',
      'Account password',
      'Secret input',
    ])
    expect(first.elements.map((node) => node.text)).toEqual(['', '', ''])
    const signatures = (h.payloads.at(-1) as { signatures: string[] }).signatures
    for (const node of nodes)
      Object.defineProperty(node, 'value', {
        get: () => {
          valueReads++
          return 'changed-password'
        },
      })
    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(delta.elements).toHaveLength(0)
    expect((h.payloads.at(-1) as { signatures: string[] }).signatures).toEqual(signatures)
    expect(valueReads).toBe(0)
    expect(JSON.stringify(h.payloads)).not.toContain(secret)
    expect(JSON.stringify(h.payloads)).not.toContain('changed-password')
  })

  test('find excludes password fallbacks in locate and ambiguity while retaining ordinary input values', async () => {
    const unlabeled = new ObserveInput(),
      labeled = new ObserveInput(),
      aria = new ObserveInput()
    const secret = 'find-password-must-not-leak'
    let valueReads = 0
    for (const node of [unlabeled, labeled, aria]) {
      node.type = 'password'
      node.setAttribute('type', 'password')
      node.innerText = secret
      Object.defineProperty(node, 'value', {
        get: () => {
          valueReads++
          return secret
        },
      })
    }
    labeled.id = 'find-password'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', labeled.id)
    label.innerText = 'Account password'
    aria.setAttribute('aria-label', 'Secret input')
    const ordinary = new ObserveInput()
    ordinary.value = '  Ordinary value  '
    const h = expressionHarness(new ObserveDocument([unlabeled, labeled, aria, ordinary, label]))
    const options = { strategy: 'role', role: 'textbox' }
    for (const [index, name] of [
      '',
      'Account password',
      'Secret input',
      'Ordinary value',
    ].entries()) {
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ ...options, position: `nth=${index + 1}` }),
        null,
      )
      expect(result.match?.name).toBe(name)
      expect(result.match?.text).toBe('')
      expect(JSON.stringify(result)).not.toContain(secret)
    }
    const candidates = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ ...options, candidates: 4 }),
      null,
    )
    expect(candidates.candidates?.map((node) => node.name)).toEqual([
      '',
      'Account password',
      'Secret input',
      'Ordinary value',
    ])
    const error = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ ...options, requireUnique: true }),
        null,
      )
      .then(
        () => {
          throw new Error('expected ambiguity')
        },
        (error: unknown) => error,
      )
    const serialized = serializeCommandError(error)
    expect(serialized.code).toBe('AMBIGUOUS_TARGET')
    expect((serialized.details as { candidates: unknown[] }).candidates).toHaveLength(4)
    expect(JSON.stringify(serialized)).not.toContain(secret)
    await expect(
      h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'text', query: secret }),
        null,
      ),
    ).rejects.toThrow('no text match found')
    expect(valueReads).toBe(0)
    // 无匹配错误可能回显查询；此前所有成功 locate/候选及歧义 payload 均不得包含密码。
    expect(JSON.stringify(h.payloads.slice(0, -1))).not.toContain(secret)
  })

  test('snapshot and find derive identical roles and names for the same DOM fixture', async () => {
    const submitLabel = new ObserveNode('SPAN')
    submitLabel.id = 'submit-label'
    submitLabel.innerText = 'Submit order'
    const button = new ObserveNode('BUTTON')
    // 显式大写 role：统一归一化后 snapshot 与 find 都必须输出小写 button
    button.setAttribute('role', 'BUTTON')
    button.setAttribute('aria-labelledby', 'submit-label')
    const emailLabel = new ObserveNode('LABEL')
    emailLabel.setAttribute('for', 'email')
    emailLabel.innerText = 'Email address'
    const email = new ObserveInput()
    email.id = 'email'
    const passwordLabel = new ObserveNode('LABEL')
    passwordLabel.setAttribute('for', 'password')
    passwordLabel.innerText = 'Account password'
    const password = new ObserveInput()
    password.id = 'password'
    password.type = 'password'
    password.setAttribute('type', 'password')
    password.value = 'secret-value'
    const menuItem = new ObserveNode('DIV')
    menuItem.setAttribute('role', 'MENUITEM')
    menuItem.setAttribute('tabindex', '0')
    menuItem.setAttribute('aria-label', 'Open menu')
    const doc = new ObserveDocument([
      submitLabel,
      button,
      emailLabel,
      email,
      passwordLabel,
      password,
      menuItem,
    ])
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    const sortPairs = (pairs: Array<{ role?: string | null; name?: string }>) =>
      pairs
        .map((pair) => ({ role: pair.role ?? null, name: pair.name ?? '' }))
        .sort((a, b) => `${a.role}:${a.name}`.localeCompare(`${b.role}:${b.name}`))

    // 显式 role 统一小写：role="BUTTON"/"MENUITEM" 不再原样透出
    const snapshotPairs = sortPairs(snapshot.elements)
    expect(snapshotPairs).toEqual([
      { role: 'button', name: 'Submit order' },
      { role: 'menuitem', name: 'Open menu' },
      { role: 'textbox', name: 'Account password' },
      { role: 'textbox', name: 'Email address' },
    ])
    // 密码值不进入 snapshot 的名称或 value
    expect(JSON.stringify(snapshot)).not.toContain('secret-value')

    const findRoleCandidates = async (role: string) => {
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role, candidates: 10 }),
        null,
      )
      return result.candidates ?? []
    }
    const findPairs = sortPairs([
      ...(await findRoleCandidates('button')),
      ...(await findRoleCandidates('menuitem')),
      ...(await findRoleCandidates('textbox')),
    ])
    expect(findPairs).toEqual(snapshotPairs)
    expect(JSON.stringify(findPairs)).not.toContain('secret-value')

    // 外部 <label for> 与 aria-labelledby 的 find 匹配使用同一份名称推导
    const byLabel = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Email address', exact: true }),
      null,
    )
    expect(byLabel.match).toMatchObject({ role: 'textbox', name: 'Email address' })
    const byName = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Submit order',
        exact: true,
      }),
      null,
    )
    expect(byName.match).toMatchObject({ role: 'button', name: 'Submit order' })
  })

  test('all visibility layout reads precede any ref attribute writes', async () => {
    const events: string[] = []
    const nodes = [
      new ObserveNode(),
      new ObserveInput(),
      new ObserveNode(),
      new ObserveFrame(),
      new ObserveFrame(),
    ]
    for (const [index, node] of nodes.entries()) {
      node.getBoundingClientRect = () => {
        events.push(`rect:${index}`)
        return { left: 0, top: 0, width: 20, height: 10 }
      }
      const setAttribute = node.setAttribute.bind(node)
      node.setAttribute = (key, value) => {
        if (key.startsWith('data-autobrowser-')) events.push(`write:${index}`)
        setAttribute(key, value)
      }
    }
    const doc = new ObserveDocument(nodes)
    doc.defaultView.getComputedStyle = () => {
      events.push('style')
      return { display: 'block', visibility: 'visible', opacity: '1' }
    }
    await expressionHarness(doc).domain.snapshotTab(1, null)
    const firstWrite = events.findIndex((event) => event.startsWith('write:'))
    expect(firstWrite).toBe(10)
    expect(events.slice(0, firstWrite).filter((event) => event.startsWith('rect:'))).toHaveLength(5)
    expect(events.slice(0, firstWrite).filter((event) => event === 'style')).toHaveLength(5)
    expect(events.slice(firstWrite)).toHaveLength(5)
    expect(events.slice(firstWrite).every((event) => event.startsWith('write:'))).toBe(true)
  })

  test('hidden document snapshots do not wait for unschedulable timers', async () => {
    const doc = Object.assign(new ObserveDocument([new ObserveNode()]), { hidden: true })
    const originalSetTimeout = globalThis.setTimeout
    let timerCalls = 0
    const mockSetTimeout = (
      _callback: TimerHandler,
      _delay?: number,
    ): ReturnType<typeof setTimeout> => {
      timerCalls++
      throw new Error('hidden document timer must not be scheduled')
    }
    Reflect.set(globalThis, 'setTimeout', mockSetTimeout)
    try {
      const result = (await expressionHarness(doc).domain.snapshotTab(1, null)) as ObservedSnapshot
      expect(result.elements).toHaveLength(1)
      expect(timerCalls).toBe(0)
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test('hidden document finds do not wait for unschedulable timers', async () => {
    const doc = Object.assign(new ObserveDocument([new ObserveNode()]), { hidden: true })
    const originalSetTimeout = globalThis.setTimeout
    let timerCalls = 0
    const mockSetTimeout = (
      _callback: TimerHandler,
      _delay?: number,
    ): ReturnType<typeof setTimeout> => {
      timerCalls++
      throw new Error('hidden document timer must not be scheduled')
    }
    Reflect.set(globalThis, 'setTimeout', mockSetTimeout)
    try {
      const found = await expressionHarness(doc).domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
        null,
      )
      expect(found).toMatchObject({ found: true, match: { role: 'button' } })
      expect(timerCalls).toBe(0)
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test('snapshot/find share monotonic element and frame counters after maximum/all deletion', async () => {
    const doc = new ObserveDocument([new ObserveNode(), new ObserveNode(), new ObserveFrame()])
    const h = expressionHarness(doc)
    const first = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(first.elements.map((e) => e.ref)).toEqual(['@e1#p1', '@e2#p1'])
    doc.nodes.pop()
    doc.nodes.pop()
    doc.nodes.push(new ObserveNode(), new ObserveFrame())
    const second = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(second.elements[1]!.ref).toBe('@e3#p1')
    expect(second.frames[0]!.ref).toBe('@f2#p1')
    doc.nodes = [new ObserveNode()]
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )
    expect(found.match!.ref).toBe('@e4#p1')
    doc.nodes = [new ObserveNode(), new ObserveFrame()]
    const last = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(last.elements[0]!.ref).toBe('@e5#p1')
    expect(last.frames[0]!.ref).toBe('@f3#p1')
  })

  test('semantic changes and removals are delivered, selected frame and new document reset baselines', async () => {
    const input = new ObserveInput(),
      anchor = new ObserveAnchor()
    const doc = new ObserveDocument([input, anchor])
    const h = expressionHarness(doc)
    await h.domain.snapshotTab(1, null)
    expect(
      ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
    for (const mutate of [
      () => {
        input.checked = true
      },
      () => {
        input.disabled = true
      },
      () => {
        input.type = 'checkbox'
      },
      () => input.setAttribute('placeholder', 'new'),
      () => {
        anchor.href = '/b'
      },
    ]) {
      mutate()
      expect(
        ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).elements,
      ).toHaveLength(1)
    }
    doc.nodes = [anchor]
    expect(
      ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).removedRefs,
    ).toEqual(['@e1#p1'])
    h.documents.set('#child', new ObserveDocument([new ObserveAnchor()]))
    h.state.targeting.selectedFrames.set(1, '#child')
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).full,
    ).toBe(true)
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
    h.documents.set('#child', new ObserveDocument([new ObserveAnchor()]))
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).full,
    ).toBe(true)
    expect(
      ((await h.domain.snapshotTab(1, 'top', { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
  })

  test('quantity/UTF8 clipping only acknowledges delivered refs, including summaries and internal payload', async () => {
    const nodes = Array.from({ length: 260 }, () => {
      const node = new ObserveInput()
      node.setAttribute('placeholder', '界'.repeat(4000))
      node.value = '界'.repeat(4000)
      return node
    })
    const doc = new ObserveDocument(nodes)
    doc.title = '界'.repeat(100000)
    doc.body.innerText = doc.title
    for (let i = 0; i < 30; i++) {
      const frame = new ObserveFrame()
      frame.src = doc.title
      frame.title = doc.title
      const heading = new ObserveNode('H1')
      heading.id = doc.title
      heading.className = doc.title
      doc.nodes.push(frame, heading)
    }
    const h = expressionHarness(doc)
    const seen = new Set<unknown>()
    for (let i = 0; i < 20 && seen.size < 260; i++) {
      const result = (await h.domain.snapshotTab(1, null, {
        changed: true,
        responseFormat: 'detailed',
      })) as ObservedSnapshot
      expect(result.truncated).toBe(true)
      expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(200000)
      expect(
        new TextEncoder().encode(JSON.stringify(h.payloads.at(-1))).length,
      ).toBeLessThanOrEqual(200000)
      for (const node of result.elements) {
        expect(seen.has(node.ref)).toBe(false)
        seen.add(node.ref)
      }
    }
    expect(seen.size).toBe(260)
  })

  test('write ambiguity is bounded; locate first and explicit positions remain supported', async () => {
    const doc = new ObserveDocument(Array.from({ length: 15 }, () => new ObserveNode()))
    const h = expressionHarness(doc)
    const options = { strategy: 'role', role: 'button', requireUnique: true } as const
    await expect(
      h.domain.findSemanticTarget(1, stub<FindSemanticTargetOptions>(options), null),
    ).rejects.toMatchObject({
      code: 'AMBIGUOUS_TARGET',
      candidates: expect.any(Array),
      suggestedAction: expect.stringContaining('--exact'),
    })
    expect((h.payloads.at(-1) as { candidates: unknown[] }).candidates).toHaveLength(10)
    expect(
      (
        await h.domain.findSemanticTarget(
          1,
          stub<FindSemanticTargetOptions>({ ...options, requireUnique: false }),
          null,
        )
      ).match!.ref,
    ).toBe('@e1#p1')
    expect(
      (
        await h.domain.findSemanticTarget(
          1,
          stub<FindSemanticTargetOptions>({ ...options, position: 'nth=2' }),
          null,
        )
      ).match!.ref,
    ).toBe('@e2#p1')
  })

  test('count cap pages undisclosed nodes and names resolve through shadow-root indexes', async () => {
    const nodes = Array.from({ length: 205 }, () => new ObserveNode())
    const shadowButton = new ObserveNode()
    shadowButton.setAttribute('aria-labelledby', 'shadow-label')
    const label = new ObserveNode('LABEL')
    label.id = 'shadow-label'
    label.innerText = 'Shadow Save'
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([shadowButton, label])
    const doc = new ObserveDocument([...nodes, host])
    const h = expressionHarness(doc)
    const first = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(first.elements).toHaveLength(200)
    expect(first.truncated).toBe(true)
    const second = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(second.elements).toHaveLength(6)
    expect(second.elements.at(-1)!.name).toBe('Shadow Save')
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Shadow Save',
        exact: true,
      }),
      null,
    )
    expect(found.match!.ref).toBe(second.elements.at(-1)!.ref as string)
  })

  // 影子树里重复 id 是合法的，名称必须按 tree scope 解析，否则先出现的 label 会串到另一个 root。
  function shadowHostWithLabelledButton(labelText: string) {
    const button = new ObserveNode()
    button.setAttribute('aria-labelledby', 'action')
    const label = new ObserveNode('LABEL')
    label.id = 'action'
    label.innerText = labelText
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([button, label])
    return host
  }

  test('shadow roots keep identical ids in separate name scopes', async () => {
    const doc = new ObserveDocument([
      shadowHostWithLabelledButton('Save'),
      shadowHostWithLabelledButton('Delete'),
    ])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual(['Save', 'Delete'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['', ''])
    for (const [index, name] of ['Save', 'Delete'].entries()) {
      const found = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'exact-name', query: name, exact: true }),
        null,
      )
      expect(found.match!.ref).toBe(snapshot.elements[index]!.ref as string)
    }
  })

  test('label for associations stay inside their own shadow root', async () => {
    function shadowHostWithLabelledInput(labelText: string) {
      const input = new ObserveInput()
      input.id = 'field'
      const label = new ObserveNode('LABEL')
      label.setAttribute('for', 'field')
      label.innerText = labelText
      const host = new ObserveNode('DIV')
      host.shadowRoot = new ObserveDocument([input, label])
      return host
    }
    const doc = new ObserveDocument([
      shadowHostWithLabelledInput('Street'),
      shadowHostWithLabelledInput('City'),
    ])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual(['Street', 'City'])
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'City', exact: true }),
      null,
    )
    expect(found.match!.ref).toBe(snapshot.elements[1]!.ref as string)
  })

  test('same-document name references keep resolving for light DOM and shadow DOM', async () => {
    const title = new ObserveNode('H1')
    title.id = 'section-title'
    title.innerText = 'Payment details'
    const input = new ObserveInput()
    input.setAttribute('aria-labelledby', 'section-title')
    const inputLabel = new ObserveNode('LABEL')
    inputLabel.setAttribute('for', 'card-number')
    inputLabel.innerText = 'Card number'
    const cardNumber = new ObserveInput()
    cardNumber.id = 'card-number'
    const shadowInput = new ObserveInput()
    shadowInput.setAttribute('aria-label', 'Shadow field')
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([shadowInput])
    const doc = new ObserveDocument([title, input, inputLabel, cardNumber, host])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual([
      'Payment details',
      'Card number',
      'Shadow field',
    ])
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Card number', exact: true }),
      null,
    )
    expect(found.match!.ref).toBe(snapshot.elements[1]!.ref as string)
  })

  test('nested open shadow roots feed snapshot, find text and diagnostics', async () => {
    const deepButton = new ObserveNode()
    deepButton.innerText = 'Deep Save'
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = new ObserveDocument([deepButton])
    const middleButton = new ObserveNode()
    middleButton.innerText = 'Middle Save'
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([middleButton, innerHost])
    const doc = new ObserveDocument([outerHost])
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot & { shadowRootsVisited?: number }
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Middle Save', 'Deep Save'])
    expect(snapshot.shadowRootsVisited).toBe(2)

    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Deep Save' }),
      null,
    )
    expect(found.match).toMatchObject({ tag: 'button', text: 'Deep Save', name: 'Deep Save' })
    expect(found.shadowRootsVisited).toBe(2)

    const missing = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Missing' }),
        null,
      )
      .catch(
        (error: unknown) => error as { code?: string; details?: unknown; suggestedAction?: string },
      )
    expect(missing.code).toBe('ELEMENT_NOT_FOUND')
    expect(missing.details).toMatchObject({ shadowRootsVisited: 2 })
    expect(missing.suggestedAction).toContain('closed roots')
  })

  test('snapshot reports open shadow roots left beyond the traversal depth cap', async () => {
    const deepest = new ObserveNode()
    deepest.innerText = 'Too Deep'
    let currentHost = new ObserveNode('DIV')
    currentHost.shadowRoot = new ObserveDocument([deepest])
    // snapshot 默认 maxDepth=25：再包 25 层宿主，最深一层的 open root 必然未访问。
    for (let index = 0; index < 25; index += 1) {
      const host = new ObserveNode('DIV')
      host.shadowRoot = new ObserveDocument([currentHost])
      currentHost = host
    }
    const h = expressionHarness(new ObserveDocument([currentHost]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot & {
      shadowRootsVisited?: number
      unvisitedShadowRoots?: number
    }

    expect(snapshot.elements).toHaveLength(0)
    expect(snapshot.shadowRootsVisited).toBe(25)
    expect(snapshot.unvisitedShadowRoots).toBe(1)
  })

  test('subtree snapshots enter the scope host shadow root', async () => {
    const link = new ObserveAnchor()
    link.innerText = 'Book title'
    link.href = '/book/1'
    const host = new ObserveNode('Z-BOOKCARD')
    host.id = 'card'
    host.shadowRoot = new ObserveDocument([link])
    const doc = new ObserveDocument([host])
    const h = expressionHarness(doc)

    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#card',
      responseFormat: 'detailed',
    })) as ObservedSnapshot

    expect(scoped.elements).toHaveLength(1)
    expect(scoped.elements[0]).toMatchObject({ role: 'link', text: 'Book title', href: '/book/1' })
  })

  test('subtree snapshots resolve same-document references outside the subtree', async () => {
    const label = new ObserveNode('LABEL')
    label.id = 'panel-title'
    label.innerText = 'Shipping panel'
    const input = new ObserveInput()
    input.setAttribute('aria-labelledby', 'panel-title')
    const panel = new ObserveNode('DIV')
    panel.id = 'panel'
    panel.children = [input]
    const doc = new ObserveDocument([label, input, panel])
    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, { selector: '#panel' })) as ObservedSnapshot
    expect(scoped.elements.map((element) => element.name)).toEqual(['Shipping panel'])
  })

  test('subtree snapshots backfill out-of-subtree labels once per tree scope', async () => {
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'field')
    label.innerText = 'Shipping panel'
    const panel = new ObserveNode('DIV')
    panel.id = 'panel'
    const inputs = Array.from({ length: 100 }, (_, index) => {
      const input = new ObserveInput()
      input.id = index === 0 ? 'field' : `field-${index}`
      panel.children.push(input)
      return input
    })
    const doc = new ObserveDocument([label, panel])
    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#panel',
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(scoped.elements).toHaveLength(100)
    expect(scoped.elements[0]!.name).toBe('Shipping panel')
    expect(scoped.elements.slice(1).every((element) => element.name === '')).toBe(true)
    // 100 个 input 只允许触发一次 label[for] 补全，不得逐 id 扫描 root
    expect(doc.queries).toBeLessThanOrEqual(8)
    expect(inputs).toHaveLength(100)
  })

  test('full-page name resolution keeps root queries constant as labelled candidates grow', async () => {
    const run = async (count: number) => {
      const doc = new ObserveDocument()
      for (let index = 0; index < count; index += 1) {
        const button = new ObserveNode()
        button.id = `button-${index}`
        doc.nodes.push(button)
      }
      const h = expressionHarness(doc)
      const snapshot = (await h.domain.snapshotTab(1, null, {
        responseFormat: 'detailed',
      })) as ObservedSnapshot
      expect(snapshot.elements).toHaveLength(count)
      const found = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button', candidates: 3 }),
        null,
      )
      expect(found.candidates).toHaveLength(Math.min(3, count))
      return doc.queries
    }
    // 覆盖整棵树的 scope 未命中即负结果，查询数与候选数量无关
    expect(await run(100)).toBe(await run(1))
  })

  test('final defensive cap bounds oversized metadata and every summary array', async () => {
    const huge = '界'.repeat(100000)
    const result = (await createObserveForScreenshot(
      {
        title: huge,
        url: huge,
        text: huge,
        elements: [],
        frames: [{ src: huge }],
        headings: [{ className: huge }],
        buttons: [{ text: huge }],
        modal: { message: huge },
        signatures: [],
      },
      [],
    ).snapshotTab(1, null)) as Record<string, unknown>
    expect(result.truncated).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(200000)
  })

  test('find uses two root queries independent of labelled candidates, with lazy memoized names', async () => {
    const doc = new ObserveDocument()
    for (let i = 0; i < 100; i++) {
      const node = new ObserveNode()
      node.id = `button${i}`
      node.setAttribute('aria-label', 'Save')
      node.setAttribute('aria-labelledby', 'label')
      doc.nodes.push(node)
    }
    const label = new ObserveNode('LABEL')
    label.id = 'label'
    label.innerText = 'Other'
    doc.nodes.push(label)
    const h = expressionHarness(doc)
    await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Save',
        candidates: 5,
      }),
      null,
    )
    expect(doc.queries).toBe(2)
    expect(doc.nodes[0]!.reads.get('aria-label')).toBe(1)
    expect(doc.nodes[0]!.reads.get('aria-labelledby')).toBeUndefined()
  })

  test('search executes pagination with no missing or duplicated lines', async () => {
    const doc = new ObserveDocument()
    doc.body.innerText = Array(501).fill('hit').join('\n')
    const h = expressionHarness(doc)
    const lines: number[] = []
    let startLine = 1
    for (let i = 0; i < 10; i++) {
      const result = await h.domain.searchPageText(
        1,
        { query: '/hit/g', context: 100, startLine },
        null,
      )
      expect(result.context).toBe(50)
      lines.push(
        ...result.windows.flatMap((w) =>
          w.lines.map((l) => {
            expect(l.matched).toBe(true)
            return l.line
          }),
        ),
      )
      if (!result.nextStartLine) {
        expect(result.truncated).toBe(false)
        break
      }
      expect(result.nextStartLine).toBeGreaterThan(startLine)
      startLine = result.nextStartLine
    }
    expect(lines).toEqual(Array.from({ length: 501 }, (_, i) => i + 1))
  })
})

interface ProjectedSnapshotElement {
  ref?: string
  tag?: string
  role?: string | null
  name?: string
  text?: string
  value?: string | null
  type?: string | null
  checked?: boolean | null
  disabled?: boolean
  placeholder?: string | null
  href?: string | null
  x?: number
  y?: number
}

interface ProjectedSnapshotFrame {
  ref?: string
  src?: string | null
  x?: number
  y?: number
  width?: number
  height?: number
}

interface ProjectedSnapshotHeading {
  ref?: string | null | undefined
  tag?: string
  text?: string
  id?: string | null
  className?: string | null
}

interface ProjectedSnapshotResult {
  pageEpoch?: number
  title?: string
  url?: string
  text?: string
  elements: ProjectedSnapshotElement[]
  frames: ProjectedSnapshotFrame[]
  headings: ProjectedSnapshotHeading[]
  buttons?: unknown[]
}

interface ProjectedSnapshotDelta {
  pageEpoch: number
  elements: ProjectedSnapshotElement[]
  full: boolean
  unchangedCount: number
  removedRefs: string[]
}

describe('snapshot concise projection', () => {
  function projectionDocument() {
    const button = new ObserveNode()
    button.innerText = 'Save'
    const input = new ObserveInput()
    input.setAttribute('placeholder', 'Email')
    input.value = 'a@b.c'
    const anchor = new ObserveAnchor()
    anchor.innerText = 'Detail'
    const heading = new ObserveNode('H2')
    heading.id = 'heading-id'
    heading.className = 'heading-class'
    heading.innerText = 'Section title'
    const frame = new ObserveFrame()
    frame.src = '/frame'
    const doc = new ObserveDocument([button, input, anchor, heading, frame])
    doc.body.innerText = 'Full page text body'
    return doc
  }

  test('concise normal snapshot keeps actionable fields and drops text, buttons and coordinates', async () => {
    const h = expressionHarness(projectionDocument())

    const result = (await h.domain.snapshotTab(1, null)) as ProjectedSnapshotResult

    expect(result).not.toHaveProperty('text')
    expect(result).not.toHaveProperty('buttons')
    expect(result.title).toBe('')
    expect(result.pageEpoch).toBe(1)
    expect(Object.keys(result.elements[0]!).sort()).toEqual(
      [
        'checked',
        'disabled',
        'href',
        'name',
        'placeholder',
        'ref',
        'role',
        'tag',
        'type',
        'value',
      ].sort(),
    )
    expect(result.elements[0]).toMatchObject({ tag: 'button', role: 'button', name: 'Save' })
    expect(result.frames[0]).not.toHaveProperty('x')
    expect(result.frames[0]).not.toHaveProperty('width')
    expect(result.frames[0]).toMatchObject({ src: '/frame' })
    expect(result.headings[0]).toEqual({
      ref: result.headings[0]!.ref,
      tag: 'H2',
      text: 'Section title',
    })
  })

  test('includeText adds the page text to a concise snapshot only when requested', async () => {
    const h = expressionHarness(projectionDocument())

    const withText = (await h.domain.snapshotTab(1, null, {
      includeText: true,
    })) as Record<string, unknown>

    expect(withText.text).toBe('Full page text body')
    expect(withText).not.toHaveProperty('buttons')
  })

  test('changed mode is a pure diff and ignores includeText', async () => {
    const h = expressionHarness(projectionDocument())
    await h.domain.snapshotTab(1, null, { changed: true })

    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
      includeText: true,
    })) as Record<string, unknown>
    const changed = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(Object.keys(delta).sort()).toEqual([
      'elements',
      'full',
      'pageEpoch',
      'removedRefs',
      'unchangedCount',
    ])
    expect(delta.unchangedCount).toBe(3)
    expect(delta.elements).toHaveLength(0)
    expect(new TextEncoder().encode(JSON.stringify(changed)).byteLength).toBeLessThan(1024)
  })

  test('changed elements use the concise element shape after a semantic change', async () => {
    const doc = projectionDocument()
    const h = expressionHarness(doc)
    await h.domain.snapshotTab(1, null, { changed: true })

    doc.nodes[0]!.innerText = 'Save changes'
    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(delta.elements).toHaveLength(1)
    expect(delta.elements[0]).not.toHaveProperty('text')
    expect(delta.elements[0]).not.toHaveProperty('x')
    expect(delta.elements[0]).toMatchObject({ ref: '@e1#p1', name: 'Save changes' })
  })

  test('detailed keeps the legacy fields, element text and coordinates', async () => {
    const h = expressionHarness(projectionDocument())

    const result = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ProjectedSnapshotResult

    expect(result.text).toBe('Full page text body')
    expect(result.buttons).toHaveLength(1)
    expect(result.elements[0]!.text).toBe('Save')
    expect(result.elements[0]).toHaveProperty('x')
    expect(result.frames[0]).toHaveProperty('width')
    expect(result.headings[0]).toHaveProperty('id', 'heading-id')
    expect(result.headings[0]).toHaveProperty('className', 'heading-class')
  })

  test('projection does not change the incremental baseline', async () => {
    const h = expressionHarness(projectionDocument())
    await h.domain.snapshotTab(1, null)

    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(delta.full).toBe(false)
    expect(delta.elements).toHaveLength(0)
    expect(delta.unchangedCount).toBe(3)
  })
})

describe('ant design vue tree select semantics', () => {
  // Ant Design Vue TreeSelect 的节点文本容器只有 title，没有显式 role
  function antTreeNode(label: string): ObserveNode {
    const node = new ObserveNode('DIV')
    node.className =
      'ant-select-tree-node-content-wrapper ant-select-tree-node-content-wrapper-normal'
    node.setAttribute('title', label)
    node.innerText = label
    return node
  }

  test('snapshot infers treeitem and find locates it by role and name', async () => {
    const h = expressionHarness(new ObserveDocument([antTreeNode('杭州市')]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements).toHaveLength(1)
    expect(snapshot.elements[0]).toMatchObject({ role: 'treeitem', name: '杭州市' })
    expect(snapshot.elements[0]!.ref).toBe('@e1#p1')

    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'treeitem', name: '杭州市' }),
      null,
    )
    expect(found.match).toMatchObject({ role: 'treeitem', name: '杭州市', ref: '@e1#p1' })
  })

  test('an explicit role still wins over the treeitem inference', async () => {
    const node = antTreeNode('杭州市')
    node.setAttribute('role', 'option')
    const h = expressionHarness(new ObserveDocument([node]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements[0]).toMatchObject({ role: 'option', name: '杭州市' })

    await expect(
      h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'treeitem' }),
        null,
      ),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
  })
})
