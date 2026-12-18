import {
  clearSelectedFrame,
  getPageEpoch,
  invalidatePageRefs,
  MAIN_FRAME_SELECTOR_ALIASES,
} from './targeting.js'
import type { CommandExecutionContext } from './command-queue.js'
import { isDeadlineExceeded, withHardDeadline } from './operation-context.js'
import type { TabInput } from './types.js'
import type { PageInputContext } from './page-input-context.js'

// 导航类命令（goto/open/back/forward/reload）的等待分两段，各自独立计时：
//   commit —— 等导航真正发生（pageEpoch 递增）
//   settle —— 等新文档 readyState 达标 / 页面稳定
// 两段不能共用一个倒计时：commit 用满自己的预算时页面往往已经 readyState=complete，
// 若用"总预算 - 已耗时"去 clamp settle，就会立刻得到 0，把成功的刷新报成
// settleReason: 'timeout after 0ms'。默认各 30s，加上 prepare 10s、探测余量 4s 与响应预留 1s，
// 最坏 10+30+30+4+1=75s，仍落在 relay 默认 100s 请求预算之内。
const DEFAULT_NAVIGATION_COMMIT_TIMEOUT_MS = 30000
const DEFAULT_NAVIGATION_SETTLE_TIMEOUT_MS = 30000
// 导航指令本身（Page.reload / Page.navigate / navigateToHistoryEntry）的回执上界。
// 导航会销毁旧 renderer，chrome.debugger 的回调在目标上下文消失后可能永远不触发；
// 不设上界时扩展侧会一直挂着，relay 只能报 COMMAND_TIMEOUT，页面"其实已刷新"的事实被丢掉。
const NAVIGATION_DISPATCH_TIMEOUT_MS = 5000
// dispatchWithTabsApiFallback 里 Page.enable 与真正的导航指令是串行两段，各吃一份
// budgetMs；计算总开销时必须按两份算，否则默认 100s 预算会被 5s 的低估吃掉余量。
export const NAVIGATION_PREPARE_TIMEOUT_MS = NAVIGATION_DISPATCH_TIMEOUT_MS * 2
// document.readyState 探测本身有 2s 的 CDP timeout，但它同样无法中断已经挂起的等待，
// 因此再加一档硬上界，让探测失败退化成"继续轮询"而不是整条命令卡死。
const READY_STATE_PROBE_HARD_TIMEOUT_MS = 3000
// 页内 MutationObserver 探测按剩余预算自兜底，这里只给 CDP 回执留一点额外余量。
export const SETTLE_PROBE_ALLOWANCE_MS = 4000
// 给结果组装和回执预留时间；relay 的 deadline 包含入队前耗时，内部等待不能照旧拿满。
export const NAVIGATION_RESPONSE_RESERVE_MS = 1000

/** relay 剩余时间；没有 deadline 时返回 Infinity，调用方按"不受限"处理。 */
function remainingNavigationBudgetMs(context?: CommandExecutionContext): number {
  const deadlineMs = context?.deadlineAt ? Date.parse(context.deadlineAt) : Number.NaN
  return Number.isFinite(deadlineMs) ? deadlineMs - Date.now() : Number.POSITIVE_INFINITY
}

/** 只有 relay 死线（而不是普通取消）才允许把等待结果降级为 partial。 */
function isRelayDeadlineStop(error: unknown, context?: CommandExecutionContext): boolean {
  if (!context?.deadlineAt) return false
  const code = (error as { code?: unknown } | null)?.code
  if (code !== 'COMMAND_CANCELLED' && code !== 'CDP_DEADLINE_EXCEEDED') return false
  return remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS
}

interface WaitForPageSettledOptions {
  timeoutMs?: number | undefined
  waitUntil?: string | undefined
  domQuietMs?: number | undefined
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
function buildMutationQuietExpression(action: 'install' | 'read' | 'cleanup'): string {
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

/**
 * 创建导航命令：goto、back、forward、reload，并负责等待页面稳定。
 */
export function createNavigationCommands(pageContext: PageInputContext) {
  const {
    state,
    getTargetTab,
    resolveFrameTarget,
    evaluateInTabContextBase,
    sendDebuggerCommand,
    updateTab,
    reloadTab,
    sleep,
  } = pageContext

  // 取消信号只 abort 一次；轮询间隔必须能被它提前叫醒，否则 relay 判定超时后
  // 扩展侧仍会按 100ms 节奏继续探测，甚至在迟到之后返回 completed。
  function waitForDelay(ms: number, context?: CommandExecutionContext): Promise<void> {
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
  function abortAware<T>(promise: Promise<T>, context?: CommandExecutionContext): Promise<T> {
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

  async function waitForPageSettled(
    tabId: number,
    options: WaitForPageSettledOptions & {
      commandContext?: CommandExecutionContext | undefined
    } = {},
  ): Promise<{ settled: boolean; settleReason?: string; settledInMs?: number }> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_NAVIGATION_SETTLE_TIMEOUT_MS
    const waitUntil = options.waitUntil || 'domquiet'
    const domQuietMs = options.domQuietMs ?? 100
    const startedAt = Date.now()
    const remaining = () => timeoutMs - (Date.now() - startedAt)

    while (remaining() > 0) {
      options.commandContext?.throwIfCancelled()
      // 阶段一：等 readyState 至少到 interactive。导航后旧 document 可能短暂存活，
      // evaluate 也可能因上下文销毁失败，轮询重试即可
      let readyState: string | null = null
      while (remaining() > 0) {
        options.commandContext?.throwIfCancelled()
        try {
          // 探测本身也可能挂起：导航销毁上下文时 CDP 回调可能丢失。硬上界让它退化成
          // 一次失败的轮询并继续重试，而不是把整条命令拖过 relay 预算。
          const { value } = await abortAware(
            withHardDeadline(
              evaluateInTabContextBase<string>(tabId, 'document.readyState', {
                timeoutMs: 2000,
                ...(options.commandContext !== undefined
                  ? { commandContext: options.commandContext }
                  : {}),
              }),
              Math.min(READY_STATE_PROBE_HARD_TIMEOUT_MS, Math.max(1, remaining())),
              'document.readyState probe',
            ),
            options.commandContext,
          )
          if (
            value === 'complete' ||
            (waitUntil !== 'load' && (value === 'interactive' || value === 'complete'))
          ) {
            readyState = value
            break
          }
        } catch {
          options.commandContext?.throwIfCancelled()
          // 导航中的上下文销毁/瞬时失败，继续轮询
        }
        await waitForDelay(100, options.commandContext)
      }
      if (!readyState) {
        return {
          settled: false,
          settleReason: `page never reached interactive within ${timeoutMs}ms`,
        }
      }

      if (waitUntil === 'domcontentloaded' || waitUntil === 'interactive' || waitUntil === 'load') {
        return { settled: true, settledInMs: Date.now() - startedAt }
      }

      if (waitUntil === 'networkidle') {
        const idleStartedAt = Date.now()
        while (remaining() > 0) {
          options.commandContext?.throwIfCancelled()
          const inFlight = state.network.inFlightByTab.get(tabId)?.size || 0
          const lastActivity = state.network.lastActivityByTab.get(tabId) || idleStartedAt
          if (inFlight === 0 && Date.now() - lastActivity >= 500) {
            return { settled: true, settledInMs: Date.now() - startedAt }
          }
          await waitForDelay(100, options.commandContext)
        }
        return { settled: false, settleReason: `network did not become idle within ${timeoutMs}ms` }
      }

      // 阶段二：扩展侧每隔 domQuietMs 比较一次 mutation 计数，相同才算稳定。
      // 页面再次导航（上下文销毁）时沿用外层循环重新做 readyState 探测。
      let observerStarted = false
      try {
        const readObserver = async (action: 'install' | 'read') =>
          await abortAware(
            evaluateInTabContextBase<{ available: boolean; count: number }>(
              tabId,
              buildMutationQuietExpression(action),
              {
                timeoutMs: Math.min(2000, Math.max(1, remaining() + 500)),
                ...(options.commandContext !== undefined
                  ? { commandContext: options.commandContext }
                  : {}),
              },
            ),
            options.commandContext,
          )

        observerStarted = true
        const initial = await readObserver('install')
        if (!initial.value?.available) {
          return { settled: false, settleReason: 'observer-unavailable' }
        }
        let previousCount = initial.value.count
        while (remaining() > 0) {
          options.commandContext?.throwIfCancelled()
          await waitForDelay(Math.min(domQuietMs, remaining()), options.commandContext)
          const current = await readObserver('read')
          if (!current.value?.available) {
            return { settled: false, settleReason: 'observer-unavailable' }
          }
          if (current.value.count === previousCount) {
            return { settled: true, settledInMs: Date.now() - startedAt }
          }
          previousCount = current.value.count
        }
        return { settled: false, settleReason: 'still-changing' }
      } catch (error) {
        options.commandContext?.throwIfCancelled()
        const message = error instanceof Error ? error.message : String(error)
        if (!/context was destroyed|cannot find context/i.test(message)) {
          return { settled: false, settleReason: message }
        }
      } finally {
        if (observerStarted) {
          // 取消后仍要尝试断开页面 observer；清理有独立的小预算，且不能覆盖原结果。
          try {
            await evaluateInTabContextBase(tabId, buildMutationQuietExpression('cleanup'), {
              timeoutMs: 1000,
            })
          } catch {
            // 导航销毁文档时 observer 已随文档消失，无需额外处理。
          }
        }
      }
    }

    return { settled: false, settleReason: `timeout after ${timeoutMs}ms` }
  }

  // 等导航实际发生（pageEpoch 递增）。导航命令发出后旧 document 可能仍存活且
  // readyState=complete，必须先等 main-frame commit / same-document 导航事件
  // （connection.ts 监听 frameNavigated / navigatedWithinDocument 递增 epoch），
  // 再进 waitForPageSettled，否则会把旧文档的稳定误判成新页面已加载。
  // 只读 state 内的 epoch，不依赖 tab 查询，tab 关闭等异常天然容忍到超时
  async function waitForNavigationCommit(
    tabId: number,
    baselineEpoch: number,
    budgetMs: number,
    context?: CommandExecutionContext,
  ): Promise<boolean> {
    const deadline = Date.now() + budgetMs
    context?.throwIfCancelled()
    while (Date.now() < deadline) {
      if (getPageEpoch(state, tabId) !== baselineEpoch) {
        return true
      }
      await waitForDelay(100, context)
      context?.throwIfCancelled()
    }
    return false
  }

  // 点击后 500ms 窗口内轮询 pageEpoch / tab.url 是否变化，判断是否触发了导航
  async function detectNavigationAfterClick(
    tabId: number,
    beforeEpoch: number,
    beforeUrl: string | undefined,
  ): Promise<boolean> {
    const deadline = Date.now() + 500
    while (Date.now() < deadline) {
      if (getPageEpoch(state, tabId) !== beforeEpoch) {
        return true
      }
      if (beforeUrl) {
        try {
          const tab = await getTargetTab(tabId)
          if (tab.url && tab.url !== beforeUrl) {
            return true
          }
        } catch {
          // tab 关闭等瞬时错误，继续轮询
        }
      }
      await sleep(100)
    }
    return false
  }

  // 导航 commit 由 connection.ts 监听 Page.frameNavigated / navigatedWithinDocument 推进 epoch，
  // 而 Page 域事件必须显式 enable。此前只有 goto/open 会打开 Page 域，reload/back/forward
  // 落在没跑过 goto 的 tab 上就永远等不到 commit，刷新成功也会被报成 partial。
  async function enablePageEvents(
    tabId: number,
    budgetMs = NAVIGATION_DISPATCH_TIMEOUT_MS,
    context?: CommandExecutionContext,
  ): Promise<void> {
    const timeoutMs = Math.min(NAVIGATION_DISPATCH_TIMEOUT_MS, Math.max(1, budgetMs))
    await abortAware(
      withHardDeadline(
        sendDebuggerCommand(tabId, 'Page.enable', {}, context, timeoutMs),
        timeoutMs,
        'Page.enable',
      ),
      context,
    )
  }

  // 返回 true 表示"指令已发出但没有拿到 CDP 回执"：此时导航通常已经发生，
  // 继续等 commit 比直接判失败更有信息量；其它异常（tab 已关闭等）仍按原样抛出。
  async function dispatchNavigation(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    budgetMs = NAVIGATION_DISPATCH_TIMEOUT_MS,
    context?: CommandExecutionContext,
  ): Promise<boolean> {
    const timeoutMs = Math.min(NAVIGATION_DISPATCH_TIMEOUT_MS, Math.max(1, budgetMs))
    try {
      await abortAware(
        withHardDeadline(
          sendDebuggerCommand(tabId, method, params, context, timeoutMs),
          timeoutMs,
          method,
        ),
        context,
      )
      return false
    } catch (error) {
      if (!isDeadlineExceeded(error)) throw error
      return true
    }
  }

  function isDifferentExtensionUrlError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return /cannot access a chrome-extension:\/\/ URL of different extension/i.test(message)
  }

  async function dispatchWithTabsApiFallback(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    budgetMs: number,
    fallback?: () => Promise<void>,
    context?: CommandExecutionContext,
  ): Promise<{ dispatchTimedOut: boolean; usedTabsApi: boolean }> {
    try {
      await enablePageEvents(tabId, budgetMs, context)
      const dispatchTimedOut = await dispatchNavigation(tabId, method, params, budgetMs, context)
      return { dispatchTimedOut, usedTabsApi: false }
    } catch (error) {
      // Chromium 会因页面嵌入其他扩展的 iframe 而拒绝 debugger.attach；tabs 导航不受此限制，
      // 先离开受限文档，后续稳定探测再重新 attach。只兜底这个明确错误，避免掩盖其它 CDP 故障。
      context?.throwIfCancelled()
      if (!fallback || !isDifferentExtensionUrlError(error)) throw error
      await fallback()
      return { dispatchTimedOut: false, usedTabsApi: true }
    }
  }

  async function waitForTabsApiCommit(
    tabId: number,
    budgetMs: number,
    requestedUrl?: string,
    previousUrl?: string,
    context?: CommandExecutionContext,
  ): Promise<boolean> {
    const deadline = Date.now() + budgetMs
    context?.throwIfCancelled()
    while (Date.now() < deadline) {
      // 取消可能发生在上一轮 waitForDelay 返回后，先拦一次免得再多发一次 tabs 查询
      context?.throwIfCancelled()
      const observed = await getTargetTab(tabId).catch(() => null)
      context?.throwIfCancelled()
      const urlReached =
        !requestedUrl || observed?.url === requestedUrl || observed?.url !== previousUrl
      if (observed && observed.status !== 'loading' && urlReached) return true
      await waitForDelay(100, context)
    }
    return false
  }

  function dispatchNoteOf(dispatch: { dispatchTimedOut: boolean; usedTabsApi: boolean }) {
    return {
      ...(dispatch.dispatchTimedOut ? { dispatchTimedOut: true } : {}),
      ...(dispatch.usedTabsApi ? { dispatchChannel: 'tabs' } : {}),
    }
  }

  /** 等导航 commit；只有 relay deadline 才降级为未提交，其它取消/错误原样抛出。 */
  async function awaitNavigationCommit(
    tab: { id: number },
    dispatch: { usedTabsApi: boolean },
    commitTimeoutMs: number,
    baselineEpoch: number,
    requestedUrl: string | undefined,
    previousUrl: string | undefined,
    context: CommandExecutionContext | undefined,
  ): Promise<{ commit: boolean; commitDeadlineStop: boolean }> {
    let commit: boolean
    let commitDeadlineStop = false
    try {
      commit = dispatch.usedTabsApi
        ? await waitForTabsApiCommit(tab.id, commitTimeoutMs, requestedUrl, previousUrl, context)
        : await waitForNavigationCommit(tab.id, baselineEpoch, commitTimeoutMs, context)
    } catch (error) {
      if (!isRelayDeadlineStop(error, context)) throw error
      commit = false
      commitDeadlineStop = true
    }
    if (!commitDeadlineStop) context?.throwIfCancelled()
    return { commit, commitDeadlineStop }
  }

  /** 等页面稳定；relay deadline 降级为 unsettled，并标记给调用方跳过后置取消检查。 */
  async function awaitPageSettled(
    tabId: number,
    options: WaitForPageSettledOptions & {
      commandContext?: CommandExecutionContext | undefined
    },
    context: CommandExecutionContext | undefined,
  ): Promise<{
    settle: Awaited<ReturnType<typeof waitForPageSettled>>
    settleDeadlineStop: boolean
  }> {
    try {
      return { settle: await waitForPageSettled(tabId, options), settleDeadlineStop: false }
    } catch (error) {
      if (!isRelayDeadlineStop(error, context)) throw error
      return {
        settle: { settled: false, settleReason: 'relay deadline reached' },
        settleDeadlineStop: true,
      }
    }
  }

  function isHashOnlyNavigation(previousUrl: string | undefined, requestedUrl: string): boolean {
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

  /**
   * 导航结果尾巴字段，固定键顺序 outcome → phase → committed → settled → settleReason；
   * 未给出的可选字段不写入，保持各分支原有键集合。
   */
  function navigationTail(
    outcome: 'dispatched' | 'partial' | 'completed',
    phase: 'dispatch' | 'commit' | 'settle',
    committed?: boolean,
    settled?: boolean,
    settleReason?: string,
  ) {
    return {
      outcome,
      phase,
      ...(committed === undefined ? {} : { committed }),
      ...(settled === undefined ? {} : { settled }),
      ...(settleReason === undefined ? {} : { settleReason }),
    }
  }

  /** 导航结果尾巴的 committed/settled/settleReason，固定顺序；settleReason 缺省时不写入。 */
  function commitTail(committed: boolean, settled: boolean, settleReason?: string) {
    return {
      committed,
      settled,
      ...(settleReason === undefined ? {} : { settleReason }),
    }
  }

  /** 导航结果里连续的观测字段组，固定键顺序 observedUrl → observedTitle → baselineEpoch → observedEpoch。 */
  function navigationObservation(
    tabId: number,
    baselineEpoch: number,
    observed: { url?: string | undefined; title?: string | undefined } | null,
  ) {
    return {
      observedUrl: observed?.url || null,
      observedTitle: observed?.title || null,
      baselineEpoch,
      observedEpoch: getPageEpoch(state, tabId),
    }
  }

  async function navigateTo(
    tabId: TabInput,
    url: string,
    options: {
      timeoutMs?: number | undefined
      wait?: boolean | undefined
      waitUntil?: string | undefined
      settleTimeoutMs?: number | undefined
      domQuietMs?: number | undefined
      commandContext?: CommandExecutionContext | undefined
    } = {},
  ): Promise<Record<string, unknown>> {
    const context = options.commandContext
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    const hashOnlyNavigation = isHashOnlyNavigation(tab.url, url)
    invalidatePageRefs(state, tab.id)
    // 基线必须在 invalidatePageRefs（已让 epoch +1）之后取：
    // 导航 commit 时 connection.ts 再 +1，轮询 epoch !== 基线即代表导航真正发生
    const baselineEpoch = getPageEpoch(state, tab.id)
    // commit / settle 各拿一份独立预算：分发也用 commit 预算封顶，
    // 短预算的调用不会被分发阶段整段吃掉
    const waitUntil = options.wait === false ? 'none' : options.waitUntil || 'domquiet'
    const { commitTimeoutMs, settleTimeoutMs } = resolveNavigationBudgets(
      options,
      waitUntil,
      context,
    )
    // 连分发前的响应预留都不够时不再发导航：与其让 relay 报 COMMAND_TIMEOUT，
    // 不如让调用方拿到明确的 partial 和剩余时间不足的原因。
    if (
      waitUntil !== 'none' &&
      remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS
    ) {
      return {
        tabId: tab.id,
        url,
        requestedUrl: url,
        baselineEpoch,
        ...navigationTail(
          'partial',
          'dispatch',
          false,
          false,
          'relay deadline reached before navigation',
        ),
      }
    }
    const dispatch = await dispatchWithTabsApiFallback(
      tab.id,
      'Page.navigate',
      { url },
      commitTimeoutMs,
      updateTab
        ? async () => {
            await updateTab(tab.id, url)
          }
        : undefined,
      context,
    )
    // 指令没回执时不改写 outcome，只在结果里留痕，避免把"可能已导航"伪装成"没发出去"
    const dispatchNote = dispatchNoteOf(dispatch)
    // --wait false 恢复旧的"发完即返回"行为
    if (waitUntil === 'none') {
      context?.throwIfCancelled()
      return {
        ...dispatchNote,
        tabId: tab.id,
        url,
        requestedUrl: url,
        ...navigationTail('dispatched', 'dispatch'),
      }
    }

    // 先等导航 commit 再判稳定，避免旧 document 存活期间把旧页误判成新页面已加载
    const { commit, commitDeadlineStop } = await awaitNavigationCommit(
      tab,
      dispatch,
      commitTimeoutMs,
      baselineEpoch,
      url,
      tab.url,
      context,
    )
    if (!commit) {
      const observed = commitDeadlineStop ? null : await getTargetTab(tab.id).catch(() => null)
      if (!commitDeadlineStop) context?.throwIfCancelled()
      return {
        ...dispatchNote,
        tabId: tab.id,
        url,
        requestedUrl: url,
        ...navigationObservation(tab.id, baselineEpoch, observed),
        ...navigationTail(
          'partial',
          'commit',
          false,
          false,
          commitDeadlineStop ? 'relay deadline reached' : 'navigation never committed',
        ),
      }
    }
    // hash 变化是合法的同文档导航，不能强制 reload；但必须让调用方知道没有发生整页加载，
    // 以免仅凭 outcome=completed 把旧标题或旧路由 DOM 当成目标页面已经渲染。
    const committedNavigation = hashOnlyNavigation
      ? {
          navigationType: 'same-document',
          documentReloaded: false,
          note: 'Hash-only navigation stayed in the same document. If the SPA route has not rendered, wait for a route-specific selector or run reload.',
        }
      : {}
    if (waitUntil === 'commit') {
      const observed = await getTargetTab(tab.id).catch(() => null)
      context?.throwIfCancelled()
      return {
        ...dispatchNote,
        ...committedNavigation,
        tabId: tab.id,
        url,
        requestedUrl: url,
        ...navigationObservation(tab.id, baselineEpoch, observed),
        ...navigationTail('completed', 'commit', undefined, true),
      }
    }
    // 已提交的导航必须真正做一次 readyState/settle 探测：settle 拿自己的完整预算，
    // 不因 commit 用掉多少时间而被削减
    if (remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS) {
      return {
        ...dispatchNote,
        ...committedNavigation,
        tabId: tab.id,
        url,
        requestedUrl: url,
        ...navigationObservation(tab.id, baselineEpoch, tab),
        ...navigationTail('partial', 'settle', true, false, 'relay deadline reached'),
      }
    }
    const { settle, settleDeadlineStop } = await awaitPageSettled(
      tab.id,
      {
        timeoutMs: settleTimeoutMs,
        waitUntil,
        domQuietMs: options.domQuietMs,
        commandContext: context,
      },
      context,
    )
    const observed = await getTargetTab(tab.id).catch(() => null)
    if (!settleDeadlineStop) context?.throwIfCancelled()
    return {
      ...dispatchNote,
      ...committedNavigation,
      tabId: tab.id,
      url,
      requestedUrl: url,
      ...navigationObservation(tab.id, baselineEpoch, observed),
      ...navigationTail(
        settle.settled ? 'completed' : 'partial',
        'settle',
        undefined,
        settle.settled,
        settle.settled ? undefined : settle.settleReason || 'page did not settle',
      ),
    }
  }

  type HistoryDirection = 'back' | 'forward'

  async function navigateHistory(
    direction: HistoryDirection,
    tabId: TabInput,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    await enablePageEvents(tab.id, NAVIGATION_DISPATCH_TIMEOUT_MS, context)
    const history = await sendDebuggerCommand<{
      entries?: Array<{ id: number }>
      currentIndex?: number
    }>(tab.id, 'Page.getNavigationHistory', {}, context)
    context?.throwIfCancelled()
    const entries = history.entries || []
    const currentIndex = history.currentIndex
    const { commitTimeoutMs, settleTimeoutMs } = resolveNavigationBudgets({}, 'domquiet', context)
    const targetOffset = direction === 'back' ? -1 : 1

    if (
      typeof currentIndex === 'number' &&
      (direction === 'back' ? currentIndex > 0 : currentIndex < entries.length - 1)
    ) {
      const targetEntry = entries[currentIndex + targetOffset]
      if (targetEntry) {
        invalidatePageRefs(state, tab.id)
        const baselineEpoch = getPageEpoch(state, tab.id)
        const dispatchTimedOut = await dispatchNavigation(
          tab.id,
          'Page.navigateToHistoryEntry',
          { entryId: targetEntry.id },
          NAVIGATION_DISPATCH_TIMEOUT_MS,
          context,
        )
        // 与 navigateTo 同理：先等导航 commit（epoch 变化）再判稳定，避免旧文档误判
        const commit = await waitForNavigationCommit(
          tab.id,
          baselineEpoch,
          commitTimeoutMs,
          context,
        )
        context?.throwIfCancelled()
        if (!commit) {
          return {
            navigated: true,
            [direction]: true,
            ...(dispatchTimedOut ? { dispatchTimedOut } : {}),
            settled: false,
            settleReason: 'navigation never committed',
          }
        }
        // settle 用独立预算，不做"总预算 - commit 已耗时"的扣减，避免已提交导航拿到 0ms
        const settle = await waitForPageSettled(tab.id, {
          timeoutMs: settleTimeoutMs,
          commandContext: context,
        })
        context?.throwIfCancelled()
        return {
          navigated: true,
          [direction]: true,
          ...(dispatchTimedOut ? { dispatchTimedOut } : {}),
          settled: settle.settled,
          ...(settle.settled ? {} : { settleReason: settle.settleReason || 'page did not settle' }),
        }
      }
    }
    return { navigated: false, reason: `no ${direction} history` }
  }

  async function navigateBack(tabId: TabInput, context?: CommandExecutionContext) {
    return navigateHistory('back', tabId, context)
  }

  async function navigateForward(tabId: TabInput, context?: CommandExecutionContext) {
    return navigateHistory('forward', tabId, context)
  }

  async function reloadPage(
    tabId: TabInput,
    options: {
      timeoutMs?: number | undefined
      waitUntil?: string | undefined
      commandContext?: CommandExecutionContext | undefined
    } = {},
  ): Promise<Record<string, unknown>> {
    const context = options.commandContext
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    invalidatePageRefs(state, tab.id)
    const baselineEpoch = getPageEpoch(state, tab.id)
    const waitUntil = options.waitUntil || 'domquiet'
    const { commitTimeoutMs, settleTimeoutMs } = resolveNavigationBudgets(
      options,
      waitUntil,
      context,
    )
    // 连分发前的响应预留都不够时不再发导航：与其让 relay 报 COMMAND_TIMEOUT，
    // 不如让调用方拿到明确的 partial 和剩余时间不足的原因。
    if (
      waitUntil !== 'none' &&
      remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS
    ) {
      return {
        reloaded: false,
        outcome: 'partial',
        phase: 'dispatch',
        waitUntil,
        baselineEpoch,
        observedEpoch: getPageEpoch(state, tab.id),
        observedUrl: tab.url || null,
        observedTitle: tab.title || null,
        ...commitTail(false, false, 'relay deadline reached before navigation'),
      }
    }
    const dispatch = await dispatchWithTabsApiFallback(
      tab.id,
      'Page.reload',
      {},
      commitTimeoutMs,
      reloadTab ? async () => await reloadTab(tab.id) : undefined,
      context,
    )
    const dispatchNote = dispatchNoteOf(dispatch)
    // 与 navigateTo 同理：先等导航 commit（epoch 变化）再判稳定，避免旧文档误判
    if (waitUntil === 'none') {
      context?.throwIfCancelled()
      return {
        reloaded: true,
        outcome: 'dispatched',
        phase: 'dispatch',
        ...dispatchNote,
      }
    }
    // reload 没有目标地址，tabs 兜底只需确认加载态结束且 URL 发生变化。
    const { commit, commitDeadlineStop } = await awaitNavigationCommit(
      tab,
      dispatch,
      commitTimeoutMs,
      baselineEpoch,
      undefined,
      undefined,
      context,
    )
    // 所有分支都回显实际观测到的 URL / epoch：调用方才能回答"刷新到底发生了没有"，
    // 而不是在 partial 之后盲目重发 reload。committed 把"没提交"和"提交了但没稳定"分开。
    const observed = commitDeadlineStop ? null : await getTargetTab(tab.id).catch(() => null)
    if (!commitDeadlineStop) context?.throwIfCancelled()
    const progress = {
      waitUntil,
      baselineEpoch,
      observedEpoch: getPageEpoch(state, tab.id),
      observedUrl: observed?.url || (commitDeadlineStop ? tab.url || null : null),
      observedTitle: observed?.title || (commitDeadlineStop ? tab.title || null : null),
      ...dispatchNote,
    }
    if (!commit) {
      return {
        reloaded: true,
        outcome: 'partial',
        phase: 'commit',
        ...progress,
        ...commitTail(
          false,
          false,
          commitDeadlineStop ? 'relay deadline reached' : 'navigation never committed',
        ),
      }
    }
    if (waitUntil === 'commit') {
      context?.throwIfCancelled()
      return {
        reloaded: true,
        outcome: 'completed',
        phase: 'commit',
        ...progress,
        ...commitTail(true, true),
      }
    }
    // 已提交的刷新必须获得真实的 readyState/settle 探测机会：
    // settle 用自己的预算，而不是 "timeoutMs - commit 已耗时"（后者可能正好是 0）
    if (remainingNavigationBudgetMs(context) <= NAVIGATION_RESPONSE_RESERVE_MS) {
      return {
        reloaded: true,
        outcome: 'partial',
        phase: 'settle',
        ...progress,
        ...commitTail(true, false, 'relay deadline reached'),
      }
    }
    const { settle, settleDeadlineStop } = await awaitPageSettled(
      tab.id,
      {
        timeoutMs: settleTimeoutMs,
        waitUntil,
        commandContext: context,
      },
      context,
    )
    if (!settleDeadlineStop) context?.throwIfCancelled()
    return {
      reloaded: true,
      outcome: settle.settled ? 'completed' : 'partial',
      phase: 'settle',
      ...progress,
      ...commitTail(
        true,
        settle.settled,
        settle.settled ? undefined : settle.settleReason || 'page did not settle',
      ),
    }
  }

  async function switchToFrame(tabId: TabInput, selector: string) {
    const tab = await getTargetTab(tabId)
    if (MAIN_FRAME_SELECTOR_ALIASES.includes(selector)) {
      clearSelectedFrame(state, tab.id)
      return {
        found: true,
        cleared: true,
        pageEpoch: getPageEpoch(state, tab.id),
        frame: null as null,
      }
    }

    const frame = await resolveFrameTarget(tab.id, selector)
    state.targeting.selectedFrames.set(tab.id, selector)
    return {
      found: true,
      pageEpoch: frame.pageEpoch,
      frame: {
        ref: frame.ref,
        selector: frame.selector,
        src: frame.src,
      },
    }
  }

  return {
    detectNavigationAfterClick,
    navigateBack,
    navigateForward,
    navigateTo,
    reloadPage,
    switchToFrame,
    waitForNavigationCommit,
    waitForPageSettled,
  }
}
