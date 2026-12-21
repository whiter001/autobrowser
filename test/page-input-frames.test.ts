import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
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
import { createCancellableContext, executePageExpression } from './fixtures/page-input-helpers.js'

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
