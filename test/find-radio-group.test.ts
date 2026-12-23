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
      domain.findSemanticTarget(1, asFindSemanticTargetOptions(options), null),
  }
}

function asFindSemanticTargetOptions(value: unknown): FindSemanticTargetOptions {
  return value as FindSemanticTargetOptions
}

function setRect(node: MockNode, left: number, top: number, width: number, height: number) {
  node.rect = { left, top, width, height }
  return node
}

// 复刻 Element Plus el-radio-group / el-radio-button：原生 radio 视觉隐藏（opacity:0 + 0 尺寸），
// 可访问名来自包裹它的 label，label 内还有可见的 span 文案。
function elementPlusRadioGroup() {
  const group = setRect(new MockNode('DIV'), 0, 0, 300, 40)
  group.setAttribute('class', 'el-radio-group')
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', '买卖方向')
  group.innerText = '购方 售方'

  const options = [
    { text: '购方', value: 'buy', checked: true },
    { text: '售方', value: 'sell', checked: false },
  ].map((option, index) => {
    const label = setRect(new MockNode('LABEL'), index * 150, 0, 120, 30)
    label.setAttribute('class', 'el-radio-button')
    label.innerText = option.text

    const input = setRect(new MockInput(), index * 150, 0, 0, 0)
    input.setAttribute('type', 'radio')
    input.setAttribute('name', 'dir')
    input.setAttribute('value', option.value)
    input.style = { display: 'block', visibility: 'visible', opacity: '0' }
    input.labels = [label]

    const span = setRect(new MockNode('SPAN'), index * 150 + 10, 5, 80, 20)
    span.setAttribute('class', 'el-radio-button__inner')
    span.innerText = option.text

    label.children = [input, span]
    return { label, input, span }
  })
  group.children = options.map((option) => option.label)
  return { group, options }
}

async function expectAmbiguous(
  promise: Promise<unknown>,
): Promise<{ code?: string; candidates?: Candidate[]; message?: string }> {
  try {
    await promise
  } catch (error: unknown) {
    return error as { code?: string; candidates?: Candidate[]; message?: string }
  }
  throw new Error('expected AMBIGUOUS_TARGET')
}

describe('find Element Plus radio group (executed page script)', () => {
  test('text exact selects the label target instead of the wrapping radiogroup', async () => {
    const { group } = elementPlusRadioGroup()
    const h = createFindHarness([group])

    const groupResult = await h.find({ strategy: 'role', role: 'radiogroup', name: '买卖方向' })
    const result = await h.find({ strategy: 'text', query: '售方', exact: true })
    const match = result.match as Record<string, unknown>

    expect(result.found).toBe(true)
    expect(match.name).toBe('售方')
    expect(match.text).toBe('售方')
    expect(match.text).not.toBe('购方 售方')
    expect(match.role).not.toBe('radiogroup')
    expect(match.ref).not.toBe((groupResult.match as Record<string, unknown>).ref)
  })

  test('exact-name with requireUnique does not report ambiguity for label + span', async () => {
    const { group } = elementPlusRadioGroup()
    const h = createFindHarness([group])

    const groupResult = await h.find({ strategy: 'role', role: 'radiogroup', name: '买卖方向' })
    const result = await h.find({ strategy: 'exact-name', query: '售方', requireUnique: true })
    const match = result.match as Record<string, unknown>

    expect(result.found).toBe(true)
    expect(match.name).toBe('售方')
    expect(match.text).toBe('售方')
    expect(match.role).not.toBe('radiogroup')
    expect(match.ref).not.toBe((groupResult.match as Record<string, unknown>).ref)
  })

  test('candidates mode returns one deduped target that is not mapped to the radiogroup', async () => {
    const { group } = elementPlusRadioGroup()
    const h = createFindHarness([group])

    const groupResult = await h.find({ strategy: 'role', role: 'radiogroup', name: '买卖方向' })
    const groupRef = (groupResult.match as Record<string, unknown>).ref

    for (const options of [
      { strategy: 'exact-name', query: '售方', candidates: 5 },
      { strategy: 'text', query: '售方', exact: true, candidates: 5 },
    ]) {
      const result = await h.find(options)
      const candidates = result.candidates as Candidate[]
      const refs = candidates.map((candidate) => candidate.ref)

      expect(candidates).toHaveLength(1)
      expect(new Set(refs).size).toBe(refs.length)
      expect(refs).not.toContain(groupRef)
      expect(candidates[0]).toMatchObject({ name: '售方', text: '售方' })
    }
  })

  test('role radio finds visually hidden native radios and picks the matching name', async () => {
    const { group } = elementPlusRadioGroup()
    const h = createFindHarness([group])

    const all = await h.find({ strategy: 'role', role: 'radio', candidates: 5 })
    const allCandidates = all.candidates as Candidate[]
    expect(allCandidates).toHaveLength(2)
    expect(allCandidates.map((candidate) => candidate.name)).toEqual(['购方', '售方'])
    expect(allCandidates.map((candidate) => candidate.tag)).toEqual(['input', 'input'])

    const result = await h.find({ strategy: 'role', role: 'radio', name: '售方', exact: true })
    expect(result.match).toMatchObject({ tag: 'input', role: 'radio', name: '售方' })
  })

  test('role radio skips radios inside display:none containers but keeps opacity:0 ones', async () => {
    const { group } = elementPlusRadioGroup()
    const hiddenPanel = new MockNode('DIV')
    hiddenPanel.style = { display: 'none', visibility: 'visible', opacity: '1' }
    const hiddenGroup = elementPlusRadioGroup()
    hiddenGroup.group.setAttribute('aria-label', '隐藏组')
    hiddenPanel.children = [hiddenGroup.group]
    const h = createFindHarness([group, hiddenPanel])

    const result = await h.find({
      strategy: 'role',
      role: 'radio',
      name: '售方',
      exact: true,
      requireUnique: true,
    })
    expect(result.match).toMatchObject({ tag: 'input', name: '售方' })

    const all = await h.find({ strategy: 'role', role: 'radio', candidates: 10 })
    expect((all.candidates as Candidate[]).map((candidate) => candidate.name)).toEqual([
      '购方',
      '售方',
    ])
  })

  test('find action=check routes the recovered radio input ref to checkElement', async () => {
    const { group, options } = elementPlusRadioGroup()
    const h = createFindHarness([group])
    const checkedSelectors: string[] = []
    const handler = createFindCommandHandler({
      pageInput: lazyValue(
        stub<PageInputDomain>({
          checkElement: stub<PageInputDomain['checkElement']>(
            async (_tabId: unknown, selector: string) => {
              checkedSelectors.push(selector)
              return { found: true, checked: true }
            },
          ),
        }),
      ),
      pageObserve: lazyValue(h.domain),
    })

    const result = await handler(
      1,
      { strategy: 'role', role: 'radio', name: '售方', action: 'check' },
      null,
    )
    const match = result.match as Record<string, unknown>
    const ref = String(match.ref)
    const refIndex = /^@(e\d+)#p/.exec(ref)?.[1] ?? ''

    expect(match).toMatchObject({ tag: 'input', role: 'radio', name: '售方' })
    expect(checkedSelectors).toEqual([ref])
    expect(options[1]!.input.getAttribute('data-autobrowser-ref')).toBe(refIndex)
  })
})

describe('find actionable dedupe keeps genuine ambiguity', () => {
  test('two distinct delete buttons still report AMBIGUOUS_TARGET with two refs', async () => {
    const first = setRect(new MockNode('BUTTON'), 0, 0, 40, 20)
    first.innerText = '删除'
    const second = setRect(new MockNode('BUTTON'), 100, 0, 40, 20)
    second.innerText = '删除'
    const h = createFindHarness([first, second])

    const error = await expectAmbiguous(
      h.find({ strategy: 'role', role: 'button', name: '删除', requireUnique: true }),
    )
    const candidates = error.candidates as Candidate[]

    expect(error.code).toBe('AMBIGUOUS_TARGET')
    expect(candidates).toHaveLength(2)
    expect(new Set(candidates.map((candidate) => candidate.ref)).size).toBe(2)
  })
})
