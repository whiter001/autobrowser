import { describe, expect, test } from 'bun:test'
import {
  getCommandRequestBudgetMs,
  getExtensionDeadlineOffsetMs,
  resolveCommandDeadlineAtMs,
  resolveCommandExecutionPlan,
} from '../src/core/command-budget.js'
import { validateCommandArgs } from '../src/core/command-spec.js'

interface CapturedPlanError {
  code?: unknown
  message: string
  details?: unknown
}

function capturePlanError(run: () => unknown): CapturedPlanError {
  try {
    run()
  } catch (error) {
    return error as CapturedPlanError
  }
  throw new Error('expected command args validation error')
}

/**
 * 预算计算收敛为单一纯函数后的 golden 契约：
 * 直接锁定具体毫秒数与报错文案（参考 command-budget.test.ts），
 * 而不是只比较兼容包装函数与实现函数是否互相一致——委托关系断言捕获不了预算数值回归。
 */
describe('command execution plan', () => {
  test('默认请求预算与显式 timeoutMs 的 golden 毫秒数', () => {
    expect(resolveCommandExecutionPlan('snapshot', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('snapshot', {}, 25)).toEqual({
      budgetMs: 25,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('click', { selector: '#x' })).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['timeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('click', { selector: '#x', timeoutMs: 500 })).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('eval', { script: '1', timeoutMs: 150_000 })).toEqual({
      budgetMs: 155_000,
      defaultsApplied: [],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('media', { waitFor: 'article', timeoutMs: 45_000 })).toEqual(
      {
        budgetMs: 150_000,
        defaultsApplied: [],
        deadlineOffsetMs: 0,
      },
    )
    expect(resolveCommandExecutionPlan('media', { waitFor: 'article' })).toEqual({
      budgetMs: 205_000,
      defaultsApplied: ['timeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('media', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['timeoutMs'],
      deadlineOffsetMs: 0,
    })
  })

  test('wait / feed / read_page 带额外余量的 golden 毫秒数', () => {
    expect(resolveCommandExecutionPlan('wait', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['timeout'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('wait', { ms: 40_000 })).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    // ms 150s + 5s 传输余量；timeout 200s 同样只加传输余量
    expect(resolveCommandExecutionPlan('wait', { ms: 150_000 }).budgetMs).toBe(155_000)
    expect(resolveCommandExecutionPlan('wait', { timeout: 200_000 }).budgetMs).toBe(205_000)

    expect(resolveCommandExecutionPlan('feed', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['maxScrolls', 'pauseMs', 'stallRounds', 'requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    // 40*1000 + 60s feed 执行余量 + 5s 传输余量 = 105s；maxScrolls 500 被收敛到 40
    expect(
      resolveCommandExecutionPlan('feed', { maxScrolls: 40, pauseMs: 1_000, stallRounds: 2 })
        .budgetMs,
    ).toBe(105_000)
    expect(resolveCommandExecutionPlan('feed', { maxScrolls: 500, pauseMs: 1_000 }).budgetMs).toBe(
      105_000,
    )

    expect(resolveCommandExecutionPlan('read_page', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['timeoutMs', 'requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    expect(resolveCommandExecutionPlan('read_page', { timeoutMs: 1_000 })).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    // 页内 timeoutMs + probe(3s) + evaluate(3s) + 传输余量(5s)
    expect(resolveCommandExecutionPlan('read_page', { timeoutMs: 100_000 }).budgetMs).toBe(111_000)
    expect(resolveCommandExecutionPlan('read_page', { timeoutMs: 120_000 }).budgetMs).toBe(131_000)
  })

  test('batch 合并预算与嵌套步骤的 golden 毫秒数', () => {
    expect(resolveCommandExecutionPlan('batch', { steps: ['snapshot'] })).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['retries', 'retryDelayMs', 'requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    // 内层 wait(40s+5s)*3 + delay 50ms*2 = 135.1s；外层 *(1+1)+100ms*2 = 270.3s；
    // snapshot 默认 100s*2+100ms = 200.1s；合计 470.4s。
    expect(
      resolveCommandExecutionPlan('batch', {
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
      }),
    ).toEqual({
      budgetMs: 470_400,
      defaultsApplied: ['requestTimeoutMs'],
      deadlineOffsetMs: 0,
    })
    // 两个 read_page 子步骤按 71s 各自累加，不套 100s 顶层下限
    expect(
      resolveCommandExecutionPlan('batch', {
        steps: [
          { command: 'read_page', args: {} },
          { command: 'read_page', args: {} },
        ],
      }),
    ).toEqual({
      budgetMs: 142_000,
      defaultsApplied: ['retries', 'retryDelayMs', 'timeoutMs'],
      deadlineOffsetMs: 0,
    })
  })

  test('显式超时上限与导航倍率上限的 golden 错误文案', () => {
    expect(
      resolveCommandExecutionPlan('eval', { script: '1', timeoutMs: 1_795_000 }).budgetMs,
    ).toBe(1_800_000)
    const evalLimitReason =
      'timeoutMs must be at most 1795000ms: 1800000ms total request budget minus 5000ms transport allowance'
    for (const timeoutMs of [1_795_001, 1_800_000]) {
      const error = capturePlanError(() =>
        resolveCommandExecutionPlan('eval', { script: '1', timeoutMs }),
      )
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.message).toBe(`invalid command arguments for eval: ${evalLimitReason}`)
      expect(error.details).toEqual({
        command: 'eval',
        reason: evalLimitReason,
        maxRequestTimeoutMs: 1_800_000,
      })
    }

    expect(
      resolveCommandExecutionPlan('goto', {
        url: 'https://example.com',
        waitFor: 'url',
        timeoutMs: 897_500,
      }).budgetMs,
    ).toBe(1_800_000)
    const gotoLimitReason =
      'timeoutMs must be at most 897500ms: 1800000ms total request budget minus 5000ms transport ' +
      'allowance; waitFor doubles timeoutMs (2x)'
    const gotoError = capturePlanError(() =>
      resolveCommandExecutionPlan('goto', {
        url: 'https://example.com',
        waitFor: 'url',
        timeoutMs: 897_501,
      }),
    )
    expect(gotoError.code).toBe('INVALID_COMMAND_ARGS')
    expect(gotoError.message).toBe(`invalid command arguments for goto: ${gotoLimitReason}`)
    expect(gotoError.details).toEqual({
      command: 'goto',
      reason: gotoLimitReason,
      maxRequestTimeoutMs: 1_800_000,
    })
  })

  test('batch 超限报错的金标准文案与明细', () => {
    const retryReason =
      'batch request budget must not exceed 1800000ms (total 10100000ms across 1 steps; ' +
      'largest: #1 snapshot=10100000ms)'
    const retryError = capturePlanError(() =>
      resolveCommandExecutionPlan('batch', { retries: 100, steps: ['snapshot'] }),
    )
    expect(retryError.code).toBe('INVALID_COMMAND_ARGS')
    expect(retryError.message).toBe(`invalid command arguments for batch: ${retryReason}`)
    expect(retryError.details).toEqual({
      command: 'batch',
      reason: retryReason,
      maxRequestTimeoutMs: 1_800_000,
    })

    const manySteps = [
      ...Array.from({ length: 60 }, () => ({ command: 'eval', args: { script: '1+1' } })),
      { command: 'eval', args: { script: 'x', timeoutMs: 260_000 } },
    ]
    const topSteps =
      '#61 eval=265000ms, #1 eval=100000ms, #2 eval=100000ms, #3 eval=100000ms, #4 eval=100000ms'
    const manyStepsReason =
      `batch request budget must not exceed 1800000ms (total 6265000ms across 61 steps; ` +
      `largest: ${topSteps})`
    const manyStepsError = capturePlanError(() =>
      resolveCommandExecutionPlan('batch', { steps: manySteps }),
    )
    expect(manyStepsError.code).toBe('INVALID_COMMAND_ARGS')
    expect(manyStepsError.message).toBe(`invalid command arguments for batch: ${manyStepsReason}`)
    expect(manyStepsError.details).toEqual({
      command: 'batch',
      reason: manyStepsReason,
      maxRequestTimeoutMs: 1_800_000,
    })

    const tooMany = capturePlanError(() =>
      resolveCommandExecutionPlan('batch', { steps: Array(10_001).fill('snapshot') }),
    )
    expect(tooMany.code).toBe('INVALID_COMMAND_ARGS')
    expect(tooMany.message).toBe('invalid command arguments for batch: too many batch steps')
  })

  test('defaultsApplied 标明缺省字段，显式值不会被误标为默认', () => {
    expect(resolveCommandExecutionPlan('click', { selector: '#x' }).defaultsApplied).toContain(
      'timeoutMs',
    )
    expect(
      resolveCommandExecutionPlan('click', { selector: '#x', timeoutMs: 500 }).defaultsApplied,
    ).not.toContain('timeoutMs')
    expect(resolveCommandExecutionPlan('snapshot', {}).defaultsApplied).toContain(
      'requestTimeoutMs',
    )
    expect(resolveCommandExecutionPlan('wait', {}).defaultsApplied).toContain('timeout')
    expect(
      resolveCommandExecutionPlan('feed', { maxScrolls: 40, pauseMs: 1_000 }).defaultsApplied,
    ).toContain('stallRounds')
    expect(resolveCommandExecutionPlan('feed', {}).defaultsApplied).toEqual(
      expect.arrayContaining(['maxScrolls', 'pauseMs', 'stallRounds', 'requestTimeoutMs']),
    )
    expect(resolveCommandExecutionPlan('batch', { steps: ['snapshot'] }).defaultsApplied).toEqual(
      expect.arrayContaining(['retries', 'retryDelayMs', 'requestTimeoutMs']),
    )
  })

  test('download 的扩展 deadline 偏移与预算阈值保持一致', () => {
    expect(resolveCommandExecutionPlan('download', {})).toEqual({
      budgetMs: 100_000,
      defaultsApplied: ['timeoutMs'],
      deadlineOffsetMs: 1_000,
    })
    expect(getExtensionDeadlineOffsetMs('download', 100_000)).toBe(1_000)
    expect(getExtensionDeadlineOffsetMs('download', 2_000)).toBe(0)
    expect(getExtensionDeadlineOffsetMs('download', 2_001)).toBe(1_000)
    expect(resolveCommandExecutionPlan('download', {}, 2_000).deadlineOffsetMs).toBe(0)
    expect(resolveCommandExecutionPlan('snapshot', {}).deadlineOffsetMs).toBe(0)
  })

  test('兼容入口 getCommandRequestBudgetMs 返回与计划相同的 golden 预算', () => {
    expect(getCommandRequestBudgetMs('snapshot')).toBe(100_000)
    expect(getCommandRequestBudgetMs('snapshot', {}, 25)).toBe(25)
    expect(getCommandRequestBudgetMs('media', { waitFor: 'article' })).toBe(205_000)
    expect(getCommandRequestBudgetMs('wait', { timeout: 200_000 })).toBe(205_000)
  })

  test('绝对 deadline 由计划换算（epoch ms），download 提前 offset 且与预算同源', () => {
    const startedAtMs = Date.parse('2026-01-01T00:00:00.000Z')
    expect(
      resolveCommandDeadlineAtMs(resolveCommandExecutionPlan('snapshot', {}), startedAtMs),
    ).toBe(startedAtMs + 100_000)
    expect(
      resolveCommandDeadlineAtMs(
        resolveCommandExecutionPlan('eval', { script: '1', timeoutMs: 150_000 }),
        startedAtMs,
      ),
    ).toBe(startedAtMs + 155_000)
    // download 扩展侧 deadline 提前 1s，但 relay 预算仍是 100s
    expect(
      resolveCommandDeadlineAtMs(resolveCommandExecutionPlan('download', {}), startedAtMs),
    ).toBe(startedAtMs + 99_000)
  })

  test('validateCommandArgs 返回计划，并可在传入 plan 时跳过重复预算解析', () => {
    const plan = validateCommandArgs('click', { selector: '#x' })
    expect(plan).toMatchObject({ budgetMs: 100_000, deadlineOffsetMs: 0 })
    const provided = { budgetMs: 42, defaultsApplied: [], deadlineOffsetMs: 0 }
    expect(validateCommandArgs('click', { selector: '#x' }, { plan: provided })).toBe(provided)
  })
})

describe('resolveCommandExecutionPlan non-record args', () => {
  test('null / 数组 / 字符串参数抛 INVALID_COMMAND_ARGS，文案与 details 与 validateCommandArgs 一致', () => {
    for (const value of [null, [], 'snapshot', [1, 2], 42, true]) {
      const planError = capturePlanError(() =>
        resolveCommandExecutionPlan('wait', value as unknown as Record<string, unknown>),
      )
      const validateError = capturePlanError(() => validateCommandArgs('wait', value))
      expect(planError.code).toBe('INVALID_COMMAND_ARGS')
      expect(planError.message).toBe('invalid command arguments for wait: args must be an object')
      expect(planError.details).toEqual({ command: 'wait', reason: 'args must be an object' })
      expect(planError.code).toBe(validateError.code)
      expect(planError.message).toBe(validateError.message)
      expect(planError.details).toEqual(validateError.details)
    }
  })
})
