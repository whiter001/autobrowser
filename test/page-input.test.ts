import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import { createDebuggerCommandSender } from '../extension/background/debugger-command.js'
import { createPageEvaluation } from '../extension/background/page-evaluation.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  GetFrameExecutionContext,
  ResolveElementSelectorForTab,
  ResolveFrameTarget,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'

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

// 可取消的命令执行上下文：命令队列运行期通过 cancelled 表达取消/超时，
// page-input 在每个新 CDP 副作用之前读取它
function createCancellableContext() {
  const operation = createOperationContext('page-input-test', null)
  return { context: operation.context, cancel: () => operation.cancel('test cancellation') }
}

function createPageInput(evaluateValue: unknown) {
  return createPageInputDomain(
    stub<PageInputDependencies>({
      state: createExtensionState(1),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
        async (_tabId: unknown, selector: unknown) => ({
          tab: { id: 1 },
          resolvedSelector: selector,
        }),
      ),
      resolveFrameTarget: stubResolveFrameTarget({}),
      getFrameExecutionContext: stubGetFrameExecutionContext({}),
      evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
        tab: { id: 1 },
        response: { result: undefined },
        value: evaluateValue,
      })),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
}

function expectElementNotFound(promise: Promise<unknown>, selector: string) {
  const isRef = selector.startsWith('@e')
  return expect(promise).rejects.toMatchObject({
    message: `element not found: ${selector}`,
    code: isRef ? 'STALE_REFERENCE' : 'ELEMENT_NOT_FOUND',
    suggestedAction: expect.stringContaining(isRef ? 'snapshot' : 'selected frame'),
  })
}

describe('page input element not found handling', () => {
  test('fill throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.fillSelector(1, '#missing', 'v', null), '#missing')
  })

  test('fill reports elements that do not accept value', async () => {
    const pageInput = createPageInput({ found: false, reason: 'element does not accept value' })

    await expect(pageInput.fillSelector(1, '#div', 'v', null)).rejects.toThrow(
      'cannot fill #div: element does not accept value',
    )
  })

  test('scroll throws a guided error when the target element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.scrollElement(1, '#missing', 0, 100, null), '#missing')
  })

  test('scroll without a selector keeps scrolling the page', async () => {
    const pageInput = createPageInput({ found: true, scrolled: true })

    await expect(pageInput.scrollElement(1, null, 0, 100, null)).resolves.toMatchObject({
      found: true,
      scrolled: true,
    })
  })

  test('scrollIntoView throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false, reason: 'element not found' })

    await expectElementNotFound(pageInput.scrollIntoViewSelector(1, '#missing', null), '#missing')
  })

  test('getAttribute throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.getAttribute(1, '#missing', 'text', null), '#missing')
  })

  test('getAttribute returns the value when the element exists', async () => {
    const pageInput = createPageInput({ found: true, value: 'hello' })

    await expect(pageInput.getAttribute(1, '#input', 'text', null)).resolves.toEqual({
      found: true,
      value: 'hello',
    })
  })
})

describe('get url/title via tab metadata', () => {
  function createMetadataPageInput() {
    const evaluateCalls: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () =>
          stubTab(1, {
            url: 'http://localhost:5173/#/trade/shenneng/sn-result',
            title: '成交分析',
          }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            evaluateCalls.push(expression)
            return { tab: { id: 1 }, response: { result: 'from-page' }, value: 'from-page' }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput, evaluateCalls }
  }

  test('get url reads the tab URL from the tabs API without evaluating the page', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'url', null)).resolves.toEqual({
      found: true,
      value: 'http://localhost:5173/#/trade/shenneng/sn-result',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('get title reads the tab title from the tabs API without evaluating the page', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'title', null)).resolves.toEqual({
      found: true,
      value: '成交分析',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('get url with a frame selector still evaluates inside that frame', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'url', '#child')).resolves.toEqual({
      found: true,
      value: 'from-page',
    })
    expect(evaluateCalls).toHaveLength(1)
    expect(evaluateCalls[0]).toContain('window.location.href')
  })
})

describe('page input type with submit', () => {
  function createTypePageInput(
    debuggerCalls: Array<{
      method: string
      params?: Record<string, unknown> | undefined
    }>,
    locations: string[] = [],
  ) {
    let locationIndex = 0
    // location.href 用于提交后的导航观察；给定序列用尽后保持最后一个值
    const nextLocation = (): string => {
      const value =
        locations[Math.min(locationIndex, locations.length - 1)] ?? 'https://example.test/'
      locationIndex += 1
      return value
    }
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: expression.includes('location.href')
              ? nextLocation()
              : { found: true, focused: true },
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
            debuggerCalls.push({ method, params })
            return undefined
          },
        ),
      }),
    )
  }

  test('presses Enter after typing when submit is set', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, [
      'https://example.test/',
      'https://example.test/next',
    ])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ found: true, typed: true, submitted: true })
    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    // 分块发送：短文本一次 Insert.insertText 调用（50 字符一块）
    expect(insertTexts).toEqual(['hi'])
    const keyEvents = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => [call.params?.type, call.params?.key])
    expect(keyEvents).toEqual([
      ['keyDown', 'Enter'],
      ['keyUp', 'Enter'],
    ])
  })

  test('reports navigationDetected when the page navigates after Enter', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, [
      'https://example.test/',
      'https://example.test/next',
    ])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ submitted: true, navigationDetected: true })
    expect(result).not.toHaveProperty('suggestedAction')
  })

  test('reports navigationDetected false and advises when the page stays put', async () => {
    // 组件化表单常常不响应 Enter：这里如实回报"没有观察到导航"，
    // 而不是让 submitted:true 把调用方引向错误结论。
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, ['https://example.test/'])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ submitted: true, navigationDetected: false })
    expect(String((result as { suggestedAction?: string }).suggestedAction)).toContain('提交按钮')
    // 真实计时器要等满 1.5s 提交导航观察窗：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('does not press Enter without submit', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls)

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null)

    expect(result).toMatchObject({ found: true, typed: true })
    expect(result).not.toHaveProperty('submitted')
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
  })
})

describe('optional input read-back', () => {
  function controlledInput(mode: 'fill' | 'fill-fallback' | 'type') {
    const node = {
      tagName: 'INPUT',
      type: 'text',
      value: 'old',
      focus: () => undefined,
      matches: (selector: string) => selector === '#field',
      dispatchEvent: () => {
        if (mode === 'fill' || mode === 'fill-fallback')
          setTimeout(() => {
            node.value = 'old'
          }, 0)
        return true
      },
    }
    let reads = 0
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          tab: { id: 1 },
          resolvedSelector: '#field',
        })),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            if (expression.includes('observedValue')) reads += 1
            const result = executePageExpression(expression, { querySelectorAll: () => [node] })
            return { tab: { id: 1 }, value: await result }
          },
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: unknown, method: string) => {
          if (mode === 'type' && method === 'Input.insertText') {
            node.value = 'oldnew'
            setTimeout(() => {
              node.value = 'old'
            }, 0)
          }
          if (mode === 'fill-fallback' && method === 'Input.insertText') {
            node.value = 'new'
          }
          return undefined
        }),
      }),
    )
    return { pageInput, getReads: () => reads }
  }

  test('fill retries once with keyboard replacement after a read-back mismatch', async () => {
    const { pageInput, getReads } = controlledInput('fill-fallback')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      found: true,
      readBack: { expectedValue: 'new', observedValue: 'new', matched: true },
    })
    expect(getReads()).toBeGreaterThan(1)
  })

  test('fill reports a controlled input rollback when keyboard fallback also fails', async () => {
    const { pageInput, getReads } = controlledInput('fill')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      found: true,
      readBack: { expectedValue: 'new', observedValue: 'old', matched: false },
    })
    expect(getReads()).toBeGreaterThan(1)
  })

  test('fill confirms a stable controlled input value', async () => {
    const { pageInput } = controlledInput('type')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      readBack: { expectedValue: 'new', observedValue: 'new', matched: true },
    })
  })

  test('type reports a controlled input rollback against the full expected value', async () => {
    const { pageInput, getReads } = controlledInput('type')
    const result = await pageInput.typeIntoSelector(
      1,
      '#field',
      'new',
      null,
      false,
      undefined,
      'oldnew',
    )
    expect(result).toMatchObject({
      typed: true,
      readBack: { expectedValue: 'oldnew', observedValue: 'old', matched: false },
    })
    expect(getReads()).toBeGreaterThan(0)
  })

  test('omitting read-back preserves the original response and skips observation', async () => {
    const { pageInput, getReads } = controlledInput('fill')
    const result = await pageInput.fillSelector(1, '#field', 'new', null)
    expect(result).not.toHaveProperty('readBack')
    expect(getReads()).toBe(0)
  })
})

describe('Monaco page input', () => {
  function monacoInput({ focused = true, supportsCopy = true, isMac = false } = {}) {
    let model = 'old\nquery'
    let selected = false
    const keys: string[] = []
    const inserts: string[] = []
    const doc = {
      hasFocus: () => focused,
      defaultView: { navigator: { platform: isMac ? 'MacIntel' : 'Win32' } },
      activeElement: null as unknown,
      querySelectorAll: () => [editor, input],
    }
    const editor = {
      matches: (selector: string) => selector === '.monaco-editor',
      closest: () => editor,
      querySelector: () => input,
    }
    const input = {
      matches: (selector: string) => selector === 'textarea.inputarea',
      closest: () => editor,
      ownerDocument: doc,
      value: 'proxy value',
      focus: () => {
        doc.activeElement = input
      },
      getAttribute: () => null,
      dispatchEvent: ({ clipboardData }: { clipboardData: Data }) => {
        if (!supportsCopy) return
        clipboardData.setData(
          'text/plain',
          selected && model ? model.replaceAll('\n', '\r\n') : 'current line\n',
        )
        clipboardData.setData(
          'vscode-editor-data',
          JSON.stringify({ isFromEmptySelection: !selected || !model }),
        )
      },
    }
    class Data extends Map<string, string> {
      get types() {
        return [...this.keys()]
      }
      getData(type: string) {
        return this.get(type) ?? ''
      }
      setData(type: string, value: string) {
        this.set(type, value)
      }
    }
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tab: unknown, selector: string) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tab: unknown, expression: string) => ({
            value: new Function(
              'document',
              'DataTransfer',
              'ClipboardEvent',
              'expression',
              'return eval(expression)',
            )(
              doc,
              Data,
              class {
                constructor(_type: string, options: object) {
                  Object.assign(this, options)
                }
              },
              expression,
            ),
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tab: unknown, method: string, params: Record<string, unknown>) => {
            if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') {
              keys.push(`${params.modifiers}:${params.key}`)
              if (params.key === 'a' && params.modifiers === (isMac ? 4 : 2)) selected = true
              if (params.key === 'Backspace' && selected) model = ''
              if (params.key === 'ArrowRight') selected = false
            }
            if (method === 'Input.insertText' && doc.activeElement === input) {
              inserts.push(String(params.text))
              model = (selected ? '' : model) + String(params.text)
              selected = false
            }
          },
        ),
      }),
    )
    return { pageInput, keys, inserts, input, getModel: () => model }
  }

  test('fill replaces the model once, with model read-back instead of the textarea value', async () => {
    const { pageInput, keys, inserts, input, getModel } = monacoInput({ isMac: true })
    const text = 'new\n查询'
    expect(
      await pageInput.fillSelector(1, 'textarea.inputarea', text, null, undefined, text),
    ).toMatchObject({
      readBack: { source: 'monaco', observedValue: 'new\r\n查询', matched: true },
    })
    expect(getModel()).toBe(text)
    expect(input.value).toBe('proxy value')
    expect(keys).toEqual(['4:a', '4:a', '0:ArrowRight'])
    expect(inserts).toEqual([text])
  })

  test('type focuses the editor proxy and two checked calls do not overwrite prior text', async () => {
    const { pageInput, getModel } = monacoInput()
    const first = await pageInput.typeIntoSelector(
      1,
      '.monaco-editor',
      'A',
      null,
      false,
      undefined,
      'old\nqueryA',
    )
    const second = await pageInput.typeIntoSelector(
      1,
      '.monaco-editor',
      'B',
      null,
      false,
      undefined,
      'old\nqueryAB',
    )
    expect(first).toMatchObject({ readBack: { matched: true } })
    expect(second).toMatchObject({ readBack: { matched: true } })
    expect(getModel()).toBe('old\nqueryAB')
  })

  test('reports unavailable model read-back without retrying or trusting the textarea', async () => {
    const { pageInput, inserts, getModel } = monacoInput({ supportsCopy: false })
    expect(
      await pageInput.fillSelector(
        1,
        'textarea.inputarea',
        'proxy value',
        null,
        undefined,
        'proxy value',
      ),
    ).toMatchObject({
      readBack: {
        source: 'monaco',
        observedValue: null,
        matched: false,
        reason: 'monaco-model-unavailable',
      },
    })
    expect(inserts).toEqual(['proxy value'])
    await pageInput.typeIntoSelector(1, '.monaco-editor', ' + suffix', null)
    expect(getModel()).toBe('proxy value + suffix')
  })

  test('does not send keyboard events when the editor lacks document focus', async () => {
    const { pageInput, keys, inserts } = monacoInput({ focused: false })
    await expect(pageInput.fillSelector(1, '.monaco-editor', 'new', null)).rejects.toThrow(
      'focus its tab',
    )
    await expect(pageInput.typeIntoSelector(1, '.monaco-editor', 'new', null)).rejects.toThrow(
      'focus its tab',
    )
    expect(keys).toEqual([])
    expect(inserts).toEqual([])
  })

  test('clears the editor with Backspace rather than inserting empty text', async () => {
    const { pageInput, keys, inserts, getModel } = monacoInput()
    await pageInput.fillSelector(1, '.monaco-editor', '', null)
    expect(getModel()).toBe('')
    expect(keys).toEqual(['2:a', '0:Backspace'])
    expect(inserts).toEqual([])
  })
})

describe('page input insertText chunking', () => {
  function createDebuggerInput() {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: undefined },
          value: { found: true, focused: true },
        })),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
            debuggerCalls.push({ method, params })
            return undefined
          },
        ),
      }),
    )
    return { pageInput, debuggerCalls }
  }

  test('sends long text in 50-character insertText chunks', async () => {
    const { pageInput, debuggerCalls } = createDebuggerInput()
    const longText = 'a'.repeat(120)

    await pageInput.insertTextSequentially(1, longText)

    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    expect(insertTexts).toEqual(['a'.repeat(50), 'a'.repeat(50), 'a'.repeat(20)])
    expect(insertTexts.join('')).toBe(longText)
  })

  test('sends a single chunk for short text', async () => {
    const { pageInput, debuggerCalls } = createDebuggerInput()

    await pageInput.insertTextSequentially(1, 'hi')

    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    expect(insertTexts).toEqual(['hi'])
  })
})

describe('page input fill by element type', () => {
  interface FakeFillElement {
    tagName: string
    isContentEditable?: boolean
    type?: string
    value?: string
    checked?: boolean
    options?: Array<{ text: string; value: string }>
    ownerDocument?: { defaultView: unknown }
    focus: () => void
    dispatchEvent: (event: { type: string }) => boolean
  }

  function createFakeFillElement(overrides: Partial<FakeFillElement> = {}) {
    const events: string[] = []
    return {
      node: {
        tagName: 'INPUT',
        type: 'text',
        value: 'old',
        checked: false,
        options: [],
        focus: () => undefined,
        dispatchEvent: (event: { type: string }) => {
          events.push(event.type)
          return true
        },
        ...overrides,
      },
      events,
    }
  }

  // 捕获 fill 的页面表达式，用测试桩 deepQuerySelector 在 Node 里真实执行，
  // 验证序列化后的 applyFillValue 分派逻辑（select 匹配 / checkbox 校验 / 普通赋值）
  async function evaluateFillForElement(
    element: FakeFillElement,
    fillValue: string,
  ): Promise<{ found?: boolean; reason?: string; checked?: boolean }> {
    let capturedExpression = ''
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            capturedExpression = expression
            return { tab: { id: 1 }, response: { result: undefined }, value: null }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageInput.fillSelector(1, '#f', fillValue, null).catch(() => undefined)
    expect(capturedExpression).toContain('applyFillValue')

    Object.assign(element, { matches: (selector: string) => selector === '#f' })
    const raw = executePageExpression(capturedExpression, {
      querySelectorAll: () => [element],
    }) as {
      found?: boolean
      reason?: string
      checked?: boolean
      selector?: string
    }
    // selector 是固定回显字段，剥离后断言专注三分支的业务结果
    delete raw.selector
    return raw
  }

  test('fill select matches an option by its trimmed text', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'Option A')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('a')
    expect(events).toEqual(['input', 'change'])
  })

  test('fill select falls back to matching an option by its value', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'b')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('b')
  })

  test('fill select lists the available options when nothing matches', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'nope')

    expect(result).toEqual({
      found: false,
      reason: 'no option matches "nope". available options: Option A, Option B',
    })
  })

  test('fill select caps the listed options at 10', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: Array.from({ length: 12 }, (_, index) => ({
        text: `Option ${index}`,
        value: String(index),
      })),
    })

    const result = await evaluateFillForElement(node, 'missing')

    expect(result.found).toBe(false)
    expect(result.reason).toContain(
      'available options: Option 0, Option 1, Option 2, Option 3, Option 4, Option 5, Option 6, Option 7, Option 8, Option 9',
    )
    expect(result.reason).not.toContain('Option 10')
  })

  test('fill checkbox accepts true/false case-insensitively', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'INPUT',
      type: 'checkbox',
      checked: false,
    })

    const checked = await evaluateFillForElement(node, 'TRUE')
    expect(checked).toEqual({ found: true, checked: true })
    expect(node.checked).toBe(true)
    expect(events).toEqual(['input', 'change'])

    const unchecked = await evaluateFillForElement(node, 'false')
    expect(unchecked).toEqual({ found: true, checked: false })
  })

  test('fill checkbox rejects non-boolean values with a guidance reason', async () => {
    const { node } = createFakeFillElement({ tagName: 'INPUT', type: 'checkbox' })

    const result = await evaluateFillForElement(node, 'yes')

    expect(result).toEqual({
      found: false,
      reason: 'checkbox/radio value must be "true" or "false" (got "yes")',
    })
  })

  test('fill radio accepts true/false', async () => {
    const { node } = createFakeFillElement({ tagName: 'INPUT', type: 'radio', checked: false })

    const result = await evaluateFillForElement(node, 'true')

    expect(result).toEqual({ found: true, checked: true })
  })

  test('fill keeps value assignment for inputs even inside editable content', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'INPUT',
      isContentEditable: true,
      type: 'text',
      value: 'old',
    })

    const result = await evaluateFillForElement(node, 'new value')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('new value')
    expect(events).toEqual(['input', 'change'])
  })

  test('fill uses the native value setter so a controlled input observes the change', async () => {
    let domValue = 'old'
    let trackedValue = 'old'
    let controlledValue = 'old'
    const prototype = {}
    Object.defineProperty(prototype, 'value', {
      configurable: true,
      get: () => domValue,
      set: (next: string) => {
        domValue = next
      },
    })
    const { node } = createFakeFillElement()
    Object.defineProperty(node, 'value', {
      configurable: true,
      get: () => domValue,
      set: (next: string) => {
        domValue = next
        trackedValue = next
      },
    })
    node.ownerDocument = { defaultView: { HTMLInputElement: { prototype } } }
    node.dispatchEvent = (event) => {
      if (event.type === 'input' && trackedValue !== domValue) {
        trackedValue = domValue
        controlledValue = domValue
      }
      return true
    }

    const result = await evaluateFillForElement(node, 'new value')

    expect(result).toEqual({ found: true })
    expect(controlledValue).toBe('new value')
  })

  test('fill still rejects elements without a value property', async () => {
    const { node } = createFakeFillElement({ tagName: 'DIV' })
    delete (node as { value?: string }).value

    const result = await evaluateFillForElement(node, 'x')

    expect(result).toEqual({ found: false, reason: 'element does not accept value' })
  })
})

describe('page input fillFields batch', () => {
  function createSequencePageInput(values: unknown[]) {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          return { tab: { id: 1 }, response: { result: undefined }, value: values.shift() }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput }
  }

  test('continues on individual field failures and reports statistics', async () => {
    const { pageInput } = createSequencePageInput([
      { found: true },
      { found: false, reason: 'element does not accept value' },
    ])

    const result = await pageInput.fillFields(
      1,
      [
        { selector: '#a', value: '1' },
        { selector: '#div', value: '2' },
      ],
      null,
    )

    expect(result).toEqual({
      results: [
        { selector: '#a', ok: true },
        { selector: '#div', ok: false, error: 'cannot fill #div: element does not accept value' },
      ],
      succeeded: 1,
      failed: 1,
    })
  })

  test('reports not-found fields as failures without throwing', async () => {
    const { pageInput } = createSequencePageInput([{ found: false }])

    const result = await pageInput.fillFields(1, [{ selector: '#missing', value: 'x' }], null)

    expect(result).toEqual({
      results: [{ selector: '#missing', ok: false, error: 'element not found: #missing' }],
      succeeded: 0,
      failed: 1,
    })
  })

  test('succeeds all fields when every fill works', async () => {
    const { pageInput } = createSequencePageInput([{ found: true }, { found: true }])

    const result = await pageInput.fillFields(
      1,
      [
        { selector: '#a', value: '1' },
        { selector: '#b', value: '2' },
      ],
      null,
    )

    expect(result).toEqual({
      results: [
        { selector: '#a', ok: true },
        { selector: '#b', ok: true },
      ],
      succeeded: 2,
      failed: 0,
    })
  })
})

describe('page input click CDP-first priority', () => {
  interface ClickHarnessOptions {
    evaluateValues: unknown[]
    /** 点击是否触发导航：CDP 路径在 Input.dispatchMouseEvent 时、JS 路径在 node.click() 时递增 pageEpoch */
    navigates?: boolean
    /** getTargetTab 返回的当前 URL（导航后回显用），缺省与 tab 初始 URL 相同 */
    currentTabUrl?: string
    fileResponse?: boolean
    delayedFileResponse?: boolean
    browserDownload?: boolean
    observedEvents?: string[]
    cdpError?: Error
    /** 目标输入位于 .ant-select：DOM 回退脚本会识别它并回传展开态 */
    antSelect?: boolean
    /** DOM 回退脚本读到的展开态（默认关闭） */
    antSelectOpenInitially?: boolean
    /** 等一拍后重查到的展开态：默认仍关闭，触发键盘恢复 */
    antSelectOpenAfterSettle?: boolean
    /** 发送 ArrowDown 后读回的展开态（默认已展开） */
    antSelectOpenAfterArrowDown?: boolean
    /** 让 ArrowDown 的 keyDown 失败，验证 keyUp 仍然补发 */
    arrowDownKeyDownError?: Error
  }

  function createClickHarness(options: ClickHarnessOptions) {
    const state = createExtensionState(9222)
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const evaluateCalls: string[] = []
    // 页面求值与 CDP 输入按发生顺序记录，用来断言"先聚焦、后按键"
    const trace: string[] = []
    let arrowDowns = 0
    const initialUrl = 'https://example.com'
    const currentUrl = options.currentTabUrl ?? initialUrl
    const remainingValues = [...options.evaluateValues]

    const pageInput = createPageInputDomain({
      state,
      getTargetTab: async () => stubTab(1, { url: currentUrl }),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
        tab: { id: 1, url: initialUrl },
        resolvedSelector: '#btn',
      })),
      resolveFrameTarget: stub<ResolveFrameTarget>(async () => {
        throw new Error('unused in click tests')
      }),
      getFrameExecutionContext: async () => {
        throw new Error('unused in click tests')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string) => {
          evaluateCalls.push(expression)
          // 模拟页面内 node.click() 触发的导航 commit（connection.ts 的 frameNavigated 递增 epoch）
          const observedDomClick =
            expression.includes('observation.events') && options.observedEvents?.length === 0
          const ordinaryDomClick =
            expression.includes('node.click()') && !expression.includes('observation.events')
          if (options.navigates && (observedDomClick || ordinaryDomClick)) {
            state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
          }
          let value: unknown
          if (expression.includes("Symbol.for('autobrowser.click.observation')")) {
            const domClicked =
              expression.includes('observation.events') && options.observedEvents?.length === 0
            value = expression.includes('observation.events')
              ? {
                  found: true,
                  events: options.observedEvents ?? ['mousedown', 'mouseup', 'click'],
                  domClicked,
                  ...(options.antSelect && domClicked
                    ? { antSelect: true, selectOpen: options.antSelectOpenInitially === true }
                    : {}),
                }
              : { found: true }
          } else if (options.antSelect && expression.includes('findAntSelectRoot')) {
            // 重查展开态：按键前后的结果由不同选项控制，覆盖"其实已经展开"的分支
            value = {
              found: true,
              open:
                arrowDowns > 0
                  ? options.antSelectOpenAfterArrowDown !== false
                  : options.antSelectOpenAfterSettle === true,
            }
          } else if (options.antSelect && expression.includes('input.focus()')) {
            trace.push('focus')
            value = { found: true, focused: true }
          } else if (expression.includes('__autobrowserDomQuietObserver')) {
            value = { available: true, count: 0 }
          } else {
            value = remainingValues.shift()
          }
          return { tab: stubTab(1), response: { result: undefined }, value }
        },
      ),
      sendDebuggerCommand: stub<SendDebuggerCommand>(
        async (_tabId: number, method: string, params?: Record<string, unknown>) => {
          debuggerCalls.push({ method, params })
          if (method === 'Input.dispatchKeyEvent') {
            trace.push(String(params?.type))
            if (params?.type === 'keyDown') {
              if (options.arrowDownKeyDownError) throw options.arrowDownKeyDownError
              arrowDowns += 1
            }
          }
          if (options.cdpError && params?.type === 'mousePressed') throw options.cdpError
          if (options.fileResponse && method === 'Input.dispatchMouseEvent') {
            state.network.requests.push({
              tabId: 1,
              resourceType: 'Document',
              responseMimeType: 'application/epub+zip',
              status: 200,
              errorText: 'net::ERR_ABORTED',
              url: 'https://example.com/book.epub',
            })
          }
          if (options.delayedFileResponse && method === 'Input.dispatchMouseEvent') {
            state.network.requests.push({
              tabId: 1,
              resourceType: 'Document',
              url: 'https://example.com/dl/book',
            })
            setTimeout(() => {
              state.network.requests.push({
                tabId: 1,
                resourceType: 'Document',
                responseMimeType: 'application/epub+zip',
                status: 200,
                errorText: 'net::ERR_ABORTED',
                url: 'https://example.com/book.epub',
              })
            }, 100)
          }
          if (options.browserDownload && method === 'Input.dispatchMouseEvent') {
            state.session.downloads.push({
              id: 9,
              url: 'https://example.com/book.epub',
              filename: '/tmp/book.epub',
              state: 'complete',
              paused: false,
              bytesReceived: 100,
              totalBytes: 100,
              danger: '',
              startTime: new Date().toISOString(),
            })
          }
          // CDP 坐标点击后触发导航时同样递增 epoch，验证 CDP 路径的导航等待不缺失
          if (options.navigates && method === 'Input.dispatchMouseEvent') {
            state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
          }
          return undefined
        },
      ),
    })

    return { pageInput, state, debuggerCalls, evaluateCalls, trace }
  }

  test('prefers a trusted CDP mouse click when the element box is available', async () => {
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn' })
    // 坐标查询外，还在点击前后观测目标事件；正常 CDP 点击不走 node.click() 回退
    expect(evaluateCalls).toHaveLength(3)
    expect(evaluateCalls[1]).toContain('addEventListener')
    expect(() => new Function(evaluateCalls[0]!)).not.toThrow()
    const mouseEvents = debuggerCalls.filter((call) => call.method === 'Input.dispatchMouseEvent')
    // evaluate 返回的 box 已含中心点坐标；先建立指针位置，再带按键状态按下/释放
    expect(mouseEvents).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          x: 10,
          y: 20,
          button: 'none',
          buttons: 0,
          clickCount: 0,
          pointerType: 'mouse',
        },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mousePressed',
          x: 10,
          y: 20,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          pointerType: 'mouse',
        },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseReleased',
          x: 10,
          y: 20,
          button: 'left',
          buttons: 0,
          clickCount: 1,
          pointerType: 'mouse',
        },
      },
    ])
  })

  test('uses DOM fallback only when CDP times out without delivering mouse events', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(evaluateCalls[2]).toContain('node.click()')
  })

  test('does not replay through DOM when a timed out CDP click already delivered an event', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: ['mousedown'],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).rejects.toBe(cdpError)
  })

  test('sends one trusted ArrowDown after an Ant Select DOM fallback and re-reads the open state', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, trace } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectFallback: 'ArrowDown',
      selectOpen: true,
    })
    // 键盘补救必须在聚焦输入之后，且只发一次 down/up，绝不发 Enter
    expect(trace).toEqual(['focus', 'keyDown', 'keyUp'])
    const keyEvents = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => call.params)
    expect(keyEvents).toEqual([
      {
        type: 'keyDown',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
        nativeVirtualKeyCode: 40,
      },
      {
        type: 'keyUp',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
        nativeVirtualKeyCode: 40,
      },
    ])
  })

  test('does not send ArrowDown when the Ant Select dropdown is already open', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const initiallyOpen = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      antSelectOpenInitially: true,
    })

    await expect(initiallyOpen.pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: true,
    })
    expect(initiallyOpen.trace).toEqual([])
    expect(
      initiallyOpen.debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent'),
    ).toBe(false)

    // click 之后框架异步展开：等一拍的重查已经看到 open，同样不补键
    const openedLate = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      antSelectOpenAfterSettle: true,
    })
    await expect(openedLate.pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: true,
    })
    expect(openedLate.trace).toEqual([])
  })

  test('keeps the plain DOM fallback result for non-Ant-Select targets', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
    // 普通元素既不会聚焦输入，也不会触发 Ant Select 的重查脚本
    expect(evaluateCalls.some((source) => source.includes('node.focus()'))).toBe(false)
    expect(evaluateCalls.some((source) => source.includes('open: isAntSelectOpen'))).toBe(false)
  })

  test('sends no keyboard recovery when the timed out CDP click already delivered mouse events', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: ['mousedown'],
      antSelect: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).rejects.toBe(cdpError)
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
    // 已送达鼠标事件时既不重放 DOM click，也不做 Ant Select 的聚焦/重查（评估次数保持 3 次）
    expect(evaluateCalls).toHaveLength(3)
    expect(evaluateCalls.some((source) => source.includes('open: isAntSelectOpen'))).toBe(false)
  })

  test('still releases ArrowDown when keyDown fails during the Ant Select recovery', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      arrowDownKeyDownError: new Error('key dispatch failed'),
    })

    // 补救失败不能把已完成的 DOM click 变成错误，也不能伪报键盘回退生效
    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: false,
    })
    const keyTypes = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => call.params?.type)
    expect(keyTypes).toEqual(['keyDown', 'keyUp'])
  })

  test('focuses the inner input when the Ant Select click target is not an input', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      selectFallback: 'ArrowDown',
      selectOpen: true,
    })

    const focusSource = evaluateCalls.find((source) => source.includes("node.tagName === 'INPUT'"))
    expect(focusSource).toBeDefined()

    // 真实执行聚焦表达式：deepQuerySelector 在注入的 helper 里按 document 查询，
    // 所以用一个只包含目标节点的假 document 走同一条查找路径。
    const focused: string[] = []
    const inner = { tagName: 'INPUT', focus: () => focused.push('inner') }
    const root = { querySelector: (selector: string) => (selector === 'input' ? inner : null) }
    const placeholder = {
      tagName: 'SPAN',
      matches: (selector: string) => selector === '#btn',
      closest: (selector: string) => (selector === '.ant-select' ? root : null),
      focus: () => focused.push('placeholder'),
    }
    const runFocus = (node: unknown) =>
      new Function('document', 'source', 'return eval(source)')(
        { querySelectorAll: () => [node] },
        focusSource,
      )

    expect(runFocus(placeholder)).toEqual({ found: true, focused: true })
    expect(focused).toEqual(['inner'])

    // 原节点本身就是 input 时直接聚焦它，不去根节点下另找
    focused.length = 0
    const directInput = {
      tagName: 'INPUT',
      matches: (selector: string) => selector === '#btn',
      closest: () => root,
      focus: () => focused.push('input'),
    }
    expect(runFocus(directInput)).toEqual({ found: true, focused: true })
    expect(focused).toEqual(['input'])

    // 没有内部输入可聚焦时如实返回 focused:false，让恢复路径放弃
    focused.length = 0
    const emptyRoot = { querySelector: () => null }
    expect(
      runFocus({
        tagName: 'DIV',
        matches: (selector: string) => selector === '#btn',
        closest: () => emptyRoot,
      }),
    ).toEqual({ found: true, focused: false })
    expect(focused).toEqual([])
  })

  test('falls back to node.click() when the box cannot be measured', async () => {
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      // 第一次坐标查询返回 null（display:none 等不可见元素），第二次 JS click 成功
      evaluateValues: [null, { found: true, selector: '#btn' }],
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn' })
    expect(evaluateCalls).toHaveLength(2)
    expect(evaluateCalls[1]).toContain('node.click()')
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false)
  })

  test('throws ELEMENT_NOT_FOUND when both the box and the JS click fail', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [null, { found: false }],
    })

    await expect(pageInput.clickSelector(1, '#missing', null, 1000)).rejects.toMatchObject({
      message: 'element not found: #missing',
      code: 'ELEMENT_NOT_FOUND',
      suggestedAction: expect.stringContaining('selected frame'),
    })
  })

  test('reports an expected download link even without a browser download event', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [
        {
          x: 10,
          y: 20,
          width: 100,
          height: 50,
          downloadHint: true,
          downloadUrl: 'https://example.com/dl/book',
        },
      ],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadExpected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/dl/book',
      suggestedAction: expect.stringContaining('does not prove'),
    })
    // 真实计时器要等满 2.5s 下载观察窗：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('reports a detected file response without claiming it was saved', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      fileResponse: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      found: true,
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/book.epub',
      suggestedAction: expect.stringContaining('does not prove'),
    })
  })

  test('waits for a file response after a delayed download redirect', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      delayedFileResponse: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/book.epub',
    })
  })

  test('returns a real browser download state when Chrome records one', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      browserDownload: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'complete',
      browserDownloadId: 9,
      downloadPath: '/tmp/book.epub',
    })
  })

  test('runs the navigation wait after a CDP mouse click', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }, 'complete', { settled: true }],
      navigates: true,
      currentTabUrl: 'https://new.example.com',
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>

    expect(result).toMatchObject({
      found: true,
      selector: '#btn',
      navigatedToUrl: 'https://new.example.com',
      settled: true,
    })
    // 坐标查询 + waitForPageSettled 的 readyState/mutation 判定，证明 CDP 路径也做了导航等待
    expect(evaluateCalls.length).toBeGreaterThan(1)
  })

  test('runs the navigation wait after the node.click() fallback', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [null, { found: true, selector: '#btn' }, 'complete', { settled: true }],
      navigates: true,
      currentTabUrl: 'https://new.example.com',
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>

    expect(result).toMatchObject({
      found: true,
      selector: '#btn',
      navigatedToUrl: 'https://new.example.com',
      settled: true,
    })
    expect(evaluateCalls.length).toBeGreaterThan(2)
  })

  test('does not settle-wait when no navigation happens', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      currentTabUrl: 'https://example.com',
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn' })
    // 无导航时不进 waitForPageSettled；三次 evaluate 分别是坐标、安装观测、读取并清理观测
    expect(evaluateCalls).toHaveLength(3)
  })
})

describe('Monaco focus on DOM click fallback', () => {
  const MONACO_SELECTOR = '.monaco-editor textarea.inputarea'

  interface FakeNode {
    matches: (selector: string) => boolean
    closest: (selector: string) => FakeNode | null
    querySelector?: (selector: string) => FakeNode | null
    ownerDocument?: FakeDocument
    readOnly?: boolean
    getAttribute?: (name: string) => string | null
    hasAttribute?: (name: string) => boolean
    addEventListener?: (type: string, listener: () => void, capture?: boolean) => void
    removeEventListener?: (type: string, listener: () => void, capture?: boolean) => void
    getBoundingClientRect?: () => { x: number; y: number; width: number; height: number }
    scrollIntoView?: () => void
    click?: () => void
    focus?: () => void
  }

  interface FakeDocument {
    activeElement: FakeNode | null
    hasFocus: () => boolean
    defaultView: { navigator: { platform: string } }
    querySelectorAll: (selector: string) => FakeNode[]
  }

  // 真实执行页面表达式：deepQuerySelector 等 helper 由 page-input-context 前置注入，
  // 这里只提供 DOM 形状，避免用返回桩掩盖"click() 是否聚焦"的行为差异。
  function createDomClickPageInput(
    selector: string,
    document: FakeDocument,
    sendDebuggerCommand: (
      _tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>,
  ) {
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(9222),
        getTargetTab: async () => stubTab(1, { url: 'https://example.test/editor' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          tab: { id: 1, url: 'https://example.test/editor' },
          resolvedSelector: selector,
        })),
        resolveFrameTarget: stub<ResolveFrameTarget>(async () => {
          throw new Error('unused in DOM click fallback tests')
        }),
        getFrameExecutionContext: async () => {
          throw new Error('unused in DOM click fallback tests')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: executePageExpression(expression, document),
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(sendDebuggerCommand),
      }),
    )
  }

  function createMonacoHarness({ boxAvailable }: { boxAvailable: boolean }) {
    const clicks: string[] = []
    const debuggerCalls: string[] = []
    const rect = boxAvailable
      ? { x: 10, y: 20, width: 100, height: 50 }
      : { x: 0, y: 0, width: 0, height: 0 }
    const document: FakeDocument = {
      activeElement: { matches: () => false, closest: () => null },
      hasFocus: () => true,
      defaultView: { navigator: { platform: 'Win32' } },
      querySelectorAll: (selector: string) => (selector === '*' ? [editor, input] : []),
    }
    const editor: FakeNode = {
      matches: (selector) => selector === '.monaco-editor',
      closest: () => editor,
      querySelector: () => input,
    }
    const input: FakeNode = {
      matches: (selector) => selector === MONACO_SELECTOR,
      closest: (selector) => (selector === '.monaco-editor' ? editor : null),
      ownerDocument: document,
      readOnly: false,
      getAttribute: () => null,
      hasAttribute: () => false,
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => rect,
      scrollIntoView: () => {},
      // 浏览器里 HTMLElement.click() 不移动焦点，只有 focus() 会
      click: () => clicks.push('click'),
      focus: () => {
        document.activeElement = input
      },
    }
    const pageInput = createDomClickPageInput(
      MONACO_SELECTOR,
      document,
      async (_tabId, method, params) => {
        debuggerCalls.push(`${method}:${String(params?.type ?? '')}`)
        if (params?.type === 'mousePressed') {
          throw Object.assign(new Error('input acknowledgement timed out'), {
            code: 'CDP_DEADLINE_EXCEEDED',
          })
        }
        return undefined
      },
    )
    return { pageInput, document, input, clicks, debuggerCalls }
  }

  test('focuses the Monaco proxy input before the observed-click DOM fallback', async () => {
    const h = createMonacoHarness({ boxAvailable: true })

    await expect(h.pageInput.clickSelector(1, MONACO_SELECTOR, null, 1000)).resolves.toEqual({
      found: true,
      selector: MONACO_SELECTOR,
      domFallback: true,
    })
    expect(h.document.activeElement).toBe(h.input)
    expect(h.clicks).toEqual(['click'])
  })

  test('focuses the Monaco proxy input before the unmeasurable-box DOM fallback', async () => {
    const h = createMonacoHarness({ boxAvailable: false })

    await expect(h.pageInput.clickSelector(1, MONACO_SELECTOR, null, 1000)).resolves.toEqual({
      found: true,
      selector: MONACO_SELECTOR,
    })
    expect(h.document.activeElement).toBe(h.input)
    expect(h.clicks).toEqual(['click'])
  })

  test('does not focus a non-Monaco target during the DOM fallback', async () => {
    const clicks: string[] = []
    const focusCalls: string[] = []
    const button: FakeNode = {
      matches: (selector) => selector === '#btn',
      closest: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0 }),
      scrollIntoView: () => {},
      click: () => clicks.push('click'),
      focus: () => focusCalls.push('focus'),
    }
    const document: FakeDocument = {
      activeElement: null,
      hasFocus: () => true,
      defaultView: { navigator: { platform: 'Win32' } },
      querySelectorAll: (selector: string) => (selector === '*' ? [button] : []),
    }
    const pageInput = createDomClickPageInput('#btn', document, async () => undefined)

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
    })
    expect(focusCalls).toEqual([])
    expect(clicks).toEqual(['click'])
  })
})

function executePageExpression(expression: string, document: unknown) {
  return new Function(
    'document',
    'MouseEvent',
    'PointerEvent',
    'expression',
    'return eval(expression)',
  )(
    document,
    class {
      type: string
      constructor(type: string, options: object) {
        this.type = type
        Object.assign(this, options)
      }
    },
    class {
      type: string
      constructor(type: string, options: object) {
        this.type = type
        Object.assign(this, options)
      }
    },
    expression,
  )
}

function createExpressionInputHarness() {
  const state = createExtensionState(9222)
  const trace: string[] = []
  const mouseEvents: Record<string, unknown>[] = []
  const jsEvents: Array<{ type: string; clientX?: number; clientY?: number }> = []
  let frameLeft = 800
  let frameTop = 1200
  let hideOnHover = false
  const childRect = { x: 300, y: 400, left: 300, top: 400, width: 40, height: 20 }
  const child = {
    matches: (selector: string) => selector === '#btn',
    hasAttribute: () => false,
    ownerDocument: { defaultView: {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    click: () => jsEvents.push({ type: 'click' }),
    scrollIntoView() {
      trace.push('child-scroll')
      Object.assign(childRect, { x: 10, left: 10, y: 20, top: 20 })
      frameLeft = 90
      frameTop = 190
    },
    getBoundingClientRect: () => childRect,
    dispatchEvent(event: { type: string; clientX?: number; clientY?: number }) {
      jsEvents.push(event)
      return true
    },
  }
  const end = {
    ...child,
    matches: (selector: string) => selector === '#end',
    scrollIntoView() {
      child.scrollIntoView()
      Object.assign(childRect, { x: 15, left: 15, y: 25, top: 25 })
    },
    getBoundingClientRect: () => ({ x: 60, y: 70, left: 60, top: 70, width: 20, height: 20 }),
  }
  const topNode = {
    ...child,
    scrollIntoView: () => trace.push('top-scroll'),
    getBoundingClientRect: () => ({ x: 5, y: 6, left: 5, top: 6, width: 20, height: 10 }),
  }
  const frame = {
    tagName: 'IFRAME',
    clientLeft: 3,
    clientTop: 5,
    matches: (selector: string) => selector === '#frame',
    scrollIntoView() {
      trace.push('frame-scroll')
      frameLeft = 100
      frameTop = 200
    },
    get contentDocument(): never {
      throw new Error('cross-origin document access is forbidden')
    },
  }
  const topDocument = { querySelectorAll: () => [frame, topNode] }
  const childDocument = { querySelectorAll: () => [child, end] }
  const pageInput = createPageInputDomain({
    state,
    getTargetTab: async () => stubTab(1),
    resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
      async (_tabId: unknown, selector: string) => ({ tab: { id: 1 }, resolvedSelector: selector }),
    ),
    resolveFrameTarget: stub<ResolveFrameTarget>(async (_tabId: unknown, selector: string) => {
      expect(selector).toBe('#frame')
      trace.push('resolve-frame')
      return { left: frameLeft, top: frameTop }
    }),
    getFrameExecutionContext: stubGetFrameExecutionContext({}),
    evaluateInTabContext: stub<EvaluateInTabContext>(
      async (_tabId: unknown, expression: string, options?: { frameSelector?: string }) => {
        const requested = options?.frameSelector?.trim().toLowerCase()
        const selected = requested || state.targeting.selectedFrames.get(1)
        const inFrame = selected === '#frame'
        const document = inFrame ? childDocument : topDocument
        if (hideOnHover && expression.includes("new PointerEvent('pointerover'")) {
          const saved = document.querySelectorAll
          document.querySelectorAll = () => []
          try {
            return { value: executePageExpression(expression, document) }
          } finally {
            document.querySelectorAll = saved
          }
        }
        return { value: executePageExpression(expression, document) }
      },
    ),
    sendDebuggerCommand: stub<SendDebuggerCommand>(
      async (_tabId: number, method: string, params?: Record<string, unknown>) => {
        expect(method).toBe('Input.dispatchMouseEvent')
        mouseEvents.push(params || {})
        return undefined
      },
    ),
  })
  return {
    pageInput,
    state,
    trace,
    mouseEvents,
    jsEvents,
    forceHoverFallback: () => {
      hideOnHover = true
    },
  }
}

describe('page input frame coordinates with executed expressions', () => {
  for (const mode of ['explicit', 'selected'] as const) {
    for (const action of ['click', 'doubleclick', 'drag', 'hover'] as const) {
      test(`${action} translates ${mode} frame coordinates including borders after scrolling`, async () => {
        const h = createExpressionInputHarness()
        if (mode === 'selected') h.state.targeting.selectedFrames.set(1, '#frame')
        const frame = mode === 'explicit' ? '#frame' : null
        if (action === 'click') await h.pageInput.clickSelector(1, '#btn', frame)
        if (action === 'doubleclick') await h.pageInput.doubleClickSelector(1, '#btn', frame)
        if (action === 'drag') await h.pageInput.dragElement(1, '#btn', '#end', frame)
        if (action === 'hover') {
          h.forceHoverFallback()
          await h.pageInput.hoverElement(1, '#btn', frame)
        }
        expect(h.trace.slice(0, 3)).toEqual(['frame-scroll', 'child-scroll', 'resolve-frame'])
        expect(h.mouseEvents[0]).toMatchObject(
          action === 'drag' ? { x: 128, y: 230 } : { x: 123, y: 225 },
        )
        if (action === 'doubleclick') expect(h.mouseEvents[1]?.clickCount).toBe(2)
        if (action === 'drag') {
          expect(h.mouseEvents).toHaveLength(12)
          expect(h.mouseEvents.at(-1)).toMatchObject({ type: 'mouseReleased', x: 163, y: 275 })
        }
      })
    }
  }

  test('JS hover keeps child viewport coordinates', async () => {
    const h = createExpressionInputHarness()
    await h.pageInput.hoverElement(1, '#btn', '#frame')
    expect(h.mouseEvents).toEqual([])
    expect(h.jsEvents).toHaveLength(5)
    for (const event of h.jsEvents) expect(event).toMatchObject({ clientX: 30, clientY: 30 })
  })

  for (const frame of [null, 'top', 'main', 'default', ' TOP ']) {
    test(`main-frame coordinates remain local with ${String(frame)} override`, async () => {
      const h = createExpressionInputHarness()
      if (frame) h.state.targeting.selectedFrames.set(1, '#frame')
      await h.pageInput.clickSelector(1, '#btn', frame)
      await h.pageInput.doubleClickSelector(1, '#btn', frame)
      await h.pageInput.dragElement(1, '#btn', '', frame)
      expect(h.trace).toEqual(['top-scroll'])
      expect(h.mouseEvents[0]).toMatchObject({ x: 15, y: 11 })
      expect(h.mouseEvents[5]).toMatchObject({ x: 15, y: 11, clickCount: 2 })
      expect(h.mouseEvents[4]).toMatchObject({ x: 15, y: 11 })
      expect(h.mouseEvents.at(-1)).toMatchObject({ x: 15, y: 111 })
      if (frame) expect(h.state.targeting.selectedFrames.get(1)).toBe('#frame')
    })
  }
})

describe('contenteditable fill with complete executed expressions', () => {
  function createEditableHarness() {
    const events: string[] = []
    const editable = {
      tagName: 'DIV',
      isContentEditable: true,
      textContent: 'old',
      matches: (selector: string) => selector === '#editor',
      focus: () => events.push('focus'),
      dispatchEvent: (event: Event) => {
        expect(event.bubbles).toBe(true)
        events.push(event.type)
        return true
      },
      set innerHTML(_value: string) {
        throw new Error('must not parse HTML')
      },
    }
    const textarea = {
      ...editable,
      tagName: 'TEXTAREA',
      isContentEditable: false,
      value: 'old',
      matches: (selector: string) => selector === '#textarea',
    }
    const document = { querySelectorAll: () => [editable, textarea] }
    const pageInput = createPageInputDomain({
      state: createExtensionState(9222),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
        async (_tabId: unknown, selector: string) => ({
          tab: { id: 1 },
          resolvedSelector: selector,
        }),
      ),
      resolveFrameTarget: stubResolveFrameTarget({}),
      getFrameExecutionContext: stubGetFrameExecutionContext({}),
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string) => ({
          value: executePageExpression(expression, document),
        }),
      ),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    })
    return { pageInput, editable, textarea, events }
  }

  test('fill writes literal text to an editable element without a value property', async () => {
    const h = createEditableHarness()
    const text = '<img src=x onerror=alert(1)>\nplain & text'
    expect(h.editable).not.toHaveProperty('value')
    await expect(h.pageInput.fillSelector(1, '#editor', text, null)).resolves.toMatchObject({
      found: true,
    })
    expect(h.editable.textContent).toBe(text)
    expect(h.events).toEqual(['focus', 'input', 'change'])
    await h.pageInput.fillSelector(1, '#editor', '', null)
    expect(h.editable.textContent).toBe('')
  })

  describe('page input fillFields cancellation', () => {
    test('fillFields stops before the next field once the command is cancelled', async () => {
      const { context, cancel } = createCancellableContext()
      let evaluated = 0
      const pageInput = createPageInputDomain(
        stub<PageInputDependencies>({
          state: createExtensionState(1),
          getTargetTab: async () => stubTab(1),
          resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
            async (_tabId: unknown, selector: unknown) => ({
              tab: { id: 1 },
              resolvedSelector: selector,
            }),
          ),
          resolveFrameTarget: stubResolveFrameTarget({}),
          getFrameExecutionContext: stubGetFrameExecutionContext({}),
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
            evaluated += 1
            // 第二个字段填充途中被取消：它已经发出，之后的字段不能再继续
            if (evaluated === 2) cancel()
            return {
              tab: { id: 1 },
              response: { result: undefined },
              value: { found: true },
            }
          }),
          sendDebuggerCommand: stubDebuggerCommand(undefined),
        }),
      )

      await expect(
        pageInput.fillFields(
          1,
          [
            { selector: '#a', value: '1' },
            { selector: '#b', value: '2' },
            { selector: '#c', value: '3' },
          ],
          null,
          context,
        ),
      ).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(evaluated).toBe(2)
    })
  })

  describe('page input cancellation between input chunks', () => {
    test('stops sending insertText chunks after the command is cancelled', async () => {
      const { context, cancel } = createCancellableContext()
      const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
        []
      const pageInput = createPageInputDomain(
        stub<PageInputDependencies>({
          state: createExtensionState(1),
          getTargetTab: async () => stubTab(1),
          resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
            async (_tabId: unknown, selector: unknown) => ({
              tab: { id: 1 },
              resolvedSelector: selector,
            }),
          ),
          resolveFrameTarget: stubResolveFrameTarget({}),
          getFrameExecutionContext: stubGetFrameExecutionContext({}),
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: { found: true },
          })),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
              debuggerCalls.push({ method, params })
              // 第一块输入发出后命令被取消
              if (method === 'Input.insertText') cancel()
              return undefined
            },
          ),
        }),
      )

      await expect(
        pageInput.insertTextSequentially(1, 'a'.repeat(120), context),
      ).rejects.toMatchObject({
        code: 'COMMAND_CANCELLED',
      })
      expect(debuggerCalls.filter((call) => call.method === 'Input.insertText')).toHaveLength(1)
    })
  })

  describe('page input type cancellation', () => {
    function createBlockingTypePageInput(
      debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }>,
      focusGate: Promise<void>,
    ) {
      return createPageInputDomain(
        stub<PageInputDependencies>({
          state: createExtensionState(1),
          getTargetTab: async () => stubTab(1),
          resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
            async (_tabId: unknown, selector: unknown) => ({
              tab: { id: 1 },
              resolvedSelector: selector,
            }),
          ),
          resolveFrameTarget: stubResolveFrameTarget({}),
          getFrameExecutionContext: stubGetFrameExecutionContext({}),
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
            // focus 是 type 的第一步，等待期间调用方取消命令
            await focusGate
            return {
              tab: { id: 1 },
              response: { result: undefined },
              value: { found: true },
            }
          }),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
              debuggerCalls.push({ method, params })
              return undefined
            },
          ),
        }),
      )
    }

    test('emits no insertText and no Enter once the command is cancelled while focusing', async () => {
      const { context, cancel } = createCancellableContext()
      const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
        []
      let releaseFocus!: () => void
      const focusGate = new Promise<void>((resolve) => {
        releaseFocus = resolve
      })
      const pageInput = createBlockingTypePageInput(debuggerCalls, focusGate)

      const pending = pageInput.typeIntoSelector(1, '#q', 'hello', null, true, context)
      await Bun.sleep(5)
      cancel()
      releaseFocus()

      await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(debuggerCalls).toEqual([])
    })
  })

  test('fillFields handles editable and textarea while reporting missing fields', async () => {
    const h = createEditableHarness()
    const result = await h.pageInput.fillFields(
      1,
      [
        { selector: '#editor', value: '<b>literal</b>' },
        { selector: '#missing', value: 'missing' },
        { selector: '#textarea', value: 'typed' },
      ],
      null,
    )
    expect(result).toMatchObject({ succeeded: 2, failed: 1 })
    expect(result.results.map((field) => field.ok)).toEqual([true, false, true])
    expect(h.editable.textContent).toBe('<b>literal</b>')
    expect(h.textarea.value).toBe('typed')
    expect(h.events).toEqual(['focus', 'input', 'change', 'focus', 'input', 'change'])
  })
})

describe('page input cancellation keeps side effects out', () => {
  test('does not scroll the page when the click is cancelled while resolving the selector', async () => {
    const { context, cancel } = createCancellableContext()
    let releaseSelector!: () => void
    const selectorGate = new Promise<void>((resolve) => {
      releaseSelector = resolve
    })
    const evaluateCalls: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => {
            // 元素解析期间命令被取消：后续的 scrollIntoView/坐标测量都不该发出
            await selectorGate
            return { tab: { id: 1 }, resolvedSelector: selector }
          },
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            evaluateCalls.push(expression)
            return { tab: { id: 1 }, response: { result: undefined }, value: { x: 1, y: 2 } }
          },
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async () => {
          throw new Error('no input event should be dispatched')
        }),
      }),
    )

    const pending = pageInput.clickSelector(1, '#btn', null, 1000, context)
    await Bun.sleep(5)
    cancel()
    releaseSelector()

    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(evaluateCalls).toEqual([])
  })

  test('pressKey releases the key and reports cancellation when cancelled after keyDown', async () => {
    const { context, cancel } = createCancellableContext()
    const keyEvents: Array<{ method: string; type?: string }> = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({})),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          throw new Error('unused in pressKey tests')
        }),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, method: string, params?: unknown) => {
            const type = (params as { type?: string } | undefined)?.type
            keyEvents.push({ method, ...(type ? { type } : {}) })
            // keyDown 发出后命令被取消，keyUp 仍必须补发
            if (type === 'keyDown') cancel()
            return undefined
          },
        ),
      }),
    )

    await expect(pageInput.pressKey(1, 'Enter', context)).rejects.toMatchObject({
      code: 'COMMAND_CANCELLED',
    })
    expect(keyEvents.map((event) => event.type)).toEqual(['keyDown', 'keyUp'])
  })

  test('drag releases the mouse when the command is cancelled mid-move', async () => {
    const { context, cancel } = createCancellableContext()
    const mouseEvents: Array<string> = []
    let moved = 0
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: undefined },
          value: { x: 10, y: 20, width: 10, height: 10 },
        })),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, _method: string, params?: unknown) => {
            const type = (params as { type?: string } | undefined)?.type
            mouseEvents.push(type || 'unknown')
            moved += 1
            if (moved === 3) cancel()
            return undefined
          },
        ),
      }),
    )

    await expect(pageInput.dragElement(1, '#start', '#end', null, context)).rejects.toMatchObject({
      code: 'COMMAND_CANCELLED',
    })
    // 移动途中取消：最后的 mouseReleased 必须发出，页面不能停留在按下状态
    expect(mouseEvents.at(-1)).toBe('mouseReleased')
  })
})

describe('coordinate mouse and data drop', () => {
  test('remembers mouse position for buttons and wheel events', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tab: number, method: string, params: Record<string, unknown>) => {
            calls.push({ method, params })
          },
        ),
      }),
    )
    await pageInput.mouseMove(1, 15, 25)
    await pageInput.mouseButton(1, true, 'right')
    await pageInput.mouseWheel(1, 0, 100)
    await pageInput.mouseButton(1, false, 'right')
    expect(calls.map((call) => call.params)).toEqual([
      { type: 'mouseMoved', x: 15, y: 25 },
      { type: 'mousePressed', x: 15, y: 25, button: 'right', clickCount: 1 },
      { type: 'mouseWheel', x: 15, y: 25, deltaX: 0, deltaY: 100 },
      { type: 'mouseReleased', x: 15, y: 25, button: 'right', clickCount: 1 },
    ])
  })

  test('builds text and file DataTransfer events in the target frame', async () => {
    let expression = ''
    let frame: unknown
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '#drop',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tab: unknown, source: string, options: unknown) => {
            expression = source
            frame = options
            return { value: { found: true, dropped: true } }
          },
        ),
      }),
    )
    const result = await pageInput.dropData(
      1,
      '#drop',
      { 'text/plain': 'hello' },
      [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      '#frame',
    )
    expect(expression).toContain('new DataTransfer()')
    expect(expression).toContain('"text/plain":"hello"')
    expect(expression).toContain('YQ==')
    expect(expression).toContain("['dragenter', 'dragover', 'drop']")
    expect(frame).toMatchObject({ frameSelector: '#frame' })
    expect(result).toMatchObject({ dropped: true, textItems: 1, fileCount: 1 })
  })

  test('keeps element-not-found guidance for a missing drop target', async () => {
    const pageInput = createPageInput({ found: false })
    await expectElementNotFound(
      pageInput.dropData(1, '#missing', { 'text/plain': 'x' }, [], null),
      '#missing',
    )
  })
})

describe('element eval, locator and highlight tools', () => {
  function createElementToolInput(value: unknown, expressions: string[]) {
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '[data-autobrowser-ref="e1"]',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tab: unknown, source: string) => {
          expressions.push(source)
          return { value }
        }),
      }),
    )
  }

  test('passes a resolved element to function scripts', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput('element text', expressions)
    await expect(
      pageInput.evaluateScript(1, 'el => el.textContent', '#frame', undefined, '@e1'),
    ).resolves.toBe('element text')
    // 元素脚本同样包进隔离的 direct eval，声明不会落到页面全局
    expect(expressions[0]).toContain('(() => { const args = {};')
    expect(expressions[0]).toContain('return eval("(() => {')
    expect(expressions[0]).toContain('data-autobrowser-ref')
    expect(expressions[0]).toContain('__autobrowserElementNotFound')
    expect(expressions[0]).toContain('return (el => el.textContent)(el, args)')
  })

  test('keeps stale guidance when element eval cannot find its target', async () => {
    const pageInput = createElementToolInput({ __autobrowserElementNotFound: true }, [])
    await expectElementNotFound(
      pageInput.evaluateScript(1, 'el => el.textContent', null, undefined, '@e1'),
      '@e1',
    )
  })

  test('element scripts keep the not-found marker through the isolation wrapper', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '#missing',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tab: unknown, source: string) => {
          expressions.push(source)
          // 真实执行包好的表达式：deepQuerySelector 落空时必须把 marker 原样带回来
          const value = executePageExpression(source, {})
          return { value }
        }),
      }),
    )

    await expectElementNotFound(
      pageInput.evaluateScript(1, 'el => el.textContent', null, undefined, '@e1'),
      '@e1',
    )
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('return eval("(() => {')
  })

  test('generates locators with test-id, id and CSS path fallbacks', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput(
      { found: true, selector: '#submit', strategy: 'id', unique: true },
      expressions,
    )
    await expect(pageInput.generateLocator(1, '@e1', null)).resolves.toMatchObject({
      selector: '#submit',
      unique: true,
    })
    expect(expressions[0]).toContain('data-testid')
    expect(expressions[0]).toContain('CSS.escape(node.id)')
    expect(expressions[0]).toContain('nth-of-type')
  })

  test('stores and restores outlines per document and element', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput(
      { found: true, highlighted: true, count: 1 },
      expressions,
    )
    await pageInput.highlightElement(1, '@e1', '3px dashed red', false, null)
    await pageInput.highlightElement(1, undefined, undefined, true, null)
    expect(expressions[0]).toContain('__autobrowserHighlights')
    expect(expressions[0]).toContain('3px dashed red')
    expect(expressions[0]).toContain('previous.outline')
    expect(expressions[1]).toContain('for (const node of [...highlights.keys()]) restore(node)')
  })
})
