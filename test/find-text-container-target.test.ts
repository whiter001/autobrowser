import { describe, expect, test } from 'bun:test'
import { lazyValue } from '../extension/background/lazy.js'
import { createFindCommandHandler } from '../extension/background/handlers/find.js'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type { PageInputDomain } from '../extension/background/command-domains.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../extension/background/types.js'
import { createExtensionState } from '../extension/background/state.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'

// 直接执行注入页面的 find 表达式：只桩掉 DOM API，不按预期结果打桩。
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

type MockStyle = { display: string; visibility: string; opacity: string }
type Rect = { left: number; top: number; width: number; height: number }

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

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getBoundingClientRect(): Rect {
    return this.rect
  }

  getRootNode(): MockDocument {
    return this.ownerDocument
  }

  querySelectorAll(selector: string): MockNode[] {
    return collectDescendants(this.children).filter((node) => node.matches(selector))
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
    getComputedStyle: (node: MockNode) => node.style,
  }
  __autobrowserObservation?: unknown

  roots: MockNode[]

  constructor(roots: MockNode[] = []) {
    this.roots = roots
    this.attach()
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

type Candidate = {
  ref: string
  tag: string
  role: string | null
  text: string
  name: string
  x: number
  y: number
  exact?: boolean
}

type MatchRecord = Record<string, unknown>

function setRect(node: MockNode, left: number, top: number, width: number, height: number) {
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

// 复刻 Element Plus el-radio-group / el-radio-button：原生 radio 视觉隐藏，label 包裹可见 span。
function elementPlusRadioGroup(labels: string[], groupAriaLabel = '申报方式') {
  const group = setRect(new MockNode('DIV'), 0, 0, 300, 40)
  group.setAttribute('class', 'el-radio-group')
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', groupAriaLabel)
  group.innerText = labels.join(' ')

  const options = labels.map((text, index) => {
    const label = setRect(new MockNode('LABEL'), index * 150, 0, 120, 30)
    label.setAttribute('class', 'el-radio-button')
    label.innerText = text

    const input = setRect(new MockInput(), index * 150, 0, 0, 0)
    input.setAttribute('type', 'radio')
    input.setAttribute('name', 'mode')
    input.style = { display: 'block', visibility: 'visible', opacity: '0' }
    input.labels = [label]

    const span = setRect(new MockNode('SPAN'), index * 150 + 10, 5, 80, 20)
    span.setAttribute('class', 'el-radio-button__inner')
    span.innerText = text

    label.children = [input, span]
    return { label, input, span }
  })
  group.children = options.map((option) => option.label)
  return { group, options }
}

describe('find text prefers concrete text-bearing targets over containers', () => {
  test('non-exact text selects the radio label instead of the wrapping radiogroup', async () => {
    const { group } = elementPlusRadioGroup(['手填 24 段', '其他'])
    const h = createFindHarness([group])

    const groupResult = await h.find({ strategy: 'role', role: 'radiogroup', name: '申报方式' })
    const result = await h.find({
      strategy: 'text',
      query: '手填 24 段',
      requireUnique: true,
    })
    const match = result.match as MatchRecord

    expect(result.found).toBe(true)
    expect(match.name).toBe('手填 24 段')
    expect(match.text).toBe('手填 24 段')
    expect(match.role).not.toBe('radiogroup')
    expect(match.tag).toBe('label')
    expect(match.ref).not.toBe((groupResult.match as MatchRecord).ref)
    // 正常命中具体控件时不附带容器提示噪音
    expect(match.matchedContainer).toBeUndefined()
    expect(match.warning).toBeUndefined()
  })

  test('multiple radios do not report ambiguity for exact or non-exact queries', async () => {
    const { group, options } = elementPlusRadioGroup(['手填 24 段', '其他', '自动'])
    const h = createFindHarness([group])

    for (const exact of [false, true]) {
      const result = await h.find({
        strategy: 'text',
        query: '手填 24 段',
        exact,
        requireUnique: true,
      })
      expect(result.found).toBe(true)
      expect(result.match).toMatchObject({
        tag: 'label',
        name: '手填 24 段',
        text: '手填 24 段',
      })
    }
    expect(options[0]!.label.getAttribute('data-autobrowser-ref')).toBeTruthy()
  })

  test('candidates mode returns the label target only, not the radiogroup', async () => {
    const { group } = elementPlusRadioGroup(['手填 24 段', '其他'])
    const h = createFindHarness([group])
    const groupResult = await h.find({ strategy: 'role', role: 'radiogroup', name: '申报方式' })
    const groupRef = (groupResult.match as MatchRecord).ref

    for (const exact of [false, true]) {
      const result = await h.find({ strategy: 'text', query: '手填 24 段', exact, candidates: 5 })
      const candidates = result.candidates as Candidate[]

      expect(candidates).toHaveLength(1)
      expect(candidates[0]).toMatchObject({ tag: 'label', name: '手填 24 段', text: '手填 24 段' })
      expect(candidates[0]!.ref).not.toBe(groupRef)
    }
  })

  test('position first/last/nth select among parallel radio labels', async () => {
    const { group } = elementPlusRadioGroup(['选项一', '选项二'])
    const h = createFindHarness([group])
    const options = { strategy: 'text', query: '选项' }

    expect((await h.find({ ...options, position: 'first' })).match).toMatchObject({
      tag: 'label',
      name: '选项一',
    })
    expect((await h.find({ ...options, position: 'nth=2' })).match).toMatchObject({
      tag: 'label',
      name: '选项二',
    })
    expect((await h.find({ ...options, position: 'last' })).match).toMatchObject({
      tag: 'label',
      name: '选项二',
    })

    const candidates = await h.find({ ...options, candidates: 5 })
    expect((candidates.candidates as Candidate[]).map((candidate) => candidate.name)).toEqual([
      '选项一',
      '选项二',
    ])
  })

  test('text inside a scoped radiogroup still resolves to the label', async () => {
    const { group } = elementPlusRadioGroup(['手填 24 段', '其他'])
    const h = createFindHarness([group])

    const result = await h.find({
      strategy: 'text',
      query: '手填 24 段',
      within: ['.el-radio-group'],
      requireUnique: true,
    })

    expect(result).toMatchObject({
      found: true,
      within: ['.el-radio-group'],
      match: { tag: 'label', name: '手填 24 段', text: '手填 24 段' },
    })
  })

  test('span nested inside a button does not create a second match', async () => {
    const button = setRect(new MockNode('BUTTON'), 0, 0, 80, 24)
    button.innerText = '提交订单'
    const span = setRect(new MockNode('SPAN'), 10, 4, 60, 16)
    span.innerText = '提交订单'
    button.children = [span]
    const h = createFindHarness([button])

    for (const exact of [false, true]) {
      const result = await h.find({
        strategy: 'text',
        query: '提交订单',
        exact,
        requireUnique: true,
      })
      const match = result.match as MatchRecord

      expect(result.found).toBe(true)
      expect(match).toMatchObject({ tag: 'button', name: '提交订单', text: '提交订单' })
      expect(match.matchedContainer).toBeUndefined()
      expect(match.warning).toBeUndefined()
    }
  })

  test('aria-label-only match is still found without container warning', async () => {
    const group = setRect(new MockNode('DIV'), 0, 0, 300, 40)
    group.setAttribute('role', 'radiogroup')
    group.setAttribute('aria-label', '申报方式')
    group.innerText = '红 蓝'
    const h = createFindHarness([group])

    const result = await h.find({
      strategy: 'text',
      query: '申报方式',
      requireUnique: true,
    })
    const match = result.match as MatchRecord

    expect(result.found).toBe(true)
    expect(match).toMatchObject({ tag: 'div', role: 'radiogroup', name: '申报方式' })
    expect(match.matchedContainer).toBeUndefined()
    expect(match.warning).toBeUndefined()
  })

  test('container matched only by descendant text carries matchedContainer and warning', async () => {
    // 文本被拆到两个 span 里，没有任何单个子元素命中查询，容器只能靠子树拼接命中
    const group = setRect(new MockNode('DIV'), 0, 0, 300, 40)
    group.setAttribute('role', 'radiogroup')
    group.setAttribute('aria-label', '申报方式')
    group.innerText = '手填 24 段'
    const first = setRect(new MockNode('SPAN'), 0, 0, 40, 20)
    first.innerText = '手填'
    const second = setRect(new MockNode('SPAN'), 50, 0, 60, 20)
    second.innerText = '24 段'
    group.children = [first, second]
    const h = createFindHarness([group])

    const result = await h.find({ strategy: 'text', query: '手填 24 段' })
    const match = result.match as MatchRecord

    expect(result.found).toBe(true)
    expect(match).toMatchObject({ tag: 'div', role: 'radiogroup', name: '申报方式' })
    expect(match.matchedContainer).toBe(true)
    expect(String(match.warning)).toContain('container')
  })

  test('click action targets the label ref rather than the radiogroup', async () => {
    const { group, options } = elementPlusRadioGroup(['手填 24 段', '其他'])
    const h = createFindHarness([group])
    const clickedSelectors: string[] = []
    const handler = createFindCommandHandler({
      pageInput: lazyValue(
        stub<PageInputDomain>({
          clickSelector: stub<PageInputDomain['clickSelector']>(
            async (_tabId: unknown, selector: string) => {
              clickedSelectors.push(selector)
              return { found: true, clicked: selector }
            },
          ),
        }),
      ),
      pageObserve: lazyValue(h.domain),
    })

    const result = await handler(
      1,
      { strategy: 'text', query: '手填 24 段', action: 'click' },
      null,
    )
    const match = result.match as MatchRecord
    const ref = String(match.ref)
    const refIndex = /^@(e\d+)#p/.exec(ref)?.[1] ?? ''

    expect(match).toMatchObject({ tag: 'label', name: '手填 24 段', text: '手填 24 段' })
    expect(clickedSelectors).toEqual([ref])
    expect(options[0]!.label.getAttribute('data-autobrowser-ref')).toBe(refIndex)
  })
})
