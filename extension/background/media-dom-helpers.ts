/**
 * 媒体发现的页面内 DOM 逻辑。
 *
 * 这些函数既会在构建期编译进页面脚本，也会被单元测试直接调用，因此必须自包含：
 * 只依赖入参和页面内建对象（document / window / URL），不引用扩展运行时状态。
 */

/** 采集作用域的描述：既能表达用户限定的容器，也能如实表达默认作用域 */
export interface MediaScope {
  /** 用户指定的 CSS 选择器；未指定时为 null */
  selector: string | null
  /** 作用域来源：selector=用户限定的容器，default=内置默认作用域 */
  mode: 'selector' | 'default'
  /** 命中的作用域容器数量；默认作用域下为页面内 article 数量（0 表示回退整页） */
  matchedCount: number
}

export interface MediaScopeRoot {
  /** 在当前 scope.roots 中的位置，从 0 开始 */
  index: number
  tagName: string
  id: string | null
  dataTestId: string | null
  permalink: string | null
}

export function mediaToAbsolute(value: unknown, baseURI: string): string {
  if (!value) return ''
  // 本函数源码会被注入页面执行，必须自包含：对象类取值没有 URL 语义，直接按空值处理，
  // 避免 new URL('[object Object]') 抛错后丢掉原始 URL
  const raw =
    typeof value === 'string'
      ? value
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : ''
  if (!raw) return ''
  try {
    return new URL(raw, baseURI).href
  } catch {
    return ''
  }
}

export function mediaIsVisible(node: Element, view: Window): boolean {
  try {
    const rect = node.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return false
    const style = view.getComputedStyle(node)
    if (style) {
      if (style.display === 'none') return false
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false
      if (Number(style.opacity) === 0) return false
    }
    return true
  } catch {
    return false
  }
}

export function mediaParseSrcset(value: string | null): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0])
    .filter((part): part is string => Boolean(part))
}

/**
 * 解析采集作用域。
 * 指定选择器时只保留匹配到的容器；未指定时沿用默认作用域（页面内的 article 容器）。
 */
export function mediaResolveScope(doc: Document, selector: string | null) {
  const trimmed = typeof selector === 'string' ? selector.trim() : ''
  if (trimmed) {
    const roots = Array.from(doc.querySelectorAll(trimmed))
    return {
      scope: { selector: trimmed, mode: 'selector', matchedCount: roots.length } as MediaScope,
      roots,
    }
  }
  const articles = Array.from(doc.querySelectorAll('article'))
  return {
    scope: { selector: null, mode: 'default', matchedCount: articles.length } as MediaScope,
    roots: articles,
  }
}

/**
 * 收集作用域内的媒体元素。
 * 选择器模式只保留容器内的媒体（容器自身是 img/video 时也包含），并优先可见元素；
 * 默认模式保留原有行为：优先 article 内的可见媒体，退回 article 内媒体，再退回整页可见媒体。
 */
export function mediaCollectMediaElements(
  doc: Document,
  view: Window,
  roots: Element[],
  mode: 'selector' | 'default',
): Element[] {
  const all = Array.from(doc.querySelectorAll('img, video'))
  if (mode === 'selector') {
    const scoped: Element[] = []
    const seen = new Set<Element>()
    for (const root of roots) {
      const candidates: Element[] = []
      if (root.tagName === 'IMG' || root.tagName === 'VIDEO') candidates.push(root)
      for (const node of Array.from(root.querySelectorAll('img, video'))) candidates.push(node)
      for (const node of candidates) {
        if (seen.has(node)) continue
        seen.add(node)
        scoped.push(node)
      }
    }
    const visible = scoped.filter((node) => mediaIsVisible(node, view))
    return visible.length > 0 ? visible : scoped
  }

  const scoped = all.filter((node) => roots.some((root) => root.contains(node)))
  if (roots.length > 0) {
    const visibleScoped = scoped.filter((node) => mediaIsVisible(node, view))
    if (visibleScoped.length > 0) return visibleScoped
    if (scoped.length > 0) return scoped
    return all.filter((node) => mediaIsVisible(node, view))
  }
  const visible = all.filter((node) => mediaIsVisible(node, view))
  return visible.length > 0 ? visible : all
}

/** 作用域内的视频元素，顺序与采集到的媒体顺序一致 */
export function mediaScopedVideos(
  doc: Document,
  view: Window,
  roots: Element[],
  mode: 'selector' | 'default',
): HTMLVideoElement[] {
  return mediaCollectMediaElements(doc, view, roots, mode).filter(
    (node): node is HTMLVideoElement => node.tagName === 'VIDEO',
  )
}

/**
 * 视频是否已经能从 DOM 直接拿到可下载的源。
 * 相对地址先按 baseURI 解析再判断，保证与采集脚本里的判定口径一致。
 */
export function mediaHasFetchableSource(video: Element, baseURI: string): boolean {
  const currentSrc = (video as HTMLVideoElement).currentSrc || ''
  if (/^https?:/i.test(mediaToAbsolute(currentSrc, baseURI))) return true
  for (const source of Array.from(video.querySelectorAll('source'))) {
    const src = mediaToAbsolute(source.getAttribute('src'), baseURI)
    if (/^https?:/i.test(src)) return true
  }
  return false
}

/**
 * 作用域内没有直接 DOM 源的视频（blob: 或无 src）。
 * 探测只对这个集合验证成员资格；元素定位使用稳定 token，不使用下标。
 */
export function mediaProbeTargets(
  doc: Document,
  view: Window,
  roots: Element[],
  mode: 'selector' | 'default',
): HTMLVideoElement[] {
  const baseURI = doc.baseURI
  return mediaScopedVideos(doc, view, roots, mode).filter(
    (video) => !mediaHasFetchableSource(video, baseURI),
  )
}

/** 收集作用域内的全部元素，用于读取 CSS background-image */
export function mediaCollectBackgroundElements(
  doc: Document,
  roots: Element[],
  mode: 'selector' | 'default',
): Element[] {
  const scopeRoots =
    roots.length > 0 || mode === 'selector'
      ? roots
      : doc.documentElement
        ? [doc.documentElement]
        : []
  const result: Element[] = []
  const visit = (node: Element) => {
    result.push(node)
    for (const child of Array.from(node.children)) visit(child)
  }
  for (const root of scopeRoots) visit(root)
  return result
}

/**
 * 读取元素的 CSS background-image。
 * 优先 computed style，其次内联 style；多背景只取第一层，避免把装饰层当成内容图。
 */
export function mediaReadBackgroundUrl(
  element: Element,
  view: Window,
  baseURI: string,
): string | null {
  let value = ''
  try {
    const style = view.getComputedStyle(element)
    if (style) value = style.backgroundImage || ''
  } catch {
    value = ''
  }
  if (!value || value === 'none') {
    const inline = element.getAttribute('style') || ''
    const match = inline.match(/background(?:-image)?\s*:\s*([^;]+)/i)
    value = match?.[1] ?? ''
  }
  if (!value || value === 'none') return null
  const match = value.match(/url\(\s*(['"]?)([^'")]+)\1\s*\)/)
  if (!match) return null
  return mediaToAbsolute(match[2], baseURI) || null
}

/** 最近的祖先 article 容器 */
export function mediaNearestArticle(node: Element): Element | null {
  let current: Element | null = node
  while (current) {
    if (current.tagName === 'ARTICLE') return current
    current = current.parentElement
  }
  return null
}

/** 容器内首个指向 /status/ 的绝对链接，用于识别社交媒体条目。 */
export function mediaReadContainerPermalink(container: Element, baseURI: string): string | null {
  for (const link of Array.from(container.querySelectorAll('a[href]'))) {
    const absolute = mediaToAbsolute(link.getAttribute('href'), baseURI)
    if (absolute && absolute.includes('/status/')) return absolute
  }
  return null
}

/** 条目的来源链接：最近 article 内首个指向 /status/ 的绝对链接。 */
export function mediaReadPermalink(node: Element, baseURI: string): string | null {
  const article = mediaNearestArticle(node)
  return article ? mediaReadContainerPermalink(article, baseURI) : null
}

/** 记录媒体实际所属的作用域容器；整页回退采集没有可对应的容器。 */
export function mediaReadScopeRoot(
  node: Element,
  roots: Element[],
  baseURI: string,
): MediaScopeRoot | null {
  const index = roots.findIndex((root) => root === node || root.contains(node))
  if (index < 0) return null
  const root = roots[index]!
  return {
    index,
    tagName: root.tagName.toLowerCase(),
    id: root.getAttribute('id'),
    dataTestId: root.getAttribute('data-testid'),
    permalink: mediaReadContainerPermalink(root, baseURI),
  }
}

/** X 的 currentSrc 常是缩略图；仅从已知 URL 模式派生 large 候选，不猜测其他站点参数。 */
export function mediaHighResolutionCandidate(value: string, baseURI: string): string | null {
  const absolute = mediaToAbsolute(value, baseURI)
  if (!absolute) return null
  try {
    const url = new URL(absolute)
    if (url.hostname !== 'pbs.twimg.com' || !url.pathname.startsWith('/media/')) return null
    const name = url.searchParams.get('name')
    if (!name || /^(large|orig)$/i.test(name)) return null
    url.searchParams.set('name', 'large')
    return url.href
  } catch {
    return null
  }
}

/**
 * 视频的身份标识：用来确认探测时定位到的仍是采集时那一个视频。
 * 采集与探测是两次页面求值，中间 DOM 可能变化（下标会漂移），
 * 靠身份标识比对可以避免把请求算到别的视频头上。
 */
export function mediaVideoIdentity(video: Element): string {
  const registry = mediaElementRegistry(video.ownerDocument)
  let token = registry.tokens.get(video)
  if (!token) {
    token = registry.prefix + ':' + String(++registry.next)
    registry.tokens.set(video, token)
    registry.elements.set(token, video)
  }
  return token
}

/** 保存在同一 document 的 isolated world 中，不依赖 DOM 顺序或 URL。 */
export function mediaElementRegistry(doc: Document) {
  const target = doc as Document & {
    __autobrowserMediaRegistry?: {
      next: number
      prefix: string
      tokens: WeakMap<Element, string>
      elements: Map<string, Element>
    }
  }
  return (target.__autobrowserMediaRegistry ??= {
    next: 0,
    prefix: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
    tokens: new WeakMap<Element, string>(),
    elements: new Map<string, Element>(),
  })
}
