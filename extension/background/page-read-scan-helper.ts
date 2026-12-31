import type { ReadPageStopReason } from '../../src/core/read-page.js'
import { collectOpenShadowText } from './shadow-text.js'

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
  /** 长扫描路径注入的 operationId 协作检查；独立算法测试可不提供。 */
  throwIfCancelled?: () => void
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

/** 逐屏文本捕获器的只读视图与追加入口。 */
export interface ReadPageTextCapture {
  /**
   * 追加一屏原始文本，返回本轮是否实际重新 split/trim 解析了原始文本。
   * 原始文本与上一屏严格相等时复用上次解析结果并返回 false，但仍按当前捕获状态补算重叠；
   * 空文本不解析。
   */
  append: (screenText: string) => boolean
  readonly lines: readonly string[]
  readonly chars: number
}

/**
 * 创建逐屏文本捕获器。
 *
 * 所有状态都在本次调用的局部闭包内，页面注入构建后仍然自包含。
 * 静止页面或长页面每屏读到的 innerText 可能完全相同：严格比较原始字符串相等后
 * 复用上次 split/trim/slice 得到的 screenLines、lead、pattern，避免重复分配整页行数组；
 * 每次仍按当前 capturedTrimmed 重新计算 tail 与 overlap 并追加旧算法要求的行，
 * 保证尾空行等非幂等边界与旧算法逐字一致。只认完整文本严格相等，不用长度或哈希猜测。
 */
export function createReadPageTextCapture(): ReadPageTextCapture {
  const capturedLines: string[] = []
  const capturedTrimmed: string[] = []
  let capturedChars = 0
  let previousScreenText: string | null = null
  let previousScreenLines: string[] = []
  let previousScreenLead = 0
  let previousScreenPattern: string[] = []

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

  // 同文复用只跳过原始文本的 split/trim/slice；tail 与 overlap 依赖当前捕获状态，
  // 每次仍要基于最新 capturedTrimmed 重新计算，尾空行等非幂等边界才与旧算法一致。
  const appendParsed = (screenLines: string[], lead: number, pattern: string[]): void => {
    let tail = capturedTrimmed.length
    while (tail > 0 && !capturedTrimmed[tail - 1]) tail -= 1
    const overlap = findOverlap(capturedTrimmed, tail, pattern)
    for (let index = overlap; index < pattern.length; index += 1) {
      const line = screenLines[lead + index]!
      capturedLines.push(line)
      capturedTrimmed.push(pattern[index]!)
      capturedChars += line.length + 1
    }
  }

  const append = (screenText: string): boolean => {
    // 空文本不解析，但仍更新上一屏基准：A→空→A 属于文本变化，需要重新走原算法。
    if (!screenText) {
      previousScreenText = screenText
      previousScreenLines = []
      previousScreenLead = 0
      previousScreenPattern = []
      return false
    }

    let screenLines: string[]
    let lead: number
    let pattern: string[]
    let parsed: boolean
    const previousText = previousScreenText
    const suffix =
      previousText && screenText.length > previousText.length && screenText.startsWith(previousText)
        ? screenText.slice(previousText.length)
        : null
    if (screenText === previousText) {
      // 原始文本严格相同：复用上次 split/trim/slice 的结果，但仍按当前捕获状态补算 overlap。
      screenLines = previousScreenLines
      lead = previousScreenLead
      pattern = previousScreenPattern
      parsed = false
    } else if (
      previousText &&
      suffix !== null &&
      (previousText.endsWith('\n') || suffix.startsWith('\n'))
    ) {
      // 只有明确的行边界才能增量：上一屏完整行保持不变，suffix 的第一行是否表示
      // 新行由上一屏是否已以换行结尾决定。缓存与 captured* 始终是不同数组。
      const suffixLines = suffix.split('\n')
      const suffixTrimmed = suffixLines.map((line) => line.trim())
      const previousEndsWithNewline = previousText.endsWith('\n')
      lead = previousScreenLead
      if (previousEndsWithNewline) {
        // split 在末尾换行后留下的空字符串，与 suffix 的第一个片段是同一行。
        const lastLineIndex = previousScreenLines.length - 1
        previousScreenLines[lastLineIndex] = suffixLines[0]!
        if (previousScreenPattern.length > 0) {
          previousScreenPattern[previousScreenPattern.length - 1] = suffixTrimmed[0]!
        } else if (suffixTrimmed[0]) {
          // 上一屏全空时，被替换的尾行可能成为新的首个非空行。
          lead = lastLineIndex
          previousScreenPattern.push(suffixTrimmed[0])
        }
      }
      if (previousScreenPattern.length === 0) {
        // 上一屏全是空行时，首个非空行可能落在 suffix 的后续空行之后。
        for (let index = 1; index < suffixTrimmed.length; index += 1) {
          if (suffixTrimmed[index]) break
          lead += 1
        }
      }
      for (let index = 1; index < suffixLines.length; index += 1) {
        const absoluteLineIndex = previousScreenLines.length
        previousScreenLines.push(suffixLines[index]!)
        if (absoluteLineIndex >= lead) previousScreenPattern.push(suffixTrimmed[index]!)
      }
      previousScreenText = screenText
      previousScreenLead = lead
      screenLines = previousScreenLines
      pattern = previousScreenPattern
      parsed = true
    } else {
      screenLines = screenText.split('\n')
      const screenTrimmed = screenLines.map((line) => line.trim())
      // 屏幕开头的空行与已捕获结尾的空行不参与重叠匹配，避免空行把重叠算偏。
      lead = 0
      while (lead < screenLines.length && !screenTrimmed[lead]) lead += 1
      pattern = screenTrimmed.slice(lead)
      previousScreenText = screenText
      previousScreenLines = screenLines
      previousScreenLead = lead
      previousScreenPattern = pattern
      parsed = true
    }
    appendParsed(screenLines, lead, pattern)
    return parsed
  }

  return {
    append,
    get lines(): readonly string[] {
      return capturedLines
    },
    get chars(): number {
      return capturedChars
    },
  }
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
  env.throwIfCancelled?.()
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
  const sleep = async (ms: number): Promise<void> => {
    env.throwIfCancelled?.()
    await env.sleep(ms)
    env.throwIfCancelled?.()
  }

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
      env.throwIfCancelled?.()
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

  const capture = createReadPageTextCapture()
  // shadow 文本用独立捕获流做跨屏重叠去重：拼进 light 每屏文本会破坏 light 的重叠去重，
  // 而只在结束时取一次又会漏掉滚动虚拟化/懒加载后变化的 shadow 内容。
  const shadowCapture = createReadPageTextCapture()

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
      await sleep(settleMs)
      aborted = detectDocumentChange()
    }

    while (!aborted) {
      env.throwIfCancelled?.()
      if (env.now() >= deadlineAt) {
        stopReason = 'budgetExhausted'
        break
      }

      if (detectDocumentChange()) break

      capture.append(readScreenText())
      shadowCapture.append(collectOpenShadowText(doc))
      screens += 1

      if (capture.chars >= captureLimit) {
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
        await sleep(Math.max(settleMs, 200))
        if (detectDocumentChange()) break
        if (getScrollHeight() > height + 1) {
          bottomGrowthStreak += 1
          if (bottomGrowthStreak >= 3) {
            stopReason = 'endlessFeed'
            break
          }
          // 还有新内容：先把它读掉，再看是不是无限流。
          setScrollTop(position + step)
          await sleep(settleMs)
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
      await sleep(settleMs)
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

  const truncateText = (value: string, limit: number): { text: string; truncated: boolean } => {
    if (value.length <= limit) return { text: value, truncated: false }
    let cut = value.slice(0, Math.max(0, limit))
    const last = cut.charCodeAt(cut.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, cut.length - 1)
    return { text: cut, truncated: true }
  }

  let text = capture.lines.join('\n')
  if (text.length > captureLimit) {
    text = truncateText(text, captureLimit).text
    stopReason = 'captureLimit'
    complete = false
  }
  // shadow 文本只在扫描结束后追加一次：若拼进每屏文本，light DOM 跨屏增长时
  // 相邻屏的前缀/后缀重叠去重会失效，导致正文与 shadow 块在多屏间反复重复。
  // 页面在扫描期间已经导航时丢弃全部 shadow 捕获，避免把新页面 shadow 混进旧页面结果。
  const shadowText = !documentChanged && !locationChanged() ? shadowCapture.lines.join('\n') : ''
  if (shadowText) {
    if (!text) {
      const truncatedShadow = truncateText(shadowText, captureLimit)
      text = truncatedShadow.text
      if (truncatedShadow.truncated) {
        stopReason = 'captureLimit'
        complete = false
      }
    } else {
      const available = captureLimit - text.length
      // 至少给分隔换行和 shadow 文本各留 1 个字符，否则视为预算耗尽。
      if (available > 1) {
        const truncatedShadow = truncateText(shadowText, available - 1)
        if (truncatedShadow.text) text = `${text}\n${truncatedShadow.text}`
        if (truncatedShadow.truncated) {
          stopReason = 'captureLimit'
          complete = false
        }
      } else {
        stopReason = 'captureLimit'
        complete = false
      }
    }
  }
  if (!text.trim()) {
    // 空文本不能证明「已读完」：没有文本就明确说明没有读到内容。
    // captureLimit 截断到空（如只剩半个代理对）时保留预算耗尽原因，不误报 noText。
    if (stopReason !== 'captureLimit') stopReason = 'noText'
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
