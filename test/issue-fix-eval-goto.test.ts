import { describe, expect, test } from 'bun:test'
import { createCodedError } from '../extension/background/errors.js'
import { createPageEvaluation } from '../extension/background/page-evaluation.js'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { ErrorWithCode } from '../extension/background/error-types.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  GetTargetTab,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import { mapDiagnoseCause, withDiagnosePointer } from '../src/core/diagnose.js'
import { describeErrorCode } from '../src/core/error-actions.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stub, stubGetFrameExecutionContext, stubTab } from './test-doubles.js'

function evaluateWithException(description: string, withStack = true) {
  const { evaluateInTabContext } = createPageEvaluation({
    getFrameExecutionContext: stubGetFrameExecutionContext({
      tab: stubTab(1),
      executionContextId: 1,
      worldFromCache: false,
      worldCacheKey: null,
    }),
    sendDebuggerCommand: stub<SendDebuggerCommand>(async () => ({
      result: {},
      exceptionDetails: {
        exception: { description },
        ...(withStack
          ? {
              stackTrace: {
                callFrames: [{ functionName: 'eval', url: '', lineNumber: 1, columnNumber: 1 }],
              },
            }
          : {}),
      },
    })),
    clearWorldContext: () => {},
  })
  return evaluateInTabContext(1, 'script')
}

async function captureError(promise: Promise<unknown>): Promise<ErrorWithCode> {
  try {
    await promise
  } catch (error) {
    return error as ErrorWithCode
  }
  throw new Error('expected the promise to reject')
}

function createEvalPageInput(options: {
  compileFails: boolean
  evaluate: (callIndex: number) => unknown
}) {
  const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
  const pageInput = createPageInputDomain(
    stub<PageInputDependencies>({
      getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string, evalOptions?: Record<string, unknown>) => {
          calls.push({ expression, options: evalOptions })
          return await options.evaluate(calls.length - 1)
        },
      ),
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async () =>
        options.compileFails ? { exceptionDetails: {} } : {},
      ),
    }),
  )
  return { pageInput, calls }
}

describe('Issue 2: eval syntax error hints', () => {
  test('a wrapper-stacked SyntaxError hints at shell $ expansion and --stdin/--file', async () => {
    const error = await captureError(evaluateWithException("SyntaxError: Unexpected token ';'"))
    expect(error.code).toBe('PAGE_EVALUATION_EXCEPTION')
    expect(error.hasRuntimeStack).toBe(true)
    const action = error.suggestedAction ?? ''
    expect(action).not.toContain('not a shell escaping issue')
    expect(action).toContain('Check the original script')
    expect(action).toContain('$')
    expect(action).toContain('$options')
    expect(action).toContain('--stdin')
    expect(action).toContain('--file')
    expect(action).toContain('heredoc')
    expect(action).toContain('PowerShell')
  })

  test('JSON.parse SyntaxErrors keep the JSON-specific not-a-shell-escaping guidance', async () => {
    for (const description of [
      `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
      'SyntaxError: Unexpected end of JSON input',
      'SyntaxError: Unexpected token < in JSON at position 0',
    ]) {
      const error = await captureError(evaluateWithException(description))
      const action = error.suggestedAction ?? ''
      expect(action).toContain('not a shell escaping issue')
      expect(action).toContain('r.text()')
    }
  })

  test('Unexpected end of input is treated as a JS syntax error rather than JSON', async () => {
    const error = await captureError(evaluateWithException('SyntaxError: Unexpected end of input'))
    const action = error.suggestedAction ?? ''
    expect(action).not.toContain('not a shell escaping issue')
    expect(action).toContain('--stdin')
    expect(action).toContain('--file')
  })

  test('runtime TypeError with a stack keeps runtime guidance without --file/--stdin', async () => {
    const error = await captureError(
      evaluateWithException("TypeError: Cannot read properties of undefined (reading 'get')"),
    )
    const action = error.suggestedAction ?? ''
    expect(action).toContain('runtime stack present')
    expect(action).not.toContain('--file')
    expect(action).not.toContain('--stdin')
  })

  test('evaluateScript marks a compile-failed script with a shell-expansion hint and compile details', async () => {
    const failure = createCodedError(
      "page evaluation failed: SyntaxError: Unexpected token ';'",
      'PAGE_EVALUATION_EXCEPTION',
      { hasRuntimeStack: false },
    )
    const { pageInput, calls } = createEvalPageInput({
      compileFails: true,
      evaluate: () => {
        throw failure
      },
    })

    const error = await captureError(pageInput.evaluateScript(1, 'const x = ;', null))
    expect(error.code).toBe('PAGE_EVALUATION_EXCEPTION')
    expect(error.suggestedAction ?? '').toContain('Check the original script')
    expect(error.suggestedAction ?? '').toContain('--stdin')
    expect(error.suggestedAction ?? '').toContain('--file')
    expect(error.suggestedAction ?? '').toContain('$options')
    expect(error.suggestedAction ?? '').toContain('heredoc')
    expect(error.suggestedAction ?? '').toContain('PowerShell')
    expect(error.details).toMatchObject({ syntaxError: true, compileFailed: true })
    // direct eval → replMode → async IIFE 全部失败于解析阶段
    expect(calls).toHaveLength(3)
  })

  test('evaluateScript keeps fallback order for top-level await when classic compile fails', async () => {
    const parseFailure = createCodedError(
      'page evaluation failed: SyntaxError: await is only valid in async functions',
      'PAGE_EVALUATION_EXCEPTION',
      { hasRuntimeStack: false },
    )
    const { pageInput, calls } = createEvalPageInput({
      compileFails: true,
      evaluate: (callIndex) => {
        if (callIndex === 0) throw parseFailure
        return { value: 42 }
      },
    })

    await expect(pageInput.evaluateScript(1, 'await Promise.resolve(42)', null)).resolves.toBe(42)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.options?.replMode).toBe(true)
  })

  test('evaluateScript does not rewrite a runtime SyntaxError that compiled as classic', async () => {
    const runtimeFailure = createCodedError(
      'page evaluation failed: SyntaxError: missing ) after argument list',
      'PAGE_EVALUATION_EXCEPTION',
      { hasRuntimeStack: true },
    )
    const { pageInput, calls } = createEvalPageInput({
      compileFails: false,
      evaluate: () => {
        throw runtimeFailure
      },
    })

    const error = await captureError(
      pageInput.evaluateScript(1, 'throw new SyntaxError("missing ) after argument list")', null),
    )
    expect(calls).toHaveLength(1)
    expect(error.suggestedAction).toBeUndefined()
    expect(error.details).toBeUndefined()
  })

  test('PAGE_EVALUATION_EXCEPTION action mentions --stdin/--file for inline scripts with $', () => {
    const action = describeErrorCode('PAGE_EVALUATION_EXCEPTION')?.action ?? ''
    expect(action).toContain('--stdin')
    expect(action).toContain('--file')
    expect(action).toContain('$')
    expect(action).toContain('$options')
  })
})

function createNavigateHarness(
  options: {
    navigateResponse?: unknown
    commit?: boolean
    tabUrl?: string
    tabUrlAfterNavigate?: string
  } = {},
) {
  const state = createExtensionState(9222)
  let currentTab = {
    id: 1,
    url: options.tabUrl ?? 'https://example.com',
    title: 'old page',
    status: 'complete',
  }
  const evaluateCalls: string[] = []
  const pageInput = createPageInputDomain({
    state,
    getTargetTab: stub<GetTargetTab>(async () => ({ ...currentTab })),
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
        evaluateCalls.push(expression)
        const value = expression.includes('document.readyState')
          ? ('complete' as TValue)
          : ({ available: true, count: 0 } as TValue)
        return { tab: stubTab(1), response: { result: {} }, value }
      },
    ),
    sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
      if (method === 'Page.navigate') {
        if (options.commit !== false) {
          state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
        }
        if (options.tabUrlAfterNavigate !== undefined) {
          currentTab = { ...currentTab, url: options.tabUrlAfterNavigate }
        }
        return options.navigateResponse
      }
      return undefined
    }),
    updateTab: async () => {},
    reloadTab: async () => {},
  })
  return { pageInput, evaluateCalls }
}

describe('Issue 3: navigation commit warnings, meta.url and diagnose hints', () => {
  test('Page.navigate errorText short-circuits the commit wait and reports navigationError', async () => {
    const { pageInput, evaluateCalls } = createNavigateHarness({
      navigateResponse: { frameId: 'f1', errorText: 'net::ERR_PROXY_CONNECTION_FAILED' },
      commit: false,
      tabUrl: 'about:blank',
    })
    const startedAt = Date.now()
    const result = await pageInput.navigateTo(1, 'http://127.0.0.1:8080/', { timeoutMs: 10_000 })
    // 不能空等整个 10s commit 预算
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(result).toMatchObject({
      outcome: 'partial',
      phase: 'commit',
      committed: false,
      navigationError: 'net::ERR_PROXY_CONNECTION_FAILED',
      observedUrl: 'about:blank',
      settleReason: 'navigation never committed',
    })
    expect(evaluateCalls).toHaveLength(0)
    const warnings = result.warnings as string[]
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings[0]).toContain('net::ERR_PROXY_CONNECTION_FAILED')
    const action = String(result.suggestedAction)
    expect(action).toContain('proxy get')
    expect(action).toContain('PAC')
    expect(action).toContain('127.0.0.1/localhost')
    expect(action).toContain('session')
  })

  test('uncommitted navigation to about:blank carries warnings and PAC guidance', async () => {
    const { pageInput } = createNavigateHarness({ commit: false, tabUrl: 'about:blank' })
    const result = await pageInput.navigateTo(1, 'http://127.0.0.1:8080/', { timeoutMs: 150 })
    expect(result).toMatchObject({
      outcome: 'partial',
      phase: 'commit',
      committed: false,
      observedUrl: 'about:blank',
      settleReason: 'navigation never committed',
    })
    const warnings = result.warnings as string[]
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings[0]).toContain(
      'Navigation did not commit to the target URL within the wait budget',
    )
    expect(warnings[0]).toContain('about:blank')
    const action = String(result.suggestedAction)
    expect(action).toContain('tab list')
    expect(action).toContain('proxy get')
    expect(action).toContain('PAC')
    expect(action).toContain('session')
  })

  test('uncommitted navigation with unobserved URL still warns and names proxy get', async () => {
    const { pageInput } = createNavigateHarness({
      commit: false,
      tabUrl: 'https://example.com',
      tabUrlAfterNavigate: '',
    })
    const result = await pageInput.navigateTo(1, 'http://127.0.0.1:8080/', { timeoutMs: 150 })
    expect(result).toMatchObject({
      outcome: 'partial',
      phase: 'commit',
      committed: false,
      observedUrl: null,
    })
    const warnings = result.warnings as string[]
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings[0]).toContain('unavailable')
    expect(String(result.suggestedAction)).toContain('proxy get')
  })

  test('committed redirect and same-document navigations do not add uncommitted warnings', async () => {
    const redirect = createNavigateHarness({
      tabUrl: 'https://example.com',
      tabUrlAfterNavigate: 'https://redirected.example.com/final',
    })
    const redirectResult = await redirect.pageInput.navigateTo(1, 'https://example.com', {
      timeoutMs: 1000,
      waitUntil: 'commit',
    })
    expect(redirectResult).toMatchObject({ outcome: 'completed', committed: true })
    expect(redirectResult).not.toHaveProperty('warnings')
    expect(redirectResult).not.toHaveProperty('suggestedAction')

    const hash = createNavigateHarness({
      tabUrl: 'https://example.com',
      tabUrlAfterNavigate: 'https://example.com/#/target',
    })
    const hashResult = await hash.pageInput.navigateTo(1, 'https://example.com/#/target', {
      timeoutMs: 1000,
      domQuietMs: 1,
    })
    expect(hashResult).toMatchObject({
      outcome: 'completed',
      committed: true,
      navigationType: 'same-document',
    })
    expect(hashResult).not.toHaveProperty('warnings')
  })

  test('uncommitted goto meta.url never pretends the requested target URL was reached', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async () => stubTab(1, { url: 'about:blank' }),
      navigateTo: async () => ({
        tabId: 1,
        url: 'http://127.0.0.1:1',
        requestedUrl: 'http://127.0.0.1:1',
        outcome: 'partial',
        phase: 'commit',
        committed: false,
        settled: false,
        observedUrl: null,
        settleReason: 'navigation never committed',
      }),
    })
    const result = (await router.handleCommand({
      command: 'goto',
      args: { tabId: 1, url: 'http://127.0.0.1:1' },
    })) as { meta: { url: string | null } }
    expect(result.meta.url).toBe('about:blank')
    expect(result.meta.url).not.toBe('http://127.0.0.1:1')

    const observedRouter = createMinimalRouter({
      getTargetTab: async () => stubTab(1, { url: 'https://stale.example.com' }),
      navigateTo: async () => ({
        tabId: 1,
        url: 'http://127.0.0.1:1',
        outcome: 'partial',
        phase: 'commit',
        committed: false,
        settled: false,
        observedUrl: 'chrome-error://chromewebdata/',
      }),
    })
    const observedResult = (await observedRouter.router.handleCommand({
      command: 'goto',
      args: { tabId: 1, url: 'http://127.0.0.1:1' },
    })) as { meta: { url: string | null } }
    expect(observedResult.meta.url).toBe('chrome-error://chromewebdata/')
  })

  test('successful goto still uses the fresh result url for meta', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async () => stubTab(1, { url: 'https://stale.example.com' }),
    })
    const result = (await router.handleCommand({
      command: 'goto',
      args: { tabId: 1, url: 'https://new.example.com' },
    })) as { meta: { url: string | null } }
    expect(result.meta.url).toBe('https://new.example.com')
  })

  const LOADING_TAB = [
    {
      id: 1,
      handle: 't1',
      title: 'Local service',
      url: 'http://127.0.0.1:8080/',
      pendingUrl: 'http://127.0.0.1:8080/',
      active: true,
      pinned: false,
      status: 'loading',
      windowId: 1,
    },
  ]
  const COMPLETE_TAB = [
    {
      id: 1,
      handle: 't1',
      title: 'Local service',
      url: 'http://127.0.0.1:8080/',
      active: true,
      pinned: false,
      status: 'complete',
      windowId: 1,
    },
  ]

  test('diagnose adds PAC/proxy hints and tab loading state for a pending goto', async () => {
    const { router } = createMinimalRouter({
      listTabs: async () => LOADING_TAB,
      navigateTo: async () => ({
        tabId: 1,
        url: 'http://127.0.0.1:8080/',
        outcome: 'partial',
        phase: 'commit',
        committed: false,
        settled: false,
        observedUrl: 'about:blank',
        settleReason: 'navigation never committed',
      }),
    })
    await router.handleCommand({
      command: 'goto',
      id: 'cmd-goto-loading',
      args: { tabId: 1, url: 'http://127.0.0.1:8080/' },
    })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-goto-loading' },
    })) as { current: Record<string, unknown>; hints?: string[] }
    expect(report.current).toMatchObject({
      available: true,
      tabStatus: 'loading',
      pendingUrl: 'http://127.0.0.1:8080/',
    })
    const hint = (report.hints ?? []).join(' ')
    expect(hint).toContain('Navigation may still be pending or not committed')
    expect(hint).toContain('proxy get')
    expect(hint).toContain('PAC')
    expect(hint).toContain('127.0.0.1')
    expect(hint).toContain('localhost')
    expect(hint).toContain('tab list')
  })

  test('diagnose adds PAC/proxy hints for a goto that hit an attach timeout', async () => {
    const { router } = createMinimalRouter({
      listTabs: async () => COMPLETE_TAB,
      navigateTo: async () => {
        const error = new Error('attach got no CDP response for Page.navigate') as Error & {
          code?: string
        }
        error.code = 'CDP_DEADLINE_EXCEEDED'
        throw error
      },
    })
    await expect(
      router.handleCommand({
        command: 'goto',
        id: 'cmd-goto-attach',
        args: { tabId: 1, url: 'http://127.0.0.1:8080/' },
      }),
    ).rejects.toMatchObject({ code: 'CDP_DEADLINE_EXCEEDED' })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-goto-attach' },
    })) as { current: Record<string, unknown>; hints?: string[] }
    expect(report.current).toMatchObject({
      available: true,
      tabStatus: 'complete',
      pendingUrl: null,
    })
    const hint = (report.hints ?? []).join(' ')
    expect(hint).toContain('attach timeout / CDP deadline')
    expect(hint).toContain('proxy get')
    expect(hint).toContain('PAC')
  })

  test('diagnose does not add navigation hints for unrelated click failures', async () => {
    const { router } = createMinimalRouter({ listTabs: async () => COMPLETE_TAB })
    await expect(
      router.handleCommand({
        command: 'click',
        id: 'cmd-click-missing',
        args: { tabId: 1, selector: '#missing' },
      }),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-click-missing' },
    })) as { hints?: string[] }
    expect(report).not.toHaveProperty('hints')
  })

  test('diagnose hints do not change the DiagnoseCause mapping', () => {
    expect(mapDiagnoseCause('CDP_DEADLINE_EXCEEDED')).toBe('unknown')
    expect(mapDiagnoseCause('NAVIGATION_FAILED')).toBe('unknown')
    expect(mapDiagnoseCause('COMMAND_DEADLINE_EXCEEDED')).toBe('unknown')
    expect(mapDiagnoseCause('ELEMENT_NOT_FOUND')).toBe('not_rendered')
    const details = withDiagnosePointer(
      {},
      { commandId: 'cmd_1', code: 'CDP_DEADLINE_EXCEEDED', command: 'goto' },
    ) as Record<string, unknown>
    expect(details.cause).toBe('unknown')
  })
})
