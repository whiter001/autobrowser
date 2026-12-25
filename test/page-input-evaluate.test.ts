import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import { createDebuggerCommandSender } from '../extension/background/debugger-command.js'
import { createPageEvaluation } from '../extension/background/page-evaluation.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  GetFrameExecutionContext,
  ResolveElementSelectorForTab,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import {
  stub,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'
import { createCancellableContext, createPageInput } from './fixtures/page-input-helpers.js'

function inputGate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

function createProductionDispatchInput(stage: string, cancel: () => void = () => {}) {
  const entered = inputGate()
  const gate = inputGate()
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  let lookups = 0
  let attaches = 0
  const getFrameExecutionContext = stub<GetFrameExecutionContext>(async () => {
    lookups++
    if ((stage === 'frame' && lookups === 1) || (stage === 'retry-frame' && lookups === 2)) {
      entered.release()
      await gate.promise
    }
    return {
      tab: { id: 1 },
      executionContextId: lookups,
      worldFromCache: true,
      worldCacheKey: '1:f',
    }
  })
  const ensureDebuggerAttached = async () => {
    attaches++
    if ((stage === 'attach' && attaches === 1) || (stage === 'retry-attach' && attaches === 2)) {
      entered.release()
      await gate.promise
    }
  }
  const sendRawDebuggerCommand = async (
    _tab: number,
    method: string,
    params: Record<string, unknown>,
  ) => {
    calls.push({ method, params })
    if (stage.startsWith('retry-') && calls.length === 1) {
      if (stage === 'retry-error') {
        entered.release()
        await gate.promise
      }
      throw new Error('Cannot find context with specified id')
    }
    if (
      (stage === 'key-cleanup' && params.type === 'keyDown') ||
      (stage === 'mouse-cleanup' && params.type === 'mouseMoved')
    )
      cancel()
    return { result: { value: { found: true, x: 10, y: 20, width: 10, height: 10 } } }
  }
  const { sendDebuggerCommand } = createDebuggerCommandSender({
    ensureDebuggerAttached,
    sendRawDebuggerCommand: stub<SendDebuggerCommand>(sendRawDebuggerCommand),
  })
  const production: Pick<
    Parameters<typeof createPageInputDomain>[0],
    'evaluateInTabContext' | 'sendDebuggerCommand'
  > = {
    sendDebuggerCommand,
    ...createPageEvaluation({
      getFrameExecutionContext,
      sendDebuggerCommand,
      clearWorldContext: () => {},
    }),
  }
  const pageInput = createPageInputDomain({
    state: createExtensionState(1),
    getTargetTab: async () => stubTab(1),
    resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
      async (_tab: unknown, selector: string) => ({ tab: { id: 1 }, resolvedSelector: selector }),
    ),
    resolveFrameTarget: stubResolveFrameTarget({}),
    getFrameExecutionContext,
    ...production,
  })
  return { pageInput, calls, entered, gate, production, lookups: () => lookups }
}

describe('production evaluate and debugger dispatch cancellation gates', () => {
  for (const stage of ['frame', 'attach', 'retry-frame', 'retry-attach', 'retry-error']) {
    for (const action of ['type', 'fill', 'scroll', 'click', 'hover', 'scrollIntoView'] as const) {
      test(`${action} sends no new business CDP after cancellation during ${stage}`, async () => {
        const { context, cancel } = createCancellableContext()
        const h = createProductionDispatchInput(stage)
        const pending =
          action === 'type'
            ? h.pageInput.typeIntoSelector(1, '#x', 'text', '#frame', true, context)
            : action === 'fill'
              ? h.pageInput.fillFields(1, [{ selector: '#x', value: 'v' }], '#frame', context)
              : action === 'scroll'
                ? h.pageInput.scrollElement(1, '#x', 0, 100, '#frame', context)
                : action === 'click'
                  ? h.pageInput.clickSelector(1, '#x', '#frame', 1000, context)
                  : action === 'hover'
                    ? h.pageInput.hoverElement(1, '#x', '#frame', context)
                    : h.pageInput.scrollIntoViewSelector(1, '#x', '#frame', context)
        await h.entered.promise
        const alreadySent = h.calls.length
        cancel()
        h.gate.release()
        await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
        expect(h.calls).toHaveLength(alreadySent)
        expect(alreadySent).toBe(stage.startsWith('retry-') ? 1 : 0)
        if (stage === 'retry-error') expect(h.lookups()).toBe(1)
        for (const call of h.calls) {
          expect(call.params).not.toHaveProperty('commandContext')
          expect(call.params).not.toHaveProperty('frameSelector')
        }
      })
    }
  }

  test('direct insertText is stopped during debugger attach', async () => {
    const { context, cancel } = createCancellableContext()
    const h = createProductionDispatchInput('attach')
    const pending = h.pageInput.insertTextSequentially(1, 'a'.repeat(120), context)
    await h.entered.promise
    cancel()
    h.gate.release()
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(h.calls).toEqual([])
  })

  test('successful evaluate strips extension options and preserves CDP options', async () => {
    const { context } = createCancellableContext()
    const h = createProductionDispatchInput('success')
    await h.production.evaluateInTabContext(1, '1', {
      commandContext: context,
      frameSelector: '#frame',
      timeoutMs: 42,
      userGesture: true,
    })
    expect(h.calls).toEqual([
      {
        method: 'Runtime.evaluate',
        params: {
          expression: '1',
          awaitPromise: true,
          returnByValue: true,
          timeout: 42,
          contextId: 1,
          userGesture: true,
        },
      },
    ])
  })

  test('distinguishes invalid CSS selectors from JavaScript syntax errors', async () => {
    const evaluateWithException = async (description: string) => {
      const { evaluateInTabContext } = createPageEvaluation({
        getFrameExecutionContext: stubGetFrameExecutionContext({
          tab: stubTab(1),
          executionContextId: 1,
          worldFromCache: false,
          worldCacheKey: null,
        }),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async () => ({
          result: {},
          exceptionDetails: { exception: { description } },
        })),
        clearWorldContext: () => {},
      })
      return evaluateInTabContext(1, 'document.querySelectorAll("invalid")')
    }

    await expect(
      evaluateWithException(
        "SyntaxError: Failed to execute 'querySelectorAll' on 'Document': 'a[href*=/status/]' is not a valid selector.",
      ),
    ).rejects.toMatchObject({
      code: 'PAGE_EVALUATION_EXCEPTION',
      suggestedAction: expect.stringMatching(
        /the page rejected a CSS selector.*eval --stdin.*shell, JavaScript, and CSS quoting separate/s,
      ),
    })
    await expect(evaluateWithException('SyntaxError: Unexpected token ;')).rejects.toMatchObject({
      code: 'PAGE_EVALUATION_EXCEPTION',
      suggestedAction: expect.stringContaining('Check the original script'),
    })
  })

  test('does not blame shell escaping for runtime JSON.parse failures on HTML responses', async () => {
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
          exception: {
            description: `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
          },
          stackTrace: {
            callFrames: [{ functionName: 'eval', url: '', lineNumber: 1, columnNumber: 1 }],
          },
        },
      })),
      clearWorldContext: () => {},
    })

    let caught: unknown
    try {
      await evaluateInTabContext(1, 'fetch("/api").then(r => r.json())')
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'PAGE_EVALUATION_EXCEPTION', hasRuntimeStack: true })
    const action = (caught as { suggestedAction?: string }).suggestedAction || ''
    expect(action).toContain('not a shell escaping issue')
    expect(action).toContain('r.text()')
    expect(action).not.toContain('avoid shell escaping issues')

    const { evaluateInTabContext: evalGeneric } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: false,
        worldCacheKey: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async () => ({
        result: {},
        exceptionDetails: {
          exception: {
            description: "TypeError: Cannot read properties of undefined (reading 'get')",
          },
          stackTrace: {
            callFrames: [{ functionName: 'eval', url: '', lineNumber: 2, columnNumber: 5 }],
          },
        },
      })),
      clearWorldContext: () => {},
    })
    let genericCaught: unknown
    try {
      await evalGeneric(1, 'window.ytcfg.get("INNERTUBE_API_KEY")')
    } catch (error) {
      genericCaught = error
    }
    const genericAction = (genericCaught as { suggestedAction?: string })?.suggestedAction || ''
    expect(genericAction).toContain('runtime stack present')
    expect(genericAction).not.toContain('avoid shell escaping issues')
    expect(genericAction).not.toContain('--file')
    expect(genericAction).not.toContain('--stdin')

    for (const message of [
      'SyntaxError: Unexpected end of JSON input',
      'SyntaxError: Unexpected token < in JSON at position 0',
    ]) {
      const { evaluateInTabContext: evalEmpty } = createPageEvaluation({
        getFrameExecutionContext: stubGetFrameExecutionContext({
          tab: stubTab(1),
          executionContextId: 1,
          worldFromCache: false,
          worldCacheKey: null,
        }),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async () => ({
          result: {},
          exceptionDetails: {
            exception: { description: message },
            stackTrace: {
              callFrames: [{ functionName: 'eval', url: '', lineNumber: 1, columnNumber: 1 }],
            },
          },
        })),
        clearWorldContext: () => {},
      })
      let emptyCaught: unknown
      try {
        await evalEmpty(1, 'fetch("/api").then(r => r.json())')
      } catch (error) {
        emptyCaught = error
      }
      expect((emptyCaught as { suggestedAction?: string }).suggestedAction).toContain(
        'not a shell escaping issue',
      )
    }
  })

  test('maps navigation-destroyed evaluation contexts to a dedicated error', async () => {
    const evaluateWithTransportError = async (message: string) => {
      const { evaluateInTabContext } = createPageEvaluation({
        getFrameExecutionContext: stubGetFrameExecutionContext({
          tab: stubTab(1),
          executionContextId: null,
          worldFromCache: false,
          worldCacheKey: null,
        }),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async () => {
          throw new Error(message)
        }),
        clearWorldContext: () => {},
      })
      return evaluateInTabContext(1, '1 + 1')
    }

    for (const message of [
      '{"code":-32000,"message":"Inspected target navigated or closed"}',
      'Cannot find context with specified id',
    ]) {
      await expect(evaluateWithTransportError(message)).rejects.toMatchObject({
        code: 'EVAL_CONTEXT_DESTROYED',
        suggestedAction: expect.stringContaining('then rerun eval'),
      })
      await expect(evaluateWithTransportError(message)).rejects.toThrow(
        'page evaluation context was destroyed by navigation or tab closure',
      )
    }
  })

  test('stale isolated world retries before mapping context destruction', async () => {
    const calls: Array<{ expression: string; contextId?: number | undefined }> = []
    const cleared: string[] = []
    let lookups = 0
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stub<GetFrameExecutionContext>(async () => {
        lookups++
        return {
          tab: { id: 1 },
          executionContextId: lookups,
          worldFromCache: lookups === 1,
          worldCacheKey: '1:frame',
        }
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(
        async (_tabId: number, _method: string, params: Record<string, unknown>) => {
          calls.push({
            expression: String((params as { expression?: string }).expression),
            contextId: (params as { contextId?: number }).contextId,
          })
          if (calls.length === 1) throw new Error('Cannot find context with specified id')
          return { result: { value: 42 } }
        },
      ),
      clearWorldContext: (key) => cleared.push(key),
    })

    await expect(evaluateInTabContext(1, '6 * 7', { frameSelector: '#f' })).resolves.toMatchObject({
      value: 42,
    })
    expect(calls.map((call) => call.contextId)).toEqual([1, 2])
    expect(cleared).toEqual(['1:frame'])
  })

  test('maps a repeated stale isolated world failure after the retry', async () => {
    let calls = 0
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: true,
        worldCacheKey: '1:frame',
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async () => {
        calls++
        throw new Error('Cannot find context with specified id')
      }),
      clearWorldContext: () => {},
    })

    await expect(evaluateInTabContext(1, '1 + 1')).rejects.toMatchObject({
      code: 'EVAL_CONTEXT_DESTROYED',
    })
    expect(calls).toBe(2)
  })

  test('a hung Runtime.evaluate returns EVALUATION_TIMEOUT and terminates exactly once', async () => {
    const calls: string[] = []
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: false,
        worldCacheKey: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
        calls.push(method)
        // evaluate 与 terminateExecution 都永不回执：看门狗不能等 terminate 完成
        return await new Promise<never>(() => {})
      }),
      clearWorldContext: () => {},
    })

    const startedAt = Date.now()
    await expect(
      evaluateInTabContext(1, 'await new Promise(() => {})', {
        timeoutMs: 30,
        terminateOnTimeout: true,
      }),
    ).rejects.toMatchObject({
      code: 'EVALUATION_TIMEOUT',
      details: { timeoutMs: 30, elapsedMs: expect.any(Number) },
    })

    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(calls.filter((method) => method === 'Runtime.evaluate')).toHaveLength(1)
    expect(calls.filter((method) => method === 'Runtime.terminateExecution')).toHaveLength(1)
  })

  test('a hung evaluate without terminateOnTimeout rejects but never terminates page JS', async () => {
    const calls: string[] = []
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: false,
        worldCacheKey: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
        calls.push(method)
        return await new Promise<never>(() => {})
      }),
      clearWorldContext: () => {},
    })

    const startedAt = Date.now()
    await expect(
      evaluateInTabContext(1, 'await new Promise(() => {})', { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: 'EVALUATION_TIMEOUT' })

    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(calls.filter((method) => method === 'Runtime.evaluate')).toHaveLength(1)
    expect(calls.filter((method) => method === 'Runtime.terminateExecution')).toHaveLength(0)
  })

  test('a normally completed eval never sends Runtime.terminateExecution', async () => {
    const calls: string[] = []
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: false,
        worldCacheKey: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
        calls.push(method)
        return { result: { value: 42 } }
      }),
      clearWorldContext: () => {},
    })

    await expect(evaluateInTabContext(1, '6 * 7', { timeoutMs: 50 })).resolves.toMatchObject({
      value: 42,
    })
    expect(calls).toEqual(['Runtime.evaluate'])
  })

  test('a non-timeout eval failure never sends Runtime.terminateExecution', async () => {
    const calls: string[] = []
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stubGetFrameExecutionContext({
        tab: stubTab(1),
        executionContextId: 1,
        worldFromCache: false,
        worldCacheKey: null,
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
        calls.push(method)
        throw new Error('boom')
      }),
      clearWorldContext: () => {},
    })

    await expect(evaluateInTabContext(1, '1 + 1', { timeoutMs: 50 })).rejects.toThrow('boom')
    expect(calls).toEqual(['Runtime.evaluate'])
  })

  test('the stale-world retry is also covered by the watchdog', async () => {
    const calls: string[] = []
    let evaluations = 0
    let lookups = 0
    const { evaluateInTabContext } = createPageEvaluation({
      getFrameExecutionContext: stub<GetFrameExecutionContext>(async () => {
        lookups++
        return {
          tab: { id: 1 },
          executionContextId: lookups,
          worldFromCache: true,
          worldCacheKey: '1:frame',
        }
      }),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
        calls.push(method)
        if (method === 'Runtime.terminateExecution') return await new Promise<never>(() => {})
        evaluations++
        if (evaluations === 1) throw new Error('Cannot find context with specified id')
        return await new Promise<never>(() => {})
      }),
      clearWorldContext: () => {},
    })

    await expect(
      evaluateInTabContext(1, 'await new Promise(() => {})', {
        timeoutMs: 30,
        terminateOnTimeout: true,
      }),
    ).rejects.toMatchObject({ code: 'EVALUATION_TIMEOUT' })

    expect(evaluations).toBe(2)
    expect(calls.filter((method) => method === 'Runtime.terminateExecution')).toHaveLength(1)
  })

  for (const stage of ['key-cleanup', 'mouse-cleanup']) {
    test(`${stage} still reaches production dispatch after cancellation`, async () => {
      const { context, cancel } = createCancellableContext()
      const h = createProductionDispatchInput(stage, cancel)
      const pending =
        stage === 'key-cleanup'
          ? h.pageInput.pressKey(1, 'Enter', context)
          : h.pageInput.dragElement(1, '#x', '', null, context)
      await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      const types = h.calls
        .filter((call) => call.method.startsWith('Input.'))
        .map((call) => call.params.type)
      expect(types).toEqual(
        stage === 'key-cleanup'
          ? ['keyDown', 'keyUp']
          : ['mousePressed', 'mouseMoved', 'mouseReleased'],
      )
    })
  }
})

describe('evaluateScript top-level function body compatibility', () => {
  // 直接求值路径把 helper 与脚本合进同一个块作用域（见 buildScopedPageExpression），
  // 脚本不再是整段表达式的结尾，而是被包在块里，所以断言包含关系
  const isolated = (script: string) =>
    `(() => { const args = {};
if (globalThis.location?.href.startsWith('chrome-error://')) return { __autobrowserNavigationFailed: true, url: globalThis.location.href };
return eval(${JSON.stringify(script)}) })()`
  // 间接 eval 在全局作用域执行，连续两次即可复现页面里的"重复声明"现场
  // oxlint-disable-next-line no-eval -- 只有间接 eval 能模拟页面全局执行
  const runInPageScope = (expression: string) => globalThis.eval(expression)
  // 编译检查桩：compiles=false 模拟脚本含顶层 await/return，classic script 编译不过
  const compileMock = (compiles: boolean) => ({
    getFrameExecutionContext: stubGetFrameExecutionContext({
      tab: stubTab(1),
      executionContextId: null,
    }),
    sendDebuggerCommand: stub<SendDebuggerCommand>(async () =>
      compiles ? {} : { exceptionDetails: {} },
    ),
  })
  // 解析失败没有运行期调用栈（hasRuntimeStack=false），运行期异常有栈（=true）
  const parseError = (message: string) =>
    Object.assign(new Error(`page evaluation failed: SyntaxError: ${message}`), {
      hasRuntimeStack: false,
    })
  const runtimeError = (message: string) =>
    Object.assign(new Error(`page evaluation failed: SyntaxError: ${message}`), {
      hasRuntimeStack: true,
    })
  // 求值桩：calls 按顺序记录每次求值的表达式与选项，evaluate 按调用序号决定行为
  const evalHarness = (
    calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }>,
    evaluate: (callIndex: number) => unknown,
    compilesAsClassic: boolean,
  ) => ({
    evaluateInTabContext: stub<EvaluateInTabContext>(
      async (_tabId: unknown, expression: string, options?: Record<string, unknown>) => {
        calls.push({ expression, options })
        return await evaluate(calls.length - 1)
      },
    ),
    ...compileMock(compilesAsClassic),
  })

  test('returns the completion value of a simple expression through the isolated wrapper', async () => {
    let expression = ''
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            expression = source
            return { value: runInPageScope(source) }
          },
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, '6 * 7', null)).resolves.toBe(42)
    expect(expression).toContain(isolated('6 * 7'))
  })

  test('reruns a top-level const script without leaking declarations into the page global', async () => {
    let expression = ''
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            expression = source
            return { value: runInPageScope(source) }
          },
        ),
      }),
    )
    const script =
      'const collected = [1, 2, 3]; var total = collected.length; function pick() { return total }; pick()'

    await expect(pageInput.evaluateScript(1, script, null)).resolves.toBe(3)
    await expect(pageInput.evaluateScript(1, script, null)).resolves.toBe(3)
    expect(expression).toContain(isolated(script))
    expect(runInPageScope('typeof collected')).toBe('undefined')
    expect(runInPageScope('typeof total')).toBe('undefined')
    expect(runInPageScope('typeof pick')).toBe('undefined')
  })

  test('retries an illegal top-level return as an async IIFE', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script = 'return { ok: true }'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex <= 1) throw parseError('Illegal return statement')
            return { value: { ok: true } }
          },
          false,
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, script, null)).resolves.toEqual({ ok: true })
    // direct eval → replMode（同样不接受顶层 return）→ async IIFE
    expect(calls).toHaveLength(3)
    expect(calls[0]?.expression).toContain(isolated(script))
    expect(calls[1]?.options?.replMode).toBe(true)
    expect(calls[2]?.expression).toContain(`(async (args) => {\n${script}\n})({})`)
  })

  test('falls back to async IIFE when a script mixes top-level await and return', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script = 'const result = await Promise.resolve(42);\nreturn result'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex === 0) throw parseError('await is only valid in async functions')
            if (callIndex === 1) throw parseError('Illegal return statement')
            return { value: 42 }
          },
          false,
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, script, null)).resolves.toBe(42)
    expect(calls).toHaveLength(3)
    expect(calls[2]?.expression).toContain(`(async (args) => {\n${script}\n})({})`)
  })

  test('retries top-level await as a replMode evaluation that keeps the completion value', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script = 'const result = await Promise.resolve(42);\nresult'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex === 0) throw parseError('await is only valid in async functions')
            return { value: 42 }
          },
          false,
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, script, null)).resolves.toBe(42)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.expression).toContain(isolated(script))
    // replMode 直接送原始脚本：顶层 await 由 CDP 解析，完成值不再被 async IIFE 吃掉
    expect(calls[1]?.expression).toContain(script)
    expect(calls[1]?.expression).not.toContain('eval(')
    expect(calls[1]?.options?.replMode).toBe(true)
  })

  test('falls back to replMode when a nested top-level await breaks the direct eval parse', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script = 'const body = await (await fetch("/api")).text();\nbody'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex === 0) throw parseError('missing ) after argument list')
            return { value: 'ok' }
          },
          false,
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, script, null)).resolves.toBe('ok')
    expect(calls).toHaveLength(2)
    expect(calls[1]?.expression).toContain(script)
    expect(calls[1]?.expression).not.toContain('eval(')
  })

  test('does not fall back to async IIFE after a replMode runtime error', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script =
      'const r = await Promise.resolve(1);\nthrow new SyntaxError("Illegal return statement")'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex === 0) throw parseError('await is only valid in async functions')
            // replMode 编译通过，但脚本运行期抛出与解析器同款的 SyntaxError
            throw runtimeError('Illegal return statement')
          },
          false,
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, script, null)).rejects.toThrow(
      'Illegal return statement',
    )
    // direct + replMode 执行，共 2 次；不再进入 async IIFE 重放脚本
    expect(calls).toHaveLength(2)
    expect(calls[1]?.options?.replMode).toBe(true)
  })

  test('uses executionContextId for the compile check in an isolated world', async () => {
    const compileParams: Array<Record<string, unknown>> = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          throw parseError('await is only valid in async functions')
        }),
        getFrameExecutionContext: stubGetFrameExecutionContext({
          tab: stubTab(1),
          executionContextId: 9,
        }),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, _method: string, params: Record<string, unknown>) => {
            compileParams.push(params)
            return { exceptionDetails: {} }
          },
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, 'await Promise.resolve(1)', null)).rejects.toThrow()
    // Runtime.compileScript 的上下文参数是 executionContextId，不是 Runtime.evaluate 的 contextId
    expect(compileParams).toHaveLength(1)
    expect(compileParams[0]).toMatchObject({ executionContextId: 9, persistScript: false })
    expect(compileParams[0]).not.toHaveProperty('contextId')
  })

  test('does not retry scripts after a runtime SyntaxError', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            throw new Error(
              'page evaluation failed: SyntaxError: Unexpected token i in JSON at position 0',
            )
          },
        ),
        ...compileMock(true),
      }),
    )

    await expect(pageInput.evaluateScript(1, 'JSON.parse("{")', null)).rejects.toThrow(
      'Unexpected token i in JSON',
    )
    // 运行期错误说明脚本已经执行过，重放会带来副作用
    expect(expressions).toHaveLength(1)
  })

  test('does not retry a script that throws a parser-looking SyntaxError at runtime', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            // 脚本运行期主动抛出与解析器同款的 SyntaxError 文案
            throw new Error('page evaluation failed: SyntaxError: missing ) after argument list')
          },
        ),
        ...compileMock(true),
      }),
    )

    // 脚本能编译成 classic script，说明 direct eval 的失败发生在运行期，脚本已执行过
    await expect(
      pageInput.evaluateScript(1, 'throw new SyntaxError("missing ) after argument list")', null),
    ).rejects.toThrow('missing ) after argument list')
    expect(expressions).toHaveLength(1)
  })

  test('does not retry when the compile check itself fails', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            throw new Error(
              'page evaluation failed: SyntaxError: await is only valid in async functions and the top level bodies of modules',
            )
          },
        ),
        getFrameExecutionContext: async () => {
          throw new Error('tab is gone')
        },
      }),
    )

    await expect(pageInput.evaluateScript(1, 'await Promise.resolve(1)', null)).rejects.toThrow(
      'await is only valid in async functions',
    )
    expect(expressions).toHaveLength(1)
  })

  test('does not retry scripts after other evaluation errors', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            throw new Error('page evaluation failed: ReferenceError: missing is not defined')
          },
        ),
        ...compileMock(true),
      }),
    )

    await expect(pageInput.evaluateScript(1, 'missing', null)).rejects.toThrow(
      'missing is not defined',
    )
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain(isolated('missing'))
  })

  test('enforces an opt-in UTF-8 result size limit without truncating', async () => {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value: '你好' })),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, '"你好"', null, undefined, undefined, 8),
    ).resolves.toBe('你好')
    await expect(
      pageInput.evaluateScript(1, '"你好"', null, undefined, undefined, 9),
    ).resolves.toBe('你好')
    await expect(
      pageInput.evaluateScript(1, '"你好"', null, undefined, undefined, 7),
    ).rejects.toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { bytes: 8, maxResultBytes: 7 },
    })
  })

  test('does not impose a result size limit by default', async () => {
    const value = 'x'.repeat(1024 * 1024)
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value })),
      }),
    )

    await expect(pageInput.evaluateScript(1, 'largeResult', null)).resolves.toBe(value)
  })

  test('exposes injected args to the direct eval path', async () => {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            const value = runInPageScope(source)
            return { value }
          },
        ),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, 'args.keyword', null, undefined, undefined, undefined, {
        args: { keyword: 'shoes' },
      }),
    ).resolves.toBe('shoes')
  })

  test('injects args into all three eval paths without changing the script', async () => {
    const calls: Array<{ expression: string; options?: Record<string, unknown> | undefined }> = []
    const script = 'const result = await Promise.resolve(args.keyword);\nreturn result'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        ...evalHarness(
          calls,
          (callIndex) => {
            if (callIndex === 0) throw parseError('await is only valid in async functions')
            if (callIndex === 1) throw parseError('Illegal return statement')
            return { value: 'shoes' }
          },
          false,
        ),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, script, null, undefined, undefined, undefined, {
        args: { keyword: 'shoes' },
      }),
    ).resolves.toBe('shoes')

    // direct eval 在 wrapper 作用域声明 args，脚本自身的顶层声明仍留在 eval 内层作用域
    expect(calls[0]?.expression).toContain('const args = {"keyword":"shoes"}')
    // replMode 只能在脚本前面补声明，完成值仍是脚本最后一条表达式
    expect(calls[1]?.expression).toContain('const args = {"keyword":"shoes"};')
    expect(calls[1]?.expression).toContain(script)
    // async IIFE 用形参，脚本自己写 const args 也不会撞名
    expect(calls[2]?.expression).toContain('})({"keyword":"shoes"})')
  })

  test('passes args as the second element-function parameter', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '#item',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            expressions.push(source)
            return { value: 'shoes' }
          },
        ),
      }),
    )

    await expect(
      pageInput.evaluateScript(
        1,
        '(el, args) => args.keyword',
        null,
        undefined,
        '#item',
        undefined,
        {
          args: { keyword: 'shoes' },
        },
      ),
    ).resolves.toBe('shoes')
    expect(expressions[0]).toContain('const args = {"keyword":"shoes"}')
    expect(expressions[0]).toContain('(el, args)')
  })

  test('paginates strings by Unicode code point instead of UTF-16 units', async () => {
    const value = 'a😀b🇨🇳c'
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value })),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, 'text', null, undefined, undefined, undefined, {
        offset: 1,
        limit: 2,
      }),
    ).resolves.toEqual({
      value: '😀b',
      pagination: { kind: 'text', offset: 1, limit: 2, total: 6, nextOffset: 3, truncated: true },
    })
  })

  test('paginates arrays by element and returns an empty page past the end', async () => {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value: [1, 2, 3] })),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, 'list', null, undefined, undefined, undefined, { offset: 1 }),
    ).resolves.toEqual({
      value: [2, 3],
      pagination: {
        kind: 'array',
        offset: 1,
        limit: 10_000,
        total: 3,
        nextOffset: null,
        truncated: false,
      },
    })
    await expect(
      pageInput.evaluateScript(1, 'list', null, undefined, undefined, undefined, {
        offset: 9,
        limit: 2,
      }),
    ).resolves.toEqual({
      value: [],
      pagination: {
        kind: 'array',
        offset: 9,
        limit: 2,
        total: 3,
        nextOffset: null,
        truncated: false,
      },
    })
  })

  test('keeps the raw result when pagination is not requested', async () => {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value: 'plain' })),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, 'text', null, undefined, undefined, undefined, {
        args: { keyword: 'x' },
      }),
    ).resolves.toBe('plain')
  })

  test('rejects pagination for non-string, non-array results', async () => {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value: 42 })),
      }),
    )

    await expect(
      pageInput.evaluateScript(1, '6 * 7', null, undefined, undefined, undefined, { limit: 5 }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })

  test('measures the paginated result against maxResultBytes', async () => {
    const value = '😀'.repeat(1000)
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({ value })),
      }),
    )

    // 原值 4000 字节，分页后只回 5 个 code point，应该能通过 512 字节上限
    await expect(
      pageInput.evaluateScript(1, 'text', null, undefined, undefined, 512, { limit: 5 }),
    ).resolves.toMatchObject({ pagination: { total: 1000, nextOffset: 5, truncated: true } })
    await expect(
      pageInput.evaluateScript(1, 'text', null, undefined, undefined, 512),
    ).rejects.toMatchObject({ code: 'EVAL_RESULT_TOO_LARGE' })
  })

  test('refuses to run scripts on a browser error page', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'chrome-error://chromewebdata/' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return { value: 1 }
          },
        ),
      }),
    )

    await expect(pageInput.evaluateScript(1, 'document.title', null)).rejects.toMatchObject({
      code: 'NAVIGATION_FAILED',
      details: { url: 'chrome-error://chromewebdata/' },
      suggestedAction: expect.stringContaining('get url'),
    })
    // 脚本一次都没有送到页面
    expect(expressions).toHaveLength(0)
  })

  test('checks the real location when the tabs API retains the pre-error URL', async () => {
    const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'chrome-error://chromewebdata/' },
    })
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'http://127.0.0.1:1/' }),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return { value: runInPageScope(expression) }
          },
        ),
      }),
    )

    try {
      await expect(
        pageInput.evaluateScript(1, 'globalThis.__autobrowserErrorPageScriptRan = true', null),
      ).rejects.toMatchObject({
        code: 'NAVIGATION_FAILED',
        details: { url: 'chrome-error://chromewebdata/' },
      })
      expect(expressions).toHaveLength(1)
      expect(Reflect.get(globalThis, '__autobrowserErrorPageScriptRan')).toBeUndefined()
    } finally {
      if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation)
      else Reflect.deleteProperty(globalThis, 'location')
      Reflect.deleteProperty(globalThis, '__autobrowserErrorPageScriptRan')
    }
  })
})

describe('evaluateScript bounded result precheck', () => {
  // 稀疏数组：O(1) 建出指定长度的空洞数组，等价于 Array(length)，又不触发 unicorn/no-new-array
  const sparseArray = (length: number): unknown[] => {
    const result: unknown[] = []
    result.length = length
    return result
  }

  test('rejects circular eval results instead of hanging on serialization', async () => {
    const cyclic: Record<string, unknown> = { name: 'vue' }
    cyclic.self = cyclic
    const pageInput = createPageInput(cyclic)

    // detailed 模式（未传 maxResultBytes）同样受保护：预检不依赖显式字节上限
    await expect(pageInput.evaluateScript(1, 'elemStore', null)).rejects.toMatchObject({
      code: 'EVAL_RESULT_UNSERIALIZABLE',
      details: { reason: 'circular' },
    })
    await expect(
      pageInput.evaluateScript(1, 'elemStore', null, undefined, undefined, 32_768),
    ).rejects.toMatchObject({
      code: 'EVAL_RESULT_UNSERIALIZABLE',
      details: { reason: 'circular' },
    })
  })

  test('rejects deeply nested eval results as too complex rather than unserializable', async () => {
    let deep: Record<string, unknown> = { leaf: true }
    for (let index = 0; index < 200; index += 1) deep = { child: deep }
    const pageInput = createPageInput(deep)

    // 嵌套过深的值本身可序列化，只是超过预检深度上限，不能报成「不可序列化」
    await expect(pageInput.evaluateScript(1, 'deep', null)).rejects.toMatchObject({
      code: 'EVAL_RESULT_TOO_COMPLEX',
      details: { reason: 'depth', maxDepth: 128 },
    })
  })

  test('rejects eval results that visit more values than the traversal budget allows', async () => {
    // 稀疏数组只占 O(1) 内存，但遍历要逐个访问 4_000_001 个值；访问预算 4_000_000 必须在这里失败
    const pageInput = createPageInput(sparseArray(4_000_001))
    const error = await pageInput
      .evaluateScript(1, 'hugeArray', null)
      .catch((caught: unknown) => caught)
    const details = (
      error as { details?: { reason?: string; maxVisits?: number; visited?: number } }
    ).details
    expect(error).toMatchObject({ code: 'EVAL_RESULT_TOO_COMPLEX' })
    expect(details?.reason).toBe('visits')
    // 拒绝发生在遍历预算内：预算上限被钉死，避免将来调回会卡死事件循环的量级
    expect(details?.maxVisits).toBe(4_000_000)
    expect(details?.maxVisits).toBeLessThanOrEqual(4_000_000)
    expect(details?.visited).toBe(4_000_001)
  })

  test('rejects BigInt eval results with the dedicated serialization error', async () => {
    const pageInput = createPageInput({ total: 10n })

    await expect(pageInput.evaluateScript(1, 'bigintResult', null)).rejects.toMatchObject({
      code: 'EVAL_RESULT_UNSERIALIZABLE',
      details: { reason: 'bigint' },
    })
  })

  test('keeps accepting normal nested results and still reports explicit byte limits', async () => {
    const pageInput = createPageInput({ province: '江西', timepoints: 24, tags: ['a', 'b'] })

    await expect(pageInput.evaluateScript(1, 'normal', null)).resolves.toEqual({
      province: '江西',
      timepoints: 24,
      tags: ['a', 'b'],
    })
    await expect(
      pageInput.evaluateScript(1, 'normal', null, undefined, undefined, 8),
    ).rejects.toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { maxResultBytes: 8 },
    })
  })

  test('accepts legal large eval results in detailed mode', async () => {
    // 数据抓取类 eval 返回上万行对象数组是典型用法：不能因为访问预算把它们判成不可序列化
    const rows50k = Array.from({ length: 50_000 }, (_, index) => ({ id: index }))
    const value50k = await createPageInput(rows50k).evaluateScript(1, 'rows', null)
    expect(value50k).toHaveLength(50_000)
    expect(JSON.stringify(value50k).length).toBeGreaterThan(600_000)

    const rows12k = Array.from({ length: 12_000 }, (_, index) => ({
      field1: index,
      field2: index,
      field3: index,
      field4: index,
      field5: index,
      field6: index,
      field7: index,
      field8: index,
    }))
    const value12k = await createPageInput(rows12k).evaluateScript(1, 'rows', null)
    expect(value12k).toHaveLength(12_000)
    expect(JSON.stringify(value12k).length).toBeGreaterThan(1_000_000)

    const strings100k = Array.from({ length: 100_000 }, (_, index) => `item-${index}`)
    const value100k = await createPageInput(strings100k).evaluateScript(1, 'items', null)
    expect(value100k).toHaveLength(100_000)
    expect(JSON.stringify(value100k).length).toBeGreaterThan(800_000)
  })

  test('accepts a 150_000-element sparse array under an explicit --max-result-bytes 5000000', async () => {
    // 显式提高字节上限必须真的生效：旧实现里节点上限先于字节预算把 150_000 个 null 判死
    const sparse = sparseArray(150_000)
    const value = await createPageInput(sparse).evaluateScript(
      1,
      'sparse',
      null,
      undefined,
      undefined,
      5_000_000,
    )
    expect(value).toHaveLength(150_000)
    expect(JSON.stringify(value).length).toBe(750_001)
    // detailed 模式（不传字节上限）同样放行
    await expect(createPageInput(sparse).evaluateScript(1, 'sparse', null)).resolves.toHaveLength(
      150_000,
    )
  })

  test('reports a byte budget overflow as EVAL_RESULT_TOO_LARGE, not EVAL_RESULT_TOO_COMPLEX', async () => {
    const pageInput = createPageInput(sparseArray(150_000))

    await expect(
      pageInput.evaluateScript(1, 'sparse', null, undefined, undefined, 100_000),
    ).rejects.toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { maxResultBytes: 100_000 },
    })
  })

  test('reports a detailed-mode hard byte budget overflow as EVAL_RESULT_TOO_LARGE', async () => {
    const value = 'x'.repeat(33 * 1024 * 1024)
    const pageInput = createPageInput(value)

    await expect(pageInput.evaluateScript(1, 'hugeString', null)).rejects.toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { maxResultBytes: 32 * 1024 * 1024 },
    })
  })

  test('says at least when the byte measurement stopped early and stays exact otherwise', async () => {
    // 最后一个键的值还没来得及计入就超预算：bytes 只是下界，措辞必须是 at least
    const truncated = await createPageInput({ a: 1, b: 2 })
      .evaluateScript(1, 'obj', null, undefined, undefined, 10)
      .catch((caught: unknown) => caught)
    expect(truncated).toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      message: expect.stringContaining('at least 12 bytes'),
      details: { bytes: 12, maxResultBytes: 10 },
    })

    // 完整量完才超预算：bytes 是精确值，措辞不能带 at least
    const exact = await createPageInput({ a: 1 })
      .evaluateScript(1, 'obj', null, undefined, undefined, 6)
      .catch((caught: unknown) => caught)
    expect(exact).toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { bytes: 7, maxResultBytes: 6 },
    })
    expect((exact as Error).message).toContain('is 7 bytes')
    expect((exact as Error).message).not.toContain('at least')
  })
})
