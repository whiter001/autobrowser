import type { CommandExecutionContext } from './command-queue.js'
import { COMMAND_DEADLINE_EXCEEDED } from '../../src/core/command-deadline.js'
import {
  NAVIGATION_DEFAULT_TIMEOUT_MS,
  NAVIGATION_DISPATCH_TIMEOUT_MS,
  NAVIGATION_SETTLE_DEFAULT_TIMEOUT_MS,
} from '../../src/core/timeouts.js'

export { NAVIGATION_DISPATCH_TIMEOUT_MS }

// 导航类命令（goto/open/back/forward/reload）的等待分两段，各自独立计时：
//   commit —— 等导航真正发生（pageEpoch 递增）
//   settle —— 等新文档 readyState 达标 / 页面稳定
// 两段不能共用一个倒计时：commit 用满自己的预算时页面往往已经 readyState=complete，
// 若用"总预算 - 已耗时"去 clamp settle，就会立刻得到 0，把成功的刷新报成
// settleReason: 'timeout after 0ms'。默认各 30s，加上 prepare 10s、探测余量 4s 与响应预留 1s，
// 最坏 10+30+30+4+1=75s，仍落在 relay 默认 100s 请求预算之内。
const DEFAULT_NAVIGATION_COMMIT_TIMEOUT_MS = NAVIGATION_DEFAULT_TIMEOUT_MS
export const DEFAULT_NAVIGATION_SETTLE_TIMEOUT_MS = NAVIGATION_SETTLE_DEFAULT_TIMEOUT_MS
// 导航指令本身（Page.reload / Page.navigate / navigateToHistoryEntry）的回执上界。
// 导航会销毁旧 renderer，chrome.debugger 的回调在目标上下文消失后可能永远不触发；
// 不设上界时扩展侧会一直挂着，relay 只能报 COMMAND_DEADLINE_EXCEEDED，页面"其实已刷新"的事实被丢掉。
// dispatchWithTabsApiFallback 里 Page.enable 与真正的导航指令是串行两段，各吃一份
// budgetMs；计算总开销时必须按两份算，否则默认 100s 预算会被 5s 的低估吃掉余量。
export const NAVIGATION_PREPARE_TIMEOUT_MS = NAVIGATION_DISPATCH_TIMEOUT_MS * 2
// document.readyState 探测本身有 2s 的 CDP timeout，但它同样无法中断已经挂起的等待，
// 因此再加一档硬上界，让探测失败退化成"继续轮询"而不是整条命令卡死。
export const READY_STATE_PROBE_HARD_TIMEOUT_MS = 3000
// 页内 MutationObserver 探测按剩余预算自兜底，这里只给 CDP 回执留一点额外余量。
export const SETTLE_PROBE_ALLOWANCE_MS = 4000
// 给结果组装和回执预留时间；relay 的 deadline 包含入队前耗时，内部等待不能照旧拿满。
export const NAVIGATION_RESPONSE_RESERVE_MS = 1000

/** relay 剩余时间；没有 deadline 时返回 Infinity，调用方按"不受限"处理。 */
export function remainingNavigationBudgetMs(context?: CommandExecutionContext): number {
  const deadlineMs = context?.deadlineAt ? Date.parse(context.deadlineAt) : Number.NaN
  return Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : Number.POSITIVE_INFINITY
}

/** 只有 relay 死线（而不是普通取消）才允许把等待结果降级为 partial。 */
export function isRelayDeadlineStop(error: unknown, context?: CommandExecutionContext): boolean {
  if (!context?.deadlineAt) return false
  const code = (error as { code?: unknown } | null)?.code
  // 命令级 deadline 超时统一为 COMMAND_DEADLINE_EXCEEDED；旧路径仍可能以取消/硬截止表现。
  if (
    code !== 'COMMAND_CANCELLED' &&
    code !== 'CDP_DEADLINE_EXCEEDED' &&
    code !== COMMAND_DEADLINE_EXCEEDED
  )
    return false
  return remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS
}

/**
 * 计算导航的两段预算，二者互不扣减：commit 用掉多少时间都不影响 settle 拿到的额度。
 * - commitTimeoutMs：显式 timeoutMs 优先，否则默认 30s；同时作为分发回执等待的上界
 * - settleTimeoutMs：显式 settleTimeoutMs 优先，其次沿用显式 timeoutMs（兼容只给一个
 *   预算的调用方），最后才是 settle 自己的默认 30s
 * - relay 剩余时间不足时，先扣掉两份分发开销、settle 探测余量和响应预留，
 *   再只在 commit/settle 之间按比例缩放，保证 prepare+commit+settle+reserve 不越界
 */
export function resolveNavigationBudgets(
  options: { timeoutMs?: number | undefined; settleTimeoutMs?: number | undefined },
  waitUntil = 'domquiet',
  context?: CommandExecutionContext,
): {
  commitTimeoutMs: number
  settleTimeoutMs: number
} {
  const budgets = {
    commitTimeoutMs: options.timeoutMs ?? DEFAULT_NAVIGATION_COMMIT_TIMEOUT_MS,
    settleTimeoutMs:
      options.settleTimeoutMs ?? options.timeoutMs ?? DEFAULT_NAVIGATION_SETTLE_TIMEOUT_MS,
  }
  const remainingMs = remainingNavigationBudgetMs(context)
  if (!Number.isFinite(remainingMs)) return budgets

  const availableMs = Math.max(0, remainingMs - NAVIGATION_RESPONSE_RESERVE_MS)
  const settleOverheadMs = waitUntil === 'domquiet' ? SETTLE_PROBE_ALLOWANCE_MS : 0
  const phaseBudgetMs = Math.max(0, availableMs - NAVIGATION_PREPARE_TIMEOUT_MS - settleOverheadMs)
  const demandMs = budgets.commitTimeoutMs + budgets.settleTimeoutMs
  const scale = Math.min(1, phaseBudgetMs / demandMs)
  if (scale === 1) return budgets
  return {
    commitTimeoutMs: Math.max(1, Math.floor(budgets.commitTimeoutMs * scale)),
    settleTimeoutMs: Math.max(1, Math.floor(budgets.settleTimeoutMs * scale)),
  }
}

// MutationObserver 只记录 DOM 变更次数；quiet 间隔、总预算与取消全部由扩展侧管理，
// 避免后台标签页的页面计时器节流把一次稳定判定拖到求值超时。
export function buildMutationQuietExpression(action: 'install' | 'read' | 'cleanup'): string {
  return `(() => {
    const key = '__autobrowserDomQuietObserver';
    const current = document[key];
    if (${JSON.stringify(action)} === 'cleanup') {
      try { current?.observer?.disconnect(); } catch {}
      try { delete document[key]; } catch { document[key] = null; }
      return { cleaned: Boolean(current) };
    }
    if (${JSON.stringify(action)} === 'read') {
      return {
        available: Boolean(current?.observer),
        count: Number(current?.count) || 0,
      };
    }
    try { current?.observer?.disconnect(); } catch {}
    if (!document.documentElement) return { available: false, count: 0 };
    const next = { count: 0, observer: null };
    try {
      next.observer = new MutationObserver(() => { next.count += 1; });
      next.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      document[key] = next;
      return { available: true, count: 0 };
    } catch {
      return { available: false, count: 0 };
    }
  })()`
}

// 取消信号只 abort 一次；轮询间隔必须能被它提前叫醒，否则 relay 判定超时后
// 扩展侧仍会按 100ms 节奏继续探测，甚至在迟到之后返回 completed。
export function waitForDelay(
  ms: number,
  sleep: (ms: number) => Promise<void>,
  context?: CommandExecutionContext,
): Promise<void> {
  if (!context) return sleep(ms)
  context.throwIfCancelled()
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      context.signal.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    context.signal.addEventListener('abort', finish, { once: true })
    // abort 可能落在 throwIfCancelled 与注册监听之间；AbortSignal 不会补发旧事件，
    // 不补这一下就要多等满一个轮询间隔才抛出取消
    if (context.signal.aborted) finish()
  })
}

// 已经发出的 CDP/evaluate 可能永远不回调（导航销毁 renderer 时很常见），
// 只靠硬截止会让取消一直等到截止时间；这里把 abort 直接并进等待。
export function abortAware<T>(promise: Promise<T>, context?: CommandExecutionContext): Promise<T> {
  if (!context) return promise
  context.throwIfCancelled()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      try {
        context.throwIfCancelled()
      } catch (error) {
        reject(error)
      }
    }
    context.signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        context.signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        context.signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
    // abort 可能落在 throwIfCancelled 与注册监听之间；AbortSignal 不会补发旧事件，
    // 不补这一下就要等到底层硬截止才抛出取消
    if (context.signal.aborted) onAbort()
  })
}

export function isHashOnlyNavigation(
  previousUrl: string | undefined,
  requestedUrl: string,
): boolean {
  if (!previousUrl) return false
  try {
    const previous = new URL(previousUrl)
    const requested = new URL(requestedUrl, previous)
    return (
      previous.origin === requested.origin &&
      previous.pathname === requested.pathname &&
      previous.search === requested.search &&
      previous.hash !== requested.hash
    )
  } catch {
    return false
  }
}
