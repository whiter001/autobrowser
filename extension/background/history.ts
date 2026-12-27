import { parseHistoryTimeMs } from '../../src/core/history-time.js'
import { createCodedError } from './errors.js'
import { paginateList } from './pagination.js'

/**
 * 历史记录域：读取与搜索 Chrome 历史记录（chrome.history），以及查询单个 URL 的访问明细。
 *
 * API 抽成接口后单测可以注入内存假实现；条目按 URL 唯一，访问明细按 visit id 区分，
 * 跨操作都用 URL 定位。
 */
export interface HistoryApi {
  search: (query: chrome.history.HistoryQuery) => Promise<chrome.history.HistoryItem[]>
  getVisits: (details: chrome.history.UrlDetails) => Promise<chrome.history.VisitItem[]>
  deleteUrl: (details: chrome.history.UrlDetails) => Promise<void>
}

export interface HistoryEntry {
  url: string
  title: string
  lastVisitTime: number | null
  lastVisitIso: string | null
  visitCount: number
  typedCount: number
}

export interface HistoryVisit {
  id: string
  visitTime: number | null
  visitTimeIso: string | null
  referringVisitId: string
  transition: string
}

export interface HistoryPagination {
  pageIdx?: number | undefined
  pageSize?: number | undefined
  limit?: number | undefined
  cursor?: string | undefined
}

export interface HistoryTimeRange {
  startTime?: string | number | undefined
  endTime?: string | number | undefined
}

export interface HistoryListResult {
  entries: HistoryEntry[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
}

export interface HistoryVisitsResult {
  url: string
  visits: HistoryVisit[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
}

export interface HistoryDeleteResult {
  deleted: true
  url: string
  visitCountBeforeDelete: number
  remainingVisits: number | null
  warning?: string
}

export interface HistoryDomain {
  list: (options: HistoryTimeRange, pagination: HistoryPagination) => Promise<HistoryListResult>
  search: (
    options: { query: string } & HistoryTimeRange,
    pagination: HistoryPagination,
  ) => Promise<HistoryListResult>
  visits: (url: string, pagination: HistoryPagination) => Promise<HistoryVisitsResult>
  deleteUrl: (url: string) => Promise<HistoryDeleteResult>
}

const DEFAULT_PAGE_SIZE = 20
const MAX_LIMIT_PAGE_SIZE = 100
const LEGACY_MAX_PAGE_SIZE = 200
const MIN_SEARCH_WINDOW = 10_000
const MAX_SEARCH_WINDOW_CAP = 500_000
const ISO_EXAMPLE = '2026-12-01T00:00:00Z'

/** 扩展未声明 history 权限（或尚未接受授权）时 chrome.history 不存在。 */
function requireHistoryApi(): HistoryApi {
  if (typeof chrome === 'undefined' || !chrome.history) {
    throw createCodedError(
      'the history API is unavailable: the extension does not hold the "history" permission',
      'HISTORY_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "history" permission in the prompt, then retry. Until then keep using autobrowser for everything else.',
        details: { permission: 'history' },
      },
    )
  }

  return {
    search: async (query: chrome.history.HistoryQuery) => await chrome.history.search(query),
    getVisits: async (details: chrome.history.UrlDetails) =>
      await chrome.history.getVisits(details),
    deleteUrl: async (details: chrome.history.UrlDetails) => {
      await chrome.history.deleteUrl(details)
    },
  }
}

function invalidTimeError(field: 'startTime' | 'endTime', value: unknown, reason: string) {
  return createCodedError(`history ${field} ${reason}`, 'INVALID_COMMAND_ARGS', {
    suggestedAction: `Pass ${field} as an ISO 8601 timestamp (for example ${ISO_EXAMPLE}) or as epoch milliseconds.`,
    details: { field, value },
  })
}

/**
 * 时间解析统一委托 core/history-time（与协议校验器共用同一规则），
 * 这里只把失败结果包装成扩展域的 INVALID_COMMAND_ARGS。
 */
function normalizeTime(value: string | number, field: 'startTime' | 'endTime'): number {
  const parsed = parseHistoryTimeMs(value)
  if (!parsed.ok) throw invalidTimeError(field, value, parsed.reason)
  if (parsed.ms === undefined) throw invalidTimeError(field, value, 'must be provided')
  return parsed.ms
}

interface NormalizedTimeRange {
  startTime?: number
  endTime?: number
}

function normalizeTimeRange(options: HistoryTimeRange): NormalizedTimeRange {
  const startTime =
    options.startTime !== undefined ? normalizeTime(options.startTime, 'startTime') : undefined
  const endTime =
    options.endTime !== undefined ? normalizeTime(options.endTime, 'endTime') : undefined
  if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
    throw createCodedError('history startTime must not be after endTime', 'INVALID_COMMAND_ARGS', {
      suggestedAction: `Pass startTime earlier than or equal to endTime using ISO 8601 (for example ${ISO_EXAMPLE}) or epoch milliseconds.`,
      details: { field: 'startTime', startTime, endTime },
    })
  }
  return {
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
  }
}

/**
 * 有效页大小必须与 pagination.ts 的 paginateList 内部 size 规则完全一致：
 * 传了 limit 时上限 100；只有 pageSize 时沿用旧版上限 200；都未传默认 20。
 */
function effectivePageSize(pagination: HistoryPagination): number {
  const value = pagination.limit ?? pagination.pageSize
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PAGE_SIZE
  const maximum = pagination.limit !== undefined ? MAX_LIMIT_PAGE_SIZE : LEGACY_MAX_PAGE_SIZE
  return Math.min(maximum, Math.max(1, Math.floor(value)))
}

/**
 * pageIdx 与 cursor 互斥：paginateList 只在 pageIdx !== 0 时拒绝组合，
 * 域入口与 paginateEntries/paginateVisits 都显式拦截 pageIdx:0 + cursor，
 * 直接调用 domain 的调用方也受保护。
 */
function assertExclusivePagination(pagination: HistoryPagination): void {
  if (pagination.cursor !== undefined && pagination.pageIdx !== undefined) {
    throw createCodedError('cursor cannot be combined with pageIdx', 'INVALID_COMMAND_ARGS', {
      suggestedAction: 'Pass either cursor or pageIdx for pagination, not both.',
      details: { field: 'pageIdx', pageIdx: pagination.pageIdx, cursor: pagination.cursor },
    })
  }
}

/**
 * 自适应扩展 chrome.history.search 的返回窗口，直到拿到完整匹配集（返回长度小于 maxResults）：
 * total 与 hasNextPage/nextCursor 因此由完整结果精确计算，cursor 续页不会在截断窗口处假死。
 * 达到硬上限仍被截断时直接报错，绝不回退第一页或虚报结束。
 */
async function searchAllEntries(
  historyApi: HistoryApi,
  text: string,
  timeRange: NormalizedTimeRange,
  pagination: HistoryPagination,
): Promise<chrome.history.HistoryItem[]> {
  const pageIdx = pagination.pageIdx ?? 0
  const initialWindow = (pageIdx + 1) * effectivePageSize(pagination) + 1
  // 初始窗口也必须落在硬上限内：超大 pageIdx（甚至直接调域时的 Infinity/NaN）不能透传成超大 maxResults 打给 Chrome。
  if (
    !Number.isSafeInteger(pageIdx) ||
    pageIdx < 0 ||
    !Number.isFinite(initialWindow) ||
    initialWindow > MAX_SEARCH_WINDOW_CAP
  ) {
    throw createCodedError(
      `history pageIdx must be a non-negative integer within the maximum query window of ${MAX_SEARCH_WINDOW_CAP} entries`,
      'INVALID_COMMAND_ARGS',
      {
        suggestedAction:
          'Use a smaller pageIdx, paginate forward with cursor from an earlier page, or narrow the time range with --start/--end.',
        details: { field: 'pageIdx', pageIdx, maxWindow: MAX_SEARCH_WINDOW_CAP },
      },
    )
  }
  let maxResults = Math.max(MIN_SEARCH_WINDOW, initialWindow)
  for (;;) {
    const raw = await historyApi.search({
      text,
      ...timeRange,
      maxResults,
    })
    if (raw.length < maxResults) return raw
    if (maxResults >= MAX_SEARCH_WINDOW_CAP) {
      throw createCodedError(
        `history query matched at least ${MAX_SEARCH_WINDOW_CAP} entries; refine the query before retrying`,
        'INVALID_COMMAND_ARGS',
        {
          suggestedAction:
            'Narrow the time range with --start/--end or use a more specific search keyword, then retry.',
          details: { maxResults },
        },
      )
    }
    maxResults = Math.min(MAX_SEARCH_WINDOW_CAP, maxResults * 2)
  }
}

function toIsoTime(value: number | null): string | null {
  if (value === null) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toHistoryEntry(item: chrome.history.HistoryItem): HistoryEntry {
  const lastVisitTime =
    typeof item.lastVisitTime === 'number' && Number.isFinite(item.lastVisitTime)
      ? item.lastVisitTime
      : null
  return {
    url: item.url ?? '',
    title: item.title ?? '',
    lastVisitTime,
    lastVisitIso: toIsoTime(lastVisitTime),
    visitCount: typeof item.visitCount === 'number' ? item.visitCount : 0,
    typedCount: typeof item.typedCount === 'number' ? item.typedCount : 0,
  }
}

function toHistoryVisit(item: chrome.history.VisitItem): HistoryVisit {
  const visitTime =
    typeof item.visitTime === 'number' && Number.isFinite(item.visitTime) ? item.visitTime : null
  return {
    id: item.id,
    visitTime,
    visitTimeIso: toIsoTime(visitTime),
    referringVisitId: item.referringVisitId,
    transition: item.transition,
  }
}

/** 列表稳定排序：按 lastVisitTime 降序（null 当 0），同时间再按 URL 字典序。 */
function sortEntries(entries: HistoryEntry[]): HistoryEntry[] {
  return [...entries].sort((left, right) => {
    const leftTime = left.lastVisitTime ?? 0
    const rightTime = right.lastVisitTime ?? 0
    if (leftTime !== rightTime) return rightTime - leftTime
    if (left.url === right.url) return 0
    return left.url < right.url ? -1 : 1
  })
}

/** 访问明细稳定排序：按 visitTime 降序（null 当 0），同时间再按 visit id 字典序。 */
function sortVisits(visits: HistoryVisit[]): HistoryVisit[] {
  return [...visits].sort((left, right) => {
    const leftTime = left.visitTime ?? 0
    const rightTime = right.visitTime ?? 0
    if (leftTime !== rightTime) return rightTime - leftTime
    if (left.id === right.id) return 0
    return left.id < right.id ? -1 : 1
  })
}

/**
 * 创建历史记录域。
 *
 * api 省略时走真实 chrome.history；权限缺失时抛 HISTORY_UNAVAILABLE，
 * 让 agent 知道是「没授权」而不是「没有历史记录」。
 */
export function createHistoryDomain(api?: HistoryApi): HistoryDomain {
  const resolveApi = (): HistoryApi => api ?? requireHistoryApi()

  function paginateEntries(
    entries: HistoryEntry[],
    pagination: HistoryPagination,
    queryKey: unknown,
  ): HistoryListResult {
    assertExclusivePagination(pagination)
    const sorted = sortEntries(entries)
    const { items, pagination: pageInfo } = paginateList(
      sorted,
      pagination.pageIdx,
      pagination.pageSize,
      {
        ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
        ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
        queryKey,
        getKey: (entry: HistoryEntry) => entry.url,
      },
    )
    return { entries: items, total: sorted.length, pagination: pageInfo }
  }

  function paginateVisits(
    url: string,
    visits: HistoryVisit[],
    pagination: HistoryPagination,
  ): HistoryVisitsResult {
    assertExclusivePagination(pagination)
    const sorted = sortVisits(visits)
    const { items, pagination: pageInfo } = paginateList(
      sorted,
      pagination.pageIdx,
      pagination.pageSize,
      {
        ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
        ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
        queryKey: { kind: 'visits', url },
        getKey: (visit: HistoryVisit) =>
          visit.visitTime === null ? visit.id : `${visit.id}:${visit.visitTime}`,
      },
    )
    return { url, visits: items, total: sorted.length, pagination: pageInfo }
  }

  return {
    list: async (options, pagination) => {
      assertExclusivePagination(pagination)
      const timeRange = normalizeTimeRange(options)
      const raw = await searchAllEntries(resolveApi(), '', timeRange, pagination)
      // 每次都以最后一轮 search 的完整结果重新生成条目，避免跨轮窗口累积重复项。
      // 指纹与过滤口径同源：时间用归一化后的毫秒数，ISO 与等价 epoch 输入可继续用同一个 cursor。
      return paginateEntries(raw.map(toHistoryEntry), pagination, {
        kind: 'list',
        ...timeRange,
      })
    },

    search: async (options, pagination) => {
      assertExclusivePagination(pagination)
      const query = options.query.trim()
      if (!query) {
        throw createCodedError('history search requires a query', 'INVALID_COMMAND_ARGS', {
          suggestedAction:
            'Pass a keyword to search titles and URLs, for example: autobrowser history search docs',
          details: { field: 'query', received: options.query },
        })
      }
      const timeRange = normalizeTimeRange(options)
      // chrome.history.search 自身按标题/URL 匹配 text，无需再在本地过滤。
      const raw = await searchAllEntries(resolveApi(), query, timeRange, pagination)
      // 指纹与查询口径同源：等价查询（大小写、首尾空格不同）必须能继续用同一个 cursor。
      return paginateEntries(raw.map(toHistoryEntry), pagination, {
        kind: 'search',
        query: query.toLowerCase(),
        ...timeRange,
      })
    },

    visits: async (url, pagination) => {
      assertExclusivePagination(pagination)
      const items = await resolveApi().getVisits({ url })
      return paginateVisits(url, items.map(toHistoryVisit), pagination)
    },

    deleteUrl: async (rawUrl) => {
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw createCodedError(
          'history delete requires a non-empty exact url',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Pass the exact full URL (including query and hash) from 'autobrowser history search'.",
            details: { field: 'url' },
          },
        )
      }
      const url = rawUrl.trim()

      // 删前存在性预查：Chrome history.deleteUrl 对不存在的 URL 静默成功，
      // 直接返回 ok 会误导调用方以为删掉了真实记录。只支持精确完整 URL、不做 --domain，
      // 避免一句话误删整个域名。
      let beforeVisits: chrome.history.VisitItem[]
      try {
        const raw = await resolveApi().getVisits({ url })
        beforeVisits = Array.isArray(raw) ? raw : []
      } catch (error) {
        if (hasStringCode(error)) throw error
        throw createCodedError(
          'failed to check history visits before delete',
          'HISTORY_DELETE_FAILED',
          {
            suggestedAction:
              'Nothing has been deleted yet: fix the history permission or environment issue, then retry.',
            details: { field: 'url', stage: 'precheck', reason: errorReason(error) },
          },
        )
      }
      if (beforeVisits.length === 0) {
        throw createCodedError(
          `history URL not found in browser history: ${url.slice(0, 200)}`,
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Run 'autobrowser history search <keyword>' to find the exact stored URL; history delete matches the exact URL only and never removes a whole domain.",
            details: { field: 'url' },
          },
        )
      }

      try {
        await resolveApi().deleteUrl({ url })
      } catch (error) {
        if (hasStringCode(error)) throw error
        throw createCodedError('failed to delete history URL', 'HISTORY_DELETE_FAILED', {
          suggestedAction:
            "Run 'autobrowser history search' or 'autobrowser history visits' to verify whether the URL was removed before retrying; do not blindly repeat the delete.",
          details: { field: 'url', stage: 'delete', reason: errorReason(error) },
        })
      }

      // 删后复核是 best-effort：复核本身失败不误报删除失败，只返回 null 并附 warning。
      let remainingVisits: number | null = null
      try {
        const after = await resolveApi().getVisits({ url })
        if (Array.isArray(after)) remainingVisits = after.length
      } catch {
        remainingVisits = null
      }
      if (remainingVisits === null) {
        return {
          deleted: true,
          url,
          visitCountBeforeDelete: beforeVisits.length,
          remainingVisits: null,
          warning:
            'Could not read back remaining visit count after deletion; removal was submitted successfully.',
        }
      }
      if (remainingVisits > 0) {
        return {
          deleted: true,
          url,
          visitCountBeforeDelete: beforeVisits.length,
          remainingVisits,
          warning:
            'URL still has visit entries remaining after history.deleteUrl (possible concurrent visit or native retention); verify before assuming full removal.',
        }
      }
      return {
        deleted: true,
        url,
        visitCountBeforeDelete: beforeVisits.length,
        remainingVisits: 0,
      }
    },
  }
}

function hasStringCode(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
  )
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}
