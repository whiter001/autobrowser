import { describe, expect, test } from 'bun:test'
import { createDebuggerCommandSender } from '../extension/background/debugger-command.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import { createScreenshotFeature } from '../extension/background/page-observe-screenshot.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type { ExtensionState, SendDebuggerCommand } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

function createHarness(options: {
  timeoutMs: number
  capture: (attempt: number) => Promise<{ data: string }>
}) {
  const calls: string[] = []
  const recovered: number[] = []
  const { sendDebuggerCommand } = createDebuggerCommandSender({
    ensureDebuggerAttached: async () => {},
    sendRawDebuggerCommand: async <TResult = unknown>(_tabId: number, method: string) => {
      calls.push(method)
      if (method === 'Page.enable') return {} as TResult
      if (method === 'Page.captureScreenshot') {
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
      resolveElementSelectorForTab: async () => {
        throw new Error('unused in screenshot tests')
      },
      resolveFrameTarget: async () => {
        throw new Error('unused in screenshot tests')
      },
      evaluateInTabContext: async () => {
        throw new Error('unused in screenshot tests')
      },
      sendDebuggerCommand: stub<SendDebuggerCommand>(sendDebuggerCommand),
    }),
  )

  return { feature, calls, recovered }
}

function contextWithDeadline(ms: number) {
  return createOperationContext('screenshot-capture-test', new Date(Date.now() + ms).toISOString())
}

describe('screenshot CDP deadline retry', () => {
  test('retries once after a deadline and uses the retry result, not the late first response', async () => {
    let attempts = 0
    const { feature, calls, recovered } = createHarness({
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
    expect(calls).toEqual(['Page.enable', 'Page.captureScreenshot', 'Page.captureScreenshot'])
    // 截图重试路径不能触发 recoverDebugger 把健康会话 detach 掉
    expect(recovered).toEqual([])

    await new Promise((resolve) => setTimeout(resolve, 150))
    // 迟到响应到达后结果仍属于第二次调用
    expect(result.data).toBe('fresh')
    expect(attempts).toBe(2)
  })

  test('does not retry more than once', async () => {
    const { feature, calls } = createHarness({
      timeoutMs: 20,
      capture: async () => await new Promise(() => {}),
    })

    const operation = contextWithDeadline(5000)
    await expect(feature.captureScreenshot(1, {}, null, operation.context)).rejects.toMatchObject({
      code: 'CDP_DEADLINE_EXCEEDED',
      details: { phase: 'command' },
    })
    operation.dispose()
    expect(calls.filter((entry) => entry === 'Page.captureScreenshot')).toHaveLength(2)
  })
})
