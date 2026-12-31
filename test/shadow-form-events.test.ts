import { describe, expect, test } from 'bun:test'
import { FILL_VALUE_HELPER_SOURCE } from '../extension/background/page-script-sources.generated.js'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createPointerCommands } from '../extension/background/page-input-pointer.js'
import { createExtensionState } from '../extension/background/state.js'
import { executePageExpression } from './fixtures/page-input-helpers.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
  SendDebuggerCommand,
} from '../extension/background/types.js'

interface CapturedEvent {
  type: string
  bubbles?: boolean
  composed?: boolean
}

interface FillTarget {
  tagName?: string
  type?: string
  value?: string
  checked?: boolean
  isContentEditable?: boolean
  textContent?: string
  options?: Array<{ text: string; value: string }>
  focus: () => void
  dispatchEvent: (event: CapturedEvent) => boolean
}

function loadApplyFillValue() {
  const factory = new Function(
    `${FILL_VALUE_HELPER_SOURCE}\nreturn ({ applyFillValue });`,
  ) as () => {
    applyFillValue: (node: unknown, value: string) => { found: boolean; reason?: string }
  }
  return factory().applyFillValue
}

function createFillTarget(overrides: Partial<FillTarget> = {}) {
  const events: CapturedEvent[] = []
  const node: FillTarget = {
    tagName: 'INPUT',
    type: 'text',
    value: 'old',
    checked: false,
    options: [],
    focus: () => undefined,
    dispatchEvent: (event: CapturedEvent) => {
      events.push(event)
      return true
    },
    ...overrides,
  }
  return { node, events }
}

describe('applyFillValue composed events across shadow roots', () => {
  const applyFillValue = loadApplyFillValue()

  test('input, textarea, contenteditable, select and checkbox dispatch composed input/change', () => {
    const cases: Array<{
      name: string
      overrides: Partial<FillTarget>
      value: string
      assertNode: (node: FillTarget) => void
    }> = [
      {
        name: 'input',
        overrides: { tagName: 'INPUT', type: 'text' },
        value: 'new value',
        assertNode: (node) => expect(node.value).toBe('new value'),
      },
      {
        name: 'textarea',
        overrides: { tagName: 'TEXTAREA', type: '' },
        value: 'new text',
        assertNode: (node) => expect(node.value).toBe('new text'),
      },
      {
        name: 'contenteditable',
        overrides: { tagName: 'DIV', isContentEditable: true, textContent: 'old' },
        value: 'new content',
        assertNode: (node) => expect(node.textContent).toBe('new content'),
      },
      {
        name: 'select',
        overrides: {
          tagName: 'SELECT',
          options: [
            { text: 'Option A', value: 'a' },
            { text: 'Option B', value: 'b' },
          ],
        },
        value: 'Option A',
        assertNode: (node) => expect(node.value).toBe('a'),
      },
      {
        name: 'checkbox',
        overrides: { tagName: 'INPUT', type: 'checkbox' },
        value: 'true',
        assertNode: (node) => expect(node.checked).toBe(true),
      },
    ]

    for (const item of cases) {
      const { node, events } = createFillTarget(item.overrides)
      const result = applyFillValue(node, item.value)

      expect(result.found, item.name).toBe(true)
      item.assertNode(node)
      expect(
        events.map((event) => event.type),
        item.name,
      ).toEqual(['input', 'change'])
      expect(
        events.every((event) => event.composed === true && event.bubbles === true),
        item.name,
      ).toBe(true)
    }
  })
})

describe('selectOption composed events and native value setter', () => {
  async function runSelectOption(document: { querySelectorAll: () => unknown[] }) {
    let captured = ''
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
            captured = expression
            const value = executePageExpression(expression, document)
            return { tab: { id: 1 }, response: { result: undefined }, value }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    const result = await pageInput.selectOption(1, '#sel', 'new', null)
    return { result, captured }
  }

  test('uses the native HTMLSelectElement value setter and composed input/change events', async () => {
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
    const events: CapturedEvent[] = []
    const node: Record<string, unknown> = {
      tagName: 'SELECT',
      matches: (selector: string) => selector === '#sel',
      focus: () => undefined,
      ownerDocument: { defaultView: { HTMLSelectElement: { prototype } } },
      dispatchEvent: (event: CapturedEvent) => {
        events.push(event)
        // 模拟 React 受控监听：只有原生 setter 绕过实例包装后，事件里看到的 DOM 值才与 tracker 不同
        if (event.type === 'input' && domValue !== trackedValue) {
          trackedValue = domValue
          controlledValue = domValue
        }
        return true
      },
    }
    // 实例上的 value setter 模拟 React 的 value tracker 包装
    Object.defineProperty(node, 'value', {
      configurable: true,
      get: () => domValue,
      set: (next: string) => {
        domValue = next
        trackedValue = next
      },
    })

    const { result, captured } = await runSelectOption({ querySelectorAll: () => [node] })

    expect(captured).toContain('HTMLSelectElement')
    expect(result).toEqual({ found: true, value: 'new' })
    expect(controlledValue).toBe('new')
    expect(events.map((event) => event.type)).toEqual(['input', 'change'])
    expect(events.every((event) => event.composed === true && event.bubbles === true)).toBe(true)
  })

  test('falls back to direct value assignment when no select prototype is available', async () => {
    const events: CapturedEvent[] = []
    const node: Record<string, unknown> = {
      tagName: 'SELECT',
      matches: (selector: string) => selector === '#sel',
      focus: () => undefined,
      value: 'old',
      dispatchEvent: (event: CapturedEvent) => {
        events.push(event)
        return true
      },
    }

    const { result } = await runSelectOption({ querySelectorAll: () => [node] })

    expect(result).toEqual({ found: true, value: 'new' })
    expect(events.map((event) => event.type)).toEqual(['input', 'change'])
    expect(events.every((event) => event.composed === true && event.bubbles === true)).toBe(true)
  })
})

interface Rect {
  left: number
  top: number
  width: number
  height: number
}

interface RecordedClickEvent {
  type: string
  bubbles?: boolean
  composed?: boolean
  clientX?: number
  clientY?: number
  button?: number
}

class FakeClickWindow {
  innerWidth = 1280
  innerHeight = 720

  getComputedStyle(node: { style: { display: string; visibility: string; opacity: string } }) {
    return node.style
  }
}

class FakeClickDocument {
  defaultView: FakeClickWindow
  hitTarget: FakeClickElement | null = null

  constructor(window: FakeClickWindow) {
    this.defaultView = window
  }

  elementFromPoint(): FakeClickElement | null {
    return this.hitTarget
  }
}

class FakeClickElement {
  nodeType = 1
  tagName = 'INPUT'
  isConnected = true
  disabled = false
  inert = false
  attributes = new Map<string, string>()
  parentElement: FakeClickElement | null = null
  parentNode: FakeClickElement | null = null
  ownerDocument: FakeClickDocument
  style = { display: 'block', visibility: 'visible', opacity: '1' }
  shadowRoot: unknown = null
  rect: Rect = { left: 10, top: 20, width: 100, height: 50 }
  firstRect: Rect | null = null
  rectCalls = 0
  trace: string[] = []
  events: RecordedClickEvent[] = []
  listeners: Array<{ type: string; listener: (event: { type: string }) => void }> = []

  constructor(ownerDocument: FakeClickDocument) {
    this.ownerDocument = ownerDocument
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  closest(): null {
    return null
  }

  getRootNode(): FakeClickDocument {
    return this.ownerDocument
  }

  getBoundingClientRect(): Rect {
    this.rectCalls += 1
    if (this.firstRect && this.rectCalls === 1) return this.firstRect
    return this.rect
  }

  addEventListener(type: string, listener: (event: { type: string }) => void): void {
    this.listeners.push({ type, listener })
  }

  removeEventListener(type: string, listener: (event: { type: string }) => void): void {
    this.listeners = this.listeners.filter(
      (entry) => entry.type !== type || entry.listener !== listener,
    )
  }

  focus(): void {
    this.trace.push('focus')
  }

  dispatchEvent(event: RecordedClickEvent): boolean {
    this.events.push(event)
    this.trace.push(event.type)
    return true
  }

  click(): void {
    this.trace.push('click')
  }

  scrollIntoView(): void {}
}

function createDomFallbackHarness(options: { boxMeasuredLater?: boolean } = {}) {
  const window = new FakeClickWindow()
  const document = new FakeClickDocument(window)
  const target = new FakeClickElement(document)
  if (options.boxMeasuredLater) {
    // 首次测量为零尺寸（getElementBox 返回 null），后续可点性检查时已可见
    target.firstRect = { left: 0, top: 0, width: 0, height: 0 }
  }
  document.hitTarget = target

  const state = createExtensionState(1)
  const tab = stubTab(1, { url: 'https://example.test/form' })
  const pageInput = createPointerCommands(
    stub<Parameters<typeof createPointerCommands>[0]>({
      state,
      getTargetTab: async () => tab,
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
        tab,
        resolvedSelector: '#field',
      })),
      resolveFrameTarget: async () => {
        throw new Error('unused in DOM fallback tests')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string) => {
          const value: unknown = new Function(
            'document',
            'window',
            'deepQuerySelector',
            'source',
            'return eval(source)',
          )(
            document,
            window,
            (_root: unknown, selector: string) => (selector === '#field' ? target : null),
            expression,
          )
          return { tab, response: { result: undefined }, value }
        },
      ),
      sendDebuggerCommand: stub<SendDebuggerCommand>(async () => undefined),
      sleep: async () => undefined,
    }),
    stub<Parameters<typeof createPointerCommands>[1]>({
      detectNavigationAfterClick: async () => false,
      waitForPageSettled: async () => ({ settled: true }),
    }),
  )
  return {
    pageInput,
    target,
    click: async () => await pageInput.clickSelector(1, '#field', null, 1000),
  }
}

describe('DOM fallback click focus and pointer/mouse sequence', () => {
  const expectedTrace = ['focus', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const expectedTypes = ['pointerdown', 'mousedown', 'pointerup', 'mouseup']

  test('boxResult-empty fallback focuses and dispatches pointer/mouse events before click', async () => {
    const h = createDomFallbackHarness({ boxMeasuredLater: true })

    await expect(h.click()).resolves.toMatchObject({
      found: true,
      selector: '#field',
      domFallback: true,
    })
    expect(h.target.trace).toEqual(expectedTrace)
    expect(h.target.events.map((event) => event.type)).toEqual(expectedTypes)
    expect(
      h.target.events.every((event) => event.composed === true && event.bubbles === true),
    ).toBe(true)
    expect(h.target.events[0]).toMatchObject({ clientX: 60, clientY: 45, button: 0 })
  })

  test('observed CDP fallback also dispatches the pointer/mouse sequence before click', async () => {
    const h = createDomFallbackHarness()

    await expect(h.click()).resolves.toMatchObject({
      found: true,
      selector: '#field',
      domFallback: true,
    })
    expect(h.target.trace).toEqual(expectedTrace)
    expect(h.target.events.map((event) => event.type)).toEqual(expectedTypes)
    expect(
      h.target.events.every((event) => event.composed === true && event.bubbles === true),
    ).toBe(true)
  })
})
