import { toTextValue } from '../../src/core/text.js'
import {
  CLICK_DOWNLOAD_BURST_GAP_MS as BURST_GAP_MS,
  CLICK_DOWNLOAD_RECENT_WINDOW_MS,
  CLICK_DOWNLOAD_TRACKING_WINDOW_MS,
} from '../../src/core/timeouts.js'

// 多文件自动下载保护静默拦截的判定参数：
// - 滑动窗口保留近期成功 Blob 下载，窗口过期后重新计数，避免很久以前的导出影响后续普通点击；
// - 最近一次成功 Blob 下载必须发生在 RECENT_MS 内，且最近两次成功 Blob 下载间隔小于
//   BURST_GAP_MS，才算「高密度连续导出」；导出按钮之间的普通点击不会因为很早的导出被误报。
export const CLICK_DOWNLOAD_WINDOW_MS = CLICK_DOWNLOAD_TRACKING_WINDOW_MS
export const CLICK_DOWNLOAD_RECENT_MS = CLICK_DOWNLOAD_RECENT_WINDOW_MS
export const CLICK_DOWNLOAD_BURST_GAP_MS = BURST_GAP_MS
export const CLICK_DOWNLOAD_MIN_BLOB_DOWNLOADS = 2

/** 只读取下载记录里判定需要的字段，避免 tracker 依赖 chrome API 或完整 DownloadRecord。 */
export interface ClickDownloadRecordLike {
  id?: number | undefined
  url?: string | undefined
}

export interface ClickDownloadObservation {
  tabId: number
  /** 当前页面 origin（仅 http/https 时为字符串）；与 tabId 一起作为历史 key，避免导航到别的站点后沿用旧计数。 */
  origin?: string | null | undefined
  navigated: boolean
  newTabOpened: boolean
  /** 本次点击期间 chrome.downloads 缓冲新增的记录（调用方按 previousDownloads 差集计算）。 */
  newDownloads?: readonly ClickDownloadRecordLike[] | undefined
  /** 本次点击的目标链接/证据里的下载 URL，可能以 blob: 开头。 */
  downloadUrl?: string | undefined
  /** clickDownloadEvidence 识别到的新浏览器下载 id（对应 newDownloads 中的记录）。 */
  browserDownloadId?: number | undefined
}

export interface ClickDownloadAssessment {
  /**
   * 本次点击是否产生了 blob: 下载：新增下载 URL 或点击目标/证据 URL 以 blob: 开头，
   * 或 browserDownloadId 指向本次新增下载记录。没有浏览器下载记录但链接是 blob: 时只算
   * 「尝试」——blocked 判定仍要求 hasNewBrowserDownload，不把被拦截的点击当成成功。
   */
  blobDownload: boolean
  /** 本次点击是否有新的浏览器下载记录（chrome.downloads 增量或 browserDownloadId 指向新下载）。 */
  hasNewBrowserDownload: boolean
  /** 是否判定为疑似被 Edge/Chrome 多文件自动下载保护静默拦截。 */
  blockedPossible: boolean
  /** 触发拦截判定时，滑动窗口内此前成功记录的 Blob 下载次数。 */
  recentBlobDownloadCount?: number | undefined
}

export interface ClickDownloadTracker {
  observeClick: (observation: ClickDownloadObservation) => ClickDownloadAssessment
}

interface TrackerEntry {
  /** 成功产生浏览器下载记录的 Blob 下载时间戳（毫秒，升序）。 */
  blobDownloads: number[]
  /**
   * 连续导出链锚点：最近一次成功 Blob 下载的时间戳；链被其它已确认下载、导航或新标签打断时置 null。
   * 与 blobDownloads 分开存：blobDownloads 保留原「近期高密度 >=2 次 Blob 导出」判定所需的历史。
   */
  blobChainAt: number | null
}

/** 仅把 http/https URL 归一化成 origin；chrome://、about:、blob:、file: 等返回 null。 */
export function originFromUrl(url: unknown): string | null {
  const text = toTextValue(url).trim()
  if (!text) return null
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

/** 单引号包裹参数，保证提示里的命令可直接复制执行；origin 本身只有协议/主机/端口，仍做转义兜底。 */
export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildAutomaticDownloadsGrantCommand(origin: string): string {
  return `autobrowser set permission automaticDownloads --grant --origin ${quoteShellArg(origin)}`
}

export function buildAutomaticDownloadsResetCommand(origin: string): string {
  return `autobrowser set permission automaticDownloads --reset --origin ${quoteShellArg(origin)}`
}

/** 静默拦截提示：明确说明推断依据，并给出可复制的放行与恢复命令；非 http(s) 只给通用指引。 */
export function buildDownloadBlockedSuggestion(origin: string | null | undefined): string {
  const safeOrigin = originFromUrl(origin)
  const summary =
    'Multiple Blob exports from this page succeeded earlier, but this click produced no browser download record: Edge/Chrome multi-file automatic download protection may have silently blocked it.'
  if (!safeOrigin) {
    return `${summary} This page origin is not http(s), so automaticDownloads must be allowed manually for its origin: run autobrowser set permission automaticDownloads --grant --origin <origin> to allow it, then autobrowser set permission automaticDownloads --reset --origin <origin> to restore the default prompt.`
  }
  return `${summary} Run ${buildAutomaticDownloadsGrantCommand(safeOrigin)} to allow automatic downloads for this origin, then run ${buildAutomaticDownloadsResetCommand(safeOrigin)} to restore the default prompt.`
}

/** downloadExpected 场景的补充提示：连续自动导出可能被拦截时给出放行/恢复命令。 */
export function buildDownloadExpectedAutoDownloadHint(origin: string | null | undefined): string {
  const safeOrigin = originFromUrl(origin)
  if (!safeOrigin) return ''
  return ` If this page exports files through repeated automatic Blob downloads that were silently blocked, run ${buildAutomaticDownloadsGrantCommand(safeOrigin)} to allow automatic downloads for this origin, then run ${buildAutomaticDownloadsResetCommand(safeOrigin)} to restore the default prompt.`
}

const isBlobUrl = (value: unknown): boolean =>
  typeof value === 'string' && value.startsWith('blob:')

/**
 * 纯逻辑的点击下载 tracker：按 tabId + origin 记录近期成功的 Blob 下载，并判定
 * 「高密度连续 Blob 导出后紧接的无下载点击」是否疑似被多文件自动下载保护静默拦截。
 *
 * 只在闭包内持有状态，不读写 chrome API 或模块级可变状态；时钟可注入便于单测。
 */
export function createClickDownloadTracker(
  options: { now?: () => number } = {},
): ClickDownloadTracker {
  const now = options.now ?? Date.now
  const entries = new Map<string, TrackerEntry>()

  function trackerKey(tabId: number, origin: string | null | undefined): string {
    return `${tabId}:${toTextValue(origin)}`
  }

  // 长期运行时 tab/origin 组合可能累积；只在超过阈值时清扫过期条目，平时只裁剪当前 key。
  function pruneExpiredEntries(at: number): void {
    const cutoff = at - CLICK_DOWNLOAD_WINDOW_MS
    for (const [key, entry] of entries) {
      const kept = entry.blobDownloads.filter((time) => time >= cutoff)
      const chain =
        entry.blobChainAt !== null &&
        at >= entry.blobChainAt &&
        at - entry.blobChainAt <= CLICK_DOWNLOAD_RECENT_MS
          ? entry.blobChainAt
          : null
      if (kept.length === 0 && chain === null) entries.delete(key)
      else if (kept.length !== entry.blobDownloads.length || chain !== entry.blobChainAt) {
        entries.set(key, { blobDownloads: kept, blobChainAt: chain })
      }
    }
  }

  function observeClick(observation: ClickDownloadObservation): ClickDownloadAssessment {
    const at = now()
    const key = trackerKey(observation.tabId, observation.origin)
    const newDownloads = observation.newDownloads ?? []
    const hasNewBrowserDownload =
      newDownloads.length > 0 ||
      // 兼容调用方只拿到 downloadEvidence.browserDownloadId 的情况：它对应一条新下载记录
      typeof observation.browserDownloadId === 'number'

    const blobUrls = newDownloads.filter((item) => isBlobUrl(item.url))
    const blobDownload =
      blobUrls.length > 0 ||
      isBlobUrl(observation.downloadUrl) ||
      (typeof observation.browserDownloadId === 'number' &&
        newDownloads.some(
          (item) => item.id === observation.browserDownloadId && isBlobUrl(item.url),
        ))

    const cutoff = at - CLICK_DOWNLOAD_WINDOW_MS
    const entry = entries.get(key)
    const recentBlobDownloads = (entry?.blobDownloads ?? []).filter((time) => time >= cutoff)
    // 连续导出链：最近一次成功 Blob 下载仍在 RECENT_MS 内才算有效；时钟回拨时按过期处理。
    const chainBlobAt =
      entry !== undefined &&
      entry.blobChainAt !== null &&
      at >= entry.blobChainAt &&
      at - entry.blobChainAt <= CLICK_DOWNLOAD_RECENT_MS
        ? entry.blobChainAt
        : null
    const quietClick = !observation.navigated && !observation.newTabOpened && !hasNewBrowserDownload

    let blockedPossible = false
    // 触发前提：本次点击是「安静」点击——没导航、没开新标签、没有任何新的浏览器下载记录。
    // 规则一（原逻辑）：窗口内此前已有 >=2 次成功 Blob 下载、最近一次在 RECENT_MS 内、且最近两次
    // 成功 Blob 下载间隔 < BURST_GAP_MS。
    // 规则二（紧邻链）：最近一次成功 Blob 下载后的 RECENT_MS 窗口内，连续出现的安静点击都报警；
    // Edge 在 ask 下第 2 次程序化下载就会拦截，只有 1 次成功记录也必须能提示放行。
    if (quietClick) {
      const latest = recentBlobDownloads.at(-1)
      const previous = recentBlobDownloads.at(-2)
      const highDensityBlocked =
        latest !== undefined &&
        previous !== undefined &&
        recentBlobDownloads.length >= CLICK_DOWNLOAD_MIN_BLOB_DOWNLOADS &&
        at >= latest &&
        at - latest <= CLICK_DOWNLOAD_RECENT_MS &&
        latest - previous < CLICK_DOWNLOAD_BURST_GAP_MS
      const chainBlocked = chainBlobAt !== null
      blockedPossible = highDensityBlocked || chainBlocked
    }

    const blobDownloadConfirmed = hasNewBrowserDownload && blobDownload
    let nextBlobDownloads = recentBlobDownloads
    let nextChain: number | null = entry?.blobChainAt ?? null
    if (blobDownloadConfirmed) {
      // 一次点击可能触发多条 Blob 下载记录：按记录数写入同一时间戳，让下一次点击能命中 >=2 次条件；
      // 同时把连续导出链锚点推进到本次点击，下一次安静点击即可在 60s 内触发提示。
      const recordCount = Math.max(1, blobUrls.length)
      nextBlobDownloads = [...recentBlobDownloads]
      for (let index = 0; index < recordCount; index += 1) nextBlobDownloads.push(at)
      nextChain = at
    } else if (hasNewBrowserDownload || observation.navigated || observation.newTabOpened) {
      // 本次点击有非 Blob 的新下载、导航或新标签：打断连续导出链，避免下一次拿陈旧的成功记录误报。
      nextChain = null
    } else if (
      nextChain !== null &&
      (at < nextChain || at - nextChain > CLICK_DOWNLOAD_RECENT_MS)
    ) {
      // 安静点击不打断链：窗口内连续无下载点击继续报警；超过 RECENT_MS 后清理过期链。
      nextChain = null
    }

    if (nextBlobDownloads.length > 0 || nextChain !== null) {
      entries.set(key, { blobDownloads: nextBlobDownloads, blobChainAt: nextChain })
    } else {
      entries.delete(key)
    }

    if (entries.size > 64) pruneExpiredEntries(at)

    return {
      blobDownload,
      hasNewBrowserDownload,
      blockedPossible,
      ...(blockedPossible ? { recentBlobDownloadCount: recentBlobDownloads.length } : {}),
    }
  }

  return { observeClick }
}
