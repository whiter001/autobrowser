import { describe, expect, test } from 'bun:test'
import {
  CLICK_DOWNLOAD_BURST_GAP_MS,
  CLICK_DOWNLOAD_RECENT_MS,
  CLICK_DOWNLOAD_WINDOW_MS,
  buildAutomaticDownloadsGrantCommand,
  buildAutomaticDownloadsResetCommand,
  buildDownloadBlockedSuggestion,
  buildDownloadExpectedAutoDownloadHint,
  createClickDownloadTracker,
  originFromUrl,
  quoteShellArg,
  type ClickDownloadObservation,
  type ClickDownloadRecordLike,
} from '../extension/background/click-download-tracker.js'

const ORIGIN = 'https://example.com'

function createHarness() {
  let now = 1_000_000
  const tracker = createClickDownloadTracker({ now: () => now })
  const observe = (overrides: Partial<ClickDownloadObservation> = {}) =>
    tracker.observeClick({
      tabId: 1,
      origin: ORIGIN,
      navigated: false,
      newTabOpened: false,
      newDownloads: [],
      ...overrides,
    })
  const blobDownload = (id: number): ClickDownloadRecordLike => ({
    id,
    url: `blob:${ORIGIN}/export-${id}`,
  })
  return {
    observe,
    blobDownload,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('click download tracker', () => {
  test('records a blob download from a new browser download record', () => {
    const h = createHarness()

    expect(h.observe({ newDownloads: [h.blobDownload(1)] })).toEqual({
      blobDownload: true,
      hasNewBrowserDownload: true,
      blockedPossible: false,
    })
  })

  test('does not count a non-blob browser download as a Blob export', () => {
    const h = createHarness()

    expect(
      h.observe({
        newDownloads: [{ id: 2, url: `${ORIGIN}/book.epub` }],
      }),
    ).toEqual({
      blobDownload: false,
      hasNewBrowserDownload: true,
      blockedPossible: false,
    })
  })

  test('treats a blob link click without a browser download as a blob attempt only', () => {
    const h = createHarness()

    expect(h.observe({ downloadUrl: `blob:${ORIGIN}/export-1` })).toEqual({
      blobDownload: true,
      hasNewBrowserDownload: false,
      blockedPossible: false,
    })
  })

  test('treats browserDownloadId pointing at a new download as a new browser download', () => {
    const h = createHarness()

    expect(h.observe({ browserDownloadId: 7, downloadUrl: `blob:${ORIGIN}/export-1` })).toEqual({
      blobDownload: true,
      hasNewBrowserDownload: true,
      blockedPossible: false,
    })
  })

  test('flags a quiet click after two rapid Blob exports as possibly blocked', () => {
    const h = createHarness()

    expect(h.observe({ newDownloads: [h.blobDownload(1)] }).blockedPossible).toBe(false)
    h.advance(150)
    expect(h.observe({ newDownloads: [h.blobDownload(2)] }).blockedPossible).toBe(false)
    h.advance(150)

    expect(h.observe()).toEqual({
      blobDownload: false,
      hasNewBrowserDownload: false,
      blockedPossible: true,
      recentBlobDownloadCount: 2,
    })
  })

  test('counts two blob records produced by one click as the burst', () => {
    const h = createHarness()

    expect(
      h.observe({ newDownloads: [h.blobDownload(1), h.blobDownload(2)] }).blockedPossible,
    ).toBe(false)
    h.advance(150)

    expect(h.observe()).toMatchObject({
      blockedPossible: true,
      recentBlobDownloadCount: 2,
    })
  })

  test('flags the very next quiet click after a single Blob export as possibly blocked', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)

    // Edge 在默认 ask 下第 2 次程序化下载就会被拦截：只有 1 次成功记录也必须报警
    expect(h.observe()).toEqual({
      blobDownload: false,
      hasNewBrowserDownload: false,
      blockedPossible: true,
      recentBlobDownloadCount: 1,
    })
  })

  test('keeps flagging consecutive quiet clicks until the Blob chain window expires', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)
    expect(h.observe().blockedPossible).toBe(true)
    h.advance(150)
    expect(h.observe().blockedPossible).toBe(true)

    h.advance(CLICK_DOWNLOAD_RECENT_MS)
    expect(h.observe().blockedPossible).toBe(false)
  })

  test('does not flag after navigation, a new tab, or a non-blob download breaks the chain', () => {
    const interruptions: Array<Partial<ClickDownloadObservation>> = [
      { navigated: true },
      { newTabOpened: true },
      { newDownloads: [{ id: 9, url: `${ORIGIN}/other.txt` }] },
    ]

    for (const interruption of interruptions) {
      const h = createHarness()
      h.observe({ newDownloads: [h.blobDownload(1)] })
      h.advance(150)
      expect(h.observe(interruption).blockedPossible).toBe(false)
      h.advance(150)
      expect(h.observe().blockedPossible).toBe(false)
    }
  })

  test('does not flag when the latest Blob export is older than the recent window', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)
    h.observe({ newDownloads: [h.blobDownload(2)] })
    h.advance(CLICK_DOWNLOAD_RECENT_MS + 1)

    expect(h.observe().blockedPossible).toBe(false)
  })

  test('flags a quiet click while the latest Blob export is within the 60s chain window', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    // 相邻导出间隔超过原高密度阈值 30s，但最近一次导出仍在 60s 连续导出链窗口内
    h.advance(CLICK_DOWNLOAD_BURST_GAP_MS)
    h.observe({ newDownloads: [h.blobDownload(2)] })
    h.advance(150)

    expect(h.observe()).toEqual({
      blobDownload: false,
      hasNewBrowserDownload: false,
      blockedPossible: true,
      recentBlobDownloadCount: 2,
    })
  })

  test('expires the sliding window and restarts counting', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)
    h.observe({ newDownloads: [h.blobDownload(2)] })
    h.advance(CLICK_DOWNLOAD_WINDOW_MS + 1)

    expect(h.observe().blockedPossible).toBe(false)

    // 旧窗口的记录已被裁剪：新的 Blob 导出重新建立连续导出链，计数从 1 开始
    h.observe({ newDownloads: [h.blobDownload(3)] })
    h.advance(150)
    expect(h.observe()).toEqual({
      blobDownload: false,
      hasNewBrowserDownload: false,
      blockedPossible: true,
      recentBlobDownloadCount: 1,
    })
  })

  test('does not flag a navigated click, a new-tab click, or a click with a new download', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)
    h.observe({ newDownloads: [h.blobDownload(2)] })
    h.advance(150)

    expect(h.observe({ navigated: true }).blockedPossible).toBe(false)
    expect(h.observe({ newTabOpened: true }).blockedPossible).toBe(false)
    expect(
      h.observe({ newDownloads: [{ id: 3, url: `${ORIGIN}/other.txt` }] }).blockedPossible,
    ).toBe(false)
    expect(h.observe().blockedPossible).toBe(true)
  })

  test('isolates Blob download history by tab and origin', () => {
    const h = createHarness()

    h.observe({ newDownloads: [h.blobDownload(1)] })
    h.advance(150)
    h.observe({ newDownloads: [h.blobDownload(2)] })
    h.advance(150)

    expect(h.observe({ origin: 'https://other.example' }).blockedPossible).toBe(false)
    expect(h.observe({ tabId: 2 }).blockedPossible).toBe(false)
    expect(h.observe({ origin: null }).blockedPossible).toBe(false)
    expect(h.observe().blockedPossible).toBe(true)
  })

  test('keeps independent state for separate tracker instances', () => {
    const first = createHarness()
    const second = createHarness()

    first.observe({ newDownloads: [first.blobDownload(1)] })
    first.advance(150)
    first.observe({ newDownloads: [first.blobDownload(2)] })
    first.advance(150)

    expect(first.observe().blockedPossible).toBe(true)
    expect(second.observe().blockedPossible).toBe(false)
  })
})

describe('click download suggestion helpers', () => {
  test('normalizes only http(s) URLs into origins', () => {
    expect(originFromUrl('https://example.com:8443/path?q=1')).toBe('https://example.com:8443')
    expect(originFromUrl('http://example.com/')).toBe('http://example.com')
    expect(originFromUrl('chrome://extensions')).toBeNull()
    expect(originFromUrl('blob:https://example.com/uuid')).toBeNull()
    expect(originFromUrl('about:blank')).toBeNull()
    expect(originFromUrl('not a url')).toBeNull()
    expect(originFromUrl(null)).toBeNull()
  })

  test('quotes origins for copy-paste execution', () => {
    expect(quoteShellArg('https://example.com')).toBe("'https://example.com'")
    expect(quoteShellArg("a'b")).toBe("'a'\\''b'")
  })

  test('builds precise automaticDownloads grant and reset commands', () => {
    expect(buildAutomaticDownloadsGrantCommand('https://example.com')).toBe(
      "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
    )
    expect(buildAutomaticDownloadsResetCommand('https://example.com')).toBe(
      "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
    )
  })

  test('blocked suggestion explains the inference and gives executable commands', () => {
    const suggestion = buildDownloadBlockedSuggestion('https://example.com')

    expect(suggestion).toContain('Multiple Blob exports')
    expect(suggestion).toContain('no browser download record')
    expect(suggestion).toContain('multi-file automatic download protection')
    expect(suggestion).toContain(
      "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
    )
    expect(suggestion).toContain(
      "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
    )
  })

  test('blocked suggestion falls back to a generic hint for non-http(s) origins', () => {
    const suggestion = buildDownloadBlockedSuggestion(null)

    expect(suggestion).toContain('not http(s)')
    expect(suggestion).toContain('automaticDownloads --grant --origin <origin>')
    expect(suggestion).toContain('automaticDownloads --reset --origin <origin>')
    expect(suggestion).not.toContain("--origin '")
  })

  test('downloadExpected hint appends commands only for http(s) origins', () => {
    const hint = buildDownloadExpectedAutoDownloadHint('https://example.com')

    expect(hint).toContain(
      "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
    )
    expect(hint).toContain(
      "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
    )
    expect(buildDownloadExpectedAutoDownloadHint('chrome://extensions')).toBe('')
    expect(buildDownloadExpectedAutoDownloadHint(null)).toBe('')
  })
})
