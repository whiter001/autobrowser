import { toTextValue } from './text.js'

export const DEFAULT_REQUEST_TIMEOUT_MS = 100_000
export const MAX_REQUEST_TIMEOUT_MS = 30 * 60_000
export const COMMAND_TRANSPORT_ALLOWANCE_MS = 5_000
/** 单阶段命令可填的 timeoutMs 上限；多阶段命令还需按执行倍率折算。 */
export const MAX_SINGLE_STAGE_TIMEOUT_MS = MAX_REQUEST_TIMEOUT_MS - COMMAND_TRANSPORT_ALLOWANCE_MS
export const MAX_BATCH_DEPTH = 16
const MAX_BATCH_NODES = 10_000
const MAX_BATCH_RETRIES = 1_000

// 与 extension/background/page-observe.ts 的 collectFeed 默认值/上限对齐，
// 否则 relay 会在扩展仍在滚动采集时提前取消命令。
const FEED_DEFAULT_MAX_SCROLLS = 20
export const FEED_MAX_SCROLLS = 40
const FEED_DEFAULT_PAUSE_MS = 900
/** 滚动之外的页内解析余量，对齐扩展 withFrameSelectorOptions 的 +60s */
export const FEED_EXECUTION_ALLOWANCE_MS = 60_000

function invalidBudget(command: string, reason: string): never {
  throw Object.assign(new Error(`invalid command arguments for ${command}: ${reason}`), {
    code: 'INVALID_COMMAND_ARGS',
    details: { command, reason, maxRequestTimeoutMs: MAX_REQUEST_TIMEOUT_MS },
  })
}

export function getCommandTimeoutLimitMessage(timeoutMultiplier = 1): string {
  const maxTimeoutMs = Math.floor(MAX_SINGLE_STAGE_TIMEOUT_MS / timeoutMultiplier)
  const doubling =
    timeoutMultiplier > 1 ? `; waitFor doubles timeoutMs (${timeoutMultiplier}x)` : ''
  return (
    `timeoutMs must be at most ${maxTimeoutMs}ms: ${MAX_REQUEST_TIMEOUT_MS}ms total request budget ` +
    `minus ${COMMAND_TRANSPORT_ALLOWANCE_MS}ms transport allowance${doubling}`
  )
}

/** 浏览器与 relay 共用；先限制递归规模，再计算最坏情况下的重试预算，绝不静默截断。 */
export function getCommandRequestBudgetMs(
  command: string,
  args: Record<string, unknown> = {},
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): number {
  let nodes = 0
  function bounded(value: number, name: string): number {
    if (!Number.isFinite(value)) invalidBudget(command, `${name} must be a finite number`)
    if (value < 0) invalidBudget(command, `${name} must be a non-negative number`)
    if (value > MAX_REQUEST_TIMEOUT_MS) {
      invalidBudget(command, `${name} must not exceed ${MAX_REQUEST_TIMEOUT_MS}ms`)
    }
    return value
  }
  bounded(defaultTimeoutMs, 'default request budget')
  if (defaultTimeoutMs <= 0) invalidBudget(command, 'default request budget must be positive')

  function visit(name: string, input: Record<string, unknown>, depth: number): number {
    if (++nodes > MAX_BATCH_NODES || depth > MAX_BATCH_DEPTH) {
      invalidBudget(
        command,
        `batch exceeds ${MAX_BATCH_DEPTH} nesting levels or ${MAX_BATCH_NODES} commands`,
      )
    }
    const duration = (key: string): number | undefined => {
      const value = input[key]
      if (value === undefined || value === null) return undefined
      if (typeof value !== 'number') invalidBudget(name, `${key} must be a finite number`)
      return bounded(value, key)
    }
    if (name === 'batch') {
      const retries = input.retries ?? 0
      if (
        typeof retries !== 'number' ||
        !Number.isInteger(retries) ||
        retries < 0 ||
        retries > MAX_BATCH_RETRIES
      ) {
        invalidBudget(
          name,
          `retries must be a non-negative integer no greater than ${MAX_BATCH_RETRIES}`,
        )
      }
      const delay = duration('retryDelayMs') ?? 0
      const steps = input.steps
      if (!Array.isArray(steps)) return defaultTimeoutMs
      if (steps.length > MAX_BATCH_NODES) invalidBudget(name, 'too many batch steps')
      let total = 0
      // 收集每步的名义预算，超限时给出可诊断的明细，而不是只报一个总上限。
      const stepBudgets: Array<{ index: number; command: string; budgetMs: number }> = []
      for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
        const step = steps[stepIndex]
        const record = step && typeof step === 'object' ? (step as Record<string, unknown>) : {}
        const childName =
          typeof step === 'string' ? step.trim() : toTextValue(record.command).trim()
        const childArgs =
          record.args && typeof record.args === 'object' && !Array.isArray(record.args)
            ? (record.args as Record<string, unknown>)
            : {}
        const budget = visit(childName, childArgs, depth + 1)
        const stepTotal = budget * (retries + 1) + delay * retries
        stepBudgets.push({ index: stepIndex + 1, command: childName, budgetMs: stepTotal })
        total += stepTotal
      }
      if (total > MAX_REQUEST_TIMEOUT_MS) {
        // 超限时列出占预算最多的几步，帮助调用方定位是该拆 batch 还是减小某步的 timeoutMs。
        const top = [...stepBudgets]
          .sort((a, b) => b.budgetMs - a.budgetMs)
          .slice(0, 5)
          .map((s) => `#${s.index} ${s.command}=${s.budgetMs}ms`)
          .join(', ')
        invalidBudget(
          name,
          `batch request budget must not exceed ${MAX_REQUEST_TIMEOUT_MS}ms ` +
            `(total ${total}ms across ${stepBudgets.length} steps; largest: ${top})`,
        )
      }
      return Math.max(defaultTimeoutMs, total)
    }

    let explicit: number | undefined
    // 这些命令的预算就是「timeoutMs × 倍率 + 传输余量」，触顶时能从用户输入反推真实上限。
    // media/feed 的预算还含固定加成，套用同一句提示会给出错误数字，保持通用报错。
    let explainTimeoutLimit = false
    let timeoutMultiplier = 1
    if (['eval', 'run', 'goto', 'open', 'click', 'reload', 'network', 'download'].includes(name)) {
      explicit = duration('timeoutMs')
      explainTimeoutLimit = true
      if (name === 'goto' || name === 'open') {
        duration('settleTimeoutMs')
        duration('domQuietMs')
      }
      // 导航的附加等待在导航后运行，两段都必须纳入预算。
      if (['reload', 'goto', 'open'].includes(name) && input.waitFor) {
        explicit = (explicit ?? defaultTimeoutMs) * 2
        timeoutMultiplier = 2
      }
    } else if (name === 'media' && input.waitFor) {
      explicit = (duration('timeoutMs') ?? defaultTimeoutMs) + defaultTimeoutMs
    } else if (name === 'wait') {
      const timeout = duration('timeout')
      const ms = duration('ms')
      explicit = ms !== undefined && ms > 0 ? ms : timeout
    } else if (name === 'read_page') {
      // 页内扫描有自己的 deadline；relay 必须等得比它久，
      // 否则扩展还在滚动时 relay 先取消，代理只会看到超时而不是部分结果。
      // 未显式指定时沿用默认预算，不额外加传输余量。
      explicit = duration('timeoutMs')
    } else if (name === 'feed') {
      // 先按 collectFeed 归一化，时间上限只约束最终预算，不约束计数。
      const count = (key: string, fallback: number): number => {
        const value = input[key] ?? fallback
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          invalidBudget(name, `${key} must be a finite number`)
        }
        if (value < 0) invalidBudget(name, `${key} must be a non-negative number`)
        return Math.floor(value)
      }
      const maxScrolls = Math.min(FEED_MAX_SCROLLS, count('maxScrolls', FEED_DEFAULT_MAX_SCROLLS))
      const pauseMs = count('pauseMs', FEED_DEFAULT_PAUSE_MS)
      count('stallRounds', 3)
      explicit = maxScrolls * pauseMs + FEED_EXECUTION_ALLOWANCE_MS
    }
    if (explicit === undefined) {
      return defaultTimeoutMs
    }
    const budget = Math.max(defaultTimeoutMs, explicit + COMMAND_TRANSPORT_ALLOWANCE_MS)
    if (budget > MAX_REQUEST_TIMEOUT_MS) {
      if (explainTimeoutLimit) {
        // 与其只说总预算超限，不如反推出真正能填的 timeoutMs：总量先扣掉固定的传输余量，
        // 再按 waitFor 之类的倍率折算。否则用户会把 1800000 当成可填值反复撞同一句报错。
        invalidBudget(command, getCommandTimeoutLimitMessage(timeoutMultiplier))
      }
      return bounded(budget, 'request budget')
    }
    return budget
  }
  return visit(command, args, 0)
}
