import { describe, expect, test } from 'bun:test'
import {
  deepCollectElements,
  deepCollectElementsWithStats,
  deepGetElementById,
  deepQuerySelector,
  deepQuerySelectorAll,
  deepQuerySelectorPreferVisible,
  deepTextIncludes,
  isDeepActiveElement,
} from '../extension/background/deep-dom.js'

type MockNode = {
  tagName: string
  id?: string
  children?: MockNode[]
  shadowRoot?: MockRoot | null
  innerText?: string
  textContent?: string
  hidden?: boolean
  style?: { display?: string; visibility?: string; opacity?: string | number } | null
  getAttribute?: (name: string) => string | null
  checkVisibility?: (options?: { checkVisibilityCSS?: boolean; checkOpacity?: boolean }) => boolean
  getBoundingClientRect?: () => { width: number; height: number } | null
  ownerDocument?: {
    defaultView?: {
      getComputedStyle?: () => {
        display?: string
        visibility?: string
        opacity?: string | number
      } | null
    } | null
  } | null
  matches?: (selector: string) => boolean
}

class MockRoot {
  activeElement: MockNode | null
  private readonly nodes: MockNode[]
  readonly childNodes: Array<{ nodeType?: number; textContent?: string | null }>

  constructor(
    nodes: MockNode[],
    activeElement: MockNode | null = null,
    childNodes: Array<{ nodeType?: number; textContent?: string | null }> = [],
  ) {
    this.nodes = nodes
    this.childNodes = childNodes
    this.activeElement = activeElement
    // mock 节点没有原生 matches，遍历整棵 light DOM 树补上，对齐 DeepDomNodeLike 接口
    const attachMatches = (list: MockNode[]) => {
      for (const node of list) {
        node.matches = (selector: string) => matchesSelector(node, selector)
        if (node.children?.length) {
          attachMatches(node.children)
        }
      }
    }
    attachMatches(nodes)
  }

  querySelectorAll(selector: string): MockNode[] {
    const nodes = this.collectLightDomNodes()
    if (selector === '*') {
      return nodes
    }

    return nodes.filter((node) => matchesSelector(node, selector))
  }

  private collectLightDomNodes(): MockNode[] {
    const result: MockNode[] = []

    const visit = (nodes: MockNode[]) => {
      for (const node of nodes) {
        result.push(node)
        if (node.children?.length) {
          visit(node.children)
        }
      }
    }

    visit(this.nodes)
    return result
  }
}

function matchesSelector(node: MockNode, selector: string): boolean {
  if (selector === 'button') {
    return node.tagName === 'BUTTON'
  }

  if (selector === 'label[for]') {
    return node.tagName === 'LABEL' && Boolean(node.id)
  }

  if (selector === '[id]') {
    return Boolean(node.id)
  }

  if (selector === 'iframe') {
    return node.tagName === 'IFRAME'
  }

  return false
}

describe('deep dom traversal helpers', () => {
  test('collects nodes across open shadow roots', () => {
    const nestedShadowButton: MockNode = { tagName: 'BUTTON', id: 'nested-shadow-button' }
    const nestedHost: MockNode = {
      tagName: 'DIV',
      id: 'nested-host',
      shadowRoot: new MockRoot([nestedShadowButton]),
    }
    const shadowButton: MockNode = { tagName: 'BUTTON', id: 'shadow-button' }
    const shadowLabel: MockNode = { tagName: 'LABEL', id: 'shadow-label' }
    const host: MockNode = {
      tagName: 'DIV',
      id: 'shadow-host',
      shadowRoot: new MockRoot([shadowButton, shadowLabel, nestedHost]),
    }
    const lightButton: MockNode = { tagName: 'BUTTON', id: 'light-button' }
    const root = new MockRoot([lightButton, host], host)

    expect(deepQuerySelectorAll(root, 'button')).toEqual([
      lightButton,
      shadowButton,
      nestedShadowButton,
    ])
    expect(deepQuerySelector(root, 'button')).toBe(lightButton)
    expect(deepCollectElements(root)).toEqual([
      lightButton,
      host,
      shadowButton,
      shadowLabel,
      nestedHost,
      nestedShadowButton,
    ])
  })

  test('repeated ids across shadow roots are all traversed and stay per-root distinguishable', () => {
    // 影子树允许重复 id，遍历必须把各 root 的同名节点都带出来，名称索引才能按 tree scope 分桶。
    const saveLabel: MockNode = { tagName: 'LABEL', id: 'action' }
    const saveHost: MockNode = {
      tagName: 'DIV',
      id: 'save-host',
      shadowRoot: new MockRoot([saveLabel]),
    }
    const deleteLabel: MockNode = { tagName: 'LABEL', id: 'action' }
    const deleteHost: MockNode = {
      tagName: 'DIV',
      id: 'delete-host',
      shadowRoot: new MockRoot([deleteLabel]),
    }
    const root = new MockRoot([saveHost, deleteHost])

    expect(deepCollectElements(root)).toEqual([saveHost, saveLabel, deleteHost, deleteLabel])
    expect(deepCollectElements(saveHost.shadowRoot!)).toEqual([saveLabel])
    expect(deepCollectElements(deleteHost.shadowRoot!)).toEqual([deleteLabel])
    expect(deepQuerySelectorAll(root, 'label[for]')).toEqual([saveLabel, deleteLabel])
  })

  test('enters the shadow root when the query root itself is the host', () => {
    const shadowButton: MockNode = { tagName: 'BUTTON', id: 'shadow-button' }
    const host = Object.assign(
      {
        tagName: 'Z-BOOKCARD',
        shadowRoot: new MockRoot([shadowButton]),
      },
      { querySelectorAll: (_selector: string): MockNode[] => [] },
    )

    expect(deepCollectElements(host)).toEqual([shadowButton])
    expect(deepQuerySelectorAll(host, 'button')).toEqual([shadowButton])
    expect(deepQuerySelector(host, 'button')).toBe(shadowButton)
    expect(deepGetElementById(host, 'shadow-button')).toBe(shadowButton)
    expect(deepQuerySelectorAll(host, 'button', 0)).toEqual([])
  })

  test('respects the maximum shadow traversal depth', () => {
    const nestedShadowButton: MockNode = { tagName: 'BUTTON', id: 'nested-shadow-button' }
    const nestedHost: MockNode = {
      tagName: 'DIV',
      id: 'nested-host',
      shadowRoot: new MockRoot([nestedShadowButton]),
    }
    const shadowButton: MockNode = { tagName: 'BUTTON', id: 'shadow-button' }
    const host: MockNode = {
      tagName: 'DIV',
      id: 'shadow-host',
      shadowRoot: new MockRoot([shadowButton, nestedHost]),
    }
    const lightButton: MockNode = { tagName: 'BUTTON', id: 'light-button' }
    const root = new MockRoot([lightButton, host], host)

    expect(deepQuerySelectorAll(root, 'button', 1)).toEqual([lightButton, shadowButton])
    expect(deepGetElementById(root, 'nested-shadow-button', 1)).toBeNull()
    expect(isDeepActiveElement(root, nestedShadowButton, 1)).toBe(false)
  })

  test('finds ids and active elements inside nested shadow roots', () => {
    const innerButton: MockNode = { tagName: 'BUTTON', id: 'inner-button' }
    const nestedHost: MockNode = {
      tagName: 'DIV',
      id: 'nested-host',
      shadowRoot: new MockRoot([innerButton], innerButton),
    }
    const host: MockNode = {
      tagName: 'DIV',
      id: 'host',
      shadowRoot: new MockRoot([nestedHost], nestedHost),
    }
    const root = new MockRoot([host], host)

    expect(deepGetElementById(root, 'inner-button')).toBe(innerButton)
    expect(deepGetElementById(root, 'missing')).toBeNull()
    expect(isDeepActiveElement(root, innerButton)).toBe(true)
    expect(isDeepActiveElement(root, host)).toBe(true)
  })

  test('maxNodes limits matches, not visits; iterable is consumed only until enough matches', () => {
    let visits = 0
    let queries = 0
    const target = { matches: () => true }
    const root = {
      querySelectorAll: () => {
        queries++
        return (function* () {
          for (let i = 0; i < 60000; i++) {
            visits++
            yield { matches: () => false }
          }
          visits++
          yield target
          throw new Error('must not materialize the rest')
        })()
      },
    }
    expect(deepQuerySelectorAll(root, 'button', 25, 1)).toEqual([target])
    expect(queries).toBe(1)
    expect(visits).toBe(60001)
  })

  test('id lookup reaches late nodes without materializing all results', () => {
    const target = { id: 'late' }
    const root = {
      querySelectorAll: () =>
        (function* () {
          for (let i = 0; i < 60000; i++) yield { id: '' }
          yield target
          throw new Error('lookup should stop at the match')
        })(),
    }
    expect(deepGetElementById(root, 'late')).toBe(target)
  })

  test('scope selectors use the query root instead of the candidate as scope', () => {
    const child = { matches: () => false }
    const root = { querySelectorAll: (_selector: string) => [child] }
    expect(deepQuerySelectorAll(root, ':scope > button')).toEqual([child])
  })

  test('text matching reaches nested open shadow roots and respects the depth cap', () => {
    const textNode: MockNode = { tagName: 'SPAN', id: 'nested-text' }
    ;(textNode as MockNode & { innerText?: string }).innerText = 'Deep Save'
    const nestedHost: MockNode = {
      tagName: 'DIV',
      id: 'nested-host',
      shadowRoot: new MockRoot([textNode]),
    }
    const host: MockNode = {
      tagName: 'DIV',
      id: 'host',
      shadowRoot: new MockRoot([nestedHost]),
    }
    const root = new MockRoot([host])

    expect(deepTextIncludes(root, 'deep save')).toBe(true)
    expect(deepTextIncludes(root, 'missing')).toBe(false)
    // maxDepth=1 只能进入外层 shadow root，不能读取更深层的文本。
    expect(deepTextIncludes(root, 'Deep Save', 1)).toBe(false)
  })

  test('text matching reads direct text nodes without treating style source as visible text', () => {
    const root = {
      childNodes: [
        { nodeType: 3, textContent: 'Deep Save' },
        { nodeType: 3, textContent: '' },
      ],
      querySelectorAll: () => [],
    }
    expect(deepTextIncludes(root, 'deep save')).toBe(true)

    const styleOnly = {
      childNodes: [{ nodeType: 1, textContent: '.save::before { content: "Deep Save" }' }],
      querySelectorAll: () => [],
    }
    expect(deepTextIncludes(styleOnly, 'Deep Save')).toBe(false)
  })

  test('text matching reads direct text nodes under nested shadow roots within depth budget', () => {
    const nestedShadow = new MockRoot([], null, [
      { nodeType: 3, textContent: 'Nested Direct Save' },
    ])
    const nestedHost: MockNode = { tagName: 'DIV', shadowRoot: nestedShadow }
    const outerShadow = new MockRoot([nestedHost])
    const host: MockNode = { tagName: 'DIV', shadowRoot: outerShadow }
    const root = new MockRoot([host])

    expect(deepTextIncludes(root, 'nested direct save')).toBe(true)
    // maxDepth=1 只进入外层 shadow root，不读取更深层 root 的直接文本节点。
    expect(deepTextIncludes(root, 'Nested Direct Save', 1)).toBe(false)
  })

  test('text matching ignores script/style and hidden elements', () => {
    const visibilityOptions: unknown[] = []
    const root = new MockRoot([
      { tagName: 'STYLE', innerText: '.save::before { content: "Hidden Save" }' },
      { tagName: 'SCRIPT', innerText: 'const label = "Hidden Save"' },
      { tagName: 'NOSCRIPT', innerText: 'Hidden Save' },
      { tagName: 'TEMPLATE', innerText: 'Hidden Save' },
      {
        tagName: 'DIV',
        innerText: 'Hidden Save',
        checkVisibility: (options) => {
          visibilityOptions.push(options)
          return false
        },
      },
      { tagName: 'DIV', innerText: 'Hidden Save', hidden: true },
      {
        tagName: 'DIV',
        innerText: 'Hidden Save',
        getAttribute: (name) => (name === 'hidden' ? '' : null),
      },
      { tagName: 'DIV', innerText: 'Hidden Save', style: { display: 'none' } },
      {
        tagName: 'DIV',
        innerText: 'Hidden Save',
        ownerDocument: {
          defaultView: {
            getComputedStyle: () => ({ display: 'none', visibility: 'visible', opacity: '1' }),
          },
        },
      },
    ])

    expect(deepTextIncludes(root, 'Hidden Save')).toBe(false)
    expect(visibilityOptions).toEqual([{ checkVisibilityCSS: true, checkOpacity: true }])

    const visibleRoot = new MockRoot([
      {
        tagName: 'DIV',
        innerText: 'Visible Save',
        checkVisibility: () => true,
      },
      {
        tagName: 'DIV',
        innerText: '',
        textContent: 'Hidden Save',
        checkVisibility: () => true,
      },
      { tagName: 'SPAN', textContent: 'Fallback Save' },
    ])
    expect(deepTextIncludes(visibleRoot, 'visible save')).toBe(true)
    expect(deepTextIncludes(visibleRoot, 'fallback save')).toBe(true)
    // 有 innerText 的真实元素不回退 textContent，避免把隐藏后代文本当可见。
    expect(deepTextIncludes(visibleRoot, 'hidden save')).toBe(false)
  })

  test('text matching stops at maxNodes instead of scanning shadow content unbounded', () => {
    let visits = 0
    const root = {
      querySelectorAll: () =>
        (function* () {
          while (true) {
            visits += 1
            yield { innerText: '' }
          }
        })(),
    }

    expect(deepTextIncludes(root, 'missing', 25, 3)).toBe(false)
    // 第 4 次迭代只用于发现结果集已达上限，之后立即停止。
    expect(visits).toBe(4)
  })

  test('direct text node scanning also stops at maxNodes', () => {
    let visits = 0
    const root = {
      childNodes: (function* () {
        while (true) {
          visits += 1
          yield { nodeType: 3, textContent: '' }
        }
      })(),
      querySelectorAll: () => [],
    }

    expect(deepTextIncludes(root, 'missing', 25, 3)).toBe(false)
    expect(visits).toBe(4)
  })

  test('prefers the first visible candidate when the selector matches hidden copies first', () => {
    const hiddenCopy: MockNode = {
      tagName: 'BUTTON',
      id: 'hidden-copy',
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    }
    const visibleCopy: MockNode = {
      tagName: 'BUTTON',
      id: 'visible-copy',
      getBoundingClientRect: () => ({ width: 695, height: 50 }),
    }
    const firstHost: MockNode = {
      tagName: 'DIV',
      shadowRoot: new MockRoot([hiddenCopy]),
    }
    const secondHost: MockNode = {
      tagName: 'DIV',
      shadowRoot: new MockRoot([visibleCopy]),
    }
    const root = new MockRoot([firstHost, secondHost])

    expect(deepQuerySelectorAll(root, 'button')).toEqual([hiddenCopy, visibleCopy])
    expect(deepQuerySelectorPreferVisible(root, 'button')).toBe(visibleCopy)
  })

  test('falls back to the first candidate when every candidate is hidden', () => {
    const firstHidden: MockNode = {
      tagName: 'BUTTON',
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    }
    const secondHidden: MockNode = {
      tagName: 'BUTTON',
      style: { display: 'none' },
    }
    const host: MockNode = {
      tagName: 'DIV',
      shadowRoot: new MockRoot([firstHidden, secondHidden]),
    }
    const root = new MockRoot([host])

    expect(deepQuerySelectorPreferVisible(root, 'button')).toBe(firstHidden)
  })

  test('returns null when no candidate matches', () => {
    const root = new MockRoot([{ tagName: 'DIV' }])
    expect(deepQuerySelectorPreferVisible(root, 'button')).toBeNull()
  })

  test('finds a visible candidate beyond 200 hidden matches without truncating', () => {
    const candidates: MockNode[] = []
    for (let index = 0; index < 250; index += 1) {
      candidates.push({
        tagName: 'BUTTON',
        id: `hidden-${index}`,
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
      })
    }
    const visible: MockNode = {
      tagName: 'BUTTON',
      id: 'visible-251',
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    }
    candidates.push(visible)
    const root = new MockRoot(candidates)

    expect(deepQuerySelectorPreferVisible(root, 'button')).toBe(visible)
  })

  test('stops at the first visible match instead of scanning later candidates', () => {
    const candidates: MockNode[] = Array.from({ length: 501 }, (_, index) => ({
      tagName: 'BUTTON',
      id: `visible-${index}`,
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    }))
    const root = new MockRoot(candidates)
    let matchCalls = 0
    for (const candidate of candidates) {
      const original = candidate.matches!
      candidate.matches = (selector: string) => {
        matchCalls += 1
        return original(selector)
      }
    }

    expect(deepQuerySelectorPreferVisible(root, 'button')).toBe(candidates[0]!)
    expect(matchCalls).toBe(1)
  })

  test('traversal stats report visited and depth-limited open shadow roots', () => {
    const nestedShadowButton: MockNode = { tagName: 'BUTTON', id: 'nested-shadow-button' }
    const nestedHost: MockNode = {
      tagName: 'DIV',
      id: 'nested-host',
      shadowRoot: new MockRoot([nestedShadowButton]),
    }
    const host: MockNode = {
      tagName: 'DIV',
      id: 'host',
      shadowRoot: new MockRoot([nestedHost]),
    }
    const root = new MockRoot([host])

    const full = deepCollectElementsWithStats(root)
    expect(full.elements).toEqual([host, nestedHost, nestedShadowButton])
    expect(full.stats).toEqual({ shadowRootsVisited: 2, unvisitedShadowRoots: 0 })

    const capped = deepCollectElementsWithStats(root, 1)
    expect(capped.stats).toEqual({ shadowRootsVisited: 1, unvisitedShadowRoots: 1 })
  })
})
