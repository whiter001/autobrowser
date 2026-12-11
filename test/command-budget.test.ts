import { describe, expect, test } from 'bun:test'
import {
  COMMAND_TRANSPORT_ALLOWANCE_MS,
  FEED_EXECUTION_ALLOWANCE_MS,
  FEED_MAX_SCROLLS,
  getCommandRequestBudgetMs,
  MAX_REQUEST_TIMEOUT_MS,
} from '../src/core/command-budget.js'
import { validateCommandArgs } from '../src/core/command-spec.js'

describe('bounded command budgets', () => {
  test('media wait includes both readiness and collection budgets', () => {
    expect(getCommandRequestBudgetMs('media', { waitFor: 'article', timeoutMs: 45000 })).toBe(
      150000,
    )
    expect(getCommandRequestBudgetMs('media', { waitFor: 'article' })).toBe(205000)
    expect(getCommandRequestBudgetMs('media', {})).toBe(100000)
  })

  test('keeps default and short runtime defaults, but honors explicit durations', () => {
    expect(getCommandRequestBudgetMs('snapshot')).toBe(100_000)
    expect(getCommandRequestBudgetMs('snapshot', {}, 25)).toBe(25)
    for (const command of ['eval', 'goto', 'open', 'click', 'reload', 'network']) {
      expect(getCommandRequestBudgetMs(command, { timeoutMs: 35_000 })).toBe(100_000)
    }
    expect(getCommandRequestBudgetMs('wait', { timeout: 60_000 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('wait', { ms: 80_000 })).toBe(100_000)
    for (const command of ['reload', 'goto', 'open']) {
      expect(getCommandRequestBudgetMs(command, { timeoutMs: 35_000, waitFor: 'url' })).toBe(
        100_000,
      )
    }
  })

  test('gives the download command the same transport allowance as eval and network', () => {
    expect(getCommandRequestBudgetMs('download')).toBe(100_000)
    expect(getCommandRequestBudgetMs('download', { timeoutMs: 35_000 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('download', { timeoutMs: 1_000 })).toBe(100_000)
    // 可填上限就是总预算减去传输余量；1800000 本身会被拒绝，不能当成有效 timeoutMs。
    const maxTimeoutMs = MAX_REQUEST_TIMEOUT_MS - COMMAND_TRANSPORT_ALLOWANCE_MS
    expect(maxTimeoutMs).toBe(1_795_000)
    expect(getCommandRequestBudgetMs('download', { timeoutMs: maxTimeoutMs })).toBe(
      MAX_REQUEST_TIMEOUT_MS,
    )
    expect(() =>
      validateCommandArgs('download', {
        url: 'https://example.com/a.png',
        outputPath: '/tmp/a.png',
        timeoutMs: maxTimeoutMs,
      }),
    ).not.toThrow()

    for (const timeoutMs of [maxTimeoutMs + 1, 1_799_999, MAX_REQUEST_TIMEOUT_MS]) {
      let message = ''
      try {
        getCommandRequestBudgetMs('download', { timeoutMs })
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      // 报错必须点出真正能填的上限、传输余量和总预算，而不是只说总预算超限。
      expect(message).toContain('1795000')
      expect(message).toContain('5000')
      expect(message).toContain('1800000')
    }
  })

  test('keeps navigation waitFor budgets and their limit explanation consistent', () => {
    // waitFor 会把 timeoutMs 计入两次，可填上限随之折半，不能被 download 的 1795000 误导。
    for (const command of ['goto', 'open', 'reload']) {
      expect(getCommandRequestBudgetMs(command, { timeoutMs: 897_500, waitFor: 'url' })).toBe(
        MAX_REQUEST_TIMEOUT_MS,
      )
      let message = ''
      try {
        getCommandRequestBudgetMs(command, { timeoutMs: 897_501, waitFor: 'url' })
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message).toContain('897500')
      expect(message).toContain('2x')
    }
  })

  test('composes nested steps, retries and per-step retry delays', () => {
    const args = {
      retries: 1,
      retryDelayMs: 100,
      steps: [
        'snapshot',
        {
          command: 'batch',
          args: {
            retries: 2,
            retryDelayMs: 50,
            steps: [{ command: 'wait', args: { ms: 40_000 } }],
          },
        },
      ],
    }
    expect(getCommandRequestBudgetMs('batch', args)).toBe(800_400)
  })

  test('accepts exact ceiling including allowance and rejects rather than clamps', () => {
    expect(
      getCommandRequestBudgetMs('eval', {
        timeoutMs: MAX_REQUEST_TIMEOUT_MS - COMMAND_TRANSPORT_ALLOWANCE_MS,
      }),
    ).toBe(MAX_REQUEST_TIMEOUT_MS)
    for (const timeoutMs of [MAX_REQUEST_TIMEOUT_MS, 2 ** 32, Infinity, NaN, -1]) {
      expect(() => validateCommandArgs('eval', { script: '1', timeoutMs })).toThrow()
    }
    expect(() =>
      validateCommandArgs('batch', {
        retries: 100,
        steps: ['snapshot'],
      }),
    ).toThrow('batch request budget')

    // 超限时错误信息应带每步预算明细，便于定位是拆 batch 还是减小某步 timeoutMs。
    const manySteps = [
      ...Array.from({ length: 60 }, () => ({ command: 'eval', args: { script: '1+1' } })),
      { command: 'eval', args: { script: 'x', timeoutMs: 260_000 } },
    ]
    let detail = ''
    try {
      getCommandRequestBudgetMs('batch', { steps: manySteps })
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    }
    expect(detail).toContain('batch request budget must not exceed')
    expect(detail).toContain('61 steps')
    expect(detail).toContain('eval=265000ms')
    expect(detail).toContain('eval=100000ms')
    expect(() => validateCommandArgs('batch', { steps: [], retries: 1e100 })).toThrow('retries')
    expect(() => validateCommandArgs('batch', { steps: [], retryDelayMs: 2 ** 32 })).toThrow()
    expect(() => validateCommandArgs('wait', { ms: Infinity })).toThrow()
  })

  test('rejects deep, cyclic and oversized batches before recursive shape validation', () => {
    const cyclic: Record<string, unknown> = { steps: [] }
    cyclic.steps = [{ command: 'batch', args: cyclic }]
    expect(() => validateCommandArgs('batch', cyclic)).toThrow('nesting levels')
    let deep: Record<string, unknown> = { steps: [] }
    for (let i = 0; i < 20; i++) deep = { steps: [{ command: 'batch', args: deep }] }
    expect(() => validateCommandArgs('batch', deep)).toThrow('nesting levels')
    expect(() => validateCommandArgs('batch', { steps: Array(10_001).fill('snapshot') })).toThrow(
      'too many',
    )
  })

  test('budgets feed scrolling like the extension collectFeed defaults', () => {
    // 与 extension collectFeed 对齐：maxScrolls 默认 20、pauseMs 默认 900，滚动预算之外再留执行与传输余量；
    // 20*900+60000+5000 仍低于 100 秒默认预算，因此取默认下限。
    expect(getCommandRequestBudgetMs('feed')).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', {})).toBe(100_000)
    // 40*1000+60000+5000 已超过默认下限，按公式算得 105000。
    expect(
      getCommandRequestBudgetMs('feed', { maxScrolls: 40, pauseMs: 1_000, stallRounds: 2 }),
    ).toBe(105_000)
    // 扩展把滚动轮数收敛到 FEED_MAX_SCROLLS，超出部分不会真的滚，预算按有效值算
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 500, pauseMs: 1_000 })).toBe(105_000)

    expect(() => validateCommandArgs('feed', { maxScrolls: 40, pauseMs: 100_000 })).toThrow()
    expect(() => validateCommandArgs('feed', { maxScrolls: -1 })).toThrow()
  })

  test('matches collectFeed normalization for zero and fractional feed counts', () => {
    // 0 轮/0 停顿的公式值 65000 低于 100 秒默认下限，统一落到默认预算
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 0 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 0, pauseMs: 0 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { pauseMs: 0 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 0, pauseMs: 0, stallRounds: 0 })).toBe(
      100_000,
    )
    // 归一化与 collectFeed 一致：向下取整；小规模滚动同样低于默认下限
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 3.9, pauseMs: 1_000 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 2, pauseMs: 900.7 })).toBe(100_000)
  })

  test('caps feed counts before bounding time and does not treat stall rounds as milliseconds', () => {
    const idleBudget = FEED_EXECUTION_ALLOWANCE_MS + COMMAND_TRANSPORT_ALLOWANCE_MS
    const large = MAX_REQUEST_TIMEOUT_MS + 1
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: large, pauseMs: 0 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: Number.MAX_VALUE, pauseMs: 1 })).toBe(
      100_000,
    )
    expect(getCommandRequestBudgetMs('feed', { stallRounds: Number.MAX_VALUE })).toBe(
      getCommandRequestBudgetMs('feed'),
    )
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 0, pauseMs: large })).toBe(100_000)
    expect(() =>
      validateCommandArgs('feed', { maxScrolls: large, pauseMs: 0, stallRounds: large }),
    ).not.toThrow()
    const pauseMs = (MAX_REQUEST_TIMEOUT_MS - idleBudget) / FEED_MAX_SCROLLS
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: large, pauseMs })).toBe(
      MAX_REQUEST_TIMEOUT_MS,
    )
    expect(() =>
      getCommandRequestBudgetMs('feed', { maxScrolls: large, pauseMs: pauseMs + 1 }),
    ).toThrow('request budget')
    for (const key of ['maxScrolls', 'pauseMs', 'stallRounds']) {
      for (const value of [-1, Infinity, NaN, '2']) {
        expect(() => getCommandRequestBudgetMs('feed', { [key]: value })).toThrow(key)
      }
    }
  })

  test('gives nested feed steps the same budget inside a batch', () => {
    // 默认 feed 预算被 100 秒下限抬高到 100000，嵌套时按该值累加
    const feedBudget = 100_000
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [{ command: 'feed', args: { maxScrolls: 5, pauseMs: 1_000 } }],
      }),
    ).toBe(100_000)
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [{ command: 'batch', args: { steps: ['feed', { command: 'feed', args: {} }] } }],
      }),
    ).toBe(2 * feedBudget)
  })

  test('validates bounded search continuation arguments', () => {
    expect(() =>
      validateCommandArgs('search', { query: 'x', startLine: 2, context: 50 }),
    ).not.toThrow()
    for (const startLine of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => validateCommandArgs('search', { query: 'x', startLine })).toThrow()
    }
    expect(() => validateCommandArgs('search', { query: 'x', context: 51 })).toThrow('context')
  })
})
