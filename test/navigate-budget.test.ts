import { describe, expect, test } from 'bun:test'
import type { CommandExecutionContext } from '../extension/background/command-queue.js'
import {
  NAVIGATION_PREPARE_TIMEOUT_MS,
  NAVIGATION_RESPONSE_RESERVE_MS,
  resolveNavigationBudgets,
  SETTLE_PROBE_ALLOWANCE_MS,
} from '../extension/background/page-input-navigation.js'

function contextWithDeadline(ms: number): CommandExecutionContext {
  return {
    deadlineAt: new Date(Date.now() + ms).toISOString(),
  } as CommandExecutionContext
}

/** 实际最坏开销：两段 prepare 各被 commit 预算封顶 5s，再加 commit/settle/探测余量/响应预留。 */
function worstCaseTotalMs(
  commitTimeoutMs: number,
  settleTimeoutMs: number,
  waitUntil = 'domquiet',
) {
  const prepare = 2 * Math.min(5000, commitTimeoutMs)
  const settleOverhead = waitUntil === 'domquiet' ? SETTLE_PROBE_ALLOWANCE_MS : 0
  return (
    prepare + commitTimeoutMs + settleTimeoutMs + settleOverhead + NAVIGATION_RESPONSE_RESERVE_MS
  )
}

describe('navigation budget planning', () => {
  test('30s deadline keeps prepare, commit, settle, allowance and reserve inside the budget', () => {
    const plan = resolveNavigationBudgets({}, 'domquiet', contextWithDeadline(30_000))
    const total = worstCaseTotalMs(plan.commitTimeoutMs, plan.settleTimeoutMs)

    expect(plan.commitTimeoutMs).toBeLessThanOrEqual(10_000)
    expect(plan.settleTimeoutMs).toBeLessThanOrEqual(10_000)
    expect(total).toBeLessThanOrEqual(30_000)
    expect(plan.commitTimeoutMs).toBeGreaterThan(0)
    expect(plan.settleTimeoutMs).toBeGreaterThan(0)
  })

  test('6s deadline clamps the phases instead of producing a negative or oversized plan', () => {
    const plan = resolveNavigationBudgets({}, 'domquiet', contextWithDeadline(6_000))
    const total = worstCaseTotalMs(plan.commitTimeoutMs, plan.settleTimeoutMs)

    expect(plan.commitTimeoutMs).toBeGreaterThanOrEqual(1)
    expect(plan.settleTimeoutMs).toBeGreaterThanOrEqual(1)
    // 固定 10s 的 prepare 上限在 6s 死线下无法成立，但 prepare 实际被 commit 预算封顶，
    // 因此真实最坏开销仍必须落在 6s 内。
    expect(NAVIGATION_PREPARE_TIMEOUT_MS).toBeGreaterThan(6_000)
    expect(total).toBeLessThanOrEqual(6_000)
  })

  test('explicit timeoutMs is scaled so both phases still fit the deadline', () => {
    const plan = resolveNavigationBudgets(
      { timeoutMs: 35_000 },
      'domquiet',
      contextWithDeadline(40_000),
    )
    const total = worstCaseTotalMs(plan.commitTimeoutMs, plan.settleTimeoutMs)

    expect(plan.commitTimeoutMs).toBeLessThan(35_000)
    expect(plan.settleTimeoutMs).toBeLessThan(35_000)
    expect(total).toBeLessThanOrEqual(40_000)
  })

  test('no relay deadline keeps the caller-provided budgets unchanged', () => {
    const plan = resolveNavigationBudgets({ timeoutMs: 12_000, settleTimeoutMs: 7_000 })

    expect(plan).toEqual({ commitTimeoutMs: 12_000, settleTimeoutMs: 7_000 })
  })
})
