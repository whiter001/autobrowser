import { createCodedError } from './errors.js'
import { createElementNotFoundError } from './page-input-helpers.js'
import type { CommandExecutionContext } from './command-queue.js'
import { isDeadlineExceeded } from './operation-context.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { createDefaultPdfBrowserApi, type PdfBrowserApi } from './page-observe-pdf.js'
import {
  compositePdfOverlay,
  createPdfScreenshotSupport,
  normalizePdfPageNumber,
  type DirectPdfTarget,
  type OverlayPdfIframe,
  type PdfFrameProbe,
  type PdfRenderFunctionResult,
} from './page-observe-pdf-screenshot.js'
import { SCREENSHOT_CDP_TIMEOUT_MS } from '../../src/core/timeouts.js'
import { getPageContextHelpersSource } from './page-script-sources.js'
import { resolveEffectiveFrameSelector, withFrameSelectorOptions } from './targeting.js'
import type { FrameSelector, ScreenshotCaptureOptions, TabInput } from './types.js'

const SCREENSHOT_ANNOTATION_OVERLAY_ID = 'autobrowser-screenshot-annotations'
const SCREENSHOT_ANNOTATION_MAX_ELEMENTS = 200
/** 元素截图等待图片 decode 的上限：decode 卡住时截图命令必须还能返回。 */
const ELEMENT_SCREENSHOT_DECODE_TIMEOUT_MS = 1000
// 单次 Page.captureScreenshot 的 CDP 硬超时 SCREENSHOT_CDP_TIMEOUT_MS（src/core/timeouts.ts）：
// 默认 60s 加上自动重试会把命令拖到 120s 无回执；收紧后超时能及时转成结构化错误。
const SCREENSHOT_TIMEOUT_SUGGESTED_ACTION =
  'The screenshot timed out while rendering: the requested area may be too large or the page too heavy. Scroll the element into view first (scrollIntoView or the scrollintoview command), then take a normal viewport screenshot, or split the capture into smaller regions.'

interface ScreenshotAnnotationResult {
  count?: number
}

interface ElementRectValue {
  x: number
  y: number
  width: number
  height: number
  viewportWidth?: number
  viewportHeight?: number
  devicePixelRatio?: number
  tagName?: string
  iframeSrc?: string
}

interface FrameViewportRect {
  left: number
  top: number
  width: number
  height: number
}

interface MainScrollValue {
  x: number
  y: number
  width?: number
  height?: number
}

interface VisibleClip {
  x: number
  y: number
  width: number
  height: number
}

function positiveFinite(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function resolveDefaultPdfBrowser(): PdfBrowserApi | undefined {
  if (typeof chrome === 'undefined' || !chrome.scripting) return undefined
  return createDefaultPdfBrowserApi()
}

function pdfRenderSucceeded(rendered: PdfRenderFunctionResult): boolean {
  return rendered.status === 'ok' && Boolean(rendered.base64) && Boolean(rendered.dataUrl)
}

/**
 * 计算元素截图在文档坐标系里的可见裁剪区。
 *
 * 元素 rect 是 frame 视口坐标，clip 走主页面文档坐标：
 * 1. 先与元素所在 frame 的视口求交集（截掉 frame 内滚出视口的部分）；
 * 2. frame 场景再叠加 frame 主页面位置，与 frame 区域和主页面视口求交集；
 * 3. 最后补主页面滚动偏移。返回 null 表示元素完全不可见，不能再发一个会卡死的超大 clip。
 */
function computeVisibleElementClip(
  rect: ElementRectValue,
  frameRect: FrameViewportRect | null,
  mainScroll: MainScrollValue,
): VisibleClip | null {
  const frameViewportWidth = positiveFinite(rect.viewportWidth) ?? Number.POSITIVE_INFINITY
  const frameViewportHeight = positiveFinite(rect.viewportHeight) ?? Number.POSITIVE_INFINITY
  let left = Math.max(rect.x, 0)
  let top = Math.max(rect.y, 0)
  let right = Math.min(rect.x + rect.width, frameViewportWidth)
  let bottom = Math.min(rect.y + rect.height, frameViewportHeight)
  if (right <= left || bottom <= top) return null

  if (frameRect) {
    const mainViewportWidth = positiveFinite(mainScroll.width) ?? Number.POSITIVE_INFINITY
    const mainViewportHeight = positiveFinite(mainScroll.height) ?? Number.POSITIVE_INFINITY
    const frameLeft = Math.max(0, frameRect.left)
    const frameTop = Math.max(0, frameRect.top)
    const frameRight = Math.min(frameRect.left + frameRect.width, mainViewportWidth)
    const frameBottom = Math.min(frameRect.top + frameRect.height, mainViewportHeight)
    left = Math.max(left + frameRect.left, frameLeft)
    top = Math.max(top + frameRect.top, frameTop)
    right = Math.min(right + frameRect.left, frameRight)
    bottom = Math.min(bottom + frameRect.top, frameBottom)
    if (right <= left || bottom <= top) return null
  }

  return {
    x: Math.max(0, left + mainScroll.x),
    y: Math.max(0, top + mainScroll.y),
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  }
}

/**
 * CDP 截图超时属于可自愈错误：改写 suggestedAction，告诉调用方改用滚动后普通截图
 * 或分段截图，避免反复重试同一个超大元素 clip。
 */
function attachScreenshotTimeoutHint(error: unknown, element?: string): void {
  if (typeof error !== 'object' || error === null) return
  const timeoutLike =
    isDeadlineExceeded(error) ||
    (error instanceof Error && /deadline|timed out|timeout/i.test(error.message))
  if (!timeoutLike) return
  const target = error as { suggestedAction?: string; details?: unknown }
  target.suggestedAction = SCREENSHOT_TIMEOUT_SUGGESTED_ACTION
  if (target.details && typeof target.details === 'object' && !Array.isArray(target.details)) {
    target.details = { ...(target.details as Record<string, unknown>), element: element ?? null }
  } else {
    target.details = { element: element ?? null }
  }
}

/**
 * 创建截图能力：整页/元素截图，支持格式与质量参数。
 */
export function createScreenshotFeature(dependencies: PageObserveDependencies) {
  const {
    state,
    getTargetTab,
    resolveElementSelectorForTab,
    resolveFrameTarget,
    evaluateInTabContext,
    sendDebuggerCommand,
  } = dependencies
  const pdfBrowser = dependencies.pdfBrowser ?? resolveDefaultPdfBrowser()

  async function clearScreenshotAnnotations(tabId: TabInput, frameSelector: FrameSelector) {
    await evaluateInTabContext(
      tabId,
      `(() => {
        const overlay = document.getElementById(${JSON.stringify(SCREENSHOT_ANNOTATION_OVERLAY_ID)})
        if (overlay) {
          overlay.remove()
        }

        const body = document.body
        if (!body) {
          return true
        }

        if (body.dataset.autobrowserScreenshotPreviousPosition !== undefined) {
          const previousPosition = body.dataset.autobrowserScreenshotPreviousPosition
          if (previousPosition) {
            body.style.position = previousPosition
          } else {
            body.style.removeProperty('position')
          }
          delete body.dataset.autobrowserScreenshotPreviousPosition
        }

        return true
      })()`,
      withFrameSelectorOptions(frameSelector),
    )
  }

  async function addScreenshotAnnotations(tabId: TabInput, frameSelector: FrameSelector) {
    const { value } = await evaluateInTabContext<ScreenshotAnnotationResult>(
      tabId,
      `(() => {
        const body = document.body
        if (!body) {
          return { count: 0 }
        }

        const doc = document.documentElement
        const existing = document.getElementById(${JSON.stringify(SCREENSHOT_ANNOTATION_OVERLAY_ID)})
        if (existing) {
          existing.remove()
        }

        if (getComputedStyle(body).position === 'static') {
          body.dataset.autobrowserScreenshotPreviousPosition = body.style.position || ''
          body.style.position = 'relative'
        }

${getPageContextHelpersSource()}

        const overlay = document.createElement('div')
        overlay.id = ${JSON.stringify(SCREENSHOT_ANNOTATION_OVERLAY_ID)}
        overlay.style.position = 'absolute'
        overlay.style.left = '0'
        overlay.style.top = '0'
        overlay.style.pointerEvents = 'none'
        overlay.style.zIndex = '2147483647'
        overlay.style.width = Math.max(doc.scrollWidth, doc.clientWidth, body.scrollWidth, body.clientWidth) + 'px'
        overlay.style.height = Math.max(doc.scrollHeight, doc.clientHeight, body.scrollHeight, body.clientHeight) + 'px'

        const selectors = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          'summary',
          '[role="button"]',
          '[role="link"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="tab"]',
          '[tabindex]:not([tabindex="-1"])',
          'img',
        ]

        const seen = new Set()
        const candidates = []
        for (const selector of selectors) {
          for (const element of deepQuerySelectorAll(document, selector)) {
            if (seen.has(element)) {
              continue
            }
            seen.add(element)
            candidates.push(element)
          }
        }

        let count = 0
        for (const element of candidates) {
          if (!(element instanceof HTMLElement)) {
            continue
          }

          if (count >= ${SCREENSHOT_ANNOTATION_MAX_ELEMENTS}) {
            break
          }

          const rect = element.getBoundingClientRect()
          const style = getComputedStyle(element)
          if (rect.width < 4 || rect.height < 4 || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || '1') === 0) {
            continue
          }

          const badge = document.createElement('div')
          badge.textContent = String(count + 1)
          badge.style.position = 'absolute'
          badge.style.left = Math.max(0, rect.left + window.scrollX) + 'px'
          badge.style.top = Math.max(0, rect.top + window.scrollY) + 'px'
          badge.style.transform = 'translate(-6px, -6px)'
          badge.style.background = 'rgba(220, 38, 38, 0.94)'
          badge.style.color = '#ffffff'
          badge.style.border = '2px solid #ffffff'
          badge.style.borderRadius = '999px'
          badge.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.35)'
          badge.style.font = '700 12px/1.1 system-ui, sans-serif'
          badge.style.padding = '3px 6px'
          badge.style.minWidth = '16px'
          badge.style.textAlign = 'center'
          badge.style.whiteSpace = 'nowrap'
          overlay.appendChild(badge)
          count += 1
        }

        body.appendChild(overlay)
        return { count }
      })()`,
      withFrameSelectorOptions(frameSelector),
    )

    return Number(value?.count || 0)
  }

  /**
   * Page.captureScreenshot 的 clip 用主页面文档坐标，而 getBoundingClientRect 与 frame 位置都是
   * 视口坐标；必须补一次主页面滚动偏移，否则页面滚动后截图区域会整体错位。
   * frame 内部滚动已体现在元素 rect 里，不再重复叠加，所以固定显式读 top，
   * 不能沿用当前选中的 frame。
   */
  async function readMainFrameScroll(tabId: TabInput): Promise<MainScrollValue> {
    const { value } = await evaluateInTabContext<MainScrollValue>(
      tabId,
      '(() => ({ x: window.scrollX, y: window.scrollY, width: window.innerWidth || 0, height: window.innerHeight || 0 }))()',
      { frameSelector: 'top' },
    )
    return {
      x: Number(value?.x) || 0,
      y: Number(value?.y) || 0,
      ...(typeof value?.width === 'number' ? { width: value.width } : {}),
      ...(typeof value?.height === 'number' ? { height: value.height } : {}),
    }
  }

  function buildDirectPdfResult(
    tabId: number,
    format: 'png' | 'jpeg',
    options: ScreenshotCaptureOptions,
    direct: DirectPdfTarget,
    rendered: PdfRenderFunctionResult,
    pageNumber: number,
  ) {
    const renderedMimeType = rendered.mimeType || (format === 'jpeg' ? 'image/jpeg' : 'image/png')
    return {
      tabId,
      mimeType: renderedMimeType,
      format,
      fullPage: Boolean(options.full),
      annotated: false,
      annotationCount: 0,
      ...(options.element ? { element: options.element } : {}),
      pdfRendered: true,
      pdfRenderMode: 'direct' as const,
      pdfPages: rendered.pages ?? 0,
      pdfPage: rendered.page ?? pageNumber,
      ...(rendered.pageClamped ? { pdfPageRequested: rendered.requestedPage ?? pageNumber } : {}),
      pdfUrl: direct.url,
      dataUrl: rendered.dataUrl ?? '',
      data: rendered.base64 ?? '',
    }
  }

  async function captureScreenshot(
    tabId: TabInput,
    options: ScreenshotCaptureOptions = {},
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const tab = await getTargetTab(tabId)
    const effectiveFrameSelector = resolveEffectiveFrameSelector(state, tab, frameSelector)

    // 元素截图只裁元素区域，与整页截图语义冲突，提前报明确错误而不是静默二选一
    if (options.element && options.full) {
      throw new Error('screenshot element capture cannot be combined with --full')
    }

    await sendDebuggerCommand(tab.id, 'Page.enable', {}, context)

    const format: 'png' | 'jpeg' = options.format === 'jpeg' ? 'jpeg' : 'png'
    const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png'
    const pdfPageNumber = normalizePdfPageNumber(options.pdfPage)
    const pdfSupport = pdfBrowser
      ? createPdfScreenshotSupport({
          browser: pdfBrowser,
          state,
          evaluateInTabContext,
          resolveFrameTarget,
        })
      : null

    let pdfProbe: PdfFrameProbe | null = null
    let overlayPdfIframes: OverlayPdfIframe[] = []
    let pdfFallbackWarnings: string[] = []
    let pdfFallbackSuggestedAction: string | undefined
    let pdfFallbackFields: Record<string, unknown> = {}
    let clipCssWidth: number | undefined
    let clipCssHeight: number | undefined

    // 顶层/选中 frame 的 PDF 直出：必须在普通 CDP 截图之前完成，否则先拿到的是插件灰块。
    if (pdfSupport && !options.element) {
      try {
        pdfProbe = await pdfSupport.probeFrame(tab.id, effectiveFrameSelector, context)
        const direct = await pdfSupport.resolveDirectTarget({
          tabId: tab.id,
          tabUrl: String(tab.url || ''),
          effectiveFrameSelector,
          probe: pdfProbe,
          // 选中 frame 场景允许用 getAllFrames 的 URL 匹配兜底（探测失败时仍能认出 PDF frame）
          ...(effectiveFrameSelector ? { frameMatchConfirms: true } : {}),
          context,
        })
        if (direct) {
          const rendered = await pdfSupport.renderDirectPdf(direct, {
            pageNumber: pdfPageNumber,
            format,
            ...(typeof options.quality === 'number' ? { quality: options.quality } : {}),
            ...(pdfProbe?.viewportWidth ? { viewportWidth: pdfProbe.viewportWidth } : {}),
            ...(pdfProbe?.devicePixelRatio ? { devicePixelRatio: pdfProbe.devicePixelRatio } : {}),
          })
          if (pdfRenderSucceeded(rendered)) {
            return buildDirectPdfResult(tab.id, format, options, direct, rendered, pdfPageNumber)
          }
          pdfFallbackWarnings = [
            `PDF rendering failed for ${direct.url}: ${rendered.reason || 'unknown error'}`,
          ]
          pdfFallbackSuggestedAction =
            'The PDF page could not be rendered through pdf.js; the returned image is the browser screenshot, which may show a gray plugin area. Retry with a later pdfPage, or open the PDF in a top-level tab.'
          pdfFallbackFields = {
            pdfRendered: false,
            pdfRenderMode: 'direct',
            pdfUrl: direct.url,
            pdfPage: rendered.page ?? pdfPageNumber,
            ...(typeof rendered.pages === 'number' ? { pdfPages: rendered.pages } : {}),
          }
        }
        if (!direct && !options.full) {
          overlayPdfIframes = await pdfSupport.findOverlayPdfIframes({
            tabId: tab.id,
            probe: pdfProbe,
          })
        }
      } catch (error) {
        // PDF 探测失败绝不能影响普通截图：记录 warning 后继续走 CDP 截图。
        pdfFallbackWarnings = [
          ...pdfFallbackWarnings,
          `PDF detection failed: ${errorMessage(error)}`,
        ]
      }
    }

    let annotationCount = 0
    try {
      if (options.annotate) {
        await clearScreenshotAnnotations(tab.id, effectiveFrameSelector).catch(() => {})
        annotationCount = await addScreenshotAnnotations(tab.id, effectiveFrameSelector)
      }

      const captureOptions: Record<string, unknown> = {
        format,
        fromSurface: true,
        ...(format === 'jpeg' && typeof options.quality === 'number'
          ? { quality: options.quality }
          : {}),
      }

      if (options.element) {
        const { resolvedSelector } = await resolveElementSelectorForTab(tab.id, options.element)
        const { value: elementRect } = await evaluateInTabContext<ElementRectValue>(
          tab.id,
          `(async () => {
${getPageContextHelpersSource()}

            const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
            if (!node) return null;

            // 懒加载图片和虚拟列表要先进入视口才绘制；直接量首次 rect 会截到空白。
            node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });

            // 后台标签页不派发 requestAnimationFrame，用定时器兜底，避免 awaitPromise 永久挂起。
            const nextFrame = () => new Promise((resolve) => {
              if (document.hidden) {
                resolve();
                return;
              }
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                resolve();
              };
              requestAnimationFrame(done);
              setTimeout(done, 50);
            });

            // decode 失败（坏图/跨域）只影响绘制质量，不阻断截图；超时兜底防止 decode 永不 settle。
            const decodeImage = (image) => Promise.race([
              Promise.resolve(image.decode?.()).catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, ${ELEMENT_SCREENSHOT_DECODE_TIMEOUT_MS})),
            ]);

            await nextFrame();
            await nextFrame();

            const images = node.tagName === 'IMG'
              ? [node, ...node.querySelectorAll('img')]
              : [...node.querySelectorAll('img')];
            await Promise.all(images.map(decodeImage));

            const rect = node.getBoundingClientRect();
            return {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              viewportWidth: window.innerWidth || 0,
              viewportHeight: window.innerHeight || 0,
              devicePixelRatio: window.devicePixelRatio || 1,
              tagName: node.tagName || '',
              iframeSrc: node.tagName === 'IFRAME' ? (node.src || node.getAttribute('src') || '') : '',
            };
          })()`,
          withFrameSelectorOptions(effectiveFrameSelector),
        )

        if (!elementRect) {
          throw createElementNotFoundError(options.element)
        }

        // --element 指向 PDF iframe：直接渲染 PDF 第 pdfPage 页，避免截到插件灰块
        if (
          pdfSupport &&
          String(elementRect.tagName || '').toUpperCase() === 'IFRAME' &&
          elementRect.iframeSrc
        ) {
          try {
            const direct = await pdfSupport.resolveDirectTarget({
              tabId: tab.id,
              tabUrl: String(tab.url || ''),
              effectiveFrameSelector,
              iframeSrc: elementRect.iframeSrc,
              context,
            })
            if (direct) {
              const rendered = await pdfSupport.renderDirectPdf(direct, {
                pageNumber: pdfPageNumber,
                format,
                ...(typeof options.quality === 'number' ? { quality: options.quality } : {}),
                ...(elementRect.viewportWidth ? { viewportWidth: elementRect.viewportWidth } : {}),
                ...(elementRect.devicePixelRatio
                  ? { devicePixelRatio: elementRect.devicePixelRatio }
                  : {}),
              })
              if (pdfRenderSucceeded(rendered)) {
                return buildDirectPdfResult(
                  tab.id,
                  format,
                  options,
                  direct,
                  rendered,
                  pdfPageNumber,
                )
              }
              pdfFallbackWarnings = [
                `PDF rendering failed for ${direct.url}: ${rendered.reason || 'unknown error'}`,
              ]
              pdfFallbackSuggestedAction =
                'The PDF iframe could not be rendered through pdf.js; the returned image is the browser screenshot, which may show a gray plugin area. Retry with a later pdfPage, or open the PDF in a top-level tab.'
              pdfFallbackFields = {
                pdfRendered: false,
                pdfRenderMode: 'direct',
                pdfUrl: direct.url,
                pdfPage: rendered.page ?? pdfPageNumber,
                ...(typeof rendered.pages === 'number' ? { pdfPages: rendered.pages } : {}),
              }
            }
          } catch (error) {
            pdfFallbackWarnings = [
              ...pdfFallbackWarnings,
              `PDF detection failed for the iframe: ${errorMessage(error)}`,
            ]
          }
        }

        // frame 内元素的 rect 是 frame 视口坐标，clip 走主页面坐标系，要叠回 frame 偏移
        let frameRect: FrameViewportRect | null = null
        if (effectiveFrameSelector) {
          const frame = await resolveFrameTarget(tab.id, effectiveFrameSelector)
          frameRect = { left: frame.left, top: frame.top, width: frame.width, height: frame.height }
        }

        // 页面表达式里的 scrollIntoView 已经改变主页面滚动位置，必须在滚动之后读取
        const mainScroll = await readMainFrameScroll(tab.id)
        const clip = computeVisibleElementClip(elementRect, frameRect, mainScroll)
        if (!clip) {
          const error = createCodedError(
            `screenshot element ${options.element} is outside the visible viewport`,
            'SCREENSHOT_ELEMENT_OUT_OF_VIEW',
            {
              retryable: false,
              details: {
                element: options.element,
                rect: {
                  x: elementRect.x,
                  y: elementRect.y,
                  width: elementRect.width,
                  height: elementRect.height,
                },
              },
            },
          )
          error.suggestedAction =
            'The element is not visible in the current viewport (or its frame is hidden or offscreen). Scroll it into view (scrollIntoView or the scrollintoview command), activate the tab, then take the screenshot again; alternatively scroll it into view and use a normal viewport screenshot.'
          throw error
        }

        Object.assign(captureOptions, {
          // 只截当前视口内可见部分：不临时改设备度量，避免截图后把用户视口留在错误尺寸。
          captureBeyondViewport: false,
          clip: {
            x: clip.x,
            y: clip.y,
            width: clip.width,
            height: clip.height,
            // scale 取 1：输出像素 = CSS 尺寸 × devicePixelRatio，与 frame clip 的既有行为一致
            scale: 1,
          },
        })
      } else if (effectiveFrameSelector) {
        const frame = await resolveFrameTarget(tab.id, effectiveFrameSelector)
        clipCssWidth = frame.width
        clipCssHeight = frame.height
        const mainScroll = await readMainFrameScroll(tab.id)
        Object.assign(captureOptions, {
          clip: {
            x: Math.max(0, frame.left + mainScroll.x),
            y: Math.max(0, frame.top + mainScroll.y),
            width: Math.max(1, frame.width),
            height: Math.max(1, frame.height),
            scale: 1,
          },
        })
      } else if (options.full) {
        Object.assign(captureOptions, {
          captureBeyondViewport: true,
        })
      }

      // 截图只读，CDP deadline 后可以安全重试一次；首次调用若迟到返回会被
      // withHardDeadline 的 race 丢弃，最终结果只取第二次，且不触发 recoverDebugger
      // （避免为了重试把健康会话 detach 掉）。只有普通视口截图保留重试：
      // 元素/整页/frame clip 都属于大 clip，单次已耗时很久，再重试会把无回执时间翻倍。
      const capture = () =>
        sendDebuggerCommand<{ data: string }>(
          tab.id,
          'Page.captureScreenshot',
          captureOptions,
          context,
          SCREENSHOT_CDP_TIMEOUT_MS,
          { recoverOnDeadline: false },
        )
      const shouldRetryAfterDeadline = !options.element && !options.full && !effectiveFrameSelector
      let result: { data: string }
      try {
        result = await capture()
      } catch (error) {
        attachScreenshotTimeoutHint(error, options.element)
        const remainingMs = context?.deadlineAt
          ? Date.parse(context.deadlineAt) - Date.now()
          : Number.POSITIVE_INFINITY
        if (!shouldRetryAfterDeadline || !isDeadlineExceeded(error) || remainingMs <= 2000) {
          throw error
        }
        try {
          result = await capture()
        } catch (retryError) {
          attachScreenshotTimeoutHint(retryError, options.element)
          throw retryError
        }
      }

      let responseData = result.data
      let responseMimeType = mimeType
      let responseDataUrl = `data:${mimeType};base64,${responseData}`
      const overlayFields: Record<string, unknown> = {}
      const warnings = [...pdfFallbackWarnings]

      // 普通视口截图里包含可见 PDF iframe：用 pdf.js 渲染后按 iframe 位置合成覆盖灰块
      if (!options.element && !options.full && overlayPdfIframes.length > 0 && pdfSupport) {
        try {
          const { renders, warnings: overlayWarnings } = await pdfSupport.renderOverlayPdfs(
            overlayPdfIframes,
            {
              pageNumber: pdfPageNumber,
              devicePixelRatio: pdfProbe?.devicePixelRatio || 1,
            },
          )
          warnings.push(...overlayWarnings)
          if (renders.length > 0) {
            const composite = await compositePdfOverlay({
              screenshotBase64: result.data,
              screenshotMimeType: mimeType,
              clipCssWidth: clipCssWidth ?? pdfProbe?.viewportWidth ?? 0,
              clipCssHeight: clipCssHeight ?? pdfProbe?.viewportHeight ?? 0,
              overlays: renders.map((render) => ({
                base64: render.base64,
                mimeType: render.mimeType,
                rect: render.rect,
              })),
              outputMimeType: mimeType,
              ...(format === 'jpeg'
                ? {
                    outputQuality:
                      typeof options.quality === 'number'
                        ? Math.min(1, Math.max(0, options.quality / 100))
                        : 0.92,
                  }
                : {}),
            })
            if (composite.ok) {
              responseData = composite.base64
              responseMimeType = composite.mimeType
              responseDataUrl = `data:${composite.mimeType};base64,${composite.base64}`
              const first = renders[0]!
              Object.assign(overlayFields, {
                pdfRendered: true,
                pdfRenderMode: 'overlay',
                pdfPages: first.pages,
                pdfPage: first.page,
                ...(first.pageClamped ? { pdfPageRequested: first.requestedPage } : {}),
                pdfUrl: first.url,
                pdfOverlays: renders.map((render) => ({
                  url: render.url,
                  page: render.page,
                  pages: render.pages,
                  rect: render.rect,
                })),
              })
            } else {
              warnings.push(`failed to composite PDF overlay: ${composite.reason}`)
            }
          }
          if (!overlayFields.pdfRendered) {
            const first = overlayPdfIframes[0]!
            Object.assign(overlayFields, {
              pdfRendered: false,
              pdfRenderMode: 'overlay',
              pdfUrl: first.url,
              pdfPage: pdfPageNumber,
            })
            pdfFallbackSuggestedAction =
              'The PDF iframe could not be rendered into the screenshot; the returned image is the browser screenshot, which may show a gray plugin area. Scroll the PDF into view and retry, or open the PDF in a top-level tab.'
          }
        } catch (error) {
          warnings.push(`PDF overlay failed: ${errorMessage(error)}`)
          const first = overlayPdfIframes[0]!
          Object.assign(overlayFields, {
            pdfRendered: false,
            pdfRenderMode: 'overlay',
            pdfUrl: first.url,
            pdfPage: pdfPageNumber,
          })
          pdfFallbackSuggestedAction =
            'The PDF iframe could not be rendered into the screenshot; the returned image is the browser screenshot, which may show a gray plugin area. Scroll the PDF into view and retry, or open the PDF in a top-level tab.'
        }
      }

      return {
        tabId: tab.id,
        mimeType: responseMimeType,
        format,
        fullPage: Boolean(options.full),
        annotated: Boolean(options.annotate),
        annotationCount,
        ...(options.element ? { element: options.element } : {}),
        ...pdfFallbackFields,
        ...overlayFields,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(pdfFallbackSuggestedAction ? { suggestedAction: pdfFallbackSuggestedAction } : {}),
        dataUrl: responseDataUrl,
        data: responseData,
      }
    } finally {
      if (options.annotate) {
        await clearScreenshotAnnotations(tab.id, effectiveFrameSelector).catch((error) => {
          console.error('failed to clear screenshot annotations', error)
        })
      }
    }
  }

  return { captureScreenshot }
}
