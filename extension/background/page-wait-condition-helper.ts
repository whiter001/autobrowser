import { escapeRegExp } from '../../src/core/text.js'

export interface PageWaitMutationObserver {
  observe: (target: unknown, options: Record<string, boolean>) => void
  disconnect: () => void
}

export interface PageWaitConditionEnvironment {
  document: unknown
  createMutationObserver?: (callback: () => void) => PageWaitMutationObserver | null
  now: () => number
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (timer: unknown) => void
  isHidden?: () => boolean
  addVisibilityListener?: (callback: () => void) => () => void
}

export interface PageWaitConditionOptions<TResult> {
  timeoutMs: number
  fallbackMs: number
  observeMutations: boolean
  check: () => TResult | null | Promise<TResult | null>
  cancellation?: Promise<void>
}

export type PageWaitConditionOutcome<TResult> =
  | { status: 'matched'; value: TResult }
  | { status: 'timeout' }
  | { status: 'hidden' }

type PageWaitEvent<TResult> =
  | { kind: 'check'; value: TResult | null }
  | { kind: 'retry' }
  | { kind: 'timeout' }
  | { kind: 'hidden' }
  | { kind: 'cancelled'; error: unknown }

function waitGlobToRegExp(pattern: string): RegExp {
  const escaped = escapeRegExp(pattern)
    .replaceAll('\\*\\*', '.*')
    .replaceAll('\\*', '[^/]*')
    .replaceAll('\\?', '.')
  return new RegExp(`^${escaped}$`)
}

/** 与原扩展侧 URL 匹配规则一致；移到纯 helper 后可在单文档等待内重复调用。 */
export function matchesWaitUrlPattern(currentUrl: string, pattern: string): boolean {
  const normalizedPattern = String(pattern || '').trim()
  if (!normalizedPattern) return false
  if (currentUrl.includes(normalizedPattern)) return true
  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    try {
      return waitGlobToRegExp(normalizedPattern).test(currentUrl)
    } catch {
      return false
    }
  }
  return false
}

/**
 * 单文档条件等待：observer 负责即时唤醒，短 timer 兜底非 DOM 信号与隐藏标签页。
 * 所有回调共享一个串行状态机，check 返回 Promise 时绝不并发重入。
 */
export async function waitForPageCondition<TResult>(
  env: PageWaitConditionEnvironment,
  options: PageWaitConditionOptions<TResult>,
): Promise<PageWaitConditionOutcome<TResult>> {
  // 隐藏页改由扩展侧短 evaluate 接管，避免 renderer timer 节流拉长 100ms 兜底。
  if (env.isHidden?.()) return { status: 'hidden' }
  const startedAt = env.now()
  const deadlineAt = startedAt + Math.max(0, options.timeoutMs)
  let active = true
  let observer: PageWaitMutationObserver | null = null
  let deadlineTimer: unknown = null
  let retryTimer: unknown = null
  let finalCheckTimer: unknown = null
  let removeVisibilityListener: (() => void) | null = null
  let notify: (() => void) | null = null
  let mutationPending = false

  const cancellation = options.cancellation?.then<PageWaitEvent<TResult>, PageWaitEvent<TResult>>(
    () => ({ kind: 'cancelled', error: new Error('page wait cancelled') }),
    (error: unknown) => ({ kind: 'cancelled', error }),
  )
  const deadline = new Promise<PageWaitEvent<TResult>>((resolve) => {
    deadlineTimer = env.setTimeout(
      () => resolve({ kind: 'timeout' }),
      Math.max(0, deadlineAt - env.now()),
    )
  })

  let notifyHidden = () => {}
  const hidden = new Promise<PageWaitEvent<TResult>>((resolve) => {
    notifyHidden = () => resolve({ kind: 'hidden' })
  })

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) env.clearTimeout(retryTimer)
    retryTimer = null
    notify = null
  }

  const throwIfCancellation = (event: PageWaitEvent<TResult>): void => {
    if (event.kind === 'cancelled') throw event.error
  }

  try {
    removeVisibilityListener =
      env.addVisibilityListener?.(() => {
        if (active && env.isHidden?.()) notifyHidden()
      }) ?? null
    // 先订阅再首次检查：check 期间发生的变更会置 mutationPending，随后立即补查。
    if (options.observeMutations && env.createMutationObserver) {
      observer = env.createMutationObserver(() => {
        if (!active) return
        mutationPending = true
        notify?.()
      })
      observer?.observe(env.document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      })
    }

    let finalCheck = false
    while (true) {
      // 唤醒本次 check 的事件只消费一次；check 期间的新事件才会再触发一轮。
      mutationPending = false
      const check = (async (): Promise<PageWaitEvent<TResult>> => ({
        kind: 'check',
        value: await options.check(),
      }))()
      const finalCheckDeadline = finalCheck
        ? new Promise<PageWaitEvent<TResult>>((resolve) => {
            finalCheckTimer = env.setTimeout(() => resolve({ kind: 'timeout' }), 25)
          })
        : null
      const event = await Promise.race(
        [check, finalCheck ? null : deadline, finalCheckDeadline, cancellation, hidden].filter(
          (candidate): candidate is Promise<PageWaitEvent<TResult>> =>
            candidate !== null && candidate !== undefined,
        ),
      )
      throwIfCancellation(event)
      if (event.kind === 'hidden') {
        // hidden 接管不能并发重入 fn：复用在途 check，落定后再决定 matched 或接管。
        const checkAfterHidden = await Promise.race(
          [check, finalCheck ? null : deadline, finalCheckDeadline, cancellation].filter(
            (candidate): candidate is Promise<PageWaitEvent<TResult>> =>
              candidate !== null && candidate !== undefined,
          ),
        )
        throwIfCancellation(checkAfterHidden)
        if (checkAfterHidden.kind === 'timeout') return { status: 'timeout' }
        if (checkAfterHidden.kind === 'check' && checkAfterHidden.value !== null) {
          return { status: 'matched', value: checkAfterHidden.value }
        }
        return { status: 'hidden' }
      }
      if (event.kind === 'timeout') return { status: 'timeout' }
      if (event.kind === 'check' && event.value !== null) {
        return { status: 'matched', value: event.value }
      }
      if (finalCheck || env.now() >= deadlineAt) return { status: 'timeout' }

      if (mutationPending) {
        mutationPending = false
        continue
      }

      const retry = new Promise<PageWaitEvent<TResult>>((resolve) => {
        notify = () => {
          clearRetryTimer()
          resolve({ kind: 'retry' })
        }
        retryTimer = env.setTimeout(
          () => {
            clearRetryTimer()
            resolve({ kind: 'retry' })
          },
          Math.max(1, Math.min(options.fallbackMs, deadlineAt - env.now())),
        )
      })
      const retryEvent = await Promise.race(
        [retry, deadline, cancellation, hidden].filter(
          (candidate): candidate is Promise<PageWaitEvent<TResult>> => candidate !== undefined,
        ),
      )
      clearRetryTimer()
      throwIfCancellation(retryEvent)
      if (retryEvent.kind === 'hidden') return { status: 'hidden' }
      // 边界再查只给同步/快速异步条件 25ms 硬余量，不为挂起的 fn 延长总预算。
      if (retryEvent.kind === 'timeout') finalCheck = true
    }
  } finally {
    active = false
    removeVisibilityListener?.()
    observer?.disconnect()
    clearRetryTimer()
    if (deadlineTimer !== null) env.clearTimeout(deadlineTimer)
    if (finalCheckTimer !== null) env.clearTimeout(finalCheckTimer)
  }
}
