import { describe, expect, test } from 'bun:test'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../extension/background/types.js'
import { createExtensionState } from '../extension/background/state.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'

// 直接执行注入到页面的 find 表达式：只桩掉 DOM API，不按预期结果打桩。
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
  rect = { left: 0, top: 0, width: 40, height: 20 }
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

  getBoundingClientRect() {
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

describe('find CJK spacing normalisation (executed page script)', () => {
  test('antd-style spaced CJK button text matches unspaced query for text and exact', async () => {
    const button = new MockNode('BUTTON')
    button.innerText = '新 增'
    const h = createFindHarness([button])

    for (const query of ['新增', '新 增']) {
      const result = await h.find({ strategy: 'text', query })
      const match = result.match as Record<string, unknown>
      expect(result.found).toBe(true)
      expect(match.text).toBe('新 增')
    }

    for (const query of ['新增', '新 增']) {
      const exact = await h.find({ strategy: 'text', query, exact: true })
      expect(exact.found).toBe(true)
      expect((exact.match as Record<string, unknown>).text).toBe('新 增')
    }
  })

  test('multiple spaced CJK characters match the fully joined query', async () => {
    const button = new MockNode('BUTTON')
    button.innerText = '新 增 按 钮'
    const h = createFindHarness([button])

    const result = await h.find({ strategy: 'text', query: '新增按钮' })
    const match = result.match as Record<string, unknown>

    expect(result.found).toBe(true)
    expect(match.text).toBe('新 增 按 钮')
    expect(match.name).toBe('新 增 按 钮')
  })

  test('English word spacing is not collapsed away for matching', async () => {
    const button = new MockNode('BUTTON')
    button.innerText = 'hello world'
    const h = createFindHarness([button])

    const noMatch = await h.find({
      strategy: 'text',
      query: 'helloworld',
      allowNoMatch: true,
    })
    expect(noMatch.found).toBe(false)

    const withSpace = await h.find({ strategy: 'text', query: 'hello world', exact: true })
    expect(withSpace.found).toBe(true)
  })
})

describe('accessible name prefers visible text over title (executed page script)', () => {
  test('button with title uses its visible text for role/name matching', async () => {
    const button = new MockNode('BUTTON')
    button.innerText = '应用预设模板'
    button.setAttribute('title', '直接应用内置模板到当前画布')
    const h = createFindHarness([button])

    const byText = await h.find({
      strategy: 'role',
      role: 'button',
      name: '应用预设模板',
      exact: true,
    })
    expect(byText.found).toBe(true)
    expect((byText.match as Record<string, unknown>).name).toBe('应用预设模板')

    const byTitle = await h.find({
      strategy: 'role',
      role: 'button',
      name: '直接应用内置模板',
      allowNoMatch: true,
    })
    expect(byTitle.found).toBe(false)
  })

  test('aria-label still wins over visible text and title', async () => {
    const button = new MockNode('BUTTON')
    button.innerText = '应用预设模板'
    button.setAttribute('aria-label', '无障碍名称')
    button.setAttribute('title', '长描述')
    const h = createFindHarness([button])

    const byAria = await h.find({
      strategy: 'role',
      role: 'button',
      name: '无障碍名称',
      exact: true,
    })
    expect(byAria.found).toBe(true)
    expect((byAria.match as Record<string, unknown>).name).toBe('无障碍名称')

    const byText = await h.find({
      strategy: 'role',
      role: 'button',
      name: '应用预设模板',
      allowNoMatch: true,
    })
    expect(byText.found).toBe(false)
  })

  test('input placeholder and title fallbacks still work when there is no text', async () => {
    const withPlaceholder = new MockInput()
    withPlaceholder.setAttribute('placeholder', '请输入关键字')
    const withTitle = new MockInput()
    withTitle.setAttribute('title', '标题提示')
    const h = createFindHarness([withPlaceholder, withTitle])

    const byPlaceholder = await h.find({
      strategy: 'role',
      role: 'textbox',
      name: '请输入关键字',
    })
    expect(byPlaceholder.found).toBe(true)
    expect((byPlaceholder.match as Record<string, unknown>).name).toBe('请输入关键字')

    const byTitle = await h.find({ strategy: 'role', role: 'textbox', name: '标题提示' })
    expect(byTitle.found).toBe(true)
    expect((byTitle.match as Record<string, unknown>).name).toBe('标题提示')
  })
})
