import { describe, expect, test } from 'bun:test'
import { collectOpenShadowText } from '../extension/background/shadow-text.js'
import type {
  ShadowTextNode,
  ShadowTextRoot,
  ShadowTextStyle,
  ShadowTextWindow,
} from '../extension/background/shadow-text.js'
import { scanPageText } from '../extension/background/page-read-scan-helper.js'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../extension/background/types.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'

const textNode = (text: string): ShadowTextNode => ({ nodeType: 3, textContent: text })

function shadowRootOf(nodes: ShadowTextNode[], directText: ShadowTextNode[] = []): ShadowTextRoot {
  return {
    childNodes: directText,
    querySelectorAll: (selector: string) => (selector === '*' ? nodes : []),
  }
}

describe('collectOpenShadowText', () => {
  test('collects visible text nodes inside open shadow roots', () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('  记住语言  ')],
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: shadowRootOf([button]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('记住语言')
  })

  test('skips script/style and hidden subtrees inside shadow roots', () => {
    const visibleButton: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('可见文本')],
    }
    const hiddenButton: ShadowTextNode = {
      tagName: 'BUTTON',
      style: { display: 'none' },
      childNodes: [textNode('隐藏文本')],
    }
    const hiddenParent: ShadowTextNode = {
      tagName: 'DIV',
      hidden: true,
      querySelectorAll: () => [
        { tagName: 'SPAN', childNodes: [textNode('隐藏子文本')] } as ShadowTextNode,
      ],
    }
    const script: ShadowTextNode = {
      tagName: 'SCRIPT',
      childNodes: [textNode('脚本文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([visibleButton, hiddenButton, hiddenParent, script]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('可见文本')
  })

  test('recurses into nested open shadow roots and respects maxDepth', () => {
    const leaf: ShadowTextNode = {
      tagName: 'SPAN',
      childNodes: [textNode('嵌套文本')],
    }
    const nestedHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([leaf]),
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([nestedHost]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('嵌套文本')
    expect(collectOpenShadowText(documentRoot, 1)).toBe('')
  })

  test('skips closed shadow roots, hidden hosts and does not duplicate light DOM text', () => {
    const closedHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: null,
      childNodes: [textNode('closed 不可见')],
    }
    const hiddenHost: ShadowTextNode = {
      tagName: 'DIV',
      hidden: true,
      shadowRoot: shadowRootOf([{ tagName: 'SPAN', childNodes: [textNode('宿主隐藏')] }]),
    }
    const shadowChild: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('按钮文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      childNodes: [textNode('宿主 light DOM 副本')],
      shadowRoot: shadowRootOf([shadowChild]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) =>
        selector === '*' ? [closedHost, hiddenHost, host] : [],
    }

    expect(collectOpenShadowText(documentRoot)).toBe('按钮文本')
  })

  test('returns an empty string when the root has no querySelectorAll', () => {
    expect(collectOpenShadowText({} as ShadowTextRoot)).toBe('')
    expect(collectOpenShadowText(null)).toBe('')
  })

  test('keeps adjacent inline text on one line so phrases remain searchable', () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [
        { tagName: 'SPAN', childNodes: [textNode('记住')] },
        { tagName: 'SPAN', childNodes: [textNode('语言')] },
      ],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [button] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('记住语言')

    const sentence: ShadowTextNode = {
      tagName: 'DIV',
      childNodes: [
        textNode('Hello '),
        { tagName: 'SPAN', childNodes: [textNode('world')] },
        textNode('!'),
      ],
    }
    const sentenceHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [sentence] },
    }
    const sentenceRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [sentenceHost] : []),
    }
    expect(collectOpenShadowText(sentenceRoot)).toBe('Hello world!')
  })

  test('keeps separate block elements on separate lines', () => {
    const first: ShadowTextNode = { tagName: 'DIV', childNodes: [textNode('第一行')] }
    const second: ShadowTextNode = { tagName: 'DIV', childNodes: [textNode('第二行')] }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [first, second] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('第一行\n第二行')
  })

  test('skips slot fallback and assigned light DOM text when slot has assigned nodes', () => {
    const slot: ShadowTextNode = {
      tagName: 'SLOT',
      assignedNodes: () => [{ nodeType: 3, textContent: '已分配文本' }],
      childNodes: [textNode('fallback 文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('其它文本'), slot] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('其它文本')
  })

  test('reads slot fallback text when no nodes are assigned', () => {
    const emptyAssignedSlot: ShadowTextNode = {
      tagName: 'SLOT',
      assignedNodes: () => [],
      childNodes: [textNode('fallback 文本')],
    }
    const hostWithEmptyAssigned: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [emptyAssignedSlot] },
    }
    const emptyAssignedRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostWithEmptyAssigned] : []),
    }
    expect(collectOpenShadowText(emptyAssignedRoot)).toBe('fallback 文本')

    const slotWithoutApi: ShadowTextNode = {
      tagName: 'SLOT',
      childNodes: [textNode('第二个 fallback')],
    }
    const hostWithoutApi: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [slotWithoutApi] },
    }
    const withoutApiRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostWithoutApi] : []),
    }
    expect(collectOpenShadowText(withoutApiRoot)).toBe('第二个 fallback')
  })

  test('light DOM elements do not consume the maxNodes budget before shadow roots', () => {
    // 真实页面 light DOM 可能有几万个普通元素；maxNodes 配额必须留给 shadow 树内节点，
    // 否则排在后面的 shadow root 文本会被配额提前截断。
    const lightChildren: ShadowTextNode[] = []
    for (let index = 0; index < 200; index += 1) {
      lightChildren.push({
        tagName: 'DIV',
        childNodes: [textNode(`light ${index}`)],
      })
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        childNodes: [{ tagName: 'SPAN', childNodes: [textNode('shadow 尾段文本')] }],
      },
    }
    lightChildren.push(host)
    const documentRoot: ShadowTextRoot = {
      childNodes: lightChildren,
      querySelectorAll: (selector: string) => (selector === '*' ? lightChildren : []),
    }

    expect(collectOpenShadowText(documentRoot, 25, 20)).toBe('shadow 尾段文本')
  })

  test('separates sibling top-level shadow hosts onto separate lines', () => {
    const hostA: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('甲')] },
    }
    const hostB: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('乙')] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostA, hostB] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('甲\n乙')
  })

  test('does not duplicate elements listed by minimal querySelectorAll mocks at multiple levels', () => {
    const child: ShadowTextNode = { tagName: 'SPAN', textContent: '子文本' }
    const parent: ShadowTextNode = {
      tagName: 'DIV',
      textContent: '父文本',
      querySelectorAll: (selector: string) => (selector === '*' ? [child] : []),
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: {
        querySelectorAll: (selector: string) => (selector === '*' ? [parent, child] : []),
      },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    const result = collectOpenShadowText(documentRoot)
    expect(result.match(/子文本/g)?.length ?? 0).toBe(1)
    expect(result).not.toContain('子文本子文本')
  })
})

describe('collectOpenShadowText nested host slot projection', () => {
  // 贴近真实 DOM 的最小节点工厂：维护 parentNode/childNodes 双向指针；getRootNode 沿
  // parentNode 上溯，遇到第一个带 host 的对象视为 ShadowRoot（nodeType 11），否则到
  // document（nodeType 9）。这样 mock 的宿主层级判断与真实 DOM 一致。
  interface MockNode extends ShadowTextNode {
    parentNode?: MockNode | MockRoot | null
    childNodes?: MockNode[]
    shadowRoot?: MockRoot | null
    assignedNodes?: (options?: { flatten?: boolean }) => ShadowTextNode[]
    getRootNode?: () => MockRoot | MockNode
  }

  interface MockRoot extends ShadowTextRoot {
    nodeType?: number
    host?: MockNode
    parentNode?: MockNode | MockRoot | null
    childNodes?: MockNode[]
    getRootNode?: () => MockRoot | MockNode
  }

  function getRootNodeOf(start: MockNode | MockRoot): MockRoot | MockNode {
    let current: MockNode | MockRoot = start
    for (;;) {
      if ('host' in current && current.host) return current
      const parent = current.parentNode
      if (!parent) return current
      current = parent
    }
  }

  function createNode(options: {
    tagName?: string
    text?: string
    children?: MockNode[]
    assigned?: MockNode[]
  }): MockNode {
    const node: MockNode = {
      ...(options.tagName !== undefined ? { tagName: options.tagName } : {}),
      ...(options.text !== undefined
        ? { nodeType: 3, textContent: options.text }
        : { nodeType: 1 }),
      ...(options.children !== undefined ? { childNodes: options.children } : {}),
      ...(options.assigned !== undefined ? { assignedNodes: () => options.assigned ?? [] } : {}),
    }
    node.getRootNode = () => getRootNodeOf(node)
    for (const child of options.children ?? []) {
      child.parentNode = node
    }
    return node
  }

  function createShadowRoot(host: MockNode, children: MockNode[]): MockRoot {
    const root: MockRoot = {
      nodeType: 11,
      host,
      childNodes: children,
    }
    for (const child of children) {
      child.parentNode = root
    }
    return root
  }

  test('collects assigned light DOM text through slots of a nested shadow host once', () => {
    // MDN 真实结构：document → hostA(mdn-color-theme).shadowRoot → hostB(mdn-dropdown)
    // → hostB.shadowRoot 里的多个 <slot>，assignedNodes 指向 hostB 的 light 子节点。
    const menuItemA = createNode({
      tagName: 'DIV',
      children: [createNode({ text: '菜单项阿尔法' })],
    })
    const menuItemB = createNode({
      tagName: 'DIV',
      children: [createNode({ text: '菜单项贝塔' })],
    })
    const contentDiv = createNode({ tagName: 'DIV', children: [menuItemA, menuItemB] })
    const buttonDiv = createNode({ tagName: 'BUTTON', children: [createNode({ text: '主题' })] })
    const hostB = createNode({
      tagName: 'MY-DD',
      children: [buttonDiv, contentDiv],
    })
    const slot1 = createNode({
      tagName: 'SLOT',
      assigned: [buttonDiv],
      children: [createNode({ text: '未渲染的 fallback 一' })],
    })
    // 第二个 slot 再分配 contentDiv，验证 visitedElements 去重不会重复输出。
    const slot2 = createNode({
      tagName: 'SLOT',
      assigned: [contentDiv],
      children: [createNode({ text: '未渲染的 fallback 二' })],
    })
    hostB.shadowRoot = createShadowRoot(hostB, [slot1, slot2])

    const hostA = createNode({ tagName: 'MDN-COLOR-THEME' })
    hostA.shadowRoot = createShadowRoot(hostA, [hostB])
    const doc: MockRoot = {
      nodeType: 9,
      childNodes: [hostA],
      querySelectorAll: (selector: string) => (selector === '*' ? [hostA] : []),
    }
    hostA.parentNode = doc

    const result = collectOpenShadowText(doc)
    expect(result).toContain('菜单项阿尔法')
    expect(result).toContain('菜单项贝塔')
    expect(result.split('菜单项阿尔法').length - 1).toBe(1)
    expect(result).not.toContain('未渲染的 fallback')
  })

  test('skips assigned nodes for top-level hosts but collects them for nested hosts', () => {
    // 顶层宿主：slot assigned 节点与 fallback 都由 light DOM innerText 负责，收集器两者都不输出。
    const topAssigned = createNode({ text: '已分配文本' })
    const topSlot = createNode({
      tagName: 'SLOT',
      assigned: [topAssigned],
      children: [createNode({ text: '兜底文本' })],
    })
    const topHost = createNode({ tagName: 'MY-PHRASE', children: [topAssigned] })
    topHost.shadowRoot = createShadowRoot(topHost, [topSlot])
    const topDoc: MockRoot = {
      nodeType: 9,
      childNodes: [topHost],
      querySelectorAll: (selector: string) => (selector === '*' ? [topHost] : []),
    }
    topHost.parentNode = topDoc

    const topResult = collectOpenShadowText(topDoc)
    expect(topResult).not.toContain('已分配文本')
    expect(topResult).not.toContain('兜底文本')

    // 同一结构嵌套在另一宿主 shadow 内：assigned 节点不在 body.innerText，必须被收集。
    const nestedAssigned = createNode({ text: '已分配文本' })
    const nestedSlot = createNode({
      tagName: 'SLOT',
      assigned: [nestedAssigned],
      children: [createNode({ text: '兜底文本' })],
    })
    const nestedHost = createNode({ tagName: 'MY-PHRASE', children: [nestedAssigned] })
    nestedHost.shadowRoot = createShadowRoot(nestedHost, [nestedSlot])
    const outerHost = createNode({ tagName: 'MY-OUTER' })
    outerHost.shadowRoot = createShadowRoot(outerHost, [nestedHost])
    const nestedDoc: MockRoot = {
      nodeType: 9,
      childNodes: [outerHost],
      querySelectorAll: (selector: string) => (selector === '*' ? [outerHost] : []),
    }
    outerHost.parentNode = nestedDoc

    const nestedResult = collectOpenShadowText(nestedDoc)
    expect(nestedResult).toContain('已分配文本')
    expect(nestedResult.split('已分配文本').length - 1).toBe(1)
    expect(nestedResult).not.toContain('兜底文本')
  })
})

describe('collectOpenShadowText display:contents visibility handling', () => {
  // 模拟真实 Chrome：checkVisibility() 对不生成 CSS 盒的 display:contents（含 UA 默认的
  // <slot>）返回 false，但子树仍然渲染；同时维护父子指针与 getComputedStyle 供可见性判断。
  interface StyledMockNode extends ShadowTextNode {
    parentNode?: StyledMockNode | StyledMockRoot | null
    childNodes?: StyledMockNode[]
    shadowRoot?: StyledMockRoot | null
    assignedSlot?: StyledMockNode | null
    assignedNodes?: (options?: { flatten?: boolean }) => ShadowTextNode[]
    getRootNode?: () => StyledMockRoot | StyledMockNode
    computedDisplay?: string
    computedVisibility?: string
    computedOpacity?: string
  }

  interface StyledMockRoot extends ShadowTextRoot {
    nodeType?: number
    host?: StyledMockNode
    parentNode?: StyledMockNode | StyledMockRoot | null
    childNodes?: StyledMockNode[]
    getRootNode?: () => StyledMockRoot | StyledMockNode
  }

  const mockWindow: ShadowTextWindow = {
    getComputedStyle: (node: ShadowTextNode) => {
      const styled = node as StyledMockNode
      return {
        display: styled.computedDisplay ?? 'block',
        visibility: styled.computedVisibility ?? 'visible',
        opacity: styled.computedOpacity ?? '1',
      }
    },
  }
  const mockDocument = { defaultView: mockWindow }

  function getRootNodeOf(start: StyledMockNode | StyledMockRoot): StyledMockRoot | StyledMockNode {
    let current: StyledMockNode | StyledMockRoot = start
    for (;;) {
      if ('host' in current && current.host) return current
      const parent = current.parentNode
      if (!parent) return current
      current = parent
    }
  }

  /**
   * 模拟组合树父链：被 slot 投射的节点以 assignedSlot 为父（与真实浏览器一致），
   * 跨出 ShadowRoot 时直接返回宿主元素，Document 等无宿主对象返回 null。
   */
  function composedParentOfMock(node: StyledMockNode): StyledMockNode | null {
    const assigned = node.assignedSlot ?? null
    if (assigned) return assigned
    const parent: StyledMockNode | StyledMockRoot | null = node.parentNode ?? null
    if (!parent) return null
    if ('host' in parent && parent.host && parent.nodeType !== 1) return parent.host
    if ('tagName' in parent && typeof parent.tagName === 'string') return parent
    if (parent.nodeType === 1) return parent as StyledMockNode
    return null
  }

  // 模拟真实 Chrome 的 checkVisibility()：
  // - display:contents 不生成 CSS 盒，即便祖先全部可见也返回 false（这是本次修复针对的坑）；
  // - 非 contents 元素会连带检查自身与祖先的 display:none / visibility / opacity。
  function chromeCheckVisibility(node: StyledMockNode): boolean {
    const display = node.computedDisplay ?? 'block'
    const visibility = node.computedVisibility ?? 'visible'
    const opacity = node.computedOpacity ?? '1'
    if (display === 'contents' || display === 'none') return false
    if (visibility === 'hidden' || visibility === 'collapse') return false
    if (opacity === '0') return false
    let ancestor = composedParentOfMock(node)
    const seen = new WeakSet<StyledMockNode>()
    while (ancestor) {
      if (seen.has(ancestor)) break
      seen.add(ancestor)
      if ((ancestor.computedDisplay ?? 'block') === 'none') return false
      const ancestorVisibility = ancestor.computedVisibility ?? 'visible'
      if (ancestorVisibility === 'hidden' || ancestorVisibility === 'collapse') return false
      if ((ancestor.computedOpacity ?? '1') === '0') return false
      ancestor = composedParentOfMock(ancestor)
    }
    return true
  }

  function createNode(options: {
    tagName?: string
    text?: string
    children?: StyledMockNode[]
    assigned?: StyledMockNode[]
    assignedSlot?: StyledMockNode
    display?: string
    visibility?: string
    opacity?: string
    hidden?: boolean
    style?: ShadowTextStyle
  }): StyledMockNode {
    const display = options.display ?? 'block'
    const visibility = options.visibility ?? 'visible'
    const opacity = options.opacity ?? '1'
    const node: StyledMockNode = {
      ...(options.tagName !== undefined ? { tagName: options.tagName } : {}),
      ...(options.text !== undefined
        ? { nodeType: 3, textContent: options.text }
        : { nodeType: 1 }),
      ...(options.children !== undefined ? { childNodes: options.children } : {}),
      ...(options.assigned !== undefined ? { assignedNodes: () => options.assigned ?? [] } : {}),
      ...(options.assignedSlot !== undefined ? { assignedSlot: options.assignedSlot } : {}),
      ...(options.hidden !== undefined ? { hidden: options.hidden } : {}),
      ...(options.style !== undefined ? { style: options.style } : {}),
      ownerDocument: mockDocument,
      computedDisplay: display,
      computedVisibility: visibility,
      computedOpacity: opacity,
    }
    if (options.text === undefined) {
      node.checkVisibility = () => chromeCheckVisibility(node)
    }
    node.getRootNode = () => getRootNodeOf(node)
    for (const child of options.children ?? []) child.parentNode = node
    return node
  }

  function createShadowRoot(host: StyledMockNode, children: StyledMockNode[]): StyledMockRoot {
    const root: StyledMockRoot = {
      nodeType: 11,
      host,
      childNodes: children,
      ownerDocument: mockDocument,
    }
    for (const child of children) child.parentNode = root
    return root
  }

  function createDocument(hosts: StyledMockNode[]): StyledMockRoot {
    const doc: StyledMockRoot = {
      nodeType: 9,
      childNodes: hosts,
      querySelectorAll: (selector: string) => (selector === '*' ? hosts : []),
      ownerDocument: mockDocument,
    }
    for (const host of hosts) host.parentNode = doc
    return doc
  }

  test('collects assigned text when a nested host and its slot are display:contents', () => {
    // document → outer top-level host.shadowRoot → <my-dd display:contents> →
    // <my-dd>.shadowRoot → <slot display:contents> → assigned <div> 含菜单文本。
    const menuItem = createNode({
      tagName: 'DIV',
      children: [createNode({ text: '投射菜单文本' })],
    })
    const hostB = createNode({
      tagName: 'MY-DD',
      display: 'contents',
      children: [menuItem],
    })
    const slot = createNode({
      tagName: 'SLOT',
      display: 'contents',
      assigned: [menuItem],
      children: [createNode({ text: '未渲染的 fallback' })],
    })
    hostB.shadowRoot = createShadowRoot(hostB, [slot])

    const outerHost = createNode({ tagName: 'MDN-DROPDOWN', display: 'contents' })
    outerHost.shadowRoot = createShadowRoot(outerHost, [hostB])
    const doc = createDocument([outerHost])

    const result = collectOpenShadowText(doc)
    expect(result).toContain('投射菜单文本')
    expect(result.split('投射菜单文本').length - 1).toBe(1)
    expect(result).not.toContain('未渲染的 fallback')
  })

  test('does not duplicate assigned text for a top-level display:contents slot host', () => {
    // <my-dd> 直接挂在文档 light DOM（getRootNode() 为 document）：它的 assigned 节点是
    // light DOM 子节点，由 body.innerText 负责，收集器不得重复输出。
    const menuItem = createNode({
      tagName: 'DIV',
      children: [createNode({ text: '投射菜单文本' })],
    })
    const host = createNode({
      tagName: 'MY-DD',
      display: 'contents',
      children: [menuItem],
    })
    const slot = createNode({
      tagName: 'SLOT',
      display: 'contents',
      assigned: [menuItem],
    })
    const shadowLabel = createNode({
      tagName: 'SPAN',
      display: 'inline',
      children: [createNode({ text: '影子可见文本' })],
    })
    host.shadowRoot = createShadowRoot(host, [slot, shadowLabel])
    const doc = createDocument([host])

    const result = collectOpenShadowText(doc)
    expect(result).not.toContain('投射菜单文本')
    expect(result).toContain('影子可见文本')
    expect(result.split('影子可见文本').length - 1).toBe(1)
  })

  test('still skips display:none subtrees while collecting visible siblings', () => {
    const inlineHidden = createNode({
      tagName: 'DIV',
      display: 'none',
      children: [createNode({ text: '隐藏菜单文本一' })],
    })
    // 仅 computed display 为 none（例如样式表规则）且 checkVisibility 返回 false。
    const computedHidden = createNode({
      tagName: 'DIV',
      display: 'none',
      children: [createNode({ text: '隐藏菜单文本二' })],
    })
    const visibleDiv = createNode({
      tagName: 'DIV',
      display: 'block',
      children: [createNode({ text: '可见菜单文本' })],
    })
    const host = createNode({ tagName: 'MY-DD', display: 'contents' })
    host.shadowRoot = createShadowRoot(host, [inlineHidden, computedHidden, visibleDiv])
    const doc = createDocument([host])

    const result = collectOpenShadowText(doc)
    expect(result).toContain('可见菜单文本')
    expect(result).not.toContain('隐藏菜单文本一')
    expect(result).not.toContain('隐藏菜单文本二')
  })

  test('skips direct shadow text when a display:contents host sits inside a display:none light ancestor', () => {
    const hiddenText = createNode({ text: '隐藏祖先下的直接文本不应出现' })
    const xHost = createNode({ tagName: 'X-HOST', display: 'contents' })
    const hiddenLightWrapper = createNode({
      tagName: 'DIV',
      display: 'none',
      children: [xHost],
    })
    xHost.shadowRoot = createShadowRoot(xHost, [hiddenText])
    const doc = createDocument([])
    // createDocument 会把 hosts 的 parentNode 都指向 doc，这里手动构造 light DOM 层级：
    // doc → hiddenLightWrapper(display:none) → xHost(display:contents)，两个元素都要被查到。
    doc.querySelectorAll = () => [hiddenLightWrapper, xHost]
    hiddenLightWrapper.parentNode = doc

    // 宿主自身 display:contents 不生成盒，必须沿组合树父链看到 light DOM 上的 display:none 祖先。
    expect(collectOpenShadowText(doc)).toBe('')

    // 对照：祖先恢复可见后，同一份 shadow root 直接文本能被收集到（证明不是被 slot 逻辑跳过）。
    hiddenLightWrapper.computedDisplay = 'block'
    expect(collectOpenShadowText(doc)).toContain('隐藏祖先下的直接文本不应出现')
  })

  test('skips a display:contents host with opacity:0 and still collects through visible nested contents chains', () => {
    const transparentText = createNode({ text: '全透明文本不应出现' })
    const transparentHost = createNode({ tagName: 'X-HOST', display: 'contents', opacity: '0' })
    transparentHost.shadowRoot = createShadowRoot(transparentHost, [transparentText])
    const transparentDoc = createDocument([transparentHost])

    // opacity:0 与 display 无关，必须先于 display:contents 分支生效。
    expect(collectOpenShadowText(transparentDoc)).toBe('')

    const visibleText = createNode({ text: '嵌套contents可见文本' })
    const visibleDiv = createNode({ tagName: 'DIV', display: 'block', children: [visibleText] })
    const innerSlot = createNode({ tagName: 'SLOT', display: 'contents', children: [visibleDiv] })
    const div2 = createNode({ tagName: 'DIV', display: 'contents', children: [innerSlot] })
    const div1 = createNode({ tagName: 'DIV', display: 'contents', children: [div2] })
    const host = createNode({ tagName: 'X-HOST', display: 'contents' })
    host.shadowRoot = createShadowRoot(host, [div1])
    const doc = createDocument([host])

    // 连续的 contents 包装都不生成盒，祖先全可见时应落到最里层可见 div 的判定并收集文本。
    expect(collectOpenShadowText(doc)).toContain('嵌套contents可见文本')
  })

  test('skips direct shadow text of a display:contents host assigned to a hidden slot', () => {
    // <outerHost>.shadowRoot 里的 <slot display:none> 投射了 light DOM 的
    // <innerHost display:contents>；innerHost 的组合树父节点是隐藏 slot，不是 outerHost。
    const probeText = createNode({ text: '插槽隐藏文本探针' })
    const innerHost = createNode({ tagName: 'INNER-HOST', display: 'contents' })
    innerHost.shadowRoot = createShadowRoot(innerHost, [probeText])
    const hiddenSlot = createNode({
      tagName: 'SLOT',
      display: 'none',
      assigned: [innerHost],
    })
    const outerHost = createNode({ tagName: 'OUTER-HOST', children: [innerHost] })
    outerHost.shadowRoot = createShadowRoot(outerHost, [hiddenSlot])
    // light DOM 的 parentNode 仍然是 outerHost；组合树父节点由 assignedSlot 决定。
    innerHost.assignedSlot = hiddenSlot
    const doc = createDocument([outerHost])
    doc.querySelectorAll = () => [outerHost, innerHost]

    expect(collectOpenShadowText(doc)).not.toContain('插槽隐藏文本探针')

    // 对照：slot 恢复可见后同一份 shadow 直接文本能被收集到，证明起作用的是 slot 的隐藏状态。
    hiddenSlot.computedDisplay = 'block'
    expect(collectOpenShadowText(doc)).toContain('插槽隐藏文本探针')
  })

  test('skips direct shadow text when a display:none ancestor sits beyond 100 contents layers', () => {
    const probeText = createNode({ text: '深链隐藏文本' })
    const deepHost = createNode({ tagName: 'DEEP-HOST', display: 'contents' })
    deepHost.shadowRoot = createShadowRoot(deepHost, [probeText])
    // 110 层 display:contents 包装，超过旧的 100 步硬上限。
    let current = deepHost
    for (let index = 0; index < 110; index += 1) {
      current = createNode({ tagName: 'DIV', display: 'contents', children: [current] })
    }
    const outerHidden = createNode({ tagName: 'DIV', display: 'none', children: [current] })
    const doc = createDocument([outerHidden])
    doc.querySelectorAll = () => [deepHost]

    expect(collectOpenShadowText(doc)).not.toContain('深链隐藏文本')

    // 对照：最外层恢复可见后，同一深链上的 shadow 直接文本能被收集到。
    outerHidden.computedDisplay = 'block'
    expect(collectOpenShadowText(doc)).toContain('深链隐藏文本')
  })
})

describe('read_page screen text shadow coverage', () => {
  test('appends open shadow root text to the scanned screen text', async () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('影子内容')],
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: shadowRootOf([button]),
    }
    const documentEnv = {
      hidden: false,
      visibilityState: 'visible',
      body: { innerText: '正文' },
      documentElement: { innerText: '正文', scrollHeight: 100, clientHeight: 100 },
      scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
      querySelector: () => null,
    }
    const result = await scanPageText(
      {
        document: documentEnv,
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文\n影子内容')
    expect(result.complete).toBe(true)
  })

  test('returns the original text unchanged when there is no open shadow content', async () => {
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '只有正文' },
          documentElement: { innerText: '只有正文', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: () => [],
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('只有正文')
  })

  test('appends shadow text once after multi-screen capture without duplicating it', async () => {
    let scrollTop = 0
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('影子')] }] },
    }
    const screenText = (): string => (scrollTop === 0 ? '正文' : '正文\n新增')
    const documentEnv = {
      hidden: false,
      visibilityState: 'visible',
      body: {
        get innerText() {
          return screenText()
        },
      },
      documentElement: {
        get innerText() {
          return screenText()
        },
        get scrollHeight() {
          return 200
        },
        get clientHeight() {
          return 100
        },
      },
      scrollingElement: {
        get scrollHeight() {
          return 200
        },
        get clientHeight() {
          return 100
        },
        get scrollTop() {
          return scrollTop
        },
        set scrollTop(value: number) {
          scrollTop = value
        },
      },
      querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
      querySelector: () => null,
    }
    const result = await scanPageText(
      {
        document: documentEnv,
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文\n新增\n影子')
    expect(result.complete).toBe(true)
  })

  test('returns shadow text when the light DOM has no text', async () => {
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('只有影子')] }] },
    }
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '' },
          documentElement: { innerText: '', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('只有影子')
  })

  test('captures dynamic shadow text changes across screens without duplication', async () => {
    let scrollTop = 0
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        get childNodes() {
          return [
            {
              tagName: 'SPAN',
              childNodes: [
                {
                  nodeType: 3,
                  get textContent() {
                    return scrollTop === 0 ? '第一屏影子' : '第二屏影子'
                  },
                },
              ],
            },
          ]
        },
      },
    }
    const screenText = (): string => (scrollTop === 0 ? '正文A' : '正文B')
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: {
            get innerText() {
              return screenText()
            },
          },
          documentElement: {
            get innerText() {
              return screenText()
            },
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
          },
          scrollingElement: {
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
            get scrollTop() {
              return scrollTop
            },
            set scrollTop(value: number) {
              scrollTop = value
            },
          },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文A\n正文B\n第一屏影子\n第二屏影子')
    expect(result.text.split('第一屏影子').length - 1).toBe(1)
    expect(result.text.split('第二屏影子').length - 1).toBe(1)
    expect(result.complete).toBe(true)
  })

  test('discards shadow capture when the document navigates mid-scan', async () => {
    let scrollTop = 0
    let navigated = false
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        get childNodes() {
          return [
            {
              tagName: 'SPAN',
              childNodes: [
                {
                  nodeType: 3,
                  get textContent() {
                    return navigated ? '新页影子文本' : '旧页影子'
                  },
                },
              ],
            },
          ]
        },
      },
    }
    const screenText = (): string =>
      navigated ? 'NEW PAGE CONTENT' : scrollTop === 0 ? '旧页正文' : '旧页正文\n旧页追加'
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: {
            get innerText() {
              return screenText()
            },
          },
          documentElement: {
            get innerText() {
              return screenText()
            },
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
          },
          scrollingElement: {
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
            get scrollTop() {
              return scrollTop
            },
            set scrollTop(value: number) {
              scrollTop = value
            },
          },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: {
          get href() {
            return navigated ? 'https://example.test/next' : 'https://example.test/article'
          },
        },
        now: () => 0,
        sleep: async (ms: number) => {
          if (ms >= 200) {
            navigated = true
            scrollTop = 1234
          }
        },
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.stopReason).toBe('documentChanged')
    expect(result.complete).toBe(false)
    expect(result.text).not.toContain('新页影子文本')
    expect(result.text).not.toContain('NEW PAGE CONTENT')
    expect(result.text).not.toContain('旧页影子')
  })

  test('keeps captureLimit reason when truncation leaves empty text', async () => {
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('😀')] }] },
    }
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '' },
          documentElement: { innerText: '', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 1, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('')
    expect(result.stopReason).toBe('captureLimit')
    expect(result.complete).toBe(false)
  })
})

describe('scroll element behavior instant fallback', () => {
  function createScrollPageInput() {
    const scrollCalls: unknown[][] = []
    const scrollIntoViewCalls: unknown[] = []
    const node = {
      matches: (selector: string) => selector === '#target',
      scrollIntoView: (options: unknown) => {
        scrollIntoViewCalls.push(options)
        if (options && typeof options === 'object' && 'behavior' in options) {
          throw new Error('unsupported behavior option')
        }
      },
    }
    const window = {
      scrollBy: (...args: unknown[]) => {
        scrollCalls.push(args)
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          throw new Error('unsupported scroll options')
        }
      },
    }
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
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: new Function('document', 'window', 'expression', 'return eval(expression)')(
              { querySelectorAll: () => [node] },
              window,
              expression,
            ),
          }),
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput, scrollCalls, scrollIntoViewCalls }
  }

  test('prefers instant scroll and falls back to legacy signatures', async () => {
    const { pageInput, scrollCalls, scrollIntoViewCalls } = createScrollPageInput()

    const result = await pageInput.scrollElement(1, '#target', 0, 200, null)

    expect(result).toMatchObject({ found: true, scrolled: true })
    expect(scrollIntoViewCalls).toEqual([
      { block: 'center', inline: 'center', behavior: 'instant' },
      { block: 'center', inline: 'center' },
    ])
    expect(scrollCalls).toEqual([[{ left: 0, top: 200, behavior: 'instant' }], [0, 200]])
  })

  test('scrollIntoViewSelector falls back when instant behavior is unsupported', async () => {
    const { pageInput, scrollIntoViewCalls } = createScrollPageInput()

    const result = await pageInput.scrollIntoViewSelector(1, '#target', null)

    expect(result).toMatchObject({ found: true, selector: '#target' })
    expect(scrollIntoViewCalls).toEqual([
      { block: 'center', inline: 'center', behavior: 'instant' },
      { block: 'center', inline: 'center' },
    ])
  })
})
