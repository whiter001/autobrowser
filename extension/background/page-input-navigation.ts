import {
  clearSelectedFrame,
  getPageEpoch,
  invalidatePageRefs,
  MAIN_FRAME_SELECTOR_ALIASES,
} from './targeting.js'
import type { CommandExecutionContext } from './command-queue.js'
import { isDeadlineExceeded, withHardDeadline } from './operation-context.js'
import { isForeignExtensionFrameError } from './debugger-attach-error.js'
import { isRecord } from '../../src/core/record.js'
import type { TabInput } from './types.js'
import type { PageInputContext } from './page-input-context.js'
import {
  DEFAULT_NAVIGATION_SETTLE_TIMEOUT_MS,
  NAVIGATION_DISPATCH_TIMEOUT_MS,
  NAVIGATION_RESPONSE_RESERVE_MS,
  READY_STATE_PROBE_HARD_TIMEOUT_MS,
  abortAware,
  buildMutationQuietExpression,
  isHashOnlyNavigation,
  isRelayDeadlineStop,
  remainingNavigationBudgetMs,
  resolveNavigationBudgets,
  waitForDelay as waitForDelayWithSleep,
} from './page-input-navigation-helpers.js'

export {
  NAVIGATION_PREPARE_TIMEOUT_MS,
  NAVIGATION_RESPONSE_RESERVE_MS,
  SETTLE_PROBE_ALLOWANCE_MS,
  resolveNavigationBudgets,
} from './page-input-navigation-helpers.js'

interface WaitForPageSettledOptions {
  timeoutMs?: number | undefined
  waitUntil?: string | undefined
  domQuietMs?: number | undefined
}

/** 导航指令（Page.navigate / Page.reload / navigateToHistoryEntry）的分发结果。 */
interface NavigationDispatchInfo {
  dispatchTimedOut: boolean
  usedTabsApi: boolean
  /** Page.navigate 返回的非空 errorText（Chromium 导航立即失败，如 net::ERR_...）；空串视为无错误 */
  navigationError?: string
}

function readNavigationErrorText(response: unknown): string | undefined {
  if (!isRecord(response)) return undefined
  const errorText = response.errorText
  return typeof errorText === 'string' && errorText.trim() ? errorText : undefined
}

function isLoopbackTarget(url: string | null | undefined): boolean {
  if (typeof url !== 'string' || !url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '::1' ||
      host.endsWith('.localhost')
    )
  } catch {
    return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(url)
  }
}

interface UncommittedNavigationGuidance {
  warnings: string[]
  suggestedAction: string
}

/**
 * 未提交（committed === false）的导航不能裸返回 ok:true：给出明确 warning 与下一步，
 * 覆盖 PAC/代理把回环地址送进远程代理导致本地服务导航挂起、一直不提交的典型场景。
 */
function buildUncommittedNavigationGuidance(input: {
  requestedUrl: string
  observedUrl: string | null
  navigationError?: string | undefined
  existingSuggestedAction?: string | undefined
}): UncommittedNavigationGuidance {
  const observedLabel = input.observedUrl ?? 'unavailable (tab query did not return a URL)'
  const navigationError = input.navigationError
  const warnings = [
    navigationError
      ? `Navigation did not commit to the target URL: Page.navigate failed with ${navigationError} (observed URL is still ${observedLabel}). pageEpoch increase may only reflect pre-navigation ref invalidation.`
      : `Navigation did not commit to the target URL within the wait budget (observed URL is still ${observedLabel}). pageEpoch increase may only reflect pre-navigation ref invalidation.`,
  ]
  const parts: string[] = [
    "Run 'tab list' first to confirm the tab's current URL and loading status; do not re-send goto blindly.",
  ]
  if (navigationError) {
    parts.push(
      `Page.navigate reported ${navigationError}: check the network connection and proxy settings with 'proxy get' (mode/pacScript) before retrying.`,
    )
  }
  if (isLoopbackTarget(input.requestedUrl) || isLoopbackTarget(input.observedUrl)) {
    parts.push(
      "The target is a loopback address (127.0.0.1/localhost): if the browser uses a proxy or PAC script, the PAC may route loopback requests through a remote proxy instead of connecting directly. Run 'proxy get' to check mode/pacScript, add loopback addresses (127.0.0.1, localhost, ::1) to the PAC bypass list, test the local service from an isolated session/profile, or compare against an external HTTPS URL.",
    )
  } else {
    parts.push(
      "If the browser uses a proxy or PAC script, check proxy connectivity with 'proxy get' (mode/pacScript); loopback targets (127.0.0.1/localhost) can also hang or fail when the PAC does not bypass them to a direct connection. Run 'proxy get' and add loopback addresses to the PAC bypass list when testing local services.",
    )
  }
  const guidanceAction = parts.join(' ')
  const suggestedAction = input.existingSuggestedAction
    ? `${input.existingSuggestedAction} ${guidanceAction}`
    : guidanceAction
  return { warnings, suggestedAction }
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

  function waitForDelay(ms: number, context?: CommandExecutionContext): Promise<void> {
    return waitForDelayWithSleep(ms, sleep, context)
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
    // 最后一次 settle 失败若是 observer 不可用，外层预算耗尽时保留该原因
    let lastObserverUnavailable = false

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
      let observerUnavailable = false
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
          observerUnavailable = true
        } else {
          let previousCount = initial.value.count
          while (remaining() > 0) {
            options.commandContext?.throwIfCancelled()
            await waitForDelay(Math.min(domQuietMs, remaining()), options.commandContext)
            const current = await readObserver('read')
            if (!current.value?.available) {
              observerUnavailable = true
              break
            }
            if (current.value.count === previousCount) {
              return { settled: true, settledInMs: Date.now() - startedAt }
            }
            previousCount = current.value.count
          }
          if (!observerUnavailable) {
            return { settled: false, settleReason: 'still-changing' }
          }
        }
      } catch (error) {
        options.commandContext?.throwIfCancelled()
        const message = error instanceof Error ? error.message : String(error)
        // 导航会销毁执行上下文，与 observer 丢失一样按可恢复处理，交给外层重试
        const contextDestroyed =
          (error as { code?: unknown } | null)?.code === 'EVAL_CONTEXT_DESTROYED' ||
          /context was destroyed|cannot find context|inspected target navigated/i.test(message)
        if (!contextDestroyed) {
          return { settled: false, settleReason: message }
        }
        lastObserverUnavailable = false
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
      // observer 不可用多半是页面又发生了一次文档级跳转：旧 document 上的 observer 随文档消失，
      // 立即放弃会让剩余预算白费，清理后短暂退避，由外层循环在新 document 上重新 install
      if (observerUnavailable) {
        lastObserverUnavailable = true
        await waitForDelay(100, options.commandContext)
      }
    }

    return lastObserverUnavailable
      ? { settled: false, settleReason: 'observer-unavailable' }
      : { settled: false, settleReason: `timeout after ${timeoutMs}ms` }
  }

  // 等导航实际发生（pageEpoch 递增）。导航命令发出后旧 document 可能仍存活且
  // readyState=complete，必须先等 main-frame commit / same-document 导航事件
  // （connection.ts 监听 frameNavigated / navigatedWithinDocument 递增 epoch），
  // 再进 waitForPageSettled，否则会把旧文档的稳定误判成新页面已加载。
  // 主信号仍是 epoch；CDP 会话中途重建漏事件时辅以有界 chrome.tabs URL 查询兜底，
  // 返回后复查 epoch，避免慢 tab 查询拖过 commit 预算或漏掉查询期间到达的 epoch。
  function baseUrlForCommitCompare(url: string): string {
    try {
      const parsed = new URL(url)
      return `${parsed.origin}${parsed.pathname}${parsed.search}`
    } catch {
      return url.split('#')[0] || ''
    }
  }

  async function waitForNavigationCommit(
    tabId: number,
    baselineEpoch: number,
    budgetMs: number,
    context?: CommandExecutionContext,
    previousUrl?: string,
    requestedUrl?: string,
  ): Promise<boolean> {
    const deadline = Date.now() + budgetMs
    const previousBaseUrl =
      previousUrl !== undefined ? baseUrlForCommitCompare(previousUrl) : undefined
    const hashOnlyRequested =
      previousUrl !== undefined &&
      requestedUrl !== undefined &&
      isHashOnlyNavigation(previousUrl, requestedUrl)
    context?.throwIfCancelled()
    while (Date.now() < deadline) {
      if (getPageEpoch(state, tabId) !== baselineEpoch) {
        return true
      }
      if (previousUrl !== undefined && previousBaseUrl !== undefined) {
        // 旧页自己在等待期间改 hash 不算本次跨地址导航已提交，只有基础地址变化（或请求本身就是改 hash）才算
        const observed = await withHardDeadline(
          getTargetTab(tabId),
          Math.max(1, Math.min(1000, deadline - Date.now())),
          'commit tab url query',
        ).catch(() => null)
        context?.throwIfCancelled()
        if (getPageEpoch(state, tabId) !== baselineEpoch) return true
        const observedUrl = observed?.url
        if (
          observedUrl &&
          observedUrl !== previousUrl &&
          (baseUrlForCommitCompare(observedUrl) !== previousBaseUrl || hashOnlyRequested)
        ) {
          return true
        }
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

  // dispatchTimedOut 为 true 表示"指令已发出但没有拿到 CDP 回执"：此时导航通常已经发生，
  // 继续等 commit 比直接判失败更有信息量；其它异常（tab 已关闭等）仍按原样抛出。
  // Page.navigate 返回的非空 errorText 会带回来（Chromium 导航立即失败，不必空等 commit 预算）。
  async function dispatchNavigation(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    budgetMs = NAVIGATION_DISPATCH_TIMEOUT_MS,
    context?: CommandExecutionContext,
  ): Promise<{ dispatchTimedOut: boolean; navigationError?: string }> {
    const timeoutMs = Math.min(NAVIGATION_DISPATCH_TIMEOUT_MS, Math.max(1, budgetMs))
    try {
      const response = await abortAware(
        withHardDeadline(
          sendDebuggerCommand<unknown>(tabId, method, params, context, timeoutMs),
          timeoutMs,
          method,
        ),
        context,
      )
      const navigationError = readNavigationErrorText(response)
      return { dispatchTimedOut: false, ...(navigationError ? { navigationError } : {}) }
    } catch (error) {
      if (!isDeadlineExceeded(error)) throw error
      return { dispatchTimedOut: true }
    }
  }

  async function dispatchWithTabsApiFallback(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
    budgetMs: number,
    fallback?: () => Promise<void>,
    context?: CommandExecutionContext,
  ): Promise<NavigationDispatchInfo> {
    try {
      await enablePageEvents(tabId, budgetMs, context)
      const dispatch = await dispatchNavigation(tabId, method, params, budgetMs, context)
      return { ...dispatch, usedTabsApi: false }
    } catch (error) {
      // Chromium 会因页面嵌入其他扩展的 iframe 而拒绝 debugger.attach；tabs 导航不受此限制，
      // 先离开受限文档，后续稳定探测再重新 attach。只兜底这个明确错误，避免掩盖其它 CDP 故障。
      context?.throwIfCancelled()
      if (!fallback || !isForeignExtensionFrameError(error)) throw error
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

  function dispatchNoteOf(dispatch: NavigationDispatchInfo) {
    return {
      ...(dispatch.dispatchTimedOut ? { dispatchTimedOut: true } : {}),
      ...(dispatch.usedTabsApi ? { dispatchChannel: 'tabs' } : {}),
      ...(dispatch.navigationError ? { navigationError: dispatch.navigationError } : {}),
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
        : await waitForNavigationCommit(
            tab.id,
            baselineEpoch,
            commitTimeoutMs,
            context,
            previousUrl,
            requestedUrl,
          )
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
    // 连分发前的响应预留都不够时不再发导航：与其让 relay 报 COMMAND_DEADLINE_EXCEEDED，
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
        warnings: [
          'Navigation was not dispatched before the wait budget ran out; the page has not been confirmed at the target URL.',
        ],
        suggestedAction:
          "Run 'tab list' to confirm the tab's current URL and status, then retry goto with more remaining relay budget (or a smaller --timeout-ms). If the target is a loopback address (127.0.0.1/localhost) and the browser uses a proxy or PAC script, run 'proxy get' to check mode/pacScript and add loopback addresses to the PAC bypass list.",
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
    const navigationError = dispatch.navigationError
    // --wait false 恢复旧的"发完即返回"行为；明确 errorText 时仍附未提交提示，避免裸 ok:true
    if (waitUntil === 'none') {
      context?.throwIfCancelled()
      return {
        ...dispatchNote,
        tabId: tab.id,
        url,
        requestedUrl: url,
        ...navigationTail('dispatched', 'dispatch'),
        ...(navigationError
          ? buildUncommittedNavigationGuidance({
              requestedUrl: url,
              observedUrl: null,
              navigationError,
            })
          : {}),
      }
    }

    // Page.navigate 返回非空 errorText 说明 Chromium 已立即判定导航失败（如 net::ERR_*），
    // 不必空等整个 commit 预算：直接进入未提交 partial 并给出针对性提示。
    let commit = false
    let commitDeadlineStop = false
    if (!navigationError) {
      const awaited = await awaitNavigationCommit(
        tab,
        dispatch,
        commitTimeoutMs,
        baselineEpoch,
        url,
        tab.url,
        context,
      )
      commit = awaited.commit
      commitDeadlineStop = awaited.commitDeadlineStop
    }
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
        ...buildUncommittedNavigationGuidance({
          requestedUrl: url,
          observedUrl: observed?.url || null,
          ...(navigationError ? { navigationError } : {}),
        }),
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
        ...navigationTail('completed', 'commit', true, true),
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
        // 走到 settle 说明 commit 已经通过：committed 必须写出来，
        // 否则调用方分不清"提交了但没稳定"和"根本没提交"。
        true,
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
        const dispatch = await dispatchNavigation(
          tab.id,
          'Page.navigateToHistoryEntry',
          { entryId: targetEntry.id },
          NAVIGATION_DISPATCH_TIMEOUT_MS,
          context,
        )
        const dispatchTimedOut = dispatch.dispatchTimedOut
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
    // 连分发前的响应预留都不够时不再发导航：与其让 relay 报 COMMAND_DEADLINE_EXCEEDED，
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
