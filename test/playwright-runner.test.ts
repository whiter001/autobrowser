import { describe, expect, test } from 'bun:test'
import { runPlaywrightScript, type PlaywrightRunTransport } from '../src/node/playwright-runner.js'
import type { TabInfo } from '../src/node/runtime-types.js'
import { stub } from './test-doubles.js'

const tab: TabInfo = {
  id: 1,
  title: 'Example',
  url: 'https://example.com',
  active: true,
  pinned: false,
  status: 'complete',
  windowId: 1,
}

describe('Playwright script runner timeout', () => {
  test('script execution timeout reports PLAYWRIGHT_SCRIPT_TIMEOUT and stays non-retryable', async () => {
    // 传输层 start 永不返回，触发脚本桥自己的 withTimeout 路径；
    // 该域内超时与命令级 deadline 分离，且副作用可能已发生，必须保持 retryable=false。
    const transport = stub<PlaywrightRunTransport>({
      start: () => new Promise<void>(() => {}),
      stop: async () => {},
      send: async () => ({}),
      onEvent: () => () => {},
      onDisconnect: () => () => {},
      close: () => {},
    })

    const error = (await runPlaywrightScript({
      source: 'async () => 1',
      tab,
      timeoutMs: 10,
      runId: 'run-timeout',
      transport,
    }).catch((caught: unknown) => caught)) as {
      code?: string
      retryable?: boolean
      message?: string
      details?: Record<string, unknown>
      suggestedAction?: string
    }

    expect(error).toMatchObject({
      code: 'PLAYWRIGHT_SCRIPT_TIMEOUT',
      retryable: false,
      details: { runId: 'run-timeout', timeoutMs: expect.any(Number) },
      suggestedAction: expect.stringContaining('Inspect the current page'),
    })
    expect(error.message).toContain('Playwright script timed out after')
    expect(error.code).not.toBe('COMMAND_TIMEOUT')
  })
})
