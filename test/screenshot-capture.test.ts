import { describe, expect, test } from 'bun:test'
import { createDebuggerCommandSender } from '../extension/background/debugger-command.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import type {
  CommandExecutionContext,
  DebuggerCommandCallOptions,
} from '../extension/background/operation-types.js'
import { createScreenshotFeature } from '../extension/background/page-observe-screenshot.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type {
  EvaluateInTabContext,
  ExtensionState,
  ResolvedFrameTarget,
  SendDebuggerCommand,
  TabInput,
} from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

interface HarnessElementRect {
  x: number
  y: number
  width: number
  height: number
  viewportWidth?: number
  viewportHeight?: number
  devicePixelRatio?: number
  tagName?: string
  iframeSrc?: string
}

function createHarness(options: {
  timeoutMs: number
  capture: (attempt: number) => Promise<{ data: string }>
  elementRect?: HarnessElementRect
  mainScroll?: { x: number; y: number; width?: number; height?: number }
  frameTarget?: { left: number; top: number; width: number; height: number }
}) {
  const calls: string[] = []
  const recovered: number[] = []
  const timeouts: Array<number | undefined> = []
  const captureParams: Array<Record<string, unknown> | undefined> = []
  const { sendDebuggerCommand: baseSendDebuggerCommand } = createDebuggerCommandSender({
    ensureDebuggerAttached: async () => {},
    sendRawDebuggerCommand: async <TResult = unknown>(
      _tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ) => {
      calls.push(method)
      if (method === 'Page.enable') return {} as TResult
      if (method === 'Page.captureScreenshot') {
        captureParams.push(params)
        const attempt = calls.filter((entry) => entry === 'Page.captureScreenshot').length
        return (await options.capture(attempt)) as TResult
      }
      return {} as TResult
    },
    timeoutMs: options.timeoutMs,
    recoverDebugger: async (tabId: number) => {
      recovered.push(tabId)
    },
  })

  // 真实超时 20s 在单测里不可等：把显式 timeoutOverrideMs 按比例缩到测试 sender 的
  // timeoutMs，同时记录原始 override 值断言生产路径确实传了 20s。
  const sendDebuggerCommand: SendDebuggerCommand = async <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    context?: CommandExecutionContext,
    timeoutOverrideMs?: number,
    callOptions?: DebuggerCommandCallOptions,
  ) => {
    if (timeoutOverrideMs !== undefined) timeouts.push(timeoutOverrideMs)
    const scaledTimeoutMs =
      timeoutOverrideMs === undefined ? undefined : Math.min(timeoutOverrideMs, options.timeoutMs)
    return await baseSendDebuggerCommand<TResult>(
      tabId,
      method,
      params,
      context,
      scaledTimeoutMs,
      callOptions,
    )
  }

  const feature = createScreenshotFeature(
    stub<PageObserveDependencies>({
      state: stub<ExtensionState>({
        targeting: stub<ExtensionState['targeting']>({ selectedFrames: new Map() }),
      }),
      getTargetTab: async () =>
        stubTab(1, {
          url: 'https://example.com/app',
          title: 'app',
          status: 'complete',
          active: true,
        }),
      resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
        tab: stubTab(1),
        pageEpoch: 1,
        resolvedSelector: selector,
      }),
      resolveFrameTarget: async () => {
        if (!options.frameTarget) throw new Error('unused in screenshot tests')
        return stub<ResolvedFrameTarget>({ tab: stubTab(1), ...options.frameTarget })
      },
      evaluateInTabContext: (async <TValue = unknown>(_tabId: TabInput, expression: string) => {
        const value = (
          expression.includes('window.scrollX')
            ? (options.mainScroll ?? { x: 0, y: 0 })
            : (options.elementRect ?? null)
        ) as TValue | null
        return {
          tab: stubTab(1),
          response: { result: {} },
          value,
        }
      }) as EvaluateInTabContext,
      sendDebuggerCommand,
    }),
  )

  return { feature, calls, recovered, timeouts, captureParams }
}

function contextWithDeadline(ms: number) {
  return createOperationContext('screenshot-capture-test', new Date(Date.now() + ms).toISOString())
}

describe('screenshot CDP deadline retry', () => {
  test('retries once after a deadline and uses the retry result, not the late first response', async () => {
    let attempts = 0
    const { feature, calls, recovered, timeouts } = createHarness({
      timeoutMs: 30,
      capture: async (attempt) => {
        attempts = attempt
        // 第一次在硬截止之后才返回：迟到结果必须被丢弃，不能覆盖重试结果
        if (attempt === 1) {
          return await new Promise((resolve) => setTimeout(() => resolve({ data: 'late' }), 120))
        }
        return { data: 'fresh' }
      },
    })

    const operation = contextWithDeadline(5000)
    const result = await feature.captureScreenshot(1, {}, null, operation.context)
    operation.dispose()

    expect(result.data).toBe('fresh')
    expect(result.dataUrl).toBe('data:image/png;base64,fresh')
    expect(attempts).toBe(2)
    expect(timeouts).toEqual([20_000, 20_000])
    expect(calls).toEqual(['Page.enable', 'Page.captureScreenshot', 'Page.captureScreenshot'])
    // 截图重试路径不能触发 recoverDebugger 把健康会话 detach 掉
    expect(recovered).toEqual([])

    await new Promise((resolve) => setTimeout(resolve, 150))
    // 迟到响应到达后结果仍属于第二次调用
    expect(result.data).toBe('fresh')
    expect(attempts).toBe(2)
  })

  test('does not retry more than once', async () => {
    const { feature, calls, timeouts } = createHarness({
      timeoutMs: 20,
      capture: async () => await new Promise(() => {}),
    })

    const operation = contextWithDeadline(5000)
    await expect(feature.captureScreenshot(1, {}, null, operation.context)).rejects.toMatchObject({
      code: 'CDP_DEADLINE_EXCEEDED',
      details: { phase: 'command' },
    })
    operation.dispose()
    expect(timeouts).toEqual([20_000, 20_000])
    expect(calls.filter((entry) => entry === 'Page.captureScreenshot')).toHaveLength(2)
  })

  test('does not retry element captures after a deadline and rewrites suggestedAction', async () => {
    const { feature, calls, timeouts } = createHarness({
      timeoutMs: 20,
      elementRect: { x: 0, y: 0, width: 100, height: 50, viewportWidth: 800, viewportHeight: 600 },
      capture: async () => await new Promise(() => {}),
    })

    const operation = contextWithDeadline(5000)
    await expect(
      feature.captureScreenshot(1, { element: '#proc-panel' }, null, operation.context),
    ).rejects.toMatchObject({
      code: 'CDP_DEADLINE_EXCEEDED',
      suggestedAction: expect.stringContaining('scrollIntoView'),
    })
    operation.dispose()
    expect(timeouts).toEqual([20_000])
    expect(calls.filter((entry) => entry === 'Page.captureScreenshot')).toHaveLength(1)
  })

  test('does not retry full-page captures after a deadline', async () => {
    const { feature, calls } = createHarness({
      timeoutMs: 20,
      capture: async () => await new Promise(() => {}),
    })

    const operation = contextWithDeadline(5000)
    await expect(
      feature.captureScreenshot(1, { full: true }, null, operation.context),
    ).rejects.toMatchObject({ code: 'CDP_DEADLINE_EXCEEDED' })
    operation.dispose()
    expect(calls.filter((entry) => entry === 'Page.captureScreenshot')).toHaveLength(1)
  })
})

describe('page observe element screenshot visible clip', () => {
  test('clips a tall element to the visible viewport instead of sending its full height', async () => {
    const { feature, captureParams } = createHarness({
      timeoutMs: 1000,
      elementRect: {
        x: 10,
        y: -40,
        width: 100,
        height: 5000,
        viewportWidth: 800,
        viewportHeight: 600,
      },
      mainScroll: { x: 0, y: 1000, width: 800, height: 600 },
      capture: async () => ({ data: 'aGk=' }),
    })

    await feature.captureScreenshot(1, { element: '#proc-panel' }, null)

    const clip = captureParams[0]?.clip as Record<string, number>
    // 元素顶部滚出视口，只保留视口内的 600px；clip 是文档坐标，要补主页面滚动偏移
    expect(clip).toEqual({ x: 10, y: 1000, width: 100, height: 600, scale: 1 })
  })

  test('clips an element to the visible part of its frame', async () => {
    const { feature, captureParams } = createHarness({
      timeoutMs: 1000,
      elementRect: {
        x: -20,
        y: 10,
        width: 400,
        height: 100,
        viewportWidth: 300,
        viewportHeight: 200,
      },
      frameTarget: { left: 40, top: 120, width: 300, height: 200 },
      mainScroll: { x: 0, y: 0, width: 1000, height: 800 },
      capture: async () => ({ data: 'aGk=' }),
    })

    await feature.captureScreenshot(1, { element: '#card' }, '#panel')

    const clip = captureParams[0]?.clip as Record<string, number>
    // frame 内元素左侧超出 frame 视口，只保留 frame 内可见部分，再叠回 frame 偏移
    expect(clip).toEqual({ x: 40, y: 130, width: 300, height: 100, scale: 1 })
  })

  test('throws SCREENSHOT_ELEMENT_OUT_OF_VIEW when the element is outside the viewport', async () => {
    const { feature, calls } = createHarness({
      timeoutMs: 1000,
      elementRect: {
        x: 0,
        y: 1000,
        width: 100,
        height: 100,
        viewportWidth: 800,
        viewportHeight: 600,
      },
      capture: async () => ({ data: 'aGk=' }),
    })

    await expect(
      feature.captureScreenshot(1, { element: '#proc-panel' }, null),
    ).rejects.toMatchObject({
      code: 'SCREENSHOT_ELEMENT_OUT_OF_VIEW',
      retryable: false,
      suggestedAction: expect.stringContaining('scrollIntoView'),
    })
    expect(calls).toEqual(['Page.enable'])
  })
})
