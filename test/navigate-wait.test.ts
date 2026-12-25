import { describe, expect, test } from 'bun:test'
import { createOperationContext } from '../extension/background/operation-context.js'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type {
  EvaluateInTabContext,
  GetTargetTab,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

function createNavigateHarness(
  options: {
    commit?: boolean
    missedCommitNextUrl?: string
    commitDelayMs?: number
    hangDispatch?: boolean
    hangEnable?: boolean
    hangEvaluate?: boolean
    evaluateGate?: Promise<void>
    tabQueryDelayMs?: number
    debuggerError?: string
    debuggerErrorCode?: string
    history?: { entries: Array<{ id: number }>; currentIndex: number }
    mutationCounts?: number[]
    mutationAlwaysChange?: boolean
    observerAvailable?: boolean
    // 按 install/read 调用顺序返回可用性，越界取最后一个；不传时沿用 observerAvailable
    observerAvailability?: boolean[]
  } = {},
) {
  const state = createExtensionState(9222)
  const debuggerCalls: string[] = []
  const tabsApiCalls: string[] = []
  const evaluateCalls: Array<{ expression: string; afterCommit: boolean }> = []
  const mutationActions: string[] = []
  let mutationReadIndex = 0
  let committed = false
  let currentTab = {
    id: 1,
    url: 'https://example.com',
    title: 'old page',
    status: 'complete',
  }

  const pageInput = createPageInputDomain({
    state,
    getTargetTab: stub<GetTargetTab>(async () => {
      // 导航进行中 chrome.tabs 查询可能长时间不返回：用延迟模拟 commit 观测跨过整个 commit 预算
      if (options.tabQueryDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.tabQueryDelayMs))
      }
      return { ...currentTab }
    }),
    resolveElementSelectorForTab: async () => {
      throw new Error('unused in navigate tests')
    },
    resolveFrameTarget: async () => {
      throw new Error('unused in navigate tests')
    },
    getFrameExecutionContext: async () => {
      throw new Error('unused in navigate tests')
    },
    evaluateInTabContext: stub<EvaluateInTabContext>(
      async <TValue = unknown>(_tabId: unknown, expression: string) => {
        evaluateCalls.push({ expression, afterCommit: committed })
        // 模拟探测在取消之后才拿到 CDP 回执：迟到结果不能把已取消的命令改判成 completed
        if (options.evaluateGate) await options.evaluateGate
        // 模拟导航销毁上下文时 CDP 回调丢失：evaluate 永远不 resolve
        if (options.hangEvaluate) return await new Promise<never>(() => {})
        const mutationAction = expression.includes('__autobrowserDomQuietObserver')
          ? (['install', 'read', 'cleanup'].find((action) => expression.includes(`"${action}"`)) ??
            null)
          : null
        if (mutationAction) {
          mutationActions.push(mutationAction)
        }
        const mutationCount = options.mutationAlwaysChange
          ? mutationReadIndex
          : (options.mutationCounts?.[
              Math.min(mutationReadIndex, Math.max(0, options.mutationCounts.length - 1))
            ] ?? 0)
        const observerAvailable =
          options.observerAvailability?.[
            Math.min(mutationReadIndex, Math.max(0, options.observerAvailability.length - 1))
          ] ?? options.observerAvailable !== false
        if (mutationAction && mutationAction !== 'cleanup') mutationReadIndex += 1
        const value = expression.includes('document.readyState')
          ? ('complete' as TValue)
          : mutationAction
            ? ({ available: observerAvailable, count: mutationCount } as TValue)
            : ({ settled: true, reason: null } as TValue)
        return {
          tab: stubTab(1, { url: 'https://new.example.com' }),
          response: { result: {} },
          value,
        }
      },
    ),
    sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
      debuggerCalls.push(method)
      if (
        options.debuggerError &&
        ['Page.enable', 'Page.navigate', 'Page.reload'].includes(method)
      ) {
        const error = new Error(options.debuggerError) as Error & { code?: string }
        if (options.debuggerErrorCode) error.code = options.debuggerErrorCode
        throw error
      }
      if (method === 'Page.getNavigationHistory') {
        return options.history || { entries: [{ id: 1 }], currentIndex: 0 }
      }
      if (options.hangEnable && method === 'Page.enable') {
        return await new Promise<never>(() => {})
      }
      // 指令已发出但没有回执：导航销毁 renderer 后 CDP 回调可能永远不来
      if (options.hangDispatch && (method === 'Page.navigate' || method === 'Page.reload')) {
        return await new Promise<never>(() => {})
      }
      if (options.missedCommitNextUrl && method === 'Page.navigate') {
        currentTab = {
          ...currentTab,
          url: options.missedCommitNextUrl,
          status: 'complete',
          title: 'redirected',
        }
      }
      if (
        ['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry'].includes(method) &&
        options.commit !== false
      ) {
        // 模拟导航 commit：connection.ts 的 frameNavigated 会递增 epoch；
        // commitDelayMs 模拟慢服务器/慢 commit 窗口
        const applyCommit = () => {
          state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
          committed = true
        }
        if (options.commitDelayMs) {
          setTimeout(applyCommit, options.commitDelayMs)
        } else {
          applyCommit()
        }
      }
      return undefined
    }),
    updateTab: async (_tabId, url) => {
      tabsApiCalls.push(`update:${url}`)
      currentTab = { ...currentTab, url, status: 'complete' }
      committed = true
    },
    reloadTab: async () => {
      tabsApiCalls.push('reload')
      currentTab = { ...currentTab, status: 'complete' }
      committed = true
    },
  })

  return { pageInput, state, debuggerCalls, tabsApiCalls, evaluateCalls, mutationActions }
}

describe('navigation wait for commit', () => {
  test('navigateTo does not settle on the stale old document before the navigation commits', async () => {
    // 慢 commit（120ms）：旧代码会在 commit 前就对旧文档判 settled，新代码必须先等 commit
    const { pageInput, evaluateCalls } = createNavigateHarness({ commitDelayMs: 120 })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', { timeoutMs: 5000 })

    expect(result).toMatchObject({
      tabId: 1,
      url: 'https://new.example.com',
      requestedUrl: 'https://new.example.com',
      outcome: 'completed',
      phase: 'settle',
      settled: true,
    })
    expect(evaluateCalls.length).toBeGreaterThan(0)
    // 所有稳定判定（readyState / MutationObserver）都发生在导航 commit 之后
    expect(evaluateCalls.every((call) => call.afterCommit)).toBe(true)
  })

  test('domquiet uses extension timers and never schedules page timers', async () => {
    const { pageInput, evaluateCalls, mutationActions } = createNavigateHarness()

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 1000,
      domQuietMs: 1,
    })

    expect(result).toMatchObject({ outcome: 'completed', settled: true })
    const observations = evaluateCalls.filter((call) =>
      call.expression.includes('__autobrowserDomQuietObserver'),
    )
    expect(observations.length).toBeGreaterThanOrEqual(3)
    for (const call of observations) {
      expect(call.expression).not.toContain('setTimeout')
      expect(call.expression).not.toContain('setInterval')
    }
    expect(mutationActions[0]).toBe('install')
    expect(mutationActions).toContain('read')
    expect(mutationActions.at(-1)).toBe('cleanup')
  })

  test('domquiet resets the quiet interval when mutation count changes', async () => {
    const { pageInput, mutationActions } = createNavigateHarness({
      mutationCounts: [0, 1, 1],
    })

    const startedAt = Date.now()
    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 1000,
      domQuietMs: 30,
    })

    expect(result).toMatchObject({ outcome: 'completed', settled: true })
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50)
    expect(mutationActions.filter((action) => action === 'read')).toHaveLength(2)
    expect(mutationActions.at(-1)).toBe('cleanup')
  })

  test('domquiet reports still-changing and cleans up after the extension deadline', async () => {
    const { pageInput, mutationActions } = createNavigateHarness({ mutationAlwaysChange: true })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 150,
      domQuietMs: 30,
    })

    expect(result).toMatchObject({
      outcome: 'partial',
      settled: false,
      settleReason: 'still-changing',
    })
    expect(mutationActions.filter((action) => action === 'read').length).toBeGreaterThan(1)
    expect(mutationActions.at(-1)).toBe('cleanup')
  })

  test('cancelling the extension wait stops promptly and still cleans up the observer', async () => {
    const operation = createOperationContext('navigate-domquiet-cancel', null)
    const { pageInput, mutationActions } = createNavigateHarness()
    const pending = pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 5000,
      domQuietMs: 1000,
      commandContext: operation.context,
    })
    setTimeout(() => operation.cancel('test cancellation'), 50)

    try {
      await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(mutationActions.at(-1)).toBe('cleanup')
    } finally {
      operation.dispose()
    }
  })

  test('navigateTo identifies hash-only navigation without claiming a document reload', async () => {
    const { pageInput } = createNavigateHarness()

    const result = await pageInput.navigateTo(1, 'https://example.com/#/target', {
      timeoutMs: 5000,
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      phase: 'settle',
      settled: true,
      navigationType: 'same-document',
      documentReloaded: false,
      note: expect.stringContaining('wait for a route-specific selector or run reload'),
    })
  })

  test('navigateTo reports navigation never committed when the epoch never changes', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness({ commit: false })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', { timeoutMs: 200 })

    expect(result).toMatchObject({
      tabId: 1,
      url: 'https://new.example.com',
      requestedUrl: 'https://new.example.com',
      observedUrl: 'https://example.com',
      outcome: 'partial',
      phase: 'commit',
      settled: false,
      settleReason: 'navigation never committed',
    })
    // commit 未发生就不做任何稳定判定
    expect(evaluateCalls).toHaveLength(0)
  })

  test('navigateTo falls back to observed URL change when Page.frameNavigated epoch is missed', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness({
      commit: false,
      missedCommitNextUrl: 'https://redirected.example.com/chatgpt',
    })

    const result = await pageInput.navigateTo(1, 'https://example.com/', {
      timeoutMs: 2000,
      waitUntil: 'commit',
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      phase: 'commit',
      committed: true,
      observedUrl: 'https://redirected.example.com/chatgpt',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('navigateTo ignores an unrelated hash-only URL change from the old page as URL fallback', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness({
      commit: false,
      missedCommitNextUrl: 'https://example.com/#old-page-self-hash',
    })

    const result = await pageInput.navigateTo(1, 'https://other.example.com/target', {
      timeoutMs: 200,
      waitUntil: 'commit',
    })

    expect(result).toMatchObject({
      outcome: 'partial',
      phase: 'commit',
      committed: false,
      settleReason: 'navigation never committed',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('navigateTo with wait false returns immediately without commit or settle checks', async () => {
    const { pageInput, evaluateCalls, debuggerCalls } = createNavigateHarness()

    const result = await pageInput.navigateTo(1, 'https://new.example.com', { wait: false })

    expect(result).toEqual({
      tabId: 1,
      url: 'https://new.example.com',
      requestedUrl: 'https://new.example.com',
      outcome: 'dispatched',
      phase: 'dispatch',
    })
    expect(debuggerCalls).toEqual(['Page.enable', 'Page.navigate'])
    expect(evaluateCalls).toHaveLength(0)
  })

  test('navigateTo leaves a page with a foreign extension iframe through the tabs API', async () => {
    const { pageInput, debuggerCalls, tabsApiCalls, evaluateCalls } = createNavigateHarness({
      debuggerError: 'Cannot access a chrome-extension:// URL of different extension',
    })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      waitUntil: 'domcontentloaded',
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      phase: 'settle',
      settled: true,
      dispatchChannel: 'tabs',
      observedUrl: 'https://new.example.com',
    })
    expect(debuggerCalls).toEqual(['Page.enable'])
    expect(tabsApiCalls).toEqual(['update:https://new.example.com'])
    expect(evaluateCalls.every((call) => call.afterCommit)).toBe(true)
  })

  test('reloadPage recovers through the tabs API when the debugger cannot attach', async () => {
    const { pageInput, debuggerCalls, tabsApiCalls } = createNavigateHarness({
      debuggerError: 'Cannot access a chrome-extension:// URL of different extension',
    })

    const result = await pageInput.reloadPage(1, { waitUntil: 'domcontentloaded' })

    expect(result).toMatchObject({
      reloaded: true,
      outcome: 'completed',
      committed: true,
      settled: true,
      dispatchChannel: 'tabs',
    })
    expect(debuggerCalls).toEqual(['Page.enable'])
    expect(tabsApiCalls).toEqual(['reload'])
  })

  test('a coded DEBUGGER_ATTACH_BLOCKED error still falls back to the tabs API', async () => {
    // tab-session 会把原始 Chrome 文本归一化成 DEBUGGER_ATTACH_BLOCKED；
    // 兜底判定必须认得归一化后的错误，否则导航会直接失败
    const { pageInput, tabsApiCalls } = createNavigateHarness({
      debuggerError:
        'Chromium refused to attach the debugger: the page embeds a frame from another extension',
      debuggerErrorCode: 'DEBUGGER_ATTACH_BLOCKED',
    })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      waitUntil: 'domcontentloaded',
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      dispatchChannel: 'tabs',
      observedUrl: 'https://new.example.com',
    })
    expect(tabsApiCalls).toEqual(['update:https://new.example.com'])
  })

  test('other debugger errors do not trigger a second navigation through the tabs API', async () => {
    const { pageInput, tabsApiCalls } = createNavigateHarness({
      debuggerError: 'No tab with given id',
    })

    await expect(pageInput.navigateTo(1, 'https://new.example.com')).rejects.toThrow(
      'No tab with given id',
    )
    expect(tabsApiCalls).toEqual([])
  })

  test('reloadPage waits for the navigation commit before settling', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness()

    const result = await pageInput.reloadPage(1)

    expect(result).toMatchObject({ reloaded: true, settled: true })
    expect(evaluateCalls.length).toBeGreaterThan(0)
    expect(evaluateCalls.every((call) => call.afterCommit)).toBe(true)
  })
  test('reloadPage enables the Page domain so navigation commits are observable', async () => {
    // commit 只能靠 Page.frameNavigated / navigatedWithinDocument 观测，Page 域必须显式 enable，
    // 否则没跑过 goto 的 tab 上 reload 永远等不到 commit。
    const { pageInput, debuggerCalls } = createNavigateHarness()

    await pageInput.reloadPage(1)

    expect(debuggerCalls).toEqual(['Page.enable', 'Page.reload'])
  })

  test('reloadPage bounds Page.enable before entering commit and settle waits', async () => {
    const { pageInput, debuggerCalls } = createNavigateHarness({ hangEnable: true })

    await expect(pageInput.reloadPage(1, { timeoutMs: 100 })).rejects.toMatchObject({
      code: 'CDP_DEADLINE_EXCEEDED',
      message: expect.stringContaining('Page.enable'),
    })
    expect(debuggerCalls).toEqual(['Page.enable'])
  })

  test('reloadPage finishes even when the reload command gets no CDP ack', async () => {
    // 现象：导航销毁 renderer 后 Page.reload 的回调可能永远不来。
    // 不能把命令挂死到 relay 超时，也不能假装它没发出去。
    const { pageInput } = createNavigateHarness({ commit: false, hangDispatch: true })
    const startedAt = Date.now()

    const result = await pageInput.reloadPage(1, { timeoutMs: 300 })

    expect(result).toMatchObject({
      reloaded: true,
      outcome: 'partial',
      phase: 'commit',
      committed: false,
      dispatchTimedOut: true,
      settleReason: 'navigation never committed',
    })
    expect(Date.now() - startedAt).toBeLessThan(5000)
  })

  test('reloadPage bounds a hung readyState probe instead of waiting for the relay timeout', async () => {
    const { pageInput } = createNavigateHarness({ hangEvaluate: true })
    const startedAt = Date.now()

    const result = await pageInput.reloadPage(1, { timeoutMs: 300, waitUntil: 'domcontentloaded' })

    expect(result).toMatchObject({
      reloaded: true,
      outcome: 'partial',
      phase: 'settle',
      committed: true,
      settled: false,
    })
    expect(Date.now() - startedAt).toBeLessThan(5000)
  })
})

describe('committed navigation keeps an independent settle budget', () => {
  // 慢 tabs 查询让 commit 的观测跨过了整个 commit 预算（100ms 预算、150ms 才拿到结果）。
  // 旧实现把 settle 预算算成 max(0, 100 - 已耗时) = 0，于是即使页面 readyState 已经是 complete，
  // 也直接返回 settleReason: 'timeout after 0ms'，把已经成功的刷新报成 partial。
  const slowTabQuery = {
    debuggerError: 'Cannot access a chrome-extension:// URL of different extension',
    tabQueryDelayMs: 150,
  }

  test('reloadPage settles when the commit is observed after the commit budget is spent', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness(slowTabQuery)

    const result = await pageInput.reloadPage(1, { timeoutMs: 100, waitUntil: 'domcontentloaded' })

    expect(result).toMatchObject({
      reloaded: true,
      outcome: 'completed',
      phase: 'settle',
      committed: true,
      settled: true,
    })
    // 已提交的导航必须真的探测过 readyState，而不是直接判超时
    expect(evaluateCalls.some((call) => call.expression.includes('document.readyState'))).toBe(true)
    expect(result).not.toHaveProperty('settleReason')
  })

  test('navigateTo settles when the commit is observed after the commit budget is spent', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness(slowTabQuery)

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 100,
      waitUntil: 'domcontentloaded',
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      phase: 'settle',
      settled: true,
    })
    expect(evaluateCalls.some((call) => call.expression.includes('document.readyState'))).toBe(true)
    expect(result).not.toHaveProperty('settleReason')
  })

  test('an explicit settleTimeoutMs bounds settle without being reduced by the commit wait', async () => {
    // settleTimeoutMs 单独生效：commit 预算给到 5s 也不会被 settle 借用
    const { pageInput } = createNavigateHarness()

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 5000,
      settleTimeoutMs: 50,
      waitUntil: 'networkidle',
    })

    expect(result).toMatchObject({ outcome: 'partial', phase: 'settle', settled: false })
    expect(result.settleReason).toBe('network did not become idle within 50ms')
  })
})

describe('domquiet retries when the observer disappears', () => {
  test('reinstalls the observer after the document is replaced and then settles', async () => {
    const { pageInput, mutationActions } = createNavigateHarness({
      observerAvailability: [false, false, true],
      mutationCounts: [0, 0, 0, 0],
    })

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 5000,
      domQuietMs: 10,
    })

    expect(result).toMatchObject({
      outcome: 'completed',
      phase: 'settle',
      committed: true,
      settled: true,
    })
    expect(mutationActions.filter((action) => action === 'install').length).toBeGreaterThanOrEqual(
      2,
    )
    expect(mutationActions.at(-1)).toBe('cleanup')
  })

  test('reports observer-unavailable after retrying through the settle budget', async () => {
    const { pageInput, mutationActions } = createNavigateHarness({
      observerAvailability: [false],
    })
    const startedAt = Date.now()

    const result = await pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 500,
      settleTimeoutMs: 250,
      domQuietMs: 20,
    })

    expect(result).toMatchObject({
      outcome: 'partial',
      phase: 'settle',
      committed: true,
      settled: false,
      settleReason: 'observer-unavailable',
    })
    expect(mutationActions.filter((action) => action === 'install').length).toBeGreaterThan(1)
    expect(Date.now() - startedAt).toBeLessThan(2000)
  }, 10_000)
})

describe('history navigation invalidation', () => {
  test('back without history preserves page epoch and selected frame', async () => {
    const { pageInput, state, debuggerCalls } = createNavigateHarness()
    state.targeting.pageEpochs.set(1, 4)
    state.targeting.selectedFrames.set(1, '#child')

    await expect(pageInput.navigateBack(1)).resolves.toEqual({
      navigated: false,
      reason: 'no back history',
    })
    expect(state.targeting.pageEpochs.get(1)).toBe(4)
    expect(state.targeting.selectedFrames.get(1)).toBe('#child')
    expect(debuggerCalls).toEqual(['Page.enable', 'Page.getNavigationHistory'])
  })

  test('forward without history preserves page epoch and selected frame', async () => {
    const { pageInput, state } = createNavigateHarness()
    state.targeting.pageEpochs.set(1, 4)
    state.targeting.selectedFrames.set(1, '#child')

    await expect(pageInput.navigateForward(1)).resolves.toEqual({
      navigated: false,
      reason: 'no forward history',
    })
    expect(state.targeting.pageEpochs.get(1)).toBe(4)
    expect(state.targeting.selectedFrames.get(1)).toBe('#child')
  })

  test('back with a target entry invalidates refs and waits for commit', async () => {
    const { pageInput, state } = createNavigateHarness({
      history: { entries: [{ id: 1 }, { id: 2 }], currentIndex: 1 },
    })
    state.targeting.pageEpochs.set(1, 4)
    state.targeting.selectedFrames.set(1, '#child')

    await expect(pageInput.navigateBack(1)).resolves.toMatchObject({
      navigated: true,
      back: true,
      settled: true,
    })
    expect(state.targeting.pageEpochs.get(1)).toBe(6)
    expect(state.targeting.selectedFrames.has(1)).toBe(false)
  })
})

describe('navigation cancellation', () => {
  function createCancellableContext() {
    const operation = createOperationContext('navigate-wait-test', null)
    return { context: operation.context, cancel: () => operation.cancel('relay budget elapsed') }
  }

  test('navigateTo rejects with COMMAND_CANCELLED while waiting for the commit', async () => {
    const { context, cancel } = createCancellableContext()
    const { pageInput, evaluateCalls, debuggerCalls } = createNavigateHarness({ commit: false })

    const pending = pageInput.navigateTo(1, 'https://new.example.com', {
      timeoutMs: 10000,
      commandContext: context,
    })
    await Bun.sleep(30)
    cancel()

    // 取消后不能返回 partial/completed，必须以取消结束
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await Bun.sleep(150)
    // commit 等待被取消后不再继续轮询，也不会进入稳定探测
    expect(debuggerCalls).toEqual(['Page.enable', 'Page.navigate'])
    expect(evaluateCalls).toHaveLength(0)
  })

  test('reloadPage rejects with COMMAND_CANCELLED while waiting for readyState', async () => {
    const { context, cancel } = createCancellableContext()
    const { pageInput, evaluateCalls, debuggerCalls } = createNavigateHarness({
      hangEvaluate: true,
    })

    const pending = pageInput.reloadPage(1, {
      timeoutMs: 300,
      waitUntil: 'domcontentloaded',
      commandContext: context,
    })
    await Bun.sleep(30)
    cancel()

    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    // 挂起的探测不能被当成"探测失败继续轮询"，也不该再补发探测
    expect(evaluateCalls).toHaveLength(1)
    expect(debuggerCalls).toEqual(['Page.enable', 'Page.reload'])
  })

  test('a probe arriving after cancellation cannot turn the reload into completed', async () => {
    const { context, cancel } = createCancellableContext()
    let releaseProbe!: () => void
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })
    const { pageInput, evaluateCalls } = createNavigateHarness({ evaluateGate: probeGate })

    const pending = pageInput.reloadPage(1, {
      timeoutMs: 300,
      commandContext: context,
    })
    await Bun.sleep(30)
    expect(evaluateCalls).toHaveLength(1)

    cancel()
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })

    // 探测在取消之后才回执 settled:true，结果必须被丢弃
    releaseProbe()
    await Bun.sleep(50)
    expect(evaluateCalls).toHaveLength(1)
  })

  test('reloadPage reports cancellation instead of a dispatch deadline when Page.enable hangs', async () => {
    const { context, cancel } = createCancellableContext()
    const { pageInput, debuggerCalls } = createNavigateHarness({ hangEnable: true })

    const pending = pageInput.reloadPage(1, { timeoutMs: 300, commandContext: context })
    await Bun.sleep(30)
    cancel()

    // 没有 abort 直通时这里会等到硬截止，报 CDP_DEADLINE_EXCEEDED
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(debuggerCalls).toEqual(['Page.enable'])
  })

  test('reloadPage shrinks the commit wait to the remaining relay budget', async () => {
    const operation = createOperationContext(
      'navigate-wait-test',
      new Date(Date.now() + 2000).toISOString(),
    )
    const { pageInput } = createNavigateHarness({ commit: false })
    const startedAt = Date.now()
    try {
      const result = await pageInput.reloadPage(1, {
        timeoutMs: 10000,
        waitUntil: 'commit',
        commandContext: operation.context,
      })
      expect(result).toMatchObject({
        outcome: 'partial',
        phase: 'commit',
        committed: false,
      })
      expect(Date.now() - startedAt).toBeLessThan(1800)
    } finally {
      operation.dispose()
    }
  })

  test('reloadPage returns partial when a hung dispatch reaches the relay deadline', async () => {
    const operation = createOperationContext(
      'navigate-wait-test',
      new Date(Date.now() + 1500).toISOString(),
    )
    const { pageInput } = createNavigateHarness({ hangDispatch: true })
    const startedAt = Date.now()
    try {
      const result = await pageInput.reloadPage(1, {
        timeoutMs: 10000,
        waitUntil: 'domcontentloaded',
        commandContext: operation.context,
      })
      expect(result).toMatchObject({
        outcome: 'partial',
        phase: 'commit',
        committed: false,
      })
      expect(Date.now() - startedAt).toBeLessThan(1500)
    } finally {
      operation.dispose()
    }
  })

  test('reloadPage returns partial when a hung evaluate reaches the relay deadline', async () => {
    const operation = createOperationContext(
      'navigate-wait-test',
      new Date(Date.now() + 1500).toISOString(),
    )
    const { pageInput } = createNavigateHarness({ hangEvaluate: true })
    const startedAt = Date.now()
    try {
      const result = await pageInput.reloadPage(1, {
        timeoutMs: 10000,
        waitUntil: 'domcontentloaded',
        commandContext: operation.context,
      })
      expect(result).toMatchObject({
        outcome: 'partial',
        phase: 'settle',
        committed: true,
        settled: false,
      })
      expect(Date.now() - startedAt).toBeLessThan(1500)
    } finally {
      operation.dispose()
    }
  })

  test('reloadPage returns a settle partial instead of exceeding the relay budget', async () => {
    const operation = createOperationContext(
      'navigate-wait-test',
      new Date(Date.now() + 2000).toISOString(),
    )
    const { pageInput } = createNavigateHarness({ hangEvaluate: true })
    const startedAt = Date.now()
    try {
      const result = await pageInput.reloadPage(1, {
        timeoutMs: 10000,
        waitUntil: 'domcontentloaded',
        commandContext: operation.context,
      })
      expect(result).toMatchObject({
        outcome: 'partial',
        phase: 'settle',
        committed: true,
        settled: false,
      })
      expect(Date.now() - startedAt).toBeLessThan(1800)
    } finally {
      operation.dispose()
    }
  })

  test('an uncancelled context still completes reload and navigate normally', async () => {
    const { context } = createCancellableContext()

    const reloadHarness = createNavigateHarness()
    await expect(
      reloadHarness.pageInput.reloadPage(1, {
        timeoutMs: 5000,
        waitUntil: 'domcontentloaded',
        commandContext: context,
      }),
    ).resolves.toMatchObject({
      reloaded: true,
      outcome: 'completed',
      committed: true,
      settled: true,
    })

    const navigateHarness = createNavigateHarness()
    await expect(
      navigateHarness.pageInput.navigateTo(1, 'https://new.example.com', {
        timeoutMs: 5000,
        commandContext: context,
      }),
    ).resolves.toMatchObject({ outcome: 'completed', phase: 'settle', settled: true })
  })
})
