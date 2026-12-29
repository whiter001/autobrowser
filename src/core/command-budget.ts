import { toTextValue } from './text.js'
import { isRecord } from './record.js'
import { getCommandDescriptor } from './commands/schema.js'
import {
  READ_PAGE_DEFAULT_TIMEOUT_MS,
  READ_PAGE_EVALUATE_ALLOWANCE_MS,
  READ_PAGE_PROBE_TIMEOUT_MS,
} from './read-page.js'
import {
  FEED_DEFAULT_MAX_SCROLLS,
  FEED_DEFAULT_PAUSE_MS,
  FEED_DEFAULT_STALL_ROUNDS,
  FEED_MAX_SCROLLS,
  getFeedScrollExecutionMs,
} from './feed.js'
import {
  COMMAND_TRANSPORT_ALLOWANCE_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_TIMEOUT_MS,
  MAX_SINGLE_STAGE_TIMEOUT_MS,
  NAVIGATION_DEFAULT_TIMEOUT_MS,
} from './timeouts.js'

// feed 的滚动上限与执行余量仍可从 command-budget 取，兼容既有调用方；定义统一在 core/feed。
export { FEED_EXECUTION_ALLOWANCE_MS, FEED_MAX_SCROLLS } from './feed.js'
// 超时默认值定义统一在 core/timeouts；这里保留兼容 re-export。
export {
  COMMAND_TRANSPORT_ALLOWANCE_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_TIMEOUT_MS,
  MAX_SINGLE_STAGE_TIMEOUT_MS,
}
export const MAX_BATCH_DEPTH = 16
export const MAX_BATCH_NODES = 10_000
const MAX_BATCH_RETRIES = 1_000
/** download 在扩展侧提前到达预算，优先返回阶段/字节数诊断。 */
export const DOWNLOAD_EXTENSION_DEADLINE_OFFSET_MS = 1_000
const DOWNLOAD_EXTENSION_DEADLINE_MIN_BUDGET_MS = 2_000

export interface CommandExecutionPlan {
  /** 命令从发出到超时的总预算（毫秒），与 getCommandRequestBudgetMs 的返回值完全一致。 */
  budgetMs: number
  /** 解析时因缺省而套用了默认值的超时字段名（去重）；空数组表示全部由调用方显式指定。 */
  defaultsApplied: readonly string[]
  /** 扩展侧 deadline 相对 relay 预算需要提前的毫秒数（download 提前 1s，其余 0）。 */
  deadlineOffsetMs: number
}

/** 扩展侧 deadline 需要比 relay 预算提前的偏移；download 留 1s 给阶段诊断。 */
export function getExtensionDeadlineOffsetMs(command: string, budgetMs: number): number {
  return command === 'download' && budgetMs > DOWNLOAD_EXTENSION_DEADLINE_MIN_BUDGET_MS
    ? DOWNLOAD_EXTENSION_DEADLINE_OFFSET_MS
    : 0
}

function invalidBudget(command: string, reason: string): never {
  throw Object.assign(new Error(`invalid command arguments for ${command}: ${reason}`), {
    code: 'INVALID_COMMAND_ARGS',
    details: { command, reason, maxRequestTimeoutMs: MAX_REQUEST_TIMEOUT_MS },
  })
}

/** 非记录 args 与 validateCommandArgs/requireRecordArgs 保持同码同文案同 details（旧顺序先校验形状）。 */
function invalidArgsShape(command: string): never {
  throw Object.assign(
    new Error(`invalid command arguments for ${command}: args must be an object`),
    {
      code: 'INVALID_COMMAND_ARGS',
      details: { command, reason: 'args must be an object' },
    },
  )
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

/**
 * 浏览器与 relay 共用的唯一预算解析入口：先限制递归规模，再计算最坏情况下的重试预算，
 * 绝不静默截断。同时记录哪些字段套用了默认值，并给出扩展侧 deadline 需要的提前量。
 */
export function resolveCommandExecutionPlan(
  command: string,
  args: Record<string, unknown> = {},
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): CommandExecutionPlan {
  // visit 会直接读 args[key]；null/数组/字符串等非记录输入必须先报 INVALID_COMMAND_ARGS，
  // 不能退化成 TypeError。显式 undefined 仍由默认参数兜成 {}（既有调用约定）。
  if (!isRecord(args)) invalidArgsShape(command)
  let nodes = 0
  const defaults = new Set<string>()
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

  function visit(
    name: string,
    input: Record<string, unknown>,
    depth: number,
    asBatchStep = false,
  ): number {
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
      if (input.retries === undefined) defaults.add('retries')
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
      if (input.retryDelayMs === undefined || input.retryDelayMs === null) {
        defaults.add('retryDelayMs')
      }
      const steps = input.steps
      if (!Array.isArray(steps)) {
        defaults.add('requestTimeoutMs')
        return defaultTimeoutMs
      }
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
        const budget = visit(childName, childArgs, depth + 1, true)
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
      if (!asBatchStep && total < defaultTimeoutMs) defaults.add('requestTimeoutMs')
      // 嵌套 batch 作为外层子步骤时返回实际累加预算，不再套 defaultTimeoutMs 下限
      return asBatchStep ? total : Math.max(defaultTimeoutMs, total)
    }

    const budgetSpec = getCommandDescriptor(name)?.budget
    let explicit: number | undefined
    // read_page 除页内扫描预算外还需覆盖 probe 独立超时与 evaluate 收尾余量；其它命令保持 0
    let extraAllowanceMs = 0
    // 顶层请求预算默认保留下限 defaultTimeoutMs；默认 waitFor 分支自行按真实两段预算计，不再抬到 100s。
    let budgetFloorMs = defaultTimeoutMs
    // timeout 类命令的预算为「timeoutMs × 倍率 + 传输余量」，由 CommandDescriptor.budget 声明触发条件与倍率。
    let explainTimeoutLimit = false
    let timeoutMultiplier = 1
    switch (budgetSpec?.kind) {
      case 'timeout': {
        const rawTimeoutMs = duration('timeoutMs')
        if (rawTimeoutMs === undefined) defaults.add('timeoutMs')
        explicit = rawTimeoutMs
        explainTimeoutLimit = budgetSpec.explainLimit === true
        if (budgetSpec.validateNavDurations) {
          duration('settleTimeoutMs')
          duration('domQuietMs')
        }
        // 导航的附加等待在导航后运行，两段都必须纳入预算。
        const multiplier = budgetSpec.waitForMultiplier ?? 1
        if (multiplier !== 1 && input.waitFor) {
          timeoutMultiplier = multiplier
          if (rawTimeoutMs === undefined) {
            // 未显式传 timeoutMs：导航与附加等待都按导航默认预算各跑一段（30s × 倍率），
            // 并跳过 100s 顶层下限，避免默认预算被虚高到 205s。
            explicit = NAVIGATION_DEFAULT_TIMEOUT_MS * multiplier
            budgetFloorMs = 0
          } else {
            explicit = rawTimeoutMs * multiplier
          }
        }
        break
      }
      case 'media':
        if (input.waitFor) {
          const rawTimeoutMs = duration('timeoutMs')
          if (rawTimeoutMs === undefined) defaults.add('timeoutMs')
          explicit = (rawTimeoutMs ?? defaultTimeoutMs) + defaultTimeoutMs
        }
        break
      case 'wait': {
        const timeout = duration('timeout')
        const ms = duration('ms')
        explicit = ms !== undefined && ms > 0 ? ms : timeout
        break
      }
      case 'readPage': {
        // 缺省与显式都按真实页内扫描预算算，再加 probe 超时 + evaluate 收尾余量，
        // 否则请求预算可能早于扩展最坏耗时到期（probe 在扫描前独立跑一次 evaluate）
        const rawTimeoutMs = duration('timeoutMs')
        if (rawTimeoutMs === undefined) defaults.add('timeoutMs')
        explicit = rawTimeoutMs ?? READ_PAGE_DEFAULT_TIMEOUT_MS
        extraAllowanceMs = READ_PAGE_PROBE_TIMEOUT_MS + READ_PAGE_EVALUATE_ALLOWANCE_MS
        break
      }
      case 'feed': {
        // 先按 collectFeed 归一化，时间上限只约束最终预算，不约束计数。
        const count = (key: string, fallback: number): number => {
          if (input[key] === undefined) defaults.add(key)
          const value = input[key] ?? fallback
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            invalidBudget(name, `${key} must be a finite number`)
          }
          if (value < 0) invalidBudget(name, `${key} must be a non-negative number`)
          return Math.floor(value)
        }
        const maxScrolls = Math.min(FEED_MAX_SCROLLS, count('maxScrolls', FEED_DEFAULT_MAX_SCROLLS))
        const pauseMs = count('pauseMs', FEED_DEFAULT_PAUSE_MS)
        count('stallRounds', FEED_DEFAULT_STALL_ROUNDS)
        explicit = getFeedScrollExecutionMs(maxScrolls, pauseMs)
        break
      }
    }
    if (explicit === undefined) {
      defaults.add(
        budgetSpec?.kind === 'timeout' ||
          budgetSpec?.kind === 'media' ||
          budgetSpec?.kind === 'readPage'
          ? 'timeoutMs'
          : budgetSpec?.kind === 'wait'
            ? 'timeout'
            : 'requestTimeoutMs',
      )
      return defaultTimeoutMs
    }
    // 顶层请求保留下限 defaultTimeoutMs 的既有契约；batch 子步骤按自身显式时长 + 传输余量计入，
    // 避免短超时步骤（如 timeoutMs:500）被放大成 100s 再乘 retries 误拒整批。
    const rawBudget = explicit + extraAllowanceMs + COMMAND_TRANSPORT_ALLOWANCE_MS
    if (!asBatchStep && rawBudget < budgetFloorMs) defaults.add('requestTimeoutMs')
    const budget = asBatchStep ? rawBudget : Math.max(budgetFloorMs, rawBudget)
    if (!asBatchStep && budget > MAX_REQUEST_TIMEOUT_MS) {
      if (explainTimeoutLimit) {
        // 与其只说总预算超限，不如反推出真正能填的 timeoutMs：总量先扣掉固定的传输余量，
        // 再按 waitFor 之类的倍率折算。否则用户会把 1800000 当成可填值反复撞同一句报错。
        invalidBudget(command, getCommandTimeoutLimitMessage(timeoutMultiplier))
      }
      return bounded(budget, 'request budget')
    }
    return budget
  }
  const budgetMs = visit(command, args, 0)
  return {
    budgetMs,
    defaultsApplied: [...defaults],
    deadlineOffsetMs: getExtensionDeadlineOffsetMs(command, budgetMs),
  }
}

/**
 * 把执行计划换算成 relay 权威的绝对截止时间（epoch ms）。
 *
 * relay 是命令级 deadline 的唯一负责方：它用 resolveCommandExecutionPlan 算出预算，
 * 再用这里得到绝对截止时间随命令消息下发给扩展；扩展只消费收到的 deadlineAt，
 * 不再按参数重算预算（只有完全缺失时才回落到本地默认值并标记来源）。
 */
export function resolveCommandDeadlineAtMs(
  plan: CommandExecutionPlan,
  startedAtMs: number = Date.now(),
): number {
  return startedAtMs + plan.budgetMs - plan.deadlineOffsetMs
}

/** 兼容既有调用方的预算查询入口；实现统一委托给 resolveCommandExecutionPlan。 */
export function getCommandRequestBudgetMs(
  command: string,
  args: Record<string, unknown> = {},
  defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): number {
  return resolveCommandExecutionPlan(command, args, defaultTimeoutMs).budgetMs
}
