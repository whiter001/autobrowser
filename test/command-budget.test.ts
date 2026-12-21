import { describe, expect, test } from 'bun:test'
import {
  COMMAND_TRANSPORT_ALLOWANCE_MS,
  FEED_EXECUTION_ALLOWANCE_MS,
  FEED_MAX_SCROLLS,
  getCommandRequestBudgetMs,
  MAX_BATCH_DEPTH,
  MAX_BATCH_NODES,
  MAX_REQUEST_TIMEOUT_MS,
  resolveCommandExecutionPlan,
} from '../src/core/command-budget.js'
import {
  READ_PAGE_DEFAULT_TIMEOUT_MS,
  READ_PAGE_EVALUATE_ALLOWANCE_MS,
  READ_PAGE_PROBE_TIMEOUT_MS,
} from '../src/core/read-page.js'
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
    // snapshot 未指定超时按默认 100s 名义预算计 → (100s*2 + 100ms)；
    // 内层 wait ms:40s 按 40s + 5s 传输余量 = 45s 计（不套 100s 下限）→ (45s*3 + 50ms*2) = 135.1s；
    // 外层对 135.1s 再乘 retries+1 并加 delay → 200.1s + 270.3s = 470.4s
    expect(getCommandRequestBudgetMs('batch', args)).toBe(470_400)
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

  test('read_page budget covers probe timeout and evaluate allowance for default and explicit scans', () => {
    expect(READ_PAGE_DEFAULT_TIMEOUT_MS).toBe(60_000)
    expect(READ_PAGE_PROBE_TIMEOUT_MS).toBe(3_000)
    expect(READ_PAGE_EVALUATE_ALLOWANCE_MS).toBe(3_000)
    const pageExtra = READ_PAGE_PROBE_TIMEOUT_MS + READ_PAGE_EVALUATE_ALLOWANCE_MS
    expect(pageExtra).toBe(6_000)

    // 顶层默认预算仍取 100s 下限（页内默认 60s + 6s 余量 + 5s 传输）
    expect(getCommandRequestBudgetMs('read_page')).toBe(100_000)
    expect(getCommandRequestBudgetMs('read_page', {})).toBe(100_000)
    expect(getCommandRequestBudgetMs('read_page', { timeoutMs: 1_000 })).toBe(100_000)
    // 显式 100s 页内预算：扩展最坏 106s，旧的 105s 请求预算会早于扩展超时
    expect(getCommandRequestBudgetMs('read_page', { timeoutMs: 100_000 })).toBe(111_000)
    expect(getCommandRequestBudgetMs('read_page', { timeoutMs: 120_000 })).toBe(131_000)

    // batch 子步骤按真实页内预算计，不套 100s 下限：默认每步 60s+6s+5s=71s
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [
          { command: 'read_page', args: {} },
          { command: 'read_page', args: {} },
        ],
      }),
    ).toBe(2 * 71_000)
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [{ command: 'read_page', args: { timeoutMs: 100_000 } }],
      }),
    ).toBe(111_000)
    // 嵌套 batch 同样按每步子预算累加，不把 read_page 压回默认下限
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [
          {
            command: 'batch',
            args: {
              steps: [
                { command: 'read_page', args: {} },
                { command: 'read_page', args: {} },
              ],
            },
          },
        ],
      }),
    ).toBe(2 * 71_000)

    // 非 read_page 命令不受页内余量影响：batch 子步骤 click 仍为 500+5000=5500，顶层仍取 100s 下限
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: Array.from({ length: 20 }, () => ({
          command: 'click',
          args: { timeoutMs: 500 },
        })),
      }),
    ).toBe(20 * 5_500)
    expect(getCommandRequestBudgetMs('click', { timeoutMs: 500 })).toBe(100_000)
    expect(getCommandRequestBudgetMs('feed', { maxScrolls: 40, pauseMs: 1_000 })).toBe(105_000)
  })

  test('gives nested feed steps sufficient budget without inflating with the default floor', () => {
    // 整批自身仍有 100s 默认下限
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [{ command: 'feed', args: { maxScrolls: 5, pauseMs: 1_000 } }],
      }),
    ).toBe(100_000)
    // 嵌套内层 feed 默认 maxScrolls* pauseMs + 60s 页内预算 = 78s，加 5s 传输余量 = 83s；
    // 两个 feed 步骤在嵌套 batch 内累加为 166s，不再被 100s 下限各自抬成 100s
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: [{ command: 'batch', args: { steps: ['feed', { command: 'feed', args: {} }] } }],
      }),
    ).toBe(2 * (20 * 900 + 60_000 + 5_000))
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

  test('bounds batch nodes at MAX_BATCH_NODES with the same error code on shape and budget paths', () => {
    const emptyNestedBatch = { command: 'batch', args: { steps: [] } }
    const atLimit = {
      steps: Array.from({ length: MAX_BATCH_NODES - 1 }, () => emptyNestedBatch),
    }
    const overLimit = {
      steps: Array.from({ length: MAX_BATCH_NODES }, () => emptyNestedBatch),
    }
    expect(resolveCommandExecutionPlan('batch', atLimit).budgetMs).toBe(100_000)
    expect(validateCommandArgs('batch', atLimit).budgetMs).toBe(100_000)

    const expectedReason = `batch exceeds ${MAX_BATCH_DEPTH} nesting levels or ${MAX_BATCH_NODES} commands`
    for (const run of [
      () => resolveCommandExecutionPlan('batch', overLimit),
      () => validateCommandArgs('batch', overLimit),
    ]) {
      let error: { code?: unknown; message?: string; details?: unknown } | null = null
      try {
        run()
      } catch (caught) {
        error = caught as { code?: unknown; message?: string; details?: unknown }
      }
      expect(error?.code).toBe('INVALID_COMMAND_ARGS')
      expect(error?.message).toBe(`invalid command arguments for batch: ${expectedReason}`)
      expect(error?.details).toEqual({
        command: 'batch',
        reason: expectedReason,
        maxRequestTimeoutMs: MAX_REQUEST_TIMEOUT_MS,
      })
    }
  })

  test('bounds batch nesting depth at MAX_BATCH_DEPTH on shape and budget paths', () => {
    const nestedWithLeaf = (depth: number): Record<string, unknown> => {
      let step: Record<string, unknown> = { command: 'snapshot' }
      for (let nested = depth; nested > 1; nested -= 1) {
        step = { command: 'batch', args: { steps: [step] } }
      }
      return { steps: [step] }
    }
    const atLimit = nestedWithLeaf(MAX_BATCH_DEPTH)
    const overLimit = nestedWithLeaf(MAX_BATCH_DEPTH + 1)
    expect(resolveCommandExecutionPlan('batch', atLimit).budgetMs).toBe(100_000)
    expect(validateCommandArgs('batch', atLimit).budgetMs).toBe(100_000)

    const expectedReason = `batch exceeds ${MAX_BATCH_DEPTH} nesting levels or ${MAX_BATCH_NODES} commands`
    for (const run of [
      () => resolveCommandExecutionPlan('batch', overLimit),
      () => validateCommandArgs('batch', overLimit),
    ]) {
      expect(run).toThrow(expectedReason)
      let code: unknown = null
      try {
        run()
      } catch (caught) {
        code = (caught as { code?: unknown }).code
      }
      expect(code).toBe('INVALID_COMMAND_ARGS')
    }
  })
})
