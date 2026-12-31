/**
 * 只读文本捕获读取的样式属性；只在编译期使用，不参与序列化。
 */
export interface ShadowTextStyle {
  display?: string
  visibility?: string
  opacity?: string | number
}

/**
 * 只读文本捕获需要的最小节点形状：真实 DOM 与测试假 DOM 都能直接传入。
 * 全部字段可选，避免调用方（如 read_page 的扫描文档接口）被迫补齐无关属性。
 */
export interface ShadowTextNode {
  nodeType?: number
  tagName?: string
  hidden?: boolean
  style?: ShadowTextStyle | null
  innerText?: string
  textContent?: string | null
  childNodes?: ArrayLike<ShadowTextNode> | Iterable<ShadowTextNode> | null
  shadowRoot?: ShadowTextRoot | null
  checkVisibility?: (options?: { checkVisibilityCSS?: boolean; checkOpacity?: boolean }) => boolean
  getAttribute?: (name: string) => string | null
  assignedNodes?: (options?: { flatten?: boolean }) => ShadowTextNode[]
  querySelectorAll?: (
    selector: string,
  ) => ArrayLike<ShadowTextNode> | Iterable<ShadowTextNode> | null
  ownerDocument?: { defaultView?: ShadowTextWindow | null } | null
}

export interface ShadowTextWindow {
  getComputedStyle?: (node: ShadowTextNode) => ShadowTextStyle | null
}

export interface ShadowTextRoot {
  childNodes?: ArrayLike<ShadowTextNode> | Iterable<ShadowTextNode> | null
  querySelectorAll?: (
    selector: string,
  ) => ArrayLike<ShadowTextNode> | Iterable<ShadowTextNode> | null
  shadowRoot?: ShadowTextRoot | null
  defaultView?: ShadowTextWindow | null
  ownerDocument?: { defaultView?: ShadowTextWindow | null } | null
}

function toList<T>(value: ArrayLike<T> | Iterable<T> | null | undefined): T[] {
  if (!value) return []
  if (Symbol.iterator in value) return Array.from(value as Iterable<T>)
  const list = value as ArrayLike<T>
  const result: T[] = []
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (item !== undefined) result.push(item)
  }
  return result
}

const SHADOW_TEXT_SKIPPED_TAGS = new Set(['script', 'style', 'noscript', 'template'])

// 没有 computed style 的 mock 用常见块级标签近似换行边界；inline 标签之间不插换行。
const SHADOW_TEXT_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'button',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'label',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

function tagOf(node: ShadowTextNode): string {
  return typeof node.tagName === 'string' ? node.tagName.toLowerCase() : ''
}

function styleHidesNode(style: ShadowTextStyle | null | undefined): boolean {
  if (!style) return false
  return (
    style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
  )
}

function isHiddenNode(node: ShadowTextNode, fallbackView: ShadowTextWindow | null): boolean {
  if (typeof node.checkVisibility === 'function') {
    try {
      return !node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
    } catch {
      // 非标准/残缺 mock：回落到显式属性与样式判断。
    }
  }
  if (node.hidden === true) return true
  if (typeof node.getAttribute === 'function') {
    const hiddenAttribute = node.getAttribute('hidden')
    if (hiddenAttribute !== null && hiddenAttribute !== undefined) return true
  }
  if (styleHidesNode(node.style)) return true
  const view = node.ownerDocument?.defaultView ?? fallbackView
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      if (styleHidesNode(view.getComputedStyle(node))) return true
    } catch {
      // mock 的 getComputedStyle 可能不完整，保持可见。
    }
  }
  return false
}

// 递归遍历 DOM 节点的安全上限：防止极端深链（深层嵌套或异常 mock 环）爆栈。
const SHADOW_TEXT_MAX_DOM_DEPTH = 500

function isSkippedElement(element: ShadowTextNode, view: ShadowTextWindow | null): boolean {
  const tag = tagOf(element)
  if (SHADOW_TEXT_SKIPPED_TAGS.has(tag)) return true
  return isHiddenNode(element, view)
}

/**
 * 近似 innerText 的块级判定：优先用 computed display，mock 没有 computed style 时用标签表。
 * `contents` 不生成盒、`inline`/`inline-*` 属于行内，均不视为块级边界。
 */
function isBlockElement(
  element: ShadowTextNode,
  tag: string,
  view: ShadowTextWindow | null,
): boolean {
  const elementView = element.ownerDocument?.defaultView ?? view
  if (elementView && typeof elementView.getComputedStyle === 'function') {
    try {
      const style = elementView.getComputedStyle(element)
      const display =
        style && typeof style.display === 'string' ? style.display.trim().toLowerCase() : ''
      if (display) {
        if (display === 'contents') return false
        return display !== 'inline' && !display.startsWith('inline-')
      }
    } catch {
      // 残缺 mock 的 getComputedStyle 抛错时回落到标签表。
    }
  }
  return SHADOW_TEXT_BLOCK_TAGS.has(tag)
}

/**
 * 收集 open shadow root 内可见文本节点，供 search 与 read_page 覆盖 shadow DOM 内容。
 *
 * light DOM 侧只低成本挑出带 open shadowRoot 的宿主，不对普通元素做可见性检查或占用
 * maxNodes 配额；shadow root 内部才按 childNodes 递归收集文本节点（nodeType === 3），
 * 隐藏/脚本子树整棵跳过，不对嵌套元素重复取 innerText/textContent。closed shadow root
 * 的 `shadowRoot` 为 null，自然跳过。
 *
 * 文本节点保留原始内容，只在进入/离开块级元素（或 `<br>`）时插入换行分隔，
 * 这样相邻 inline 文本（如 `<span>记住</span><span>语言</span>`）仍能拼成同一行被短语搜索命中；
 * 最后按行折叠空白、过滤空行并用 `\n` 拼接。
 */
export function collectOpenShadowText(
  root: ShadowTextRoot | null | undefined,
  maxDepth: number = 25,
  maxNodes: number = 50_000,
): string {
  if (!root || typeof root.querySelectorAll !== 'function') return ''
  const depthLimit =
    typeof maxDepth === 'number' && Number.isFinite(maxDepth)
      ? Math.max(0, Math.floor(maxDepth))
      : 25
  const nodeLimit =
    typeof maxNodes === 'number' && Number.isFinite(maxNodes)
      ? Math.max(0, Math.floor(maxNodes))
      : 50_000
  const parts: string[] = []
  const collectedRoots = new WeakSet<ShadowTextRoot>()
  const visitedElements = new WeakSet<ShadowTextNode>()
  let visited = 0
  const rootView = root.defaultView ?? root.ownerDocument?.defaultView ?? null

  const pushText = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value)
  }
  const pushBoundary = (): void => {
    parts.push('\n')
  }

  const walkChildNodes = (
    nodes: ShadowTextNode[],
    depth: number,
    view: ShadowTextWindow | null,
    domDepth: number,
  ): void => {
    if (domDepth > SHADOW_TEXT_MAX_DOM_DEPTH) return
    for (const node of nodes) {
      if (!node) continue
      if (visited >= nodeLimit) return
      if (node.nodeType === 3) {
        visited += 1
        pushText(node.textContent)
        continue
      }
      processElement(node, depth, view, domDepth)
    }
  }

  const collectShadowRoot = (
    shadowRoot: ShadowTextRoot,
    depth: number,
    view: ShadowTextWindow | null,
  ): void => {
    const resolvedView = view ?? shadowRoot.ownerDocument?.defaultView ?? null
    const children = shadowRoot.childNodes ? toList(shadowRoot.childNodes) : []
    if (children.length > 0) {
      walkChildNodes(children, depth, resolvedView, 0)
      return
    }
    // 极简 mock 没有 childNodes 树、只实现 querySelectorAll('*') 时的兼容分支。
    if (typeof shadowRoot.querySelectorAll === 'function') {
      for (const element of toList(shadowRoot.querySelectorAll('*'))) {
        if (visited >= nodeLimit) return
        processElement(element, depth, resolvedView, 0)
      }
    }
  }

  const processElement = (
    element: ShadowTextNode,
    depth: number,
    view: ShadowTextWindow | null,
    domDepth: number,
  ): void => {
    if (!element || visited >= nodeLimit) return
    // 极简 mock 的外层 querySelectorAll('*') 可能同时列出父子元素，按元素去重避免重复收集。
    if (visitedElements.has(element)) return
    visitedElements.add(element)
    const elementView = element.ownerDocument?.defaultView ?? view
    // 隐藏/脚本元素整棵子树跳过：不再递归其 childNodes，后代文本自然不可见。
    if (isSkippedElement(element, elementView)) return
    const tag = tagOf(element)
    // <slot> 有已分配节点时，这些节点来自 light DOM（body.innerText 已覆盖），
    // 这里直接跳过既不重复收集也不误收不可见的 fallback；空分配才读 shadow 树内 fallback。
    if (tag === 'slot' && typeof element.assignedNodes === 'function') {
      let assigned: ShadowTextNode[] | null | undefined
      try {
        assigned = element.assignedNodes({ flatten: true })
      } catch {
        assigned = null
      }
      if (Array.isArray(assigned) && assigned.length > 0) return
    }
    visited += 1
    if (tag === 'br') {
      pushBoundary()
      return
    }
    const block = isBlockElement(element, tag, elementView)
    if (block) pushBoundary()
    if (element.shadowRoot) {
      if (depth < depthLimit && !collectedRoots.has(element.shadowRoot)) {
        collectedRoots.add(element.shadowRoot)
        collectShadowRoot(element.shadowRoot, depth + 1, elementView)
      }
      // 有 shadow root 的宿主渲染的是 shadow 树，不遍历其 light DOM childNodes。
      if (block) pushBoundary()
      return
    }
    if (domDepth >= SHADOW_TEXT_MAX_DOM_DEPTH) {
      if (block) pushBoundary()
      return
    }
    const children = element.childNodes
    if (children) {
      walkChildNodes(toList(children), depth, elementView, domDepth + 1)
      if (block) pushBoundary()
      return
    }
    if (typeof element.querySelectorAll === 'function') {
      // 极简 mock：元素没有 childNodes 树时用 querySelectorAll 继续向下兼容。
      for (const child of toList(element.querySelectorAll('*'))) {
        if (visited >= nodeLimit) break
        processElement(child, depth, elementView, domDepth + 1)
      }
      if (block) pushBoundary()
      return
    }
    if (typeof element.textContent === 'string' && visited < nodeLimit) {
      visited += 1
      pushText(element.textContent)
    }
    if (block) pushBoundary()
  }

  // light DOM 只找 open shadow host，不做可见性检查也不消耗 maxNodes 配额。
  // 每个顶层 shadow root 前后加换行边界，避免相邻组件的 inline 文本拼成一个新词。
  for (const element of toList(root.querySelectorAll('*'))) {
    const shadowRoot = element?.shadowRoot
    if (!shadowRoot || collectedRoots.has(shadowRoot)) continue
    collectedRoots.add(shadowRoot)
    if (depthLimit <= 0) continue
    const elementView = element.ownerDocument?.defaultView ?? rootView
    if (isSkippedElement(element, elementView)) continue
    pushBoundary()
    collectShadowRoot(shadowRoot, 1, elementView)
    pushBoundary()
  }
  if (root.shadowRoot && depthLimit > 0 && !collectedRoots.has(root.shadowRoot)) {
    collectedRoots.add(root.shadowRoot)
    if (!isSkippedElement(root, rootView)) {
      pushBoundary()
      collectShadowRoot(root.shadowRoot, 1, rootView)
      pushBoundary()
    }
  }

  const lines: string[] = []
  for (const line of parts.join('').split('\n')) {
    const cleaned = line.replace(/\s+/g, ' ').trim()
    if (cleaned) lines.push(cleaned)
  }
  return lines.join('\n')
}
