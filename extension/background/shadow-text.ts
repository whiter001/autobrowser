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
  /** DOM 的 `Node.assignedSlot` 天然满足：通过 `<slot>` 投射时它是组合树里的真正父节点。 */
  assignedSlot?: ShadowTextNode | null
  /** DOM 的 `Node.getRootNode()` 天然满足；极简 mock 可省略，此时按保守策略处理。 */
  getRootNode?: () => ShadowTextRoot | ShadowTextNode | null
  /** 组合树父链：真实 DOM 的 `Node.parentNode` 天然满足；极简 mock 可省略。 */
  parentNode?: ShadowTextNode | ShadowTextRoot | null
  querySelectorAll?: (
    selector: string,
  ) => ArrayLike<ShadowTextNode> | Iterable<ShadowTextNode> | null
  ownerDocument?: { defaultView?: ShadowTextWindow | null } | null
}

export interface ShadowTextWindow {
  getComputedStyle?: (node: ShadowTextNode) => ShadowTextStyle | null
}

export interface ShadowTextRoot {
  /** DOM 的 ShadowRoot 为 11、Document 为 9；用于判断 slot 宿主是否处于顶层 light DOM。 */
  nodeType?: number
  /** DOM 的 `ShadowRoot.host` 天然满足；仅 ShadowRoot 需要，Document 没有。 */
  host?: ShadowTextNode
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

function displayOf(style: ShadowTextStyle | null | undefined): string {
  return style && typeof style.display === 'string' ? style.display.trim().toLowerCase() : ''
}

function opacityHidesNode(style: ShadowTextStyle | null | undefined): boolean {
  return !!style && (style.opacity === '0' || style.opacity === 0)
}

/** 读取元素 computed style；mock 缺失或 getComputedStyle 抛错时返回 null。 */
function computedStyleOf(
  node: ShadowTextNode,
  fallbackView: ShadowTextWindow | null,
): ShadowTextStyle | null {
  const view = node.ownerDocument?.defaultView ?? fallbackView
  if (!view || typeof view.getComputedStyle !== 'function') return null
  try {
    return view.getComputedStyle(node)
  } catch {
    return null
  }
}

function isElementLike(node: ShadowTextNode | ShadowTextRoot): node is ShadowTextNode {
  return (
    node.nodeType === 1 ||
    typeof (node as ShadowTextNode).tagName === 'string' ||
    typeof (node as ShadowTextNode).checkVisibility === 'function' ||
    'style' in node
  )
}

/**
 * 取组合树父节点：被 `<slot>` 投射的节点以 `assignedSlot` 为父（它才是渲染树里的父节点，
 * 可能位于另一棵 shadow 树内且自身被隐藏）；否则取普通父节点，parentNode 是 ShadowRoot
 * （带 `host` 且不是元素）时跨 shadow 边界直接返回宿主元素——宿主才是真正参与渲染、
 * 能被 checkVisibility 检查的祖先。Document（nodeType 9）是组合树终点，返回 null。
 */
function composedParentOf(node: ShadowTextNode): ShadowTextNode | null {
  if (node.assignedSlot) return node.assignedSlot
  const parent: ShadowTextNode | ShadowTextRoot | null = node.parentNode ?? null
  if (!parent) return null
  // Document 不是元素：Chrome 的 Document 上也存在 checkVisibility，不能让它被
  // isElementLike 当成可见性祖先，否则上溯循环会在文档节点上提前收尾。
  if (parent.nodeType === 9) return null
  if ('host' in parent && parent.host && parent.nodeType !== 1) return parent.host
  if (isElementLike(parent)) return parent
  return null
}

/**
 * display: contents 元素不生成 CSS 盒，Chrome 的 checkVisibility() 对它恒返回 false，
 * 但它的子树仍正常渲染（典型是 UA 默认 display:contents 的 `<slot>` 与组件包装元素）。
 * 真正决定子树可见性的是最近一个生成盒的非 contents 祖先：沿组合树父链找到它，
 * 用它的 checkVisibility 判定（非 contents 元素有真实盒模型，Chrome 会连带检查它自身
 * 之上的全部祖先是否可见）。
 *
 * 途中跳过的 contents 祖先仍要检查 `hidden` 属性、inline 与 computed 样式，避免漏判显式
 * 隐藏；一路到根都没有生成盒的祖先（极端全 contents 链）时按可见处理。
 */
function isHiddenByContentsAncestors(
  node: ShadowTextNode,
  fallbackView: ShadowTextWindow | null,
): boolean {
  let parent = composedParentOf(node)
  // 用 visited 集合防环而不是固定步数上限：真实 DOM 树无环，深层 display:contents 链
  // （超过 100 层）也必须走到真正的非 contents 祖先，不能被截断后误判可见。
  const seen = new WeakSet<ShadowTextNode>()
  while (parent) {
    if (seen.has(parent)) return false
    seen.add(parent)
    if (parent.hidden === true) return true
    if (typeof parent.getAttribute === 'function') {
      const hiddenAttribute = parent.getAttribute('hidden')
      if (hiddenAttribute !== null && hiddenAttribute !== undefined) return true
    }
    if (styleHidesNode(parent.style)) return true

    const computed = computedStyleOf(parent, fallbackView)
    if (styleHidesNode(computed)) return true
    // 与节点自身判断保持一致：opacity: 0 先于 display:contents 处理。
    if (opacityHidesNode(computed)) return true

    if (displayOf(computed) !== 'contents') {
      if (typeof parent.checkVisibility === 'function') {
        try {
          return !parent.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
        } catch {
          // 非标准/残缺 mock：该祖先无法判定，按可见处理，不再向上猜。
        }
      }
      return false
    }
    parent = composedParentOf(parent)
  }
  return false
}

function isHiddenNode(node: ShadowTextNode, fallbackView: ShadowTextWindow | null): boolean {
  if (node.hidden === true) return true
  if (typeof node.getAttribute === 'function') {
    const hiddenAttribute = node.getAttribute('hidden')
    if (hiddenAttribute !== null && hiddenAttribute !== undefined) return true
  }
  if (styleHidesNode(node.style)) return true

  const computed = computedStyleOf(node, fallbackView)
  if (styleHidesNode(computed)) return true
  // opacity: 0 与 display 无关，必须先于 display:contents 分支判断，否则会被提前放行。
  if (opacityHidesNode(computed)) return true

  const display = displayOf(computed)
  // display: contents 不生成 CSS 盒，Chrome 的 checkVisibility() 对它恒返回 false，
  // 但子树仍正常渲染；改查最近非 contents 祖先的 checkVisibility（见上方说明）。
  if (display === 'contents') return isHiddenByContentsAncestors(node, fallbackView)

  if (typeof node.checkVisibility === 'function') {
    try {
      return !node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
    } catch {
      // 非标准/残缺 mock：回落到显式属性与样式判断。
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

/** 安全调用节点的 `getRootNode()`；缺失/抛错的极简 mock 返回 null，由调用方走保守策略。 */
function callGetRootNode(node: ShadowTextNode): ShadowTextRoot | ShadowTextNode | null {
  if (typeof node.getRootNode !== 'function') return null
  try {
    return node.getRootNode() ?? null
  } catch {
    return null
  }
}

/** 取 ShadowRoot 的宿主节点；Document 等没有 `host` 的对象返回 null。 */
function hostOfRoot(root: ShadowTextRoot | ShadowTextNode | null): ShadowTextNode | null {
  if (!root || typeof root !== 'object' || !('host' in root)) return null
  const host = root.host
  return host && typeof host === 'object' ? host : null
}

/**
 * 判断 `<slot>` 所属宿主是否处于顶层（宿主直接挂在文档 light DOM 下）。
 *
 * - 宿主 `getRootNode()` 返回 Document（nodeType 9）：顶层宿主。它的 assigned 节点就是
 *   文档 light DOM 子树，已被 `body.innerText` 覆盖，跳过收集以免重复。
 * - 返回另一个 ShadowRoot（nodeType 11 或没有 nodeType 的 mock）：嵌套宿主。它的 light
 *   子节点不在 `body.innerText` 中，只通过 slot 投射渲染，必须经 assignedNodes 收集。
 * - mock 缺少 `getRootNode`/`host`：保守按顶层处理，维持旧的跳过 assigned 行为。
 */
function isTopLevelSlotHost(slot: ShadowTextNode): boolean {
  const host = hostOfRoot(callGetRootNode(slot))
  if (!host) return true
  const hostRoot = callGetRootNode(host)
  if (!hostRoot || typeof hostRoot !== 'object') return true
  // Document 的 nodeType 是 9；DOM 的 Node.DOCUMENT_NODE 常量在注入页面的纯 helper 里
  // 不引用外部全局，这里直接用字面量并说明意图。
  return hostRoot.nodeType === 9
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
    // <slot> 的 assigned 节点是宿主的 light DOM 子节点：
    // - 顶层宿主（宿主 getRootNode() 为 Document）的 assigned 节点会被 body.innerText 覆盖，
    //   这里跳过既不重复收集也不误收不可见的 fallback；
    // - 嵌套在另一层 shadow root 内的宿主，其 light 子节点不在 innerText 中，必须按
    //   assignedNodes 递归收集；多 slot 重复分配同一节点时由 visitedElements 去重；
    // - 空分配（或 mock 缺少 getRootNode）才读 shadow 树内的 fallback。
    if (tag === 'slot' && typeof element.assignedNodes === 'function') {
      let assigned: ShadowTextNode[] | null | undefined
      try {
        assigned = element.assignedNodes({ flatten: true })
      } catch {
        assigned = null
      }
      if (Array.isArray(assigned) && assigned.length > 0) {
        if (isTopLevelSlotHost(element)) return
        visited += 1
        const slotBlock = isBlockElement(element, tag, elementView)
        if (slotBlock) pushBoundary()
        walkChildNodes(assigned, depth, elementView, domDepth + 1)
        if (slotBlock) pushBoundary()
        return
      }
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
      // 有 shadow root 的宿主渲染的是 shadow 树，不遍历其 light DOM childNodes；
      // 嵌套宿主的 light 子节点如果渲染，必然经其 shadow root 内 <slot> 的 assignedNodes
      // 被上面的 slot 分支收集，直接遍历会与 body.innerText 重复。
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
