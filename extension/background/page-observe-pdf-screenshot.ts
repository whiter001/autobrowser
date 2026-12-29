import {
  PDFJS_LIB_FILENAME,
  PDFJS_VENDOR_DIR,
  PDFJS_WORKER_FILENAME,
  READ_PAGE_PDF_MAX_BYTES,
} from '../../src/core/pdfjs-assets.js'
import { READ_PAGE_PROBE_TIMEOUT_MS } from '../../src/core/read-page.js'
import { PDF_SCREENSHOT_RENDER_TIMEOUT_MS } from '../../src/core/timeouts.js'
import type { CommandExecutionContext } from './command-queue.js'
import {
  isPdfViewerFrame,
  resolvePdfSourceUrl,
  type PdfBrowserApi,
  type PdfFrameInfo,
  type PdfInjectionTarget,
} from './page-observe-pdf.js'
import { withFrameSelectorOptions } from './targeting.js'
import type { EvaluateInTabContext, ExtensionState, ResolveFrameTarget } from './types.js'

/**
 * PDF 渲染截图的预算与尺寸约束。
 *
 * 单次 PDF 渲染（下载 + 解析 + 绘制）必须远短于 screenshot 命令预算：
 * 失败时回退普通截图，不能因为渲染 PDF 把整个命令拖到无回执。
 * 默认超时常量 PDF_SCREENSHOT_RENDER_TIMEOUT_MS 集中在 src/core/timeouts.ts。
 */
/** 直接渲染 PDF 页时的 CSS 宽度上限，避免超宽页面生成超大 canvas。 */
const PDF_SCREENSHOT_MAX_CSS_WIDTH = 1200
/** 视口 PDF iframe 最多合成前 2 个，避免多 iframe 页面把截图拖超时。 */
const PDF_SCREENSHOT_MAX_OVERLAY_IFRAMES = 2
const PDF_SCREENSHOT_MAX_DPR = 3
/** overlay 只用于合成，jpeg 0.85 足够清晰且显著减少内存与 executeScript 传输体积。 */
const PDF_SCREENSHOT_OVERLAY_JPEG_QUALITY = 0.85

export interface PdfRenderFunctionOptions {
  url: string
  workerUrl: string
  pageNumber: number
  maxBytes: number
  timeoutMs: number
  outputMimeType: 'image/png' | 'image/jpeg'
  outputQuality?: number
  targetWidthPx: number
}

export interface PdfRenderFunctionResult {
  status: 'ok' | 'unavailable'
  reason?: string
  timedOut?: boolean
  dataUrl?: string
  base64?: string
  mimeType?: string
  width?: number
  height?: number
  pages?: number
  page?: number
  requestedPage?: number
  pageClamped?: boolean
}

export interface PdfIframeSnapshot {
  src: string
  x: number
  y: number
  width: number
  height: number
  documentX: number
  documentY: number
}

export interface PdfFrameProbe {
  contentType: string
  hasPdfEmbed: boolean
  url: string
  viewportWidth: number
  viewportHeight: number
  devicePixelRatio: number
  iframes: PdfIframeSnapshot[]
}

export interface DirectPdfTarget {
  /** 原始 PDF 的 HTTP(S) 地址（已从 Chrome PDF 视图器的 file= 参数解出）。 */
  url: string
  /** 承载 PDF 的 frame URL（可能是视图器 URL，用于诊断与匹配）。 */
  frameUrl: string
  /** pdf.js 注入与字节下载的目标 frame。 */
  target: PdfInjectionTarget
  viewportWidth: number
  viewportHeight: number
  devicePixelRatio: number
}

export interface OverlayPdfIframe {
  url: string
  src: string
  rect: { x: number; y: number; width: number; height: number }
  target: PdfInjectionTarget
}

export interface OverlayPdfRender {
  url: string
  page: number
  requestedPage: number
  pageClamped: boolean
  pages: number
  mimeType: string
  base64: string
  dataUrl: string
  width: number
  height: number
  rect: { x: number; y: number; width: number; height: number }
}

export interface PdfScreenshotDependencies {
  browser: PdfBrowserApi
  state: ExtensionState
  evaluateInTabContext: EvaluateInTabContext
  resolveFrameTarget: ResolveFrameTarget
}

interface DirectPdfRequest {
  tabId: number
  tabUrl: string
  effectiveFrameSelector: string | null
  /** 已知 iframe 的绝对 src（来自 --element 指向 iframe）；提供后跳过当前 frame 的 PDF 探测。 */
  iframeSrc?: string | undefined
  /** 仅 iframe 场景允许用 getAllFrames 的 URL 匹配作为 PDF 确认依据。 */
  frameMatchConfirms?: boolean | undefined
  probe?: PdfFrameProbe | null | undefined
  context?: CommandExecutionContext | undefined
}

interface RenderPdfPageRequest {
  target: PdfInjectionTarget
  url: string
  pageNumber: number
  format: 'png' | 'jpeg'
  quality?: number | undefined
  targetWidthPx: number
  timeoutMs?: number | undefined
}

/**
 * 自包含的 MAIN world 函数：用注入的 pdf.js 渲染指定页到内存 canvas，返回图片。
 *
 * 必须自包含：chrome.scripting.executeScript 只注入函数本体，引用模块作用域会在
 * 页面里变成 undefined。所有参数通过 options 传入，不在函数体内引用任何模块常量。
 * 命名用 pdfDoc/loadingTask，避免覆盖全局 DOM document。
 */
export async function renderPdfPageToDataUrl(
  options: PdfRenderFunctionOptions,
): Promise<PdfRenderFunctionResult> {
  type PdfPageLike = {
    getViewport(params: { scale: number }): { width: number; height: number }
    render(params: Record<string, unknown>): { promise: Promise<void> }
    cleanup?: () => void
  }
  type PdfDocumentLike = {
    numPages: number
    getPage(pageNumber: number): Promise<PdfPageLike>
    destroy?: () => Promise<void>
  }
  type PdfLoadingTaskLike = {
    promise: Promise<PdfDocumentLike>
    destroy?: () => Promise<void>
  }
  type PdfLibraryLike = {
    GlobalWorkerOptions?: { workerSrc?: string }
    getDocument(params: Record<string, unknown>): PdfLoadingTaskLike
  }
  type PdfScope = typeof globalThis & { pdfjsLib?: PdfLibraryLike }

  const unavailable = (
    reason: string,
    extra: { timedOut?: boolean } = {},
  ): PdfRenderFunctionResult => ({
    status: 'unavailable',
    reason,
    ...(extra.timedOut ? { timedOut: true } : {}),
  })

  const url = typeof options?.url === 'string' ? options.url : ''
  if (!url) return unavailable('the PDF URL is unknown')
  const workerUrl = typeof options?.workerUrl === 'string' ? options.workerUrl : ''
  const pageNumber =
    typeof options?.pageNumber === 'number' &&
    Number.isFinite(options.pageNumber) &&
    options.pageNumber >= 1
      ? Math.floor(options.pageNumber)
      : 1
  const maxBytes =
    typeof options?.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : 20 * 1024 * 1024
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : PDF_SCREENSHOT_RENDER_TIMEOUT_MS
  const outputMimeType = options?.outputMimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
  const outputQuality =
    typeof options?.outputQuality === 'number' && Number.isFinite(options.outputQuality)
      ? Math.min(1, Math.max(0, options.outputQuality))
      : 0.92
  const targetWidthPx =
    typeof options?.targetWidthPx === 'number' &&
    Number.isFinite(options.targetWidthPx) &&
    options.targetWidthPx >= 1
      ? Math.round(options.targetWidthPx)
      : 1200

  const startedAt = Date.now()
  const deadlineAt = startedAt + timeoutMs
  const remainingMs = () => Math.max(0, deadlineAt - Date.now())
  const withDeadline = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    const remaining = remainingMs()
    if (remaining <= 0) {
      const error = new Error(`${label} did not finish before the deadline`)
      error.name = 'DeadlineError'
      throw error
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${label} did not finish before the deadline`)
        error.name = 'DeadlineError'
        reject(error)
      }, remaining)
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const scope = globalThis as PdfScope
  const library = scope.pdfjsLib
  if (!library || typeof library.getDocument !== 'function') {
    return unavailable('pdf.js was not injected into this frame')
  }
  if (library.GlobalWorkerOptions && workerUrl) {
    library.GlobalWorkerOptions.workerSrc = workerUrl
  }

  const controller = new AbortController()
  const fetchTimer = setTimeout(() => controller.abort(), Math.max(1, remainingMs()))
  let bytes: Uint8Array | null = null
  try {
    const response = await fetch(url, {
      credentials: 'include',
      signal: controller.signal,
      redirect: 'follow',
    })
    // 只接受完整的 200：206/重定向页都可能不是完整 PDF。
    if (response.status !== 200) {
      return unavailable(`the PDF download returned HTTP ${response.status}`)
    }
    const declaredLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return unavailable(`the PDF is larger than the ${maxBytes} byte download limit`)
    }
    if (!response.body) return unavailable('the PDF response has no body')
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      const chunk = next.value
      if (!chunk) continue
      total += chunk.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // 取消失败不改变超限结论。
        }
        return unavailable(`the PDF stream exceeded the ${maxBytes} byte download limit`)
      }
      chunks.push(chunk)
    }
    if (total === 0) return unavailable('the PDF response was empty')
    const buffer = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      buffer.set(chunk, offset)
      offset += chunk.byteLength
    }
    const probe = new TextDecoder('latin1').decode(
      buffer.subarray(0, Math.min(1024, buffer.length)),
    )
    if (!probe.includes('%PDF-')) {
      return unavailable('the response is not a PDF file (missing the %PDF- header)')
    }
    bytes = buffer
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return unavailable('the PDF download did not finish before the deadline', { timedOut: true })
    }
    return unavailable(`failed to download the PDF: ${message}`)
  } finally {
    clearTimeout(fetchTimer)
  }
  if (!bytes) return unavailable('the PDF response was empty')

  const isPasswordError = (error: unknown): boolean => {
    const name = error instanceof Error ? error.name : ''
    const message = error instanceof Error ? error.message : String(error)
    return /password/i.test(`${name} ${message}`)
  }

  let loadingTask: PdfLoadingTaskLike | undefined
  let pdfDoc: PdfDocumentLike | null = null
  let page: PdfPageLike | null = null

  // 后台标签 requestAnimationFrame 停摆会让 pdf.js 分块绘制永远停在起点；仅在页面不可见时
  // 用 MessageChannel 宏任务临时替代 rAF（不受后台定时器节流），渲染结束后立刻恢复原函数。
  const win = globalThis as unknown as {
    requestAnimationFrame?: (cb: (time: number) => void) => number
    cancelAnimationFrame?: (id: number) => void
  }
  let restoreRaf: (() => void) | null = null
  try {
    const docInfo = globalThis.document as
      | { hidden?: boolean; visibilityState?: string }
      | undefined
    const isHiddenPage = Boolean(
      docInfo &&
      (docInfo.hidden === true ||
        (typeof docInfo.visibilityState === 'string' && docInfo.visibilityState !== 'visible')),
    )
    if (
      isHiddenPage &&
      typeof win.requestAnimationFrame === 'function' &&
      typeof MessageChannel === 'function'
    ) {
      const originalRaf = win.requestAnimationFrame
      const originalCancelRaf = win.cancelAnimationFrame
      const pending = new Map<number, (time: number) => void>()
      let nextId = 1
      let scheduled = false
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        scheduled = false
        const batch = Array.from(pending.values())
        pending.clear()
        const now = Date.now()
        for (const cb of batch) {
          try {
            cb(now)
          } catch {
            // 单个回调异常不影响同批其余绘制回调。
          }
        }
      }
      channel.port1.start?.()
      const shimRaf = (cb: (time: number) => void): number => {
        const id = nextId++
        pending.set(id, cb)
        if (!scheduled) {
          scheduled = true
          channel.port2.postMessage(null)
        }
        return id
      }
      win.requestAnimationFrame = shimRaf
      win.cancelAnimationFrame = (id: number) => {
        pending.delete(id)
      }
      restoreRaf = () => {
        if (win.requestAnimationFrame === shimRaf) {
          win.requestAnimationFrame = originalRaf
          if (originalCancelRaf) win.cancelAnimationFrame = originalCancelRaf
        }
        pending.clear()
        try {
          channel.port1.close()
          channel.port2.close()
        } catch {
          // 端口已关闭不影响结果。
        }
      }
    }
  } catch {
    restoreRaf = null
  }

  try {
    try {
      loadingTask = library.getDocument({
        data: bytes,
        // 不执行 PDF 内嵌的 JavaScript/字体求值。
        isEvalSupported: false,
        // 截图需要真实字形渲染：disableFontFace:true 会把文字退化成替代绘制，影响可读性。
        disableFontFace: false,
        verbosity: 0,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return unavailable(`failed to open the PDF: ${message}`)
    }

    try {
      pdfDoc = await withDeadline(loadingTask.promise, 'the PDF parser')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isPasswordError(error)) return unavailable('the PDF is password protected')
      if (error instanceof Error && error.name === 'DeadlineError') {
        return unavailable(message, { timedOut: true })
      }
      return unavailable(`failed to parse the PDF: ${message}`)
    }
    const currentDoc = pdfDoc
    if (!currentDoc) return unavailable('the PDF document could not be loaded')

    const totalPages = Number(currentDoc.numPages) || 0
    if (totalPages < 1) return unavailable('the PDF has no pages')
    const renderedPage = Math.min(Math.max(1, pageNumber), totalPages)
    const pageClamped = renderedPage !== pageNumber

    try {
      page = await withDeadline(currentDoc.getPage(renderedPage), `reading page ${renderedPage}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (isPasswordError(error)) return unavailable('the PDF is password protected')
      if (error instanceof Error && error.name === 'DeadlineError') {
        return unavailable(message, { timedOut: true })
      }
      return unavailable(`failed to read page ${renderedPage}: ${message}`)
    }
    const currentPage = page
    if (!currentPage) return unavailable(`failed to read page ${renderedPage}`)

    const baseViewport = currentPage.getViewport({ scale: 1 })
    const baseWidth = Number(baseViewport.width) || 0
    if (baseWidth <= 0 || Number(baseViewport.height) <= 0) {
      return unavailable('the PDF page has an empty size')
    }
    const scale = Math.min(6, Math.max(0.05, targetWidthPx / baseWidth))
    const viewport = currentPage.getViewport({ scale })
    const canvasWidth = Math.max(1, Math.ceil(viewport.width))
    const canvasHeight = Math.max(1, Math.ceil(viewport.height))
    // canvas 只在内存里创建，绝不 append 到页面 DOM，避免污染页面布局。
    const canvas = document.createElement('canvas')
    canvas.width = canvasWidth
    canvas.height = canvasHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return unavailable('could not create a 2D canvas context')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvasWidth, canvasHeight)
    try {
      await withDeadline(
        currentPage.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise,
        `rendering page ${renderedPage}`,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof Error && error.name === 'DeadlineError') {
        return unavailable(message, { timedOut: true })
      }
      return unavailable(`failed to render page ${renderedPage}: ${message}`)
    }

    const dataUrl =
      outputMimeType === 'image/jpeg'
        ? canvas.toDataURL('image/jpeg', outputQuality)
        : canvas.toDataURL('image/png')
    const comma = dataUrl.indexOf(',')
    const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : ''
    return {
      status: 'ok',
      dataUrl,
      base64,
      mimeType: outputMimeType,
      width: canvasWidth,
      height: canvasHeight,
      pages: totalPages,
      page: renderedPage,
      requestedPage: pageNumber,
      pageClamped,
    }
  } finally {
    try {
      restoreRaf?.()
    } catch {
      // 恢复原 rAF 失败不影响已渲染出的图片。
    }
    try {
      page?.cleanup?.()
    } catch {
      // cleanup 失败不覆盖真正的渲染结果。
    }
    // worker destroy 在后台标签可能因节流拖延；图片已生成，销毁异步触发并吞错即可，不阻塞回执。
    const fireAndForget = (run: (() => Promise<void> | undefined) | undefined) => {
      if (!run) return
      try {
        Promise.resolve(run()).catch(() => {})
      } catch {
        // 同步抛错同样忽略。
      }
    }
    if (pdfDoc && typeof pdfDoc.destroy === 'function') {
      fireAndForget(() => pdfDoc!.destroy?.())
    }
    if (loadingTask && typeof loadingTask.destroy === 'function') {
      fireAndForget(() => loadingTask!.destroy?.())
    }
  }
}

/**
 * 在目标 frame 内探测 PDF 信号与可见 iframe 列表。
 *
 * 与 read_page 的探测保持一致：document.contentType / embed[type=application/pdf]
 * 判断当前 frame 是否 PDF；iframe 列表用于普通视口截图的 overlay 合成。
 */
const PDF_FRAME_PROBE_EXPRESSION = `(() => {
  let hasPdfEmbed = false;
  try {
    hasPdfEmbed = !!document.querySelector('embed[type="application/pdf"]');
  } catch (error) {
    hasPdfEmbed = false;
  }
  const iframes = [];
  try {
    const nodes = document.querySelectorAll('iframe');
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const src = node.src || node.getAttribute('src') || '';
      if (!src) continue;
      iframes.push({
        src,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        documentX: rect.left + (window.scrollX || 0),
        documentY: rect.top + (window.scrollY || 0),
      });
    }
  } catch (error) {
    // 扫描 iframe 失败不影响顶层 PDF 判定。
  }
  return {
    contentType: document.contentType || '',
    hasPdfEmbed,
    url: (location && location.href) || '',
    viewportWidth: window.innerWidth || 0,
    viewportHeight: window.innerHeight || 0,
    devicePixelRatio: window.devicePixelRatio || 1,
    iframes,
  };
})()`

/** pdfPage 参数统一为 1-based 正整数；缺省或非法值回落到第 1 页。 */
export function normalizePdfPageNumber(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1
}

function clampDpr(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  return Math.min(PDF_SCREENSHOT_MAX_DPR, Math.max(1, value))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unavailableRenderResult(reason: string): PdfRenderFunctionResult {
  return { status: 'unavailable', reason }
}

function targetKey(target: PdfInjectionTarget): string {
  if (target.documentIds && target.documentIds.length > 0) {
    return `doc:${target.documentIds.join(',')}`
  }
  return `frame:${(target.frameIds ?? []).join(',')}`
}

function isPdfMime(mimeType: string): boolean {
  return mimeType.toLowerCase().includes('application/pdf')
}

function normalizeUrl(value: string): string {
  const trimmed = String(value || '').trim()
  if (!trimmed) return ''
  try {
    return new URL(trimmed).href
  } catch {
    return trimmed
  }
}

function isPdfLikeUrl(url: string): boolean {
  try {
    return /\.pdf$/i.test(new URL(url).pathname)
  } catch {
    return /\.pdf(?:$|[?#])/i.test(url)
  }
}

function resolvePdfUrlFromCandidates(
  candidates: readonly (string | null | undefined)[],
): string | null {
  for (const candidate of candidates) {
    const value = String(candidate || '').trim()
    if (!value) continue
    const resolution = resolvePdfSourceUrl(value)
    if (resolution.url) return resolution.url
  }
  return null
}

function findFrameForUrl(
  frames: readonly PdfFrameInfo[],
  candidates: readonly (string | null | undefined)[],
): PdfFrameInfo | null {
  const candidateSet = new Set(
    candidates.map((value) => normalizeUrl(String(value || ''))).filter(Boolean),
  )
  if (candidateSet.size === 0) return null
  for (const frame of frames) {
    const frameUrl = normalizeUrl(frame.url)
    if (frameUrl && candidateSet.has(frameUrl)) return frame
    if (isPdfViewerFrame(frame.url)) {
      const resolved = resolvePdfSourceUrl(frame.url).url
      if (resolved && candidateSet.has(normalizeUrl(resolved))) return frame
    }
  }
  return null
}

function matchingNetworkRequests(
  state: ExtensionState,
  tabId: number,
  urls: readonly (string | null | undefined)[],
): Array<{ mimeType: string }> {
  const requests = Array.isArray(state.network?.requests) ? state.network.requests : []
  const targets = new Set(urls.map((value) => normalizeUrl(String(value || ''))).filter(Boolean))
  if (requests.length === 0 || targets.size === 0) return []
  const matched: Array<{ mimeType: string }> = []
  for (const request of requests) {
    if (request.tabId != null && request.tabId !== tabId) continue
    const requestUrl = normalizeUrl(String(request.url || ''))
    if (!requestUrl || !targets.has(requestUrl)) continue
    matched.push({
      mimeType: typeof request.responseMimeType === 'string' ? request.responseMimeType : '',
    })
  }
  return matched
}

/**
 * 判断一个候选 URL/frame 是否确实是 PDF。
 *
 * 显式网络 mime 优先：同一 URL 的响应 mime 非 PDF 时直接否决，避免把普通 HTML iframe
 * 误当成 PDF 去下载。frame URL 匹配只在 frameMatchConfirms 为真时作为兜底（元素 iframe
 * 与 overlay 场景），顶层页面不启用，防止 frame 0 恒等 tab URL 导致所有网页都被判成 PDF。
 */
function isPdfUrlConfirmed(args: {
  url: string | null
  src?: string | null
  frameUrl?: string | null
  probe: PdfFrameProbe | null
  frames: readonly PdfFrameInfo[]
  state: ExtensionState
  tabId: number
  frameMatchConfirms: boolean
}): boolean {
  const candidates = [args.url, args.src, args.frameUrl].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  )
  const candidateSet = new Set(candidates.map(normalizeUrl).filter(Boolean))
  const requests = matchingNetworkRequests(args.state, args.tabId, candidates)
  if (requests.some((request) => isPdfMime(request.mimeType))) return true
  if (requests.some((request) => request.mimeType.length > 0 && !isPdfMime(request.mimeType))) {
    return false
  }
  if (
    args.probe &&
    (args.probe.contentType === 'application/pdf' || args.probe.hasPdfEmbed === true)
  ) {
    return true
  }
  if (candidates.some((value) => isPdfViewerFrame(value))) return true
  const viewerFrameMatches = args.frames.some((frame) => {
    if (!isPdfViewerFrame(frame.url)) return false
    const resolved = resolvePdfSourceUrl(frame.url).url
    return resolved ? candidateSet.has(normalizeUrl(resolved)) : false
  })
  if (viewerFrameMatches) return true
  if (candidates.some((value) => isPdfLikeUrl(value))) return true
  if (
    args.probe &&
    args.probe.contentType.length > 0 &&
    args.probe.contentType !== 'application/pdf' &&
    args.probe.hasPdfEmbed !== true
  ) {
    return false
  }
  if (args.frameMatchConfirms && findFrameForUrl(args.frames, candidates)) return true
  return false
}

function normalizeFrameProbe(value: unknown): PdfFrameProbe | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const iframes: PdfIframeSnapshot[] = []
  if (Array.isArray(record.iframes)) {
    for (const entry of record.iframes) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      const src = typeof item.src === 'string' ? item.src : ''
      const x = Number(item.x)
      const y = Number(item.y)
      const width = Number(item.width)
      const height = Number(item.height)
      const documentX = Number(item.documentX)
      const documentY = Number(item.documentY)
      if (
        !src ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height)
      ) {
        continue
      }
      iframes.push({
        src,
        x,
        y,
        width,
        height,
        documentX: Number.isFinite(documentX) ? documentX : x,
        documentY: Number.isFinite(documentY) ? documentY : y,
      })
    }
  }
  const viewportWidth = Number(record.viewportWidth)
  const viewportHeight = Number(record.viewportHeight)
  const devicePixelRatio = Number(record.devicePixelRatio)
  return {
    contentType: typeof record.contentType === 'string' ? record.contentType : '',
    hasPdfEmbed: record.hasPdfEmbed === true,
    url: typeof record.url === 'string' ? record.url : '',
    viewportWidth: Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0,
    viewportHeight: Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0,
    devicePixelRatio:
      Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    iframes,
  }
}

/**
 * PDF 截图支持：同一次 screenshot 内复用 pdf.js 注入，负责 PDF 目标识别、
 * 页渲染和视口 iframe 渲染。任何失败都以 unavailable/warnings 形式返回，
 * 由 screenshot 主流程回退普通截图，绝不能抛错让截图直接失败。
 */
export function createPdfScreenshotSupport(deps: PdfScreenshotDependencies) {
  const injectedTargets = new Set<string>()

  async function listFrames(tabId: number): Promise<PdfFrameInfo[]> {
    try {
      return await deps.browser.getAllFrames({ tabId })
    } catch {
      return []
    }
  }

  async function resolveFrameTargetSafe(tabId: number, selector: string) {
    try {
      return await deps.resolveFrameTarget(tabId, selector)
    } catch {
      return null
    }
  }

  function resolveWorkerUrl(): string {
    return deps.browser.getExtensionUrl(`${PDFJS_VENDOR_DIR}/${PDFJS_WORKER_FILENAME}`)
  }

  async function ensurePdfJsInjected(target: PdfInjectionTarget): Promise<void> {
    const key = targetKey(target)
    if (injectedTargets.has(key)) return
    const files = [PDFJS_LIB_FILENAME, PDFJS_WORKER_FILENAME].map((name) =>
      deps.browser.getExtensionUrl(`${PDFJS_VENDOR_DIR}/${name}`),
    )
    await deps.browser.executeScriptFiles({ target, world: 'MAIN', files })
    injectedTargets.add(key)
  }

  async function renderPdfPage(request: RenderPdfPageRequest): Promise<PdfRenderFunctionResult> {
    try {
      await ensurePdfJsInjected(request.target)
    } catch (error) {
      return unavailableRenderResult(
        `failed to inject pdf.js into the PDF frame: ${errorMessage(error)}`,
      )
    }
    const renderOptions: PdfRenderFunctionOptions = {
      url: request.url,
      workerUrl: resolveWorkerUrl(),
      pageNumber: request.pageNumber,
      maxBytes: READ_PAGE_PDF_MAX_BYTES,
      timeoutMs: request.timeoutMs ?? PDF_SCREENSHOT_RENDER_TIMEOUT_MS,
      outputMimeType: request.format === 'jpeg' ? 'image/jpeg' : 'image/png',
      ...(typeof request.quality === 'number' ? { outputQuality: request.quality } : {}),
      targetWidthPx: request.targetWidthPx,
    }
    try {
      const results = await deps.browser.executeScript({
        target: request.target,
        world: 'MAIN',
        func: renderPdfPageToDataUrl,
        args: [renderOptions],
      })
      const rendered = results
        .map((entry) => entry.result)
        .find(
          (entry): entry is PdfRenderFunctionResult =>
            entry?.status === 'ok' || entry?.status === 'unavailable',
        )
      if (rendered) return rendered
      return unavailableRenderResult('the PDF renderer returned no result')
    } catch (error) {
      return unavailableRenderResult(`failed to render the PDF page: ${errorMessage(error)}`)
    }
  }

  async function probeFrame(
    tabId: number,
    frameSelector: string | null,
    context?: CommandExecutionContext,
  ): Promise<PdfFrameProbe | null> {
    try {
      const { value } = await deps.evaluateInTabContext<unknown>(
        tabId,
        PDF_FRAME_PROBE_EXPRESSION,
        withFrameSelectorOptions(frameSelector, {
          timeoutMs: READ_PAGE_PROBE_TIMEOUT_MS,
          ...(context ? { commandContext: context } : {}),
        }),
      )
      return normalizeFrameProbe(value)
    } catch {
      return null
    }
  }

  function resolveIframeDirectTarget(
    request: DirectPdfRequest,
    frames: readonly PdfFrameInfo[],
  ): DirectPdfTarget | null {
    const src = String(request.iframeSrc || '').trim()
    if (!src) return null
    const rawUrl = resolvePdfUrlFromCandidates([src])
    if (!rawUrl) return null
    const confirmed = isPdfUrlConfirmed({
      url: rawUrl,
      src,
      frameUrl: src,
      probe: null,
      frames,
      state: deps.state,
      tabId: request.tabId,
      frameMatchConfirms: true,
    })
    if (!confirmed) return null
    const matched = findFrameForUrl(frames, [src, rawUrl])
    const target: PdfInjectionTarget = matched
      ? { tabId: request.tabId, documentIds: [matched.documentId] }
      : { tabId: request.tabId, frameIds: [0] }
    return {
      url: rawUrl,
      frameUrl: matched?.url || src,
      target,
      viewportWidth: 0,
      viewportHeight: 0,
      devicePixelRatio: 0,
    }
  }

  async function resolveDirectTarget(request: DirectPdfRequest): Promise<DirectPdfTarget | null> {
    const frames = await listFrames(request.tabId)
    if (request.iframeSrc) {
      return resolveIframeDirectTarget(request, frames)
    }
    const probe =
      request.probe !== undefined
        ? request.probe
        : await probeFrame(request.tabId, request.effectiveFrameSelector, request.context)
    const frameTarget = request.effectiveFrameSelector
      ? await resolveFrameTargetSafe(request.tabId, request.effectiveFrameSelector)
      : null
    const viewerFrames = frames.filter((frame) => isPdfViewerFrame(frame.url))

    let frameUrl = ''
    let target: PdfInjectionTarget
    if (request.effectiveFrameSelector) {
      const matched = findFrameForUrl(frames, [frameTarget?.src, probe?.url])
      if (matched) {
        target = { tabId: request.tabId, documentIds: [matched.documentId] }
        frameUrl = matched.url
      } else if (
        viewerFrames.length === 1 &&
        (probe?.contentType === 'application/pdf' || probe?.hasPdfEmbed === true)
      ) {
        const viewer = viewerFrames[0]!
        target = { tabId: request.tabId, documentIds: [viewer.documentId] }
        frameUrl = viewer.url
      } else {
        target = { tabId: request.tabId, frameIds: [0] }
        frameUrl = frameTarget?.src || probe?.url || ''
      }
    } else {
      // 顶层只认 frame 0 的视图器：子 frame 的 PDF 视图器属于页面内 iframe，应走 overlay 合成。
      const topViewer = viewerFrames.find((frame) => frame.frameId === 0)
      if (topViewer) {
        target = { tabId: request.tabId, documentIds: [topViewer.documentId] }
        frameUrl = topViewer.url
      } else {
        const topFrame = frames.find((frame) => frame.frameId === 0)
        target = { tabId: request.tabId, frameIds: [0] }
        frameUrl = topFrame?.url || probe?.url || request.tabUrl
      }
    }

    const rawUrl = resolvePdfUrlFromCandidates([
      frameUrl,
      probe?.url,
      frameTarget?.src,
      request.tabUrl,
      ...viewerFrames.map((frame) => frame.url),
    ])
    if (!rawUrl) return null
    const confirmed = isPdfUrlConfirmed({
      url: rawUrl,
      frameUrl,
      src: frameTarget?.src ?? null,
      probe,
      frames,
      state: deps.state,
      tabId: request.tabId,
      frameMatchConfirms: request.frameMatchConfirms === true,
    })
    if (!confirmed) return null
    return {
      url: rawUrl,
      frameUrl,
      target,
      viewportWidth: probe?.viewportWidth ?? 0,
      viewportHeight: probe?.viewportHeight ?? 0,
      devicePixelRatio: probe?.devicePixelRatio ?? 0,
    }
  }

  async function findOverlayPdfIframes(request: {
    tabId: number
    probe: PdfFrameProbe | null
  }): Promise<OverlayPdfIframe[]> {
    const probe = request.probe
    if (!probe) return []
    const viewportWidth = probe.viewportWidth > 0 ? probe.viewportWidth : Number.POSITIVE_INFINITY
    const viewportHeight =
      probe.viewportHeight > 0 ? probe.viewportHeight : Number.POSITIVE_INFINITY
    const candidates = probe.iframes.filter((iframe) => {
      if (iframe.width <= 0 || iframe.height <= 0) return false
      if (iframe.x >= viewportWidth || iframe.y >= viewportHeight) return false
      if (iframe.x + iframe.width <= 0 || iframe.y + iframe.height <= 0) return false
      return true
    })
    if (candidates.length === 0) return []
    const frames = await listFrames(request.tabId)
    const results: OverlayPdfIframe[] = []
    for (const iframe of candidates) {
      const src = String(iframe.src || '').trim()
      if (!src) continue
      const rawUrl = resolvePdfUrlFromCandidates([src])
      if (!rawUrl) continue
      const confirmed = isPdfUrlConfirmed({
        url: rawUrl,
        src,
        frameUrl: src,
        probe: null,
        frames,
        state: deps.state,
        tabId: request.tabId,
        frameMatchConfirms: true,
      })
      if (!confirmed) continue
      const matched = findFrameForUrl(frames, [src, rawUrl])
      const target: PdfInjectionTarget = matched
        ? { tabId: request.tabId, documentIds: [matched.documentId] }
        : { tabId: request.tabId, frameIds: [0] }
      results.push({
        url: rawUrl,
        src,
        target,
        rect: { x: iframe.x, y: iframe.y, width: iframe.width, height: iframe.height },
      })
      if (results.length >= PDF_SCREENSHOT_MAX_OVERLAY_IFRAMES) break
    }
    return results
  }

  async function renderOverlayPdfs(
    iframes: readonly OverlayPdfIframe[],
    options: { pageNumber: number; devicePixelRatio: number },
  ): Promise<{ renders: OverlayPdfRender[]; warnings: string[] }> {
    const dpr = clampDpr(options.devicePixelRatio)
    const renders: OverlayPdfRender[] = []
    const warnings: string[] = []
    for (const iframe of iframes) {
      const targetWidthPx = Math.max(1, Math.round(iframe.rect.width * dpr))
      const rendered = await renderPdfPage({
        target: iframe.target,
        url: iframe.url,
        pageNumber: options.pageNumber,
        format: 'jpeg',
        quality: PDF_SCREENSHOT_OVERLAY_JPEG_QUALITY,
        targetWidthPx,
      })
      if (rendered.status !== 'ok' || !rendered.base64 || !rendered.dataUrl) {
        warnings.push(
          `failed to render PDF iframe ${iframe.url}: ${rendered.reason || 'unknown error'}`,
        )
        continue
      }
      renders.push({
        url: iframe.url,
        page: rendered.page ?? options.pageNumber,
        requestedPage: rendered.requestedPage ?? options.pageNumber,
        pageClamped: rendered.pageClamped === true,
        pages: rendered.pages ?? 0,
        mimeType: rendered.mimeType || 'image/jpeg',
        base64: rendered.base64,
        dataUrl: rendered.dataUrl,
        width: rendered.width ?? 0,
        height: rendered.height ?? 0,
        rect: iframe.rect,
      })
    }
    return { renders, warnings }
  }

  async function renderDirectPdf(
    direct: DirectPdfTarget,
    options: {
      pageNumber: number
      format: 'png' | 'jpeg'
      quality?: number | undefined
      viewportWidth?: number | undefined
      devicePixelRatio?: number | undefined
    },
  ): Promise<PdfRenderFunctionResult> {
    const viewportWidth =
      typeof options.viewportWidth === 'number' && options.viewportWidth > 0
        ? options.viewportWidth
        : direct.viewportWidth > 0
          ? direct.viewportWidth
          : PDF_SCREENSHOT_MAX_CSS_WIDTH
    const dpr = clampDpr(
      typeof options.devicePixelRatio === 'number' && options.devicePixelRatio > 0
        ? options.devicePixelRatio
        : direct.devicePixelRatio,
    )
    const cssWidth = Math.min(PDF_SCREENSHOT_MAX_CSS_WIDTH, Math.max(1, viewportWidth))
    const targetWidthPx = Math.max(1, Math.round(cssWidth * dpr))
    const quality =
      options.format === 'jpeg'
        ? typeof options.quality === 'number'
          ? Math.min(1, Math.max(0, options.quality / 100))
          : 0.92
        : undefined
    return await renderPdfPage({
      target: direct.target,
      url: direct.url,
      pageNumber: options.pageNumber,
      format: options.format,
      ...(quality !== undefined ? { quality } : {}),
      targetWidthPx,
    })
  }

  return {
    probeFrame,
    resolveDirectTarget,
    findOverlayPdfIframes,
    renderOverlayPdfs,
    renderDirectPdf,
  }
}

export interface PdfOverlayCompositeRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PdfOverlayCompositeInput {
  base64: string
  mimeType: string
  rect: PdfOverlayCompositeRect
}

export interface PdfOverlayCompositeRequest {
  screenshotBase64: string
  screenshotMimeType: string
  clipCssWidth: number
  clipCssHeight: number
  overlays: readonly PdfOverlayCompositeInput[]
  outputMimeType: string
  outputQuality?: number | undefined
}

export type PdfOverlayCompositeResult =
  | { ok: true; base64: string; mimeType: string }
  | { ok: false; reason: string }

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  // 显式用 ArrayBuffer 构造，BlobPart 不接受 SharedArrayBuffer 兜底的 ArrayBufferLike。
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

/**
 * 在扩展 background 侧把 PDF 渲染图覆盖到 CDP 截图上。
 *
 * MV3 service worker 没有 DOM，只能用 OffscreenCanvas + createImageBitmap；
 * 测试环境缺少这些 API 时返回失败由调用方回退原截图。PDF 图按 iframe 尺寸
 * 做 contain 居中绘制，近似 PDF 查看器首屏，不需要还原查看器工具栏。
 */
export async function compositePdfOverlay(
  request: PdfOverlayCompositeRequest,
): Promise<PdfOverlayCompositeResult> {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    return { ok: false, reason: 'overlay compositing is not available in this environment' }
  }
  if (request.overlays.length === 0) {
    return { ok: true, base64: request.screenshotBase64, mimeType: request.screenshotMimeType }
  }
  const bitmaps: ImageBitmap[] = []
  try {
    const screenshotBitmap = await createImageBitmap(
      new Blob([base64ToBytes(request.screenshotBase64)], { type: request.screenshotMimeType }),
    )
    bitmaps.push(screenshotBitmap)
    const scaleX = screenshotBitmap.width / Math.max(1, request.clipCssWidth)
    const scaleY = screenshotBitmap.height / Math.max(1, request.clipCssHeight)
    const canvas = new OffscreenCanvas(screenshotBitmap.width, screenshotBitmap.height)
    const context = canvas.getContext('2d')
    if (!context) {
      return { ok: false, reason: 'could not create a 2D canvas context for overlay compositing' }
    }
    context.drawImage(screenshotBitmap, 0, 0)
    for (const overlay of request.overlays) {
      const pdfBitmap = await createImageBitmap(
        new Blob([base64ToBytes(overlay.base64)], { type: overlay.mimeType }),
      )
      bitmaps.push(pdfBitmap)
      const dx = overlay.rect.x * scaleX
      const dy = overlay.rect.y * scaleY
      const dw = overlay.rect.width * scaleX
      const dh = overlay.rect.height * scaleY
      if (dw <= 0 || dh <= 0) continue
      // 用 Chrome PDF 查看器相近的深灰填满 iframe，再把页面 contain 居中叠上去。
      context.fillStyle = '#525659'
      context.fillRect(dx, dy, dw, dh)
      const containScale = Math.min(dw / pdfBitmap.width, dh / pdfBitmap.height)
      const drawWidth = pdfBitmap.width * containScale
      const drawHeight = pdfBitmap.height * containScale
      const drawX = dx + (dw - drawWidth) / 2
      const drawY = dy + (dh - drawHeight) / 2
      context.drawImage(pdfBitmap, drawX, drawY, drawWidth, drawHeight)
    }
    const outputMimeType = request.outputMimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
    const blob = await canvas.convertToBlob({
      type: outputMimeType,
      ...(typeof request.outputQuality === 'number'
        ? { quality: Math.min(1, Math.max(0, request.outputQuality)) }
        : {}),
    })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    return { ok: true, base64: bytesToBase64(bytes), mimeType: outputMimeType }
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  } finally {
    for (const bitmap of bitmaps) {
      try {
        bitmap.close()
      } catch {
        // 关闭失败不影响已生成的合成结果。
      }
    }
  }
}
