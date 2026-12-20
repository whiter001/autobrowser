import {
  isReadPageResumable,
  READ_PAGE_CACHE_MAX_ENTRIES,
  READ_PAGE_CACHE_MAX_TOTAL_CHARS,
  READ_PAGE_CAPTURE_LIMIT_CHARS,
  READ_PAGE_CURSOR_TTL_MS,
  READ_PAGE_EVALUATE_ALLOWANCE_MS,
  READ_PAGE_PDF_MAX_PAGES,
  READ_PAGE_PROBE_TIMEOUT_MS,
  READ_PAGE_SCROLL_STEP_RATIO,
  READ_PAGE_STALE_CURSOR_CODE,
  normalizeReadPageMaxChars,
  normalizeReadPageMaxScreens,
  normalizeReadPageTimeoutMs,
  sliceReadPageText,
  type ReadPageOptions,
  type ReadPagePdfStatus,
  type ReadPageResult,
  type ReadPageStopReason,
  type ReadPageStrategy,
} from '../../src/core/read-page.js'
import type { CommandExecutionContext } from './command-queue.js'
import { evaluateWithPageCancellation } from './page-observe-cancellation.js'
import { createDefaultPdfBrowserApi, createPdfFeature } from './page-observe-pdf.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { createCodedError } from './errors.js'
import type {
  ReadPageScanEnvironment,
  ReadPageScanOptions,
  ReadPageScanResult,
} from './page-read-scan-helper.js'
import { READ_PAGE_SCAN_HELPERS_SOURCE } from './page-script-sources.js'
import { getPageEpoch, withFrameSelectorOptions } from './targeting.js'
export { scanPageText } from './page-read-scan-helper.js'
export type { ReadPageScanEnvironment, ReadPageScanOptions, ReadPageScanResult }
import type { ErrorWithCode, FrameSelector, TabInput } from './types.js'

interface ReadPageCapture {
  id: string
  tabId: number
  frameKey: string
  pageEpoch: number
  tabUrl: string
  capturedText: string
  totalChars: number
  complete: boolean
  stopReason: ReadPageStopReason
  strategy: ReadPageStrategy
  screens: number
  scrollHeight: number
  backgroundTab: boolean
  documentStatus: string
  pdfStatus?: ReadPagePdfStatus
  pages?: number
  pagesRead?: number
  note?: string
  createdAt: number
}

interface ReadPageCursorRecord {
  captureId: string
  offset: number
  createdAt: number
}

function frameKeyOf(frameSelector: FrameSelector): string {
  return typeof frameSelector === 'string' && frameSelector.trim() ? frameSelector.trim() : 'top'
}

function createStaleCursorError(reason: string): ErrorWithCode {
  const error = createCodedError(
    `read_page cursor is no longer usable: ${reason}`,
    READ_PAGE_STALE_CURSOR_CODE,
  )
  error.suggestedAction =
    'Run read_page again without --cursor to capture the current page; the previous capture no longer matches this tab.'
  return error
}

/**
 * maxChars 连一个完整码点都放不下时的错误。
 *
 * 返回空分片会让调用方拿到永远前进不了的游标，属于静默失败，必须显式报错。
 */
function createReadPageMaxCharsError(maxChars: number): ErrorWithCode {
  const error = createCodedError(
    `read_page cannot return a complete character with --max-chars ${maxChars}: the next character needs more than one UTF-16 unit`,
    'INVALID_COMMAND_ARGS',
  )
  error.details = { field: 'maxChars', value: maxChars }
  error.suggestedAction =
    'Use --max-chars 2 or more so surrogate pairs (for example emoji) fit in one slice, then continue with the returned nextCursor.'
  return error
}

export type ReadPageFeatureDependencies = PageObserveDependencies

/**
 * 创建长文读取域：DOM 滚动扫描 + PDF 文本抽取 + 可续读的观察缓存。
 */
export function createReadPageFeature(dependencies: ReadPageFeatureDependencies) {
  const { state, getTargetTab, evaluateInTabContext, resolveFrameTarget } = dependencies
  const pdf = createPdfFeature({
    browser: dependencies.pdfBrowser ?? createDefaultPdfBrowserApi(),
  })

  const captures = new Map<string, ReadPageCapture>()
  const cursors = new Map<string, ReadPageCursorRecord>()

  function removeCapture(captureId: string): void {
    captures.delete(captureId)
    for (const [token, record] of cursors) {
      if (record.captureId === captureId) cursors.delete(token)
    }
  }

  function purgeExpired(now: number): void {
    for (const [captureId, capture] of captures) {
      if (now - capture.createdAt <= READ_PAGE_CURSOR_TTL_MS) continue
      removeCapture(captureId)
    }
    for (const [token, record] of cursors) {
      if (now - record.createdAt > READ_PAGE_CURSOR_TTL_MS) cursors.delete(token)
    }
  }

  function enforceLimits(): void {
    const totalChars = (): number => {
      let sum = 0
      for (const capture of captures.values()) sum += capture.capturedText.length
      return sum
    }
    const oldestCapture = (): string | null => {
      let oldestId: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [captureId, capture] of captures) {
        if (capture.createdAt < oldestAt) {
          oldestAt = capture.createdAt
          oldestId = captureId
        }
      }
      return oldestId
    }
    while (captures.size > READ_PAGE_CACHE_MAX_ENTRIES) {
      const oldestId = oldestCapture()
      if (!oldestId) break
      removeCapture(oldestId)
    }
    while (captures.size > 1 && totalChars() > READ_PAGE_CACHE_MAX_TOTAL_CHARS) {
      const oldestId = oldestCapture()
      if (!oldestId) break
      removeCapture(oldestId)
    }
  }

  function issueCursor(capture: ReadPageCapture, offset: number): string {
    const token = `rp_${crypto.randomUUID().replace(/-/g, '')}`
    cursors.set(token, { captureId: capture.id, offset, createdAt: Date.now() })
    return token
  }

  function storeCapture(capture: ReadPageCapture): void {
    captures.set(capture.id, capture)
    purgeExpired(Date.now())
    enforceLimits()
  }

  async function probePage(
    tabId: number,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<{
    isPdf: boolean
    url: string
    contentType: string
    hidden: boolean
  }> {
    const { value } = await evaluateInTabContext<{
      contentType?: string
      url?: string
      hasPdfEmbed?: boolean
      hidden?: boolean
    }>(
      tabId,
      `(() => {
        let hasPdfEmbed = false;
        try {
          hasPdfEmbed = !!document.querySelector('embed[type="application/pdf"]');
        } catch (error) {
          hasPdfEmbed = false;
        }
        return {
          contentType: document.contentType || '',
          url: (location && location.href) || '',
          hasPdfEmbed,
          hidden: document.hidden === true
        };
      })()`,
      withFrameSelectorOptions(frameSelector, {
        timeoutMs: READ_PAGE_PROBE_TIMEOUT_MS,
        ...(context ? { commandContext: context } : {}),
      }),
    )
    const contentType = String(value?.contentType || '')
    return {
      isPdf: contentType === 'application/pdf' || value?.hasPdfEmbed === true,
      url: String(value?.url || ''),
      contentType,
      hidden: value?.hidden === true,
    }
  }

  async function scanDom(
    tabId: number,
    frameSelector: FrameSelector,
    options: { maxScreens: number; timeoutMs: number },
    context?: CommandExecutionContext,
  ): Promise<ReadPageScanResult> {
    const scanOptions = {
      maxScreens: options.maxScreens,
      timeoutMs: options.timeoutMs,
      captureLimit: READ_PAGE_CAPTURE_LIMIT_CHARS,
      stepRatio: READ_PAGE_SCROLL_STEP_RATIO,
      settleMs: 120,
    }
    const { value } = await evaluateWithPageCancellation<ReadPageScanResult>({
      evaluateInTabContext,
      tabId,
      frameSelector,
      ...(context ? { context } : {}),
      buildExpression: (operationId) => `(async () => {
        const env = {
          document,
          window,
          // 用 getter 实时读取：扫描途中发生跳转时必须能看到新的 location。
          location: { get href() { return (location && location.href) || '' } },
          now: () => Date.now(),
          sleep: (ms) => sleepWithPageCancellation(${JSON.stringify(operationId)}, ms),
          throwIfCancelled: () => throwIfPageCancelled(${JSON.stringify(operationId)})
        };
${READ_PAGE_SCAN_HELPERS_SOURCE}
        return await scanPageText(env, ${JSON.stringify(scanOptions)});
      })()`,
      // 页内 deadline 先到期，evaluate 留出余量把部分结果带回来。
      options: { timeoutMs: options.timeoutMs + READ_PAGE_EVALUATE_ALLOWANCE_MS },
    })
    return (
      value ?? {
        text: '',
        screens: 0,
        scrollHeight: 0,
        complete: false,
        stopReason: 'noText',
        backgroundTab: false,
        documentStatus: 'unknown',
        url: '',
      }
    )
  }

  async function readPdfPage(
    tabId: number,
    tabUrl: string,
    frameSelector: FrameSelector,
    options: { timeoutMs: number },
    context?: CommandExecutionContext,
  ): Promise<{
    status: ReadPagePdfStatus
    text: string
    pages: number
    pagesRead: number
    truncated: boolean
    timedOut: boolean
    reason?: string
    documentChanged: boolean
  }> {
    context?.throwIfCancelled()
    let frameSrc: string | null = null
    if (typeof frameSelector === 'string' && frameSelector.trim()) {
      const frame = await resolveFrameTarget(tabId, frameSelector)
      context?.throwIfCancelled()
      frameSrc = frame.src ?? null
    }
    return await pdf.readPdf({
      tabId,
      frameSelector: typeof frameSelector === 'string' ? frameSelector : null,
      frameSrc,
      tabUrl,
      remainingMs: options.timeoutMs,
      maxPages: READ_PAGE_PDF_MAX_PAGES,
      captureLimit: READ_PAGE_CAPTURE_LIMIT_CHARS,
    })
  }

  async function readPage(
    tabId: TabInput,
    options: ReadPageOptions = {},
    frameSelector: FrameSelector = null,
    context?: CommandExecutionContext,
  ): Promise<ReadPageResult> {
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    const pageEpoch = getPageEpoch(state, tab.id)
    const frameKey = frameKeyOf(frameSelector)
    const maxChars = normalizeReadPageMaxChars(options.maxChars)
    purgeExpired(Date.now())

    if (options.cursor) {
      return await resumeCapture(
        tab.id,
        frameKey,
        options.cursor,
        maxChars,
        options.includeCapturedText === true,
        context,
      )
    }

    const timeoutMs = normalizeReadPageTimeoutMs(options.timeoutMs)
    const maxScreens = normalizeReadPageMaxScreens(options.maxScreens)
    const probe = await probePage(tab.id, frameSelector, context)
    context?.throwIfCancelled()

    let capture: ReadPageCapture
    if (probe.isPdf) {
      context?.throwIfCancelled()
      const outcome = await readPdfPage(
        tab.id,
        String(tab.url || ''),
        frameSelector,
        { timeoutMs },
        context,
      )
      context?.throwIfCancelled()
      const stopReason: ReadPageStopReason = outcome.documentChanged
        ? 'documentChanged'
        : outcome.timedOut
          ? 'budgetExhausted'
          : outcome.truncated
            ? 'captureLimit'
            : outcome.status === 'ok'
              ? 'complete'
              : outcome.status === 'loading'
                ? 'stalled'
                : 'noText'
      const note =
        outcome.status === 'no_text'
          ? 'This PDF has no text layer. Run OCR outside autobrowser; it never OCRs or unlocks documents on its own.'
          : outcome.reason
      capture = {
        id: crypto.randomUUID(),
        tabId: tab.id,
        frameKey,
        pageEpoch,
        tabUrl: String(tab.url || ''),
        capturedText: outcome.text || '',
        totalChars: (outcome.text || '').length,
        complete:
          outcome.status === 'ok' &&
          !outcome.truncated &&
          !outcome.timedOut &&
          !outcome.documentChanged,
        stopReason,
        strategy: 'pdf',
        screens: 0,
        scrollHeight: 0,
        backgroundTab: probe.hidden,
        documentStatus: outcome.documentChanged ? 'changed' : 'stable',
        pdfStatus: outcome.status,
        pages: outcome.pages,
        pagesRead: outcome.pagesRead,
        ...(note ? { note } : {}),
        createdAt: Date.now(),
      }
    } else {
      const scan = await scanDom(tab.id, frameSelector, { maxScreens, timeoutMs }, context)
      context?.throwIfCancelled()
      capture = {
        id: crypto.randomUUID(),
        tabId: tab.id,
        frameKey,
        pageEpoch,
        tabUrl: String(tab.url || ''),
        capturedText: scan.text,
        totalChars: scan.text.length,
        complete: scan.complete,
        stopReason: scan.stopReason,
        strategy: 'dom',
        screens: scan.screens,
        scrollHeight: scan.scrollHeight,
        backgroundTab: scan.backgroundTab,
        documentStatus: scan.documentStatus,
        createdAt: Date.now(),
      }
    }

    storeCapture(capture)
    return await deliverCapture(capture, 0, maxChars, options.includeCapturedText === true)
  }

  async function resumeCapture(
    tabId: number,
    frameKey: string,
    token: string,
    maxChars: number,
    includeCapturedText: boolean,
    context?: CommandExecutionContext,
  ): Promise<ReadPageResult> {
    const record = cursors.get(token)
    const capture = record ? captures.get(record.captureId) : undefined
    if (!record || !capture) {
      throw createStaleCursorError('the capture expired or was evicted')
    }
    if (capture.tabId !== tabId) {
      throw createStaleCursorError('the cursor belongs to another tab')
    }
    if (capture.frameKey !== frameKey) {
      throw createStaleCursorError('the cursor belongs to another frame')
    }
    const currentEpoch = getPageEpoch(state, tabId)
    if (capture.pageEpoch !== currentEpoch) {
      throw createStaleCursorError('the page changed since the capture')
    }
    const currentTabUrl = String((await getTargetTab(tabId)).url || '')
    context?.throwIfCancelled()
    if (capture.tabUrl && currentTabUrl && capture.tabUrl !== currentTabUrl) {
      throw createStaleCursorError('the page URL changed since the capture')
    }
    return await deliverCapture(capture, record.offset, maxChars, includeCapturedText)
  }

  async function deliverCapture(
    capture: ReadPageCapture,
    offset: number,
    maxChars: number,
    includeCapturedText: boolean,
  ): Promise<ReadPageResult> {
    const text = sliceReadPageText(capture.capturedText, offset, maxChars)
    const nextOffset = offset + text.length
    const hasMore = nextOffset < capture.capturedText.length
    if (!text && hasMore) {
      // 还有文本，但当前 maxChars 连一个完整码点都放不下（例如 maxChars=1 遇到代理对）。
      // 返回空分片会让调用方拿到一个永远前进不了的游标，直接报错更诚实。
      throw createReadPageMaxCharsError(maxChars)
    }
    const resumable = isReadPageResumable(capture.stopReason)
    const nextCursor = hasMore && resumable ? issueCursor(capture, nextOffset) : undefined
    const result: ReadPageResult = {
      text,
      url: capture.tabUrl,
      strategy: capture.strategy,
      chars: text.length,
      totalChars: capture.totalChars,
      complete: capture.complete,
      truncated: hasMore,
      ...(nextCursor ? { nextCursor } : {}),
      stopReason: capture.stopReason,
      screens: capture.screens,
      scrollHeight: capture.scrollHeight,
      backgroundTab: capture.backgroundTab,
      documentStatus: capture.documentStatus,
      ...(capture.pdfStatus ? { pdfStatus: capture.pdfStatus } : {}),
      ...(capture.pages !== undefined ? { pages: capture.pages } : {}),
      ...(capture.pagesRead !== undefined ? { pagesRead: capture.pagesRead } : {}),
      ...(capture.note ? { note: capture.note } : {}),
      ...(includeCapturedText ? { capturedText: capture.capturedText } : {}),
    }
    return result
  }

  return { readPage }
}
