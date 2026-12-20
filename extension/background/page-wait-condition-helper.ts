import { escapeRegExp } from '../../src/core/text.js'

export interface PageWaitMutationObserver {
  observe: (target: unknown, options: Record<string, boolean>) => void
  disconnect: () => void
}

export interface PageWaitUrlEventTarget {
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
  dispatchEvent?: (event: unknown) => unknown
}

export interface PageWaitUrlWatchEnvironment {
  global: Record<string, unknown> | null
  history: Record<string, unknown> | null
  eventTarget: PageWaitUrlEventTarget | null
  createEvent?: (type: string) => unknown
}

export interface PageWaitConditionEnvironment {
  document: unknown
  createMutationObserver?: (callback: () => void) => PageWaitMutationObserver | null
  now: () => number
  setTimeout: (callback: () => void, ms: number) => unknown
  clearTimeout: (timer: unknown) => void
  isHidden?: () => boolean
  addVisibilityListener?: (callback: () => void) => () => void
  observeUrlChanges?: (callback: () => void) => () => void
}

export interface PageWaitConditionOptions<TResult> {
  timeoutMs: number
  fallbackMs: number
  observeMutations: boolean
  /** URL 事件驱动模式：只查一次初始 URL，之后等待 URL 事件；不轮询、不使用页内定时器。 */
  observeUrl?: boolean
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

const PAGE_WAIT_URL_EVENT = '__autobrowserPageWaitUrlChange'
const PAGE_WAIT_URL_BRIDGE_KEY = '__autobrowserPageWaitUrlBridge'

interface PageWaitUrlBridge {
  listeners: Set<() => void>
  eventTarget: PageWaitUrlEventTarget | null
  eventListener: (() => void) | null
  customEventListening: boolean
  registeredEvents: Array<{ type: string; listener: () => void }>
  history: Record<string, unknown> | null
  originalPushState: unknown
  originalReplaceState: unknown
  patchedPushState: ((this: unknown, ...args: unknown[]) => unknown) | null
  patchedReplaceState: ((this: unknown, ...args: unknown[]) => unknown) | null
  hadOwnPushState: boolean
  hadOwnReplaceState: boolean
  createEvent: ((type: string) => unknown) | null
}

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

function notifyUrlBridgeListeners(bridge: PageWaitUrlBridge): void {
  for (const listener of Array.from(bridge.listeners)) {
    try {
      listener()
    } catch {
      // 单个等待回调失败不影响同文档其它等待与页面脚本。
    }
  }
}

function dispatchUrlBridgeEvent(bridge: PageWaitUrlBridge): void {
  if (bridge.customEventListening && bridge.createEvent && bridge.eventTarget) {
    const target = bridge.eventTarget
    if (typeof target.dispatchEvent === 'function') {
      try {
        const event = bridge.createEvent(PAGE_WAIT_URL_EVENT)
        if (event) {
          target.dispatchEvent(event)
          return
        }
      } catch {
        // 事件派发失败时退回直接通知，至少不能丢 URL 变更。
      }
    }
  }
  notifyUrlBridgeListeners(bridge)
}

function restoreUrlBridgeHistory(bridge: PageWaitUrlBridge): void {
  const history = bridge.history
  if (!history) return
  const restore = (
    name: 'pushState' | 'replaceState',
    original: unknown,
    patched: ((this: unknown, ...args: unknown[]) => unknown) | null,
    hadOwn: boolean,
  ): void => {
    if (!patched) return
    let current: unknown
    try {
      current = history[name]
    } catch {
      return
    }
    // 页面已用自己的 wrapper 覆盖时不得覆盖页面实现。
    if (current !== patched) return
    try {
      if (!hadOwn) delete history[name]
      else history[name] = original
    } catch {
      try {
        if (history[name] === patched) history[name] = original
      } catch {
        // 页面冻结 history 对象时无法恢复，不覆盖原异常。
      }
    }
  }
  restore('pushState', bridge.originalPushState, bridge.patchedPushState, bridge.hadOwnPushState)
  restore(
    'replaceState',
    bridge.originalReplaceState,
    bridge.patchedReplaceState,
    bridge.hadOwnReplaceState,
  )
}

function cleanupUrlBridge(bridge: PageWaitUrlBridge): void {
  const target = bridge.eventTarget
  if (target && typeof target.removeEventListener === 'function') {
    for (const registration of bridge.registeredEvents) {
      try {
        target.removeEventListener(registration.type, registration.listener)
      } catch {
        // 继续清理其余监听。
      }
    }
  }
  bridge.registeredEvents = []
  bridge.eventListener = null
  bridge.customEventListening = false
  restoreUrlBridgeHistory(bridge)
  bridge.listeners.clear()
}

function createUrlBridge(env: PageWaitUrlWatchEnvironment): PageWaitUrlBridge {
  const bridge: PageWaitUrlBridge = {
    listeners: new Set(),
    eventTarget: env.eventTarget,
    eventListener: null,
    customEventListening: false,
    registeredEvents: [],
    history: env.history,
    originalPushState: null,
    originalReplaceState: null,
    patchedPushState: null,
    patchedReplaceState: null,
    hadOwnPushState: false,
    hadOwnReplaceState: false,
    createEvent: env.createEvent ?? null,
  }
  const target = bridge.eventTarget
  if (target && typeof target.addEventListener === 'function') {
    const listener = () => notifyUrlBridgeListeners(bridge)
    bridge.eventListener = listener
    const register = (type: string): void => {
      try {
        target.addEventListener?.(type, listener)
        bridge.registeredEvents.push({ type, listener })
        if (type === PAGE_WAIT_URL_EVENT) bridge.customEventListening = true
      } catch {
        // 注册失败时该事件类型退化为不通知。
      }
    }
    register(PAGE_WAIT_URL_EVENT)
    register('popstate')
    register('hashchange')
  }
  const history = bridge.history
  if (history) {
    try {
      bridge.hadOwnPushState = Object.prototype.hasOwnProperty.call(history, 'pushState')
      bridge.hadOwnReplaceState = Object.prototype.hasOwnProperty.call(history, 'replaceState')
    } catch {
      bridge.hadOwnPushState = true
      bridge.hadOwnReplaceState = true
    }
    bridge.originalPushState = history.pushState
    bridge.originalReplaceState = history.replaceState
    const patch = (
      name: 'pushState' | 'replaceState',
      original: unknown,
    ): ((this: unknown, ...args: unknown[]) => unknown) | null => {
      if (typeof original !== 'function') return null
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const result = (original as (...fnArgs: unknown[]) => unknown).apply(this, args)
        dispatchUrlBridgeEvent(bridge)
        return result
      }
      try {
        history[name] = wrapped
        return wrapped
      } catch {
        return null
      }
    }
    bridge.patchedPushState = patch('pushState', bridge.originalPushState)
    bridge.patchedReplaceState = patch('replaceState', bridge.originalReplaceState)
  }
  return bridge
}

/**
 * 同一文档共享一份 history patch / popstate / hashchange 监听。
 * 每次等待只增删自己的回调，最后一个等待结束时恢复原历史方法。
 */
export function watchPageUrlChanges(
  env: PageWaitUrlWatchEnvironment,
  callback: () => void,
): () => void {
  const globalRecord = env.global as Record<string, unknown> | null
  let bridge = globalRecord?.[PAGE_WAIT_URL_BRIDGE_KEY] as PageWaitUrlBridge | undefined
  if (!bridge) {
    bridge = createUrlBridge(env)
    if (globalRecord) {
      try {
        globalRecord[PAGE_WAIT_URL_BRIDGE_KEY] = bridge
      } catch {
        // 无法挂到全局时仍保留本地桥接，至少当前等待能工作。
      }
    }
  }
  bridge.listeners.add(callback)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    bridge!.listeners.delete(callback)
    if (bridge!.listeners.size > 0) return
    if (globalRecord && globalRecord[PAGE_WAIT_URL_BRIDGE_KEY] === bridge) {
      try {
        delete globalRecord[PAGE_WAIT_URL_BRIDGE_KEY]
      } catch {
        try {
          globalRecord[PAGE_WAIT_URL_BRIDGE_KEY] = undefined
        } catch {
          // 忽略全局键清理失败。
        }
      }
    }
    cleanupUrlBridge(bridge!)
  }
}

function throwIfCancellation<TResult>(event: PageWaitEvent<TResult>): void {
  if (event.kind === 'cancelled') throw event.error
}

function toCancellationEvent<TResult>(
  cancellation: Promise<void> | undefined,
): Promise<PageWaitEvent<TResult>> | null {
  return (
    cancellation?.then<PageWaitEvent<TResult>, PageWaitEvent<TResult>>(
      () => ({ kind: 'cancelled', error: new Error('page wait cancelled') }),
      (error: unknown) => ({ kind: 'cancelled', error }),
    ) ?? null
  )
}

/**
 * URL 事件驱动等待：只检查一次初始 URL，不匹配就等待 URL 事件桥唤醒。
 * 页内不轮询、不创建定时器；总预算由扩展侧 abort + 取消探针结束页内 promise。
 */
async function waitForUrlEventCondition<TResult>(
  env: PageWaitConditionEnvironment,
  options: PageWaitConditionOptions<TResult>,
): Promise<PageWaitConditionOutcome<TResult>> {
  let active = true
  let notify: (() => void) | null = null
  let removeUrlWatcher: (() => void) | null = null
  let wakePending = false

  const cancellation = toCancellationEvent<TResult>(options.cancellation)
  const requestWake = (): void => {
    if (!active) return
    wakePending = true
    notify?.()
  }

  try {
    if (env.observeUrlChanges) {
      try {
        removeUrlWatcher = env.observeUrlChanges(requestWake) || null
      } catch {
        removeUrlWatcher = null
      }
    }

    while (true) {
      // 事件在 check 期间到达会置 wakePending，当前 check 返回 null 后立即再查一次。
      wakePending = false
      const check = (async (): Promise<PageWaitEvent<TResult>> => ({
        kind: 'check',
        value: await options.check(),
      }))()
      const event = await Promise.race(
        [check, cancellation].filter(
          (candidate): candidate is Promise<PageWaitEvent<TResult>> => candidate !== null,
        ),
      )
      throwIfCancellation(event)
      if (event.kind === 'check' && event.value !== null) {
        return { status: 'matched', value: event.value }
      }
      if (wakePending) {
        wakePending = false
        continue
      }

      // 不匹配时只等待下一个 URL 事件或取消；没有任何定时器/消息循环。
      const retry = new Promise<PageWaitEvent<TResult>>((resolve) => {
        let settled = false
        const finish = (retryEvent: PageWaitEvent<TResult>): void => {
          if (settled) return
          settled = true
          notify = null
          resolve(retryEvent)
        }
        notify = () => finish({ kind: 'retry' })
        if (wakePending) finish({ kind: 'retry' })
      })
      const waited = await Promise.race(
        [retry, cancellation].filter(
          (candidate): candidate is Promise<PageWaitEvent<TResult>> => candidate !== null,
        ),
      )
      notify = null
      throwIfCancellation(waited)
    }
  } finally {
    active = false
    notify = null
    removeUrlWatcher?.()
  }
}

/**
 * 轮询条件等待：可见页单次长 evaluate 内由 observer 即时唤醒、setTimeout 兜底节拍；
 * 隐藏页返回 hidden 交回扩展侧短 evaluate 接管，避免页内 timer 被节流。
 * 所有回调共享一个串行状态机，check 返回 Promise 时绝不并发重入。
 */
async function waitForPolledCondition<TResult>(
  env: PageWaitConditionEnvironment,
  options: PageWaitConditionOptions<TResult>,
): Promise<PageWaitConditionOutcome<TResult>> {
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
  let wakePending = false

  const cancellation = toCancellationEvent<TResult>(options.cancellation)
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

  const requestWake = (): void => {
    if (!active) return
    wakePending = true
    notify?.()
  }

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) env.clearTimeout(retryTimer)
    retryTimer = null
    notify = null
  }

  try {
    removeVisibilityListener =
      env.addVisibilityListener?.(() => {
        if (active && env.isHidden?.()) notifyHidden()
      }) ?? null
    // 先订阅再首次检查：check 期间发生的变更会置 wakePending，随后立即补查。
    if (options.observeMutations && env.createMutationObserver) {
      observer = env.createMutationObserver(() => requestWake())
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
      wakePending = false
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
        // 隐藏接管不能并发重入 fn：复用在途 check，落定后再决定 matched 或接管。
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

      if (wakePending) {
        wakePending = false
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
          (candidate): candidate is Promise<PageWaitEvent<TResult>> =>
            candidate !== null && candidate !== undefined,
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

export async function waitForPageCondition<TResult>(
  env: PageWaitConditionEnvironment,
  options: PageWaitConditionOptions<TResult>,
): Promise<PageWaitConditionOutcome<TResult>> {
  if (options.observeUrl === true) return await waitForUrlEventCondition(env, options)
  return await waitForPolledCondition(env, options)
}
