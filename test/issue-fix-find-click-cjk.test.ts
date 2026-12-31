import { describe, expect, test } from 'bun:test'
import { lazyValue } from '../extension/background/lazy.js'
import { createFindCommandHandler } from '../extension/background/handlers/find.js'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import { createPointerCommands } from '../extension/background/page-input-pointer.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDomain, PageObserveDomain } from '../extension/background/command-domains.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
  SendDebuggerCommand,
  TabInput,
  TabWithId,
} from '../extension/background/types.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'

// ---------------------------------------------------------------------------
// 轻量假 DOM（find 脚本真实执行）：只模拟脚本用到的 DOM API。
// 与 find-cjk-and-name.test.ts 的桩保持一致，额外支持 elementFromPoint 与视口尺寸，
// 用于验证缺省 position 的「中心可点」候选偏好。
// ---------------------------------------------------------------------------

type MockStyle = { display: string; visibility: string; opacity: string }
type Rect = { left: number; top: number; width: number; height: number }

function collectDescendants(nodes: MockNode[]): MockNode[] {
  const collected: MockNode[] = []
  const visit = (list: MockNode[]) => {
    for (const node of list) {
      collected.push(node)
      visit(node.children)
    }
  }
  visit(nodes)
  return collected
}

class MockNode {
  readonly nodeType = 1
  tagName: string
  attributes = new Map<string, string>()
  children: MockNode[] = []
  parentElement: MockNode | null = null
  ownerDocument!: MockDocument
  innerText = ''
  textContent = ''
  id = ''
  type = 'text'
  value = ''
  labels: MockNode[] | null = null
  rect: Rect = { left: 0, top: 0, width: 40, height: 20 }
  style: MockStyle = { display: 'block', visibility: 'visible', opacity: '1' }
  shadowRoot: unknown = null

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  querySelectorAll(selector: string): MockNode[] {
    return collectDescendants(this.children).filter((node) => node.matches(selector))
  }

  getBoundingClientRect(): Rect {
    return this.rect
  }

  getRootNode(): MockDocument {
    return this.ownerDocument
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => this.matchesPart(part.trim()))
  }

  closest(selector: string): MockNode | null {
    if (this.matches(selector)) return this
    return this.parentElement?.closest(selector) ?? null
  }

  private matchesPart(part: string): boolean {
    if (!part) return false
    if (part === '*') return true

    const notIndex = part.indexOf(':not(')
    if (notIndex >= 0) {
      const inner = part.slice(notIndex + 5, part.lastIndexOf(')'))
      return this.matchesPart(part.slice(0, notIndex)) && !this.matchesPart(inner)
    }

    let rest = part
    const tagMatch = /^([a-z0-9-]+|\*)/i.exec(rest)
    if (tagMatch) {
      if (tagMatch[1] !== '*' && this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) {
        return false
      }
      rest = rest.slice(tagMatch[0].length)
    }

    const idMatch = /#([\w-]+)/.exec(rest)
    if (idMatch && this.id !== idMatch[1]) return false

    const classes = String(this.attributes.get('class') ?? '')
      .split(/\s+/)
      .filter(Boolean)
    for (const match of rest.matchAll(/\.([\w-]+)/g)) {
      if (!classes.includes(match[1]!)) return false
    }

    for (const match of rest.matchAll(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/g)) {
      const name = match[1]!
      const expected = match[2] ?? match[3] ?? match[4]
      if (!this.attributes.has(name)) return false
      if (expected !== undefined && this.attributes.get(name) !== expected) return false
    }

    return true
  }
}

class MockInput extends MockNode {
  constructor() {
    super('INPUT')
    this.setAttribute('type', 'text')
  }
}

class MockAnchor extends MockNode {
  constructor() {
    super('A')
    this.setAttribute('href', '/target')
  }
}

class MockDocument {
  title = ''
  readyState = 'complete'
  body = { innerText: '' }
  defaultView = {
    innerWidth: 1280,
    innerHeight: 720,
    getComputedStyle: (node: MockNode) => node.style,
  }
  __autobrowserObservation?: unknown
  hitTest: ((x: number, y: number) => MockNode | null) | null = null
  roots: MockNode[]

  constructor(roots: MockNode[] = []) {
    this.roots = roots
    this.attach()
  }

  elementFromPoint(x: number, y: number): MockNode | null {
    return this.hitTest ? this.hitTest(x, y) : null
  }

  attach(): void {
    const visit = (nodes: MockNode[], parentElement: MockNode | null) => {
      for (const node of nodes) {
        node.ownerDocument = this
        node.parentElement = parentElement
        visit(node.children, node)
      }
    }
    visit(this.roots, null)
  }

  querySelectorAll(selector: string): MockNode[] {
    this.attach()
    return collectDescendants(this.roots).filter((node) => node.matches(selector))
  }

  getElementById(id: string): MockNode | null {
    this.attach()
    return collectDescendants(this.roots).find((node) => node.id === id) ?? null
  }
}

function setRect(
  node: MockNode,
  left: number,
  top: number,
  width: number,
  height: number,
): MockNode {
  node.rect = { left, top, width, height }
  return node
}

function createFindHarness(roots: MockNode[]) {
  const document = new MockDocument(roots)
  const state = createExtensionState(57978)
  const domain = createPageObserveDomain(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
        async (_: unknown, selector: string) => ({ tab: stubTab(1), resolvedSelector: selector }),
      ),
      resolveFrameTarget: async () => {
        throw new Error('unused')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(async (_: unknown, expression: string) => {
        const value = await new Function(
          'document',
          'location',
          'window',
          'HTMLElement',
          'HTMLInputElement',
          'HTMLAnchorElement',
          'HTMLIFrameElement',
          'getComputedStyle',
          `return ${expression}`,
        )(
          document,
          { href: document.title },
          { scrollX: 0, scrollY: 0 },
          MockNode,
          MockInput,
          MockAnchor,
          MockNode,
          document.defaultView.getComputedStyle,
        )
        return { tab: stubTab(1), response: { result: {} }, value }
      }),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
  return {
    document,
    domain,
    find: (options: Record<string, unknown>) =>
      domain.findSemanticTarget(1, options as unknown as FindSemanticTargetOptions, null),
  }
}

function mockButton(text: string, rect?: Rect): MockNode {
  const node = new MockNode('BUTTON')
  node.innerText = text
  if (rect) node.rect = rect
  return node
}

describe('find role CJK spacing (executed page script)', () => {
  function fixture() {
    const confirm = mockButton('确 定')
    const cancel = mockButton('撤 回')
    const dialog = new MockNode('DIV')
    dialog.id = 'dialog'
    dialog.children = [confirm, cancel]
    return { confirm, cancel, dialog }
  }

  test('role/name matches spaced CJK button names with and without exact', async () => {
    const { dialog } = fixture()
    const h = createFindHarness([dialog])

    for (const name of ['确定', '确 定']) {
      const normal = await h.find({ strategy: 'role', role: 'button', name })
      expect(normal.found).toBe(true)
      // 展示用 name 保留页面原文，不被归一化改写
      expect((normal.match as Record<string, unknown>).name).toBe('确 定')

      const exact = await h.find({ strategy: 'role', role: 'button', name, exact: true })
      expect(exact.found).toBe(true)
      expect((exact.match as Record<string, unknown>).name).toBe('确 定')
    }

    const cancel = await h.find({ strategy: 'role', role: 'button', name: '撤回', exact: true })
    expect((cancel.match as Record<string, unknown>).name).toBe('撤 回')
  })

  test('role/name with within still matches spaced CJK names', async () => {
    const { dialog } = fixture()
    const outside = mockButton('确 定')
    const h = createFindHarness([outside, dialog])

    const scoped = await h.find({
      strategy: 'role',
      role: 'button',
      name: '确定',
      exact: true,
      within: ['#dialog'],
    })
    expect(scoped.found).toBe(true)
    expect(scoped.within).toEqual(['#dialog'])
    expect((scoped.match as Record<string, unknown>).name).toBe('确 定')
  })

  test('role/name matches CJK names separated by zero-width space U+200B', async () => {
    const button = mockButton('确\u200B定')
    const h = createFindHarness([button])

    for (const exact of [false, true]) {
      const result = await h.find({ strategy: 'role', role: 'button', name: '确定', exact })
      expect(result.found).toBe(true)
      expect((result.match as Record<string, unknown>).name).toBe('确\u200B定')
    }

    const spaced = await h.find({
      strategy: 'role',
      role: 'button',
      name: '确 \u200B 定',
      exact: true,
    })
    expect(spaced.found).toBe(true)
  })

  test('nested candidates dedupe by normalized CJK text', async () => {
    const wrapper = new MockNode('DIV')
    wrapper.setAttribute('role', 'button')
    wrapper.setAttribute('tabindex', '0')
    wrapper.innerText = '确 定'
    const inner = mockButton('确定')
    wrapper.children = [inner]
    const h = createFindHarness([wrapper])

    const result = await h.find({ strategy: 'role', role: 'button', name: '确定', candidates: 5 })
    const candidates = result.candidates as Array<Record<string, unknown>>
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ tag: 'button' })
  })
})

describe('find default candidate preference (executed page script)', () => {
  function twoBranches() {
    const first = mockButton('确定', { left: 0, top: 0, width: 40, height: 20 })
    const second = mockButton('确定', { left: 200, top: 0, width: 40, height: 20 })
    const overlay = new MockNode('DIV')
    overlay.setAttribute('class', 'v-modal')
    overlay.id = 'mask'
    const h = createFindHarness([first, second, overlay])
    return { h, first, second, overlay }
  }

  test('without explicit position prefers the center-clickable branch', async () => {
    const { h, second, overlay } = twoBranches()
    // 第一个分支被遮罩挡住（中心命中遮罩），第二个分支中心命中自身
    h.document.hitTest = (x) => (x < 100 ? overlay : second)

    const result = await h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(result.found).toBe(true)
    expect(result.match).toMatchObject({ x: 220, y: 10 })
  })

  test('falls back to DOM order when no candidate is center-clickable', async () => {
    const { h, overlay } = twoBranches()
    h.document.hitTest = () => overlay

    const result = await h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(result.match).toMatchObject({ x: 20, y: 10 })
  })

  test('keeps DOM order when all candidates are clickable or hit-test is unavailable', async () => {
    const clickable = twoBranches()
    clickable.h.document.hitTest = (x) => (x < 100 ? clickable.first : clickable.second)
    const both = await clickable.h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(both.match).toMatchObject({ x: 20 })

    const noHitTest = twoBranches()
    const none = await noHitTest.h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(none.match).toMatchObject({ x: 20 })
  })

  test('prefers an unobstructed shadow DOM button whose top hit is retargeted to its host', async () => {
    const first = mockButton('确定', { left: 200, top: 0, width: 40, height: 20 })
    const host = new MockNode('DIV')
    host.id = 'micro-host'
    host.rect = { left: 0, top: 0, width: 60, height: 40 }
    const shadowButton = mockButton('确定', { left: 10, top: 10, width: 40, height: 20 })
    // document.querySelectorAll 不含 shadow 子树，find 的深度遍历通过 host.shadowRoot 找到 shadowButton
    host.shadowRoot = {
      elementFromPoint: () => shadowButton,
      querySelectorAll: (selector: string) =>
        selector === '*' ? [shadowButton] : [shadowButton].filter((n) => n.matches(selector)),
    }
    const h = createFindHarness([host, first])
    shadowButton.ownerDocument = h.document
    host.ownerDocument = h.document
    h.document.hitTest = (x) => (x < 100 ? host : first)

    const result = await h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(result.found).toBe(true)
    expect(result.match).toMatchObject({ tag: 'button', x: 30, y: 20 })
  })

  test('treats elementFromPoint null and off-viewport centers as not clickable', async () => {
    const { h, first, second } = twoBranches()
    // first 在视口内但 elementFromPoint 返回 null；second 在视口外
    setRect(second, 2000, 0, 40, 20)
    h.document.hitTest = () => null
    const nullHit = await h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(nullHit.match).toMatchObject({ x: first.rect.left + 20 })

    // second 虽然命中自身但在视口外，不能因为 elementFromPoint 把它当可点
    h.document.hitTest = (x) => (x < 100 ? first : second)
    const offView = await h.find({ strategy: 'role', role: 'button', name: '确定' })
    expect(offView.match).toMatchObject({ x: 20 })
  })

  test('explicit nth/last positions keep DOM-order semantics', async () => {
    const { h, second, overlay } = twoBranches()
    h.document.hitTest = (x) => (x < 100 ? overlay : second)

    const nthFirst = await h.find({
      strategy: 'role',
      role: 'button',
      name: '确定',
      position: 'nth=1',
    })
    expect(nthFirst.match).toMatchObject({ x: 20 })

    const last = await h.find({
      strategy: 'role',
      role: 'button',
      name: '确定',
      position: 'last',
    })
    expect(last.match).toMatchObject({ x: 220 })
  })

  test('handler keeps explicit position=first on DOM order and maps it to nth=1', async () => {
    const captured: FindSemanticTargetOptions[] = []
    const handler = createFindCommandHandler({
      pageInput: lazyValue(stub<PageInputDomain>({})),
      pageObserve: lazyValue(
        stub<PageObserveDomain>({
          findSemanticTarget: async (_tabId: TabInput, options: FindSemanticTargetOptions) => {
            captured.push(options)
            return {
              found: true,
              pageEpoch: 1,
              match: { ref: '@e1#p1', tag: 'button', role: 'button', name: '确定' },
            }
          },
        }),
      ),
    })

    await handler(
      1,
      { strategy: 'role', role: 'button', name: '确定', action: 'locate', position: 'first' },
      null,
    )
    expect(captured[0]?.position).toBe('nth=1')

    await handler(1, { strategy: 'role', role: 'button', name: '确定', action: 'locate' }, null)
    expect(captured[1]?.position).toBeUndefined()
  })

  test('requireUnique still reports ambiguity for two same-name clickable buttons', async () => {
    const { h, first, second } = twoBranches()
    h.document.hitTest = (x) => (x < 100 ? first : second)

    await expect(
      h.find({ strategy: 'role', role: 'button', name: '确定', requireUnique: true }),
    ).rejects.toMatchObject({ code: 'AMBIGUOUS_TARGET' })
  })
})

// ---------------------------------------------------------------------------
// DOM 回退可点性检查：用假 DOM 真实执行 createPointerCommands 注入的脚本。
// ---------------------------------------------------------------------------

class ClickElement {
  readonly nodeType = 1
  tagName: string
  id = ''
  className = ''
  textContent = ''
  isConnected = true
  disabled = false
  inert = false
  attributes = new Map<string, string>()
  parentElement: ClickElement | null = null
  parentNode: ClickElement | null = null
  ownerDocument: ClickDocument
  style = { display: 'block', visibility: 'visible', opacity: '1' }
  shadowRoot: unknown = null
  rect: Rect
  /** 若设置，首次 getBoundingClientRect 返回它（模拟首次测量不可见、随后可见） */
  firstRect: Rect | null = null
  rectCalls = 0
  clicks = 0
  listeners: Array<{ type: string; listener: (event: { type: string }) => void }> = []

  constructor(ownerDocument: ClickDocument, tagName: string, rect: Rect) {
    this.ownerDocument = ownerDocument
    this.tagName = tagName
    this.rect = rect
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

  closest(selector: string): ClickElement | null {
    if (
      selector.includes('[aria-disabled="true"]') &&
      this.getAttribute('aria-disabled') === 'true'
    ) {
      return this
    }
    if (selector.includes('[inert]') && this.inert) return this
    if (selector.includes('fieldset[disabled]') && this.tagName === 'FIELDSET' && this.disabled) {
      return this
    }
    return null
  }

  getRootNode(): ClickDocument {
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

  emit(type: string): void {
    for (const entry of this.listeners) {
      if (entry.type === type) entry.listener({ type })
    }
  }

  click(): void {
    this.clicks += 1
  }

  focus(): void {}

  scrollIntoView(): void {}
}

class ClickWindow {
  innerWidth = 1280
  innerHeight = 720

  getComputedStyle(node: ClickElement) {
    return node.style
  }
}

class ClickDocument {
  defaultView: ClickWindow
  hitTest: (x: number, y: number) => ClickElement | null

  constructor(window: ClickWindow, hitTest: (x: number, y: number) => ClickElement | null) {
    this.defaultView = window
    this.hitTest = hitTest
  }

  elementFromPoint(x: number, y: number): ClickElement | null {
    return this.hitTest(x, y)
  }
}

interface ClickHarnessOptions {
  /** CDP 鼠标事件是否真的在目标上触发 mousedown/mouseup/click */
  mode?: 'deliver' | 'none'
  disabled?: boolean
  ariaDisabled?: boolean
  rect?: Rect
  firstRect?: Rect
  /** 自定义 elementFromPoint 命中；缺省命中目标本身 */
  hitTest?: (
    target: ClickElement,
    overlay: ClickElement,
  ) => (x: number, y: number) => ClickElement | null
}

function createClickHarness(options: ClickHarnessOptions = {}) {
  const window = new ClickWindow()
  const holder: { target: ClickElement | null; overlay: ClickElement | null } = {
    target: null,
    overlay: null,
  }
  const document = new ClickDocument(window, (x, y) => {
    const target = holder.target
    const overlay = holder.overlay
    if (!target || !overlay) return null
    return options.hitTest ? options.hitTest(target, overlay)(x, y) : target
  })
  const overlay = new ClickElement(document, 'DIV', {
    left: 0,
    top: 0,
    width: 100,
    height: 100,
  })
  overlay.id = 'v-modal'
  overlay.className = 'v-modal'
  overlay.textContent = 'Loading'
  const target = new ClickElement(
    document,
    'BUTTON',
    options.rect ?? { left: 10, top: 20, width: 100, height: 50 },
  )
  holder.target = target
  holder.overlay = overlay
  if (options.firstRect) target.firstRect = options.firstRect
  if (options.disabled) target.disabled = true
  if (options.ariaDisabled) target.setAttribute('aria-disabled', 'true')

  const state = createExtensionState(1)
  const tab = stub<TabWithId>({ id: 1, url: 'https://example.test/source' })
  const pageInput = createPointerCommands(
    stub<Parameters<typeof createPointerCommands>[0]>({
      state,
      getTargetTab: async () => tab,
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
        tab,
        resolvedSelector: '#btn',
      })),
      resolveFrameTarget: async () => {
        throw new Error('unused in click precheck tests')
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
            (_root: unknown, selector: string) => (selector === '#btn' ? target : null),
            expression,
          )
          return { tab, response: { result: undefined }, value }
        },
      ),
      sendDebuggerCommand: stub<SendDebuggerCommand>(
        async (_tabId: number, method: string, params?: Record<string, unknown>) => {
          if (options.mode !== 'deliver' || method !== 'Input.dispatchMouseEvent') return undefined
          const type = String(params?.type ?? '')
          if (type === 'mousePressed') target.emit('mousedown')
          if (type === 'mouseReleased') {
            target.emit('mouseup')
            target.emit('click')
          }
          return undefined
        },
      ),
      sleep: async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms)),
    }),
    stub<Parameters<typeof createPointerCommands>[1]>({
      detectNavigationAfterClick: async () => false,
      waitForPageSettled: async () => ({ settled: true }),
    }),
  )

  return {
    pageInput,
    target,
    overlay,
    document,
    click: async () => await pageInput.clickSelector(1, '#btn', null, 1000),
  }
}

describe('clickSelector DOM fallback precheck', () => {
  test('does not run DOM fallback when CDP already delivered mouse events', async () => {
    const h = createClickHarness({ mode: 'deliver' })

    await expect(h.click()).resolves.toEqual({ found: true, selector: '#btn' })
    expect(h.target.clicks).toBe(0)
  })

  test('still uses normal domFallback when the target is visible and clickable', async () => {
    const h = createClickHarness({ mode: 'none' })

    await expect(h.click()).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(h.target.clicks).toBe(1)
  })

  test('skips node.click() and reports CLICK_NOT_DELIVERED when an overlay covers the center', async () => {
    const h = createClickHarness({
      mode: 'none',
      hitTest: (_target, overlay) => () => overlay,
    })

    await expect(h.click()).rejects.toMatchObject({
      code: 'CLICK_NOT_DELIVERED',
      details: {
        selector: '#btn',
        delivery: {
          status: 'not_delivered',
          reason: 'obstructed',
          events: [],
          blocker: { tag: 'div', id: 'v-modal', className: 'v-modal', text: 'Loading' },
        },
      },
      suggestedAction: expect.stringMatching(
        /DOM node\.click\(\) fallback was skipped.*--within.*scroll the target into view.*--verify-delivery/s,
      ),
    })
    expect(h.target.clicks).toBe(0)
  })

  test('reports the inner shadow overlay rather than the host in DOM fallback precheck', async () => {
    const h = createClickHarness({ mode: 'none' })
    const innerMask = new ClickElement(h.document, 'DIV', {
      left: 10,
      top: 20,
      width: 100,
      height: 50,
    })
    innerMask.id = 'inner-mask'
    const host = new ClickElement(h.document, 'DIV', {
      left: 10,
      top: 20,
      width: 100,
      height: 50,
    })
    host.id = 'micro-host'
    host.shadowRoot = { elementFromPoint: () => innerMask }
    h.document.hitTest = () => host

    await expect(h.click()).rejects.toMatchObject({
      code: 'CLICK_NOT_DELIVERED',
      details: {
        delivery: {
          reason: 'obstructed',
          blocker: { tag: 'div', id: 'inner-mask' },
        },
      },
    })
    expect(h.target.clicks).toBe(0)
  })

  test('allows DOM fallback when deep hit inside shadow root reaches the target', async () => {
    const h = createClickHarness({ mode: 'none' })
    const host = new ClickElement(h.document, 'DIV', {
      left: 10,
      top: 20,
      width: 100,
      height: 50,
    })
    host.shadowRoot = { elementFromPoint: () => h.target }
    h.document.hitTest = () => host

    await expect(h.click()).resolves.toMatchObject({ found: true, domFallback: true })
    expect(h.target.clicks).toBe(1)
  })

  test('treats elementFromPoint null as unreachable and skips node.click()', async () => {
    const h = createClickHarness({ mode: 'none', hitTest: () => () => null })

    await expect(h.click()).rejects.toMatchObject({
      code: 'CLICK_NOT_DELIVERED',
      details: { delivery: { status: 'not_delivered', reason: 'out_of_view', events: [] } },
      suggestedAction: expect.stringContaining('DOM node.click() fallback was skipped'),
    })
    expect(h.target.clicks).toBe(0)
  })

  test('skips DOM fallback when the target is disabled or aria-disabled', async () => {
    for (const options of [{ disabled: true }, { ariaDisabled: true }]) {
      const h = createClickHarness({ mode: 'none', ...options })

      await expect(h.click()).rejects.toMatchObject({
        code: 'CLICK_NOT_DELIVERED',
        details: { delivery: { status: 'not_delivered', reason: 'disabled', events: [] } },
      })
      expect(h.target.clicks).toBe(0)
    }
  })

  test('accepts a target whose center is covered only at some sample points', async () => {
    const h = createClickHarness({
      mode: 'none',
      hitTest: (target, overlay) => (x) => (x < 70 ? overlay : target),
    })

    await expect(h.click()).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(h.target.clicks).toBe(1)
  })

  test('reports CLICK_NOT_READY for the zero-size box fallback branch without clicking', async () => {
    const h = createClickHarness({
      mode: 'none',
      rect: { left: 0, top: 0, width: 0, height: 0 },
    })

    await expect(h.click()).rejects.toMatchObject({
      code: 'CLICK_NOT_READY',
      details: {
        selector: '#btn',
        delivery: { status: 'not_ready', reason: 'not_visible', events: [] },
      },
      suggestedAction: expect.stringMatching(
        /no mouse input was sent.*DOM node\.click\(\) fallback was skipped/s,
      ),
    })
    expect(h.target.clicks).toBe(0)
  })

  test('zero-size box fallback still clicks once the target is visible and clickable', async () => {
    const h = createClickHarness({
      mode: 'none',
      firstRect: { left: 0, top: 0, width: 0, height: 0 },
      rect: { left: 10, top: 20, width: 100, height: 50 },
    })

    await expect(h.click()).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(h.target.clicks).toBe(1)
  })
})
