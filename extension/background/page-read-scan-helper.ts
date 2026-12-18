import type { ReadPageStopReason } from '../../src/core/read-page.js'

/** 页内扫描读取的样式属性；只在编译期使用，不参与序列化。 */
interface ReadPageScanStyle {
  overflowY?: string
  overflow?: string
  display?: string
  visibility?: string
  opacity?: string
}

/** 页内扫描读取的元素属性；只在编译期使用，不参与序列化。 */
interface ReadPageScanElement {
  innerText?: string
  scrollHeight?: number
  clientHeight?: number
  scrollTop?: number
  getBoundingClientRect?: () => { width: number; height: number } | null
}

/** 页内扫描读取的文档属性；只在编译期使用，不参与序列化。 */
interface ReadPageScanDocument {
  hidden?: boolean
  visibilityState?: string
  contentType?: string
  body?: ReadPageScanElement | null
  documentElement?: ReadPageScanElement | null
  scrollingElement?: ReadPageScanElement | null
  querySelectorAll?: (selector: string) => ArrayLike<ReadPageScanElement> | null
  querySelector?: (selector: string) => ReadPageScanElement | null
}

/** 页内扫描读取的窗口属性；只在编译期使用，不参与序列化。 */
interface ReadPageScanWindow {
  scrollY?: number
  pageYOffset?: number
  innerHeight?: number
  scrollTo?: (x: number, y: number) => void
  getComputedStyle?: (element: ReadPageScanElement) => ReadPageScanStyle
}

/** 页内扫描脚本的运行环境；测试可以注入轻量假 DOM。 */
export interface ReadPageScanEnvironment {
  document: ReadPageScanDocument
  window: ReadPageScanWindow
  location: { href: string }
  now: () => number
  sleep: (ms: number) => Promise<void>
}

export interface ReadPageScanOptions {
  maxScreens: number
  timeoutMs: number
  captureLimit: number
  /** 每屏推进的视口比例。 */
  stepRatio: number
  /** 每次滚动后等待渲染的毫秒数。 */
  settleMs?: number
}

export interface ReadPageScanResult {
  text: string
  screens: number
  scrollHeight: number
  complete: boolean
  stopReason: ReadPageStopReason
  backgroundTab: boolean
  documentStatus: string
  url: string
}

/**
 * 页内滚动扫描：逐屏读取可见文本并累积，结束后恢复原滚动位置。
 *
 * 必须自包含：函数会在构建期编译并注入页面执行，不能引用模块作用域状态。
 * 文本累积采用「滚动重叠区」去重：只去掉相邻两屏因滚动而重复的片段，
 * 因此正文中合法重复的行不会被误删（不做全局按行去重）。
 */
export async function scanPageText(
  env: ReadPageScanEnvironment,
  options: ReadPageScanOptions,
): Promise<ReadPageScanResult> {
  const doc = env.document
  const win = env.window
  const settleMs = typeof options.settleMs === 'number' ? options.settleMs : 120
  const captureLimit = options.captureLimit
  const maxScreens = Math.max(1, Math.floor(options.maxScreens))
  const stepRatio =
    typeof options.stepRatio === 'number' && options.stepRatio > 0 ? options.stepRatio : 0.85
  const deadlineAt = env.now() + options.timeoutMs
  const initialUrl = String(env.location?.href || '')
  const backgroundTab = doc?.hidden === true || doc?.visibilityState === 'hidden'

  const readStyle = (element: ReadPageScanElement): ReadPageScanStyle | null => {
    try {
      if (win && typeof win.getComputedStyle === 'function') return win.getComputedStyle(element)
    } catch {
      return null
    }
    return null
  }

  // 真正的滚动容器：文档本身可滚时用文档，否则取面积最大的可见可滚动容器。
  const rootScroller = doc?.scrollingElement || doc?.documentElement || null
  const rootScrollable =
    !!rootScroller && (rootScroller.scrollHeight || 0) > (rootScroller.clientHeight || 0) + 4
  let container: ReadPageScanElement | null = null
  if (!rootScrollable) {
    let bestScore = 0
    const candidates = doc?.querySelectorAll ? Array.from(doc.querySelectorAll('*')!) : []
    for (const element of candidates) {
      const style = readStyle(element)
      if (!style) continue
      const overflow = String(style.overflowY || style.overflow || '')
      if (!/auto|scroll|overlay/.test(overflow)) continue
      const clientHeight = element.clientHeight || 0
      const scrollHeight = element.scrollHeight || 0
      if (scrollHeight <= clientHeight + 4) continue
      const rect = element.getBoundingClientRect ? element.getBoundingClientRect() : null
      if (!rect || rect.width <= 0 || rect.height <= 0) continue
      const score = scrollHeight * Math.min(rect.width, rect.height)
      if (score > bestScore) {
        bestScore = score
        container = element
      }
    }
  }

  const useWindow = container === null
  const getScrollTop = (): number =>
    useWindow ? Number(win?.scrollY ?? win?.pageYOffset ?? 0) : Number(container?.scrollTop || 0)
  const setScrollTop = (value: number): void => {
    if (useWindow) {
      if (typeof win?.scrollTo === 'function') win.scrollTo(0, value)
    } else if (container) {
      container.scrollTop = value
    }
  }
  const getClientHeight = (): number =>
    useWindow ? Number(win?.innerHeight || 0) : Number(container?.clientHeight || 0)
  const getScrollHeight = (): number =>
    useWindow
      ? Number(rootScroller?.scrollHeight || doc?.documentElement?.scrollHeight || 0)
      : Number(container?.scrollHeight || 0)

  const readScreenText = (): string => {
    if (doc?.body && typeof doc.body.innerText === 'string') return doc.body.innerText
    if (doc?.documentElement && typeof doc.documentElement.innerText === 'string') {
      return doc.documentElement.innerText
    }
    return ''
  }

  const capturedLines: string[] = []
  const capturedTrimmed: string[] = []
  let capturedChars = 0

  /**
   * 求 text 结尾与 pattern 开头相同的最大长度。
   *
   * 只按行首尾空白忽略差异；不做全局按行去重，正文里合法重复的行因此得以保留。
   */
  const findOverlap = (
    textTrimmed: string[],
    textLength: number,
    patternTrimmed: string[],
  ): number => {
    if (textLength === 0 || patternTrimmed.length === 0) return 0
    const first = patternTrimmed[0]
    const candidates: number[] = []
    // 从小到大收集起点：起点越小重叠越长，先命中就是最长重叠。
    for (let index = 0; index < textLength && candidates.length < 64; index += 1) {
      if (textTrimmed[index] === first) candidates.push(index)
    }
    for (const start of candidates) {
      const size = textLength - start
      if (size > patternTrimmed.length) continue
      let matched = true
      for (let offset = 0; offset < size; offset += 1) {
        if (textTrimmed[start + offset] !== patternTrimmed[offset]) {
          matched = false
          break
        }
      }
      if (matched) return size
    }
    return 0
  }

  const appendScreenText = (screenText: string): void => {
    if (!screenText) return
    const screenLines = screenText.split('\n')
    const screenTrimmed = screenLines.map((line) => line.trim())
    // 屏幕开头的空行与已捕获结尾的空行不参与重叠匹配，避免空行把重叠算偏。
    let lead = 0
    while (lead < screenLines.length && !screenTrimmed[lead]) lead += 1
    let tail = capturedTrimmed.length
    while (tail > 0 && !capturedTrimmed[tail - 1]) tail -= 1
    const pattern = screenTrimmed.slice(lead)
    const overlap = findOverlap(capturedTrimmed, tail, pattern)
    for (let index = overlap; index < pattern.length; index += 1) {
      const line = screenLines[lead + index]!
      capturedLines.push(line)
      capturedTrimmed.push(pattern[index]!)
      capturedChars += line.length + 1
    }
  }

  const originalScrollTop = getScrollTop()
  let screens = 0
  let stopReason: ReadPageStopReason = 'complete'
  let complete = false
  let documentChanged = false
  // 只统计“已经到达当前底部、等待之后页面还在长高”的次数：
  // 正常的懒加载长文也会长高，一两次不能当成无限流。
  let bottomGrowthStreak = 0

  const locationChanged = (): boolean => String(env.location?.href || '') !== initialUrl

  /**
   * 页面身份是否已经变了。
   *
   * 位置检查必须在采集之前、也必须在每次等待之后：
   * 睡眠期间发生导航时，新页面的正文会被混进旧页面的捕获结果。
   */
  const detectDocumentChange = (): boolean => {
    if (!locationChanged()) return false
    documentChanged = true
    stopReason = 'documentChanged'
    return true
  }

  try {
    // 从页首开始读：原位置在中部或底部时直接扫会漏掉前文，却宣称读完。
    // 先回到顶部并给顶部一次渲染机会，读完再恢复原位置。
    let aborted = false
    if (originalScrollTop > 0) {
      setScrollTop(0)
      await env.sleep(settleMs)
      aborted = detectDocumentChange()
    }

    while (!aborted) {
      if (env.now() >= deadlineAt) {
        stopReason = 'budgetExhausted'
        break
      }

      if (detectDocumentChange()) break

      appendScreenText(readScreenText())
      screens += 1

      if (capturedChars >= captureLimit) {
        stopReason = 'captureLimit'
        break
      }

      const position = getScrollTop()
      const height = getScrollHeight()
      const client = getClientHeight()
      const atBottom = client <= 0 ? true : position + client >= height - 2
      const step = Math.max(1, Math.floor(client * stepRatio))

      if (atBottom) {
        // 到底后再等一下：懒加载与无限流都会在这段间隙里继续长高。
        await env.sleep(Math.max(settleMs, 200))
        if (detectDocumentChange()) break
        if (getScrollHeight() > height + 1) {
          bottomGrowthStreak += 1
          if (bottomGrowthStreak >= 3) {
            stopReason = 'endlessFeed'
            break
          }
          // 还有新内容：先把它读掉，再看是不是无限流。
          setScrollTop(position + step)
          await env.sleep(settleMs)
          if (detectDocumentChange()) break
          continue
        }
        stopReason = 'complete'
        complete = true
        break
      }

      if (screens >= maxScreens) {
        stopReason = 'maxScreens'
        break
      }

      setScrollTop(position + step)
      await env.sleep(settleMs)
      if (detectDocumentChange()) break

      const nextPosition = getScrollTop()
      if (Math.abs(nextPosition - position) < 1) {
        // 滚不动：后台标签页通常是被渲染节流（renderFrozen），否则视为卡住。
        stopReason = backgroundTab ? 'renderFrozen' : 'stalled'
        break
      }
    }
  } finally {
    // 页面已经换掉时不要去滚动新页面：只恢复原文档的滚动位置。
    if (!locationChanged()) {
      setScrollTop(originalScrollTop)
    }
  }

  let text = capturedLines.join('\n')
  if (text.length > captureLimit) {
    text = text.slice(0, captureLimit)
    const last = text.charCodeAt(text.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, text.length - 1)
    stopReason = 'captureLimit'
    complete = false
  }
  if (!text.trim()) {
    // 空文本不能证明「已读完」：没有文本就明确说明没有读到内容。
    stopReason = 'noText'
    complete = false
  }

  return {
    text,
    screens,
    scrollHeight: getScrollHeight(),
    complete,
    stopReason,
    backgroundTab,
    documentStatus: documentChanged ? 'changed' : 'stable',
    url: String(env.location?.href || ''),
  }
}
