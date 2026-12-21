import { describe, expect, test } from 'bun:test'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import { createOperationContext } from '../extension/background/operation-context.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  ExtensionState,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'
import {
  createObserveState,
  ObserveNode,
  ObserveDocument,
  expressionHarness,
} from './fixtures/page-observe-harness.js'

describe('page observe waitForExpression', () => {
  test('wraps expressions so promise-returning functions are awaited', async () => {
    const expressions: string[] = []

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                outcome: {
                  status: 'matched',
                  value: {
                    waited: true,
                    condition: 'fn',
                    expression: 'Promise.resolve(true)',
                  },
                },
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForExpression(1, 'Promise.resolve(true)', 1000, null)

    expect(result).toEqual({
      waited: true,
      condition: 'fn',
      expression: 'Promise.resolve(true)',
    })
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('async () =>')
    expect(expressions[0]).toContain("await Promise.resolve(Function('return (' + ")
  })

  test('maps the page timeout marker to WAIT_NOT_CONFIRMED after one evaluate', async () => {
    let calls = 0
    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          calls += 1
          return {
            tab: { id: 1 },
            response: { result: {} },
            value: { outcome: { status: 'timeout' } },
          }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await expect(pageObserve.waitForExpression(1, 'window.ready', 50, null)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })
    expect(calls).toBe(1)
  })
})

describe('page observe selector waits', () => {
  test('waits for a new visible selector signature', async () => {
    let callCount = 0

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: stub<ExtensionState>({}),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
          tab: stubTab(1),
          pageEpoch: 1,
          resolvedSelector: selector,
        }),
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tabId: unknown) => {
          callCount += 1
          return {
            tab: { id: 1 },
            response: { result: {} },
            value: {
              outcome: {
                status: 'matched',
                value: {
                  waited: true,
                  condition: 'selector-new',
                  selector: 'article',
                  state: 'new',
                },
              },
            },
          }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForSelectorState(1, 'article', 'new', 1000, null)

    expect(result).toEqual({
      waited: true,
      condition: 'selector-new',
      selector: 'article',
      state: 'new',
    })
    expect(callCount).toBe(1)
  })
})
describe('page observe waitForText gone', () => {
  test('waits for text to disappear when gone is set', async () => {
    const expressions: string[] = []

    const pageObserve = createPageObserveDomain(
      stub<PageObserveDependencies>({
        state: createObserveState(),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: async () => {
          throw new Error('not used')
        },
        resolveFrameTarget: async () => {
          throw new Error('not used')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            expressions.push(expression)
            return {
              tab: { id: 1 },
              response: { result: {} },
              value: {
                outcome: {
                  status: 'matched',
                  value: { waited: true, condition: 'text-gone', text: 'Loading' },
                },
              },
            }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageObserve.waitForText(1, 'Loading', 1000, null, true)

    expect(result).toEqual({ waited: true, condition: 'text-gone', text: 'Loading' })
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('deepTextIncludes(document, "Loading")')
    expect(expressions[0]).toContain('return !found')
  })

  test('reads text inside nested open shadow roots and does not treat it as gone', async () => {
    const deepButton = new ObserveNode()
    deepButton.innerText = 'Deep Save'
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = new ObserveDocument([deepButton])
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([innerHost])
    const doc = new ObserveDocument([outerHost])
    doc.body.innerText = 'Light DOM text'
    const h = expressionHarness(doc)

    const found = await h.domain.waitForText(1, 'deep save', 1000, null, false)
    expect(found).toEqual({ waited: true, condition: 'text', text: 'deep save' })
    const lightFound = await h.domain.waitForText(1, 'light dom', 1000, null, false)
    expect(lightFound).toEqual({ waited: true, condition: 'text', text: 'light dom' })

    // shadow root 里仍有文本时，text-gone 不能被 document.body.innerText 误判为已消失
    await expect(h.domain.waitForText(1, 'Deep Save', 100, null, true)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })

    deepButton.innerText = ''
    const gone = await h.domain.waitForText(1, 'Deep Save', 1000, null, true)
    expect(gone).toEqual({ waited: true, condition: 'text-gone', text: 'Deep Save' })
  })

  test('ignores script/style/hidden text and matches nested shadow direct text nodes', async () => {
    const style = new ObserveNode('STYLE')
    style.innerText = '.save::before { content: "Hidden Save" }'
    const script = new ObserveNode('SCRIPT')
    script.innerText = 'const label = "Hidden Save"'
    const hiddenByStyle = new ObserveNode('DIV')
    hiddenByStyle.innerText = 'Hidden Save'
    hiddenByStyle.style.display = 'none'
    const hiddenByAttribute = new ObserveNode('DIV')
    hiddenByAttribute.innerText = 'Hidden Save'
    hiddenByAttribute.hidden = true

    const innerShadow = new ObserveDocument()
    innerShadow.childNodes = [{ nodeType: 3, textContent: 'Direct Shadow Save' }]
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = innerShadow
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([innerHost])

    const doc = new ObserveDocument([style, script, hiddenByStyle, hiddenByAttribute, outerHost])
    const h = expressionHarness(doc)

    // querySelectorAll('*') 会返回这些元素，但源码/隐藏内容不能当作可见文本。
    await expect(h.domain.waitForText(1, 'Hidden Save', 100, null, false)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })
    const gone = await h.domain.waitForText(1, 'Hidden Save', 1000, null, true)
    expect(gone).toEqual({ waited: true, condition: 'text-gone', text: 'Hidden Save' })

    const direct = await h.domain.waitForText(1, 'direct shadow save', 1000, null, false)
    expect(direct).toEqual({ waited: true, condition: 'text', text: 'direct shadow save' })
  })
})
function createWaitCancellationContext() {
  const operation = createOperationContext('wait-cancel-test', null)
  return {
    context: operation.context,
    cancel: (reason = 'relay budget elapsed') => operation.cancel(reason),
    dispose: operation.dispose,
  }
}

function createWaitDependencies(overrides: {
  evaluateInTabContext: EvaluateInTabContext
  sendDebuggerCommand?: SendDebuggerCommand
}) {
  return stub<PageObserveDependencies>({
    state: createObserveState(),
    getTargetTab: async () => stubTab(1),
    resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
      tab: stubTab(1),
      pageEpoch: 1,
      resolvedSelector: selector,
    }),
    resolveFrameTarget: async () => {
      throw new Error('not used')
    },
    evaluateInTabContext: overrides.evaluateInTabContext,
    sendDebuggerCommand: overrides.sendDebuggerCommand ?? stubDebuggerCommand(undefined),
  })
}

function defineGlobalTestValue(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

function installDebuggerEventStub(options: { onAddListener?: () => void } = {}) {
  const originalChrome = globalThis.chrome
  const added: Array<(source: { tabId?: number }, method: string, params?: unknown) => void> = []
  const removed: Array<(source: { tabId?: number }, method: string, params?: unknown) => void> = []
  defineGlobalTestValue('chrome', {
    debugger: {
      onEvent: {
        addListener: (
          listener: (source: { tabId?: number }, method: string, params?: unknown) => void,
        ) => {
          added.push(listener)
          options.onAddListener?.()
        },
        removeListener: (
          listener: (source: { tabId?: number }, method: string, params?: unknown) => void,
        ) => {
          removed.push(listener)
        },
      },
    },
  })
  return {
    added,
    removed,
    restore: () => defineGlobalTestValue('chrome', originalChrome),
  }
}

function installTimerSpy() {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const created: Array<{ id: ReturnType<typeof setTimeout>; delay: number | undefined }> = []
  const cleared: Array<ReturnType<typeof setTimeout>> = []
  const spySetTimeout = (
    callback: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    const id = Reflect.apply(originalSetTimeout, globalThis, [
      callback,
      delay,
      ...args,
    ]) as ReturnType<typeof setTimeout>
    created.push({ id, delay })
    return id
  }
  const spyClearTimeout = (id?: ReturnType<typeof setTimeout>): void => {
    if (id !== undefined) cleared.push(id)
    Reflect.apply(originalClearTimeout, globalThis, [id])
  }
  Reflect.set(globalThis, 'setTimeout', spySetTimeout)
  Reflect.set(globalThis, 'clearTimeout', spyClearTimeout)
  return {
    created,
    cleared,
    restore: () => {
      Reflect.set(globalThis, 'setTimeout', originalSetTimeout)
      Reflect.set(globalThis, 'clearTimeout', originalClearTimeout)
    },
  }
}
describe('page observe wait cancellation', () => {
  test('running time wait rejects promptly with COMMAND_CANCELLED', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    const pageObserve = createPageObserveDomain(
      createWaitDependencies({
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          throw new Error('time wait must not evaluate')
        }),
      }),
    )

    const startedAt = Date.now()
    const pending = pageObserve.waitWithTimeout(1, 5000, context)
    await Bun.sleep(20)
    cancel()
    await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(Date.now() - startedAt).toBeLessThan(500)
    dispose()
  })

  for (const kind of ['selector', 'text', 'fn'] as const) {
    test(`${kind} polling stops after cancellation and does not evaluate again`, async () => {
      const { context, cancel, dispose } = createWaitCancellationContext()
      const evaluateOptions: Array<EvaluateInTabContextOptions | undefined> = []
      let firstEvaluated!: () => void
      const firstEvaluatedPromise = new Promise<void>((resolve) => {
        firstEvaluated = resolve
      })
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(
            async (_tabId: unknown, _expression: string, options?: EvaluateInTabContextOptions) => {
              evaluateOptions.push(options)
              firstEvaluated()
              return { tab: stubTab(1), response: { result: {} }, value: false }
            },
          ),
        }),
      )

      const pending =
        kind === 'selector'
          ? pageObserve.waitForSelectorState(1, '#done', 'visible', 1000, null, context)
          : kind === 'text'
            ? pageObserve.waitForText(1, 'Done', 1000, null, false, context)
            : pageObserve.waitForExpression(1, 'window.done', 1000, null, context)
      const outcome = pending.catch((error) => error)
      await firstEvaluatedPromise
      const cancelledAt = Date.now()
      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(Date.now() - cancelledAt).toBeLessThan(300)
      expect(evaluateOptions).toHaveLength(2)
      expect(evaluateOptions[0]?.commandContext).not.toBe(context)
      expect(evaluateOptions[0]?.commandContext?.cancelled).toBe(true)
      expect(evaluateOptions[1]?.commandContext).toBeUndefined()

      // 第二次调用是取消探针；超过一个轮询间隔后没有新的条件 evaluate。
      await Bun.sleep(120)
      expect(evaluateOptions).toHaveLength(2)
      dispose()
    })
  }

  test('cancelling load wait cleans up the debugger listener and timer and drops a late event', async () => {
    const debuggerStub = installDebuggerEventStub()
    const timerSpy = installTimerSpy()
    const { context, cancel, dispose } = createWaitCancellationContext()
    const evaluateOptions: Array<EvaluateInTabContextOptions | undefined> = []
    const debuggerCalls: Array<{ method: string; context: unknown }> = []
    let enableStarted!: () => void
    const enableStartedPromise = new Promise<void>((resolve) => {
      enableStarted = resolve
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(
            async (_tabId: unknown, expression: string, options?: EvaluateInTabContextOptions) => {
              expect(expression).toBe('document.readyState')
              evaluateOptions.push(options)
              return { tab: stubTab(1), response: { result: {} }, value: 'interactive' }
            },
          ),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (
              _tabId: number,
              method: string,
              _params?: Record<string, unknown>,
              commandContext?: unknown,
            ) => {
              debuggerCalls.push({ method, context: commandContext })
              enableStarted()
              return undefined
            },
          ),
        }),
      )

      const pending = pageObserve.waitForLoadEvent(1, 4321, context)
      const outcome = pending.catch((error) => error)
      await enableStartedPromise
      expect(evaluateOptions[0]?.commandContext).toBe(context)
      expect(debuggerCalls).toEqual([{ method: 'Page.enable', context }])
      expect(debuggerStub.added).toHaveLength(1)

      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
      const debuggerTimer = timerSpy.created.find((entry) => entry.delay === 4321)
      expect(debuggerTimer).toBeDefined()
      expect(timerSpy.cleared).toContain(debuggerTimer!.id)

      // 迟到的 load 事件不能把已取消的 wait 变成成功。
      debuggerStub.added[0]!({ tabId: 1 }, 'Page.loadEventFired', {})
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    } finally {
      timerSpy.restore()
      debuggerStub.restore()
      dispose()
    }
  })

  test('cancelling networkidle wait cleans up and forwards context to lifecycle commands', async () => {
    const debuggerStub = installDebuggerEventStub()
    const timerSpy = installTimerSpy()
    const { context, cancel, dispose } = createWaitCancellationContext()
    const debuggerCalls: Array<{ method: string; context: unknown }> = []
    let lifecycleStarted!: () => void
    const lifecycleStartedPromise = new Promise<void>((resolve) => {
      lifecycleStarted = resolve
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
            throw new Error('networkidle must not evaluate before subscribing')
          }),
          sendDebuggerCommand: stub<SendDebuggerCommand>(
            async (
              _tabId: number,
              method: string,
              _params?: Record<string, unknown>,
              commandContext?: unknown,
            ) => {
              debuggerCalls.push({ method, context: commandContext })
              if (method === 'Page.setLifecycleEventsEnabled') lifecycleStarted()
              return undefined
            },
          ),
        }),
      )

      const pending = pageObserve.waitForNetworkIdle(1, 4321, context)
      const outcome = pending.catch((error) => error)
      await lifecycleStartedPromise
      expect(debuggerCalls).toContainEqual({ method: 'Page.enable', context })
      expect(debuggerCalls).toContainEqual({
        method: 'Page.setLifecycleEventsEnabled',
        context,
      })
      expect(debuggerStub.added).toHaveLength(1)

      cancel()
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
      const debuggerTimer = timerSpy.created.find((entry) => entry.delay === 4321)
      expect(debuggerTimer).toBeDefined()
      expect(timerSpy.cleared).toContain(debuggerTimer!.id)

      debuggerStub.added[0]!({ tabId: 1 }, 'Page.lifecycleEvent', { name: 'networkidle' })
      expect(await outcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
    } finally {
      timerSpy.restore()
      debuggerStub.restore()
      dispose()
    }
  })

  test('pre-cancelled context does not start a wait evaluation', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    let evaluated = 0
    const pageObserve = createPageObserveDomain(
      createWaitDependencies({
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          evaluated += 1
          return { tab: stubTab(1), response: { result: {} }, value: true }
        }),
      }),
    )

    cancel('pre-cancelled')
    await expect(
      pageObserve.waitForSelectorState(1, '#done', 'visible', 1000, null, context),
    ).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(evaluated).toBe(0)
    dispose()
  })

  test('an abort between listener registration and enable never calls enable', async () => {
    const { context, cancel, dispose } = createWaitCancellationContext()
    const debuggerCalls: Array<{ method: string }> = []
    // abort 恰好落在 listener 注册之后、enable 之前
    const debuggerStub = installDebuggerEventStub({
      onAddListener: () => cancel('aborted before enable'),
    })
    try {
      const pageObserve = createPageObserveDomain(
        createWaitDependencies({
          evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
            tab: stubTab(1),
            response: { result: {} },
            value: 'interactive',
          })),
          sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: number, method: string) => {
            debuggerCalls.push({ method })
            return undefined
          }),
        }),
      )

      const pending = pageObserve.waitForLoadEvent(1, 4321, context)
      await expect(pending).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
      // 等待已被取消：不能再向页面发送 Page.enable
      expect(debuggerCalls).toEqual([])
      expect(debuggerStub.removed).toEqual([debuggerStub.added[0]!])
    } finally {
      debuggerStub.restore()
      dispose()
    }
  })
})
