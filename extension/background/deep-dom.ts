interface DeepDomNodeLike {
  id?: string | null
  innerText?: string
  textContent?: string
  tagName?: string
  hidden?: boolean
  style?: { display?: string; visibility?: string; opacity?: string | number } | null
  getAttribute?: (name: string) => string | null
  checkVisibility?: (options?: { checkVisibilityCSS?: boolean; checkOpacity?: boolean }) => boolean
  ownerDocument?: {
    defaultView?: {
      getComputedStyle?: (
        node: DeepDomNodeLike,
      ) => { display?: string; visibility?: string; opacity?: string | number } | null
    } | null
  } | null
  shadowRoot?: DeepDomRootLike | null
  matches?: (selector: string) => boolean
  getBoundingClientRect?: () => { width?: number; height?: number } | null
}

interface DeepDomTextNodeLike {
  nodeType?: number
  textContent?: string | null
}

interface DeepDomRootLike {
  activeElement?: DeepDomNodeLike | null
  body?: { innerText?: string } | null
  childNodes?: ArrayLike<DeepDomTextNodeLike> | Iterable<DeepDomTextNodeLike>
  shadowRoot?: DeepDomRootLike | null
  querySelectorAll: (selector: string) => ArrayLike<DeepDomNodeLike> | Iterable<DeepDomNodeLike>
}

export function* toArray<T>(value: ArrayLike<T> | Iterable<T> | null | undefined): Iterable<T> {
  if (!value) return
  if (Symbol.iterator in value) {
    yield* value as Iterable<T>
  } else {
    const list = value as ArrayLike<T>
    for (let index = 0; index < list.length; index += 1) yield list[index]!
  }
}

export function normalizeMaxDepth(maxDepth: number | null | undefined): number {
  if (typeof maxDepth !== 'number' || !Number.isFinite(maxDepth)) {
    return 25
  }

  return Math.max(0, Math.floor(maxDepth))
}

export function normalizeMaxNodes(maxNodes: number | null | undefined): number {
  if (typeof maxNodes !== 'number' || !Number.isFinite(maxNodes)) {
    return 50_000
  }

  return Math.max(0, Math.floor(maxNodes))
}

interface DeepDomCollectionStats {
  /** 实际进入的 open shadow root 数量。 */
  shadowRootsVisited: number
  /** 因深度上限没有进入的 open shadow root 数量（closed root 不会被暴露，无法计数）。 */
  unvisitedShadowRoots: number
}

type DeepDomVisitAction = 'stop-root' | 'skip-shadow' | 'stop-all' | void

interface DeepDomWalkHandlers<TContext> {
  /** 每取到一个候选节点就先检查是否停止当前 root（保持迭代器懒读取语义）。 */
  stopCheck?: (() => boolean) | null
  /** 进入 root 后、遍历节点前调用；返回 true 表示停止当前 root。 */
  enterRoot?: ((currentRoot: DeepDomRootLike, depth: number) => boolean) | null
  /** 每个 root 预先计算传给 visitNode 的上下文（例如 :scope 匹配集）。 */
  prepareRoot?: ((currentRoot: DeepDomRootLike, depth: number) => TContext) | null
  visitNode: (node: DeepDomNodeLike, depth: number, context: TContext) => DeepDomVisitAction
  /** 统计带 shadowRoot 的节点：visited 表示深度允许进入并实际访问。 */
  onShadowRoot?: ((visited: boolean) => void) | null
}

/**
 * 跨 DOM/open shadow root 的共享遍历骨架：root 守卫、seen 去重、深度上限、
 * 节点上限检查时机、根自身 shadowRoot 处理都集中在这里，各调用方只提供自身语义回调。
 */
export function walkDeepDomRoots<TContext = null>(
  root: DeepDomRootLike | null | undefined,
  maxDepth: number,
  handlers: DeepDomWalkHandlers<TContext>,
): void {
  const depthLimit = normalizeMaxDepth(maxDepth)
  const seen = new Set<DeepDomNodeLike>()

  const visitRoot = (currentRoot: DeepDomRootLike | null | undefined, depth: number): boolean => {
    if (!currentRoot || typeof currentRoot.querySelectorAll !== 'function') {
      return false
    }
    const context = handlers.prepareRoot
      ? handlers.prepareRoot(currentRoot, depth)
      : (null as TContext)
    if (handlers.enterRoot && handlers.enterRoot(currentRoot, depth)) return false

    for (const node of toArray(currentRoot.querySelectorAll('*'))) {
      if (handlers.stopCheck && handlers.stopCheck()) return false
      if (!node || seen.has(node)) continue
      seen.add(node)

      const action = handlers.visitNode(node, depth, context)
      if (action === 'stop-all') return true
      if (action === 'stop-root') return false
      if (action === 'skip-shadow') continue

      const shadowRoot = node.shadowRoot
      if (!shadowRoot) continue
      if (depth < depthLimit) {
        if (handlers.onShadowRoot) handlers.onShadowRoot(true)
        if (visitRoot(shadowRoot, depth + 1)) return true
      } else if (handlers.onShadowRoot) {
        handlers.onShadowRoot(false)
      }
    }
    return false
  }

  if (visitRoot(root, 0)) return
  // querySelectorAll 不包含根自身；scope 是宿主时必须显式进入它自己的 shadow root。
  if (root?.shadowRoot) {
    if (depthLimit > 0) {
      if (handlers.onShadowRoot) handlers.onShadowRoot(true)
      visitRoot(root.shadowRoot, 1)
    } else if (handlers.onShadowRoot) {
      handlers.onShadowRoot(false)
    }
  }
}

/**
 * deepCollectElements 与 deepCollectElementsWithStats 共用的收集实现。
 * stats 为 null 时不影响现有调用；深度和节点上限始终生效。
 */
export function collectDeepElements(
  root: DeepDomRootLike | null | undefined,
  maxDepth: number,
  maxNodes: number,
  stats: DeepDomCollectionStats | null,
): DeepDomNodeLike[] {
  const results: DeepDomNodeLike[] = []
  const nodeLimit = normalizeMaxNodes(maxNodes)

  walkDeepDomRoots(root, maxDepth, {
    stopCheck: () => results.length >= nodeLimit,
    visitNode: (node) => {
      results.push(node)
    },
    onShadowRoot: stats
      ? (visited) => {
          if (visited) stats.shadowRootsVisited += 1
          else stats.unvisitedShadowRoots += 1
        }
      : null,
  })
  return results
}

/**
 * 递归遍历 DOM 和所有嵌套的 Shadow DOM，收集所有符合条件的元素。
 * @param root 遍历的根节点
 * @param maxDepth 最大递归深度，默认 25
 * @param maxNodes 最大收集节点数，默认 50,000
 */
export function deepCollectElements(
  root: DeepDomRootLike | null | undefined,
  maxDepth: number = 25,
  maxNodes: number = 50_000,
): DeepDomNodeLike[] {
  return collectDeepElements(root, maxDepth, maxNodes, null)
}

/**
 * 与 deepCollectElements 相同的遍历，同时报告 open shadow root 的遍历情况，
 * 用于结果/错误诊断 closed root 无法穿透的边界。
 */
export function deepCollectElementsWithStats(
  root: DeepDomRootLike | null | undefined,
  maxDepth: number = 25,
  maxNodes: number = 50_000,
): { elements: DeepDomNodeLike[]; stats: DeepDomCollectionStats } {
  const stats: DeepDomCollectionStats = { shadowRootsVisited: 0, unvisitedShadowRoots: 0 }
  return { elements: collectDeepElements(root, maxDepth, maxNodes, stats), stats }
}

/**
 * 深度遍历 DOM 与 open shadow root，判断是否存在可见文本包含指定内容。
 * 与 wait text 旧的 document.body.innerText 语义兼容（大小写不敏感），但会进入 shadow root；
 * 跳过 script/style/noscript/template 与不可见元素，且沿用 maxDepth/maxNodes 上限，
 * 穿透 shadow DOM 时不会无界扫描。
 */
export function deepTextIncludes(
  root: DeepDomRootLike | null | undefined,
  text: unknown,
  maxDepth: number = 25,
  maxNodes: number = 50_000,
): boolean {
  // 本函数源码会被注入页面执行，必须自包含：未知值只把字符串/数字/布尔转成文本，
  // 对象按空值处理，避免产出 "[object Object]"
  const toText =
    typeof text === 'string'
      ? text
      : typeof text === 'number' || typeof text === 'boolean'
        ? String(text)
        : ''
  const needle = toText.toLowerCase()
  if (!needle) {
    return true
  }

  // 保留旧 wait text 对 light DOM 的 innerText 语义；shadow root 内容再按深度继续扫描。
  if (
    typeof root?.body?.innerText === 'string' &&
    root.body.innerText.toLowerCase().includes(needle)
  ) {
    return true
  }

  const nodeLimit = normalizeMaxNodes(maxNodes)
  const skippedTags = new Set(['script', 'style', 'noscript', 'template'])
  let visited = 0
  let found = false

  const includesNeedle = (value: unknown): boolean =>
    typeof value === 'string' && value.toLowerCase().includes(needle)

  const styleHidesNode = (
    style: { display?: string; visibility?: string; opacity?: string | number } | null | undefined,
  ): boolean => {
    if (!style) return false
    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === 0 ||
      style.opacity === '0'
    )
  }

  const isVisibleTextElement = (node: DeepDomNodeLike): boolean => {
    const tagName = String(node.tagName || '').toLowerCase()
    if (skippedTags.has(tagName)) return false

    if (typeof node.checkVisibility === 'function') {
      try {
        return Boolean(node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }))
      } catch {
        // 非标准/残缺 mock：回落到显式样式与属性判断。
      }
    }

    if (node.hidden === true) return false
    if (typeof node.getAttribute === 'function') {
      const hiddenAttribute = node.getAttribute('hidden')
      if (hiddenAttribute !== null && hiddenAttribute !== undefined) return false
    }
    if (styleHidesNode(node.style)) return false

    const view = node.ownerDocument?.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      try {
        if (styleHidesNode(view.getComputedStyle(node))) return false
      } catch {
        // mock 的 getComputedStyle 可能不完整，保持可见。
      }
    }
    return true
  }

  // 真实元素有 innerText 时只用它（已排除隐藏后代），避免回退 textContent 命中隐藏文本；
  // 仅缺少 innerText 的极简 mock 才退回 textContent。
  const readElementText = (node: DeepDomNodeLike): string =>
    typeof node.innerText === 'string' ? node.innerText : node.textContent || ''

  const checkDirectTextNodes = (currentRoot: DeepDomRootLike | null | undefined): boolean => {
    for (const child of toArray(currentRoot?.childNodes)) {
      if (!child || child.nodeType !== 3) continue
      if (visited >= nodeLimit) return false
      visited += 1
      if (includesNeedle(child.textContent)) return true
    }
    return false
  }

  walkDeepDomRoots(root, maxDepth, {
    stopCheck: () => found || visited >= nodeLimit,
    enterRoot: (currentRoot) => {
      if (found) return true
      if (checkDirectTextNodes(currentRoot)) {
        found = true
        return true
      }
      return visited >= nodeLimit
    },
    visitNode: (node) => {
      visited += 1
      if (!isVisibleTextElement(node)) return 'skip-shadow'
      if (includesNeedle(readElementText(node))) {
        found = true
        return 'stop-root'
      }
      // 不可见 host 的 shadow root 同样不可见，不继续进入。
      return undefined
    },
  })
  return found
}

/**
 * 跨越 Shadow DOM 边界执行 querySelectorAll。
 * 它会遍历所有嵌套的 Shadow Root 并应用选择器。
 * @param root 遍历的根节点
 * @param selector CSS 选择器
 * @param maxDepth 最大递归深度
 * @param maxNodes 最大结果集大小
 */
export function deepQuerySelectorAll(
  root: DeepDomRootLike | null | undefined,
  selector: string,
  maxDepth: number = 25,
  maxNodes: number = 50_000,
): DeepDomNodeLike[] {
  const results: DeepDomNodeLike[] = []
  const nodeLimit = normalizeMaxNodes(maxNodes)

  walkDeepDomRoots<Set<DeepDomNodeLike> | null>(root, maxDepth, {
    stopCheck: () => results.length >= nodeLimit,
    // :scope 必须相对查询根求值，不能用 node.matches 改成相对候选节点。
    prepareRoot: (currentRoot) =>
      selector.includes(':scope') ? new Set(toArray(currentRoot.querySelectorAll(selector))) : null,
    visitNode: (node, _depth, scoped) => {
      if (
        scoped ? scoped.has(node) : typeof node.matches === 'function' && node.matches(selector)
      ) {
        results.push(node)
        if (results.length >= nodeLimit) return 'stop-root'
      }
      return undefined
    },
  })
  return results
}

/**
 * 在 DOM 与各层 shadow root 中做深度查询，返回第一个命中元素。
 */
export function deepQuerySelector(
  root: DeepDomRootLike | null | undefined,
  selector: string,
  maxDepth: number = 25,
): DeepDomNodeLike | null {
  return deepQuerySelectorAll(root, selector, maxDepth, 1)[0] || null
}

/** 节点是否可见：跳过隐藏属性/样式，有渲染盒时排除 0x0 的隐藏副本。 */
function isDeepDomNodeVisible(node: DeepDomNodeLike): boolean {
  if (node.hidden === true) return false
  if (typeof node.getAttribute === 'function') {
    const hiddenAttribute = node.getAttribute('hidden')
    if (hiddenAttribute !== null && hiddenAttribute !== undefined) return false
  }
  if (node.style && (node.style.display === 'none' || node.style.visibility === 'hidden')) {
    return false
  }
  if (typeof node.checkVisibility === 'function') {
    try {
      if (!node.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return false
    } catch {
      // 非标准/残缺 mock：回落到样式与几何判断。
    }
  }
  const view = node.ownerDocument?.defaultView
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const style = view.getComputedStyle(node)
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
    } catch {
      // mock 的 getComputedStyle 可能不完整，保持可见。
    }
  }
  if (typeof node.getBoundingClientRect === 'function') {
    try {
      const rect = node.getBoundingClientRect()
      if (rect && ((rect.width ?? 0) <= 0 || (rect.height ?? 0) <= 0)) return false
    } catch {
      // 几何读取异常时按样式判断结果为准。
    }
  }
  return true
}

/**
 * 与 deepQuerySelector 相同的深度查询，但多命中时优先返回第一个可见候选。
 *
 * 同一选择器常同时命中隐藏副本与真实可见元素（例如组件库为样式/测量保留的 0x0 input），
 * 单取第一个会落到隐藏副本上，导致 fill/read-back 与 type/focus 操作不同节点。
 * 惰性遍历：匹配到第一个可见节点立刻停止；全部候选都不可见时回退第一个候选，
 * 保持隐藏 input 等既有场景可用。maxMatches 只限制参与判断的匹配节点数。
 */
export function deepQuerySelectorPreferVisible(
  root: DeepDomRootLike | null | undefined,
  selector: string,
  maxDepth: number = 25,
  maxMatches: number = 50_000,
): DeepDomNodeLike | null {
  const depthLimit = normalizeMaxDepth(maxDepth)
  const matchLimit = normalizeMaxNodes(maxMatches)
  let first: DeepDomNodeLike | null = null
  let found: DeepDomNodeLike | null = null
  let matched = 0

  walkDeepDomRoots<Set<DeepDomNodeLike> | null>(root, depthLimit, {
    stopCheck: () => found !== null || matched >= matchLimit,
    // :scope 必须相对查询根求值，不能用 node.matches 改成相对候选节点。
    prepareRoot: (currentRoot) =>
      selector.includes(':scope') ? new Set(toArray(currentRoot.querySelectorAll(selector))) : null,
    visitNode: (node, _depth, scoped) => {
      if (found !== null) return 'stop-all'
      if (matched >= matchLimit) return 'stop-all'
      const isMatch = scoped
        ? scoped.has(node)
        : typeof node.matches === 'function' && node.matches(selector)
      if (!isMatch) return undefined
      matched += 1
      if (first === null) first = node
      if (isDeepDomNodeVisible(node)) {
        found = node
        return 'stop-all'
      }
      return matched >= matchLimit ? 'stop-all' : undefined
    },
  })
  return found ?? first
}

/**
 * 深度查找指定 id 的元素：原生 getElementById 穿不透 shadow DOM，这里逐层递归。
 */
export function deepGetElementById(
  root: DeepDomRootLike | null | undefined,
  id: string | null | undefined,
  maxDepth: number = 25,
): DeepDomNodeLike | null {
  const normalizedId = String(id || '').trim()
  if (!normalizedId) {
    return null
  }

  let found: DeepDomNodeLike | null = null
  walkDeepDomRoots(root, maxDepth, {
    visitNode: (node) => {
      if (String(node.id || '') === normalizedId) {
        found = node
        return 'stop-all'
      }
      return undefined
    },
  })
  return found
}

/**
 * 判断节点是否是当前焦点元素，包括包裹在 shadow DOM 里的输入框。
 */
export function isDeepActiveElement(
  root: DeepDomRootLike | null | undefined,
  node: DeepDomNodeLike | null | undefined,
  maxDepth: number = 25,
): boolean {
  if (!root || !node) {
    return false
  }

  const depthLimit = normalizeMaxDepth(maxDepth)
  let currentRoot: DeepDomRootLike | null | undefined = root

  for (let depth = 0; currentRoot && depth <= depthLimit; depth += 1) {
    const activeElement: DeepDomNodeLike | null = currentRoot.activeElement || null
    if (!activeElement) {
      return false
    }

    if (activeElement === node) {
      return true
    }

    currentRoot = activeElement.shadowRoot || null
  }

  return false
}
