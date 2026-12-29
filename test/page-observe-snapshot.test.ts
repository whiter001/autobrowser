import { describe, expect, test } from 'bun:test'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import { buildTransitionSettleExpression } from '../extension/background/page-transition-settle.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'
import { createObserveState, createObserveForScreenshot } from './fixtures/page-observe-harness.js'

// snapshot 前会先求值一次后台过渡预冲刷表达式；这里只记录快照主表达式，预冲刷由专门测试覆盖。
const transitionSettleExpression = buildTransitionSettleExpression()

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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
    expect(expressions[0]).toContain('deepQuerySelectorAll(document, targetRootSelector)')
    expect(expressions[0]).toContain('targetMatches.find(isPageContextVisible)')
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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
            if (expression === transitionSettleExpression) {
              return { tab: { id: 1 }, response: { result: {} }, value: null }
            }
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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
            if (expression !== transitionSettleExpression) expressions.push(expression)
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
