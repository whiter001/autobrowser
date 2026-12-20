import { createCodedError } from './errors.js'
import { paginateList } from './pagination.js'

/**
 * 阅读清单域：读取、搜索与维护 Chrome 阅读清单（chrome.readingList）。
 *
 * API 抽成接口后单测可以注入内存假实现；条目以完整 URL（含 query 与 hash）唯一标识，
 * 没有数字 id，跨操作都靠 URL 定位。
 */
export type ReadingListEntry = chrome.readingList.ReadingListEntry

export interface ReadingListApi {
  addEntry: (entry: chrome.readingList.AddEntryOptions) => Promise<void>
  query: (info: chrome.readingList.QueryInfo) => Promise<ReadingListEntry[]>
  updateEntry: (info: chrome.readingList.UpdateEntryOptions) => Promise<void>
  removeEntry: (info: chrome.readingList.RemoveOptions) => Promise<void>
}

export interface ReadingListPagination {
  pageIdx?: number | undefined
  pageSize?: number | undefined
  limit?: number | undefined
  cursor?: string | undefined
}

export interface ReadingListListResult {
  entries: ReadingListEntry[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
}

export interface ReadingListDomain {
  list: (
    options: { hasBeenRead?: boolean | undefined },
    pagination: ReadingListPagination,
  ) => Promise<ReadingListListResult>
  search: (
    options: { query: string; hasBeenRead?: boolean | undefined },
    pagination: ReadingListPagination,
  ) => Promise<ReadingListListResult>
  get: (url: string) => Promise<ReadingListEntry>
  add: (details: {
    url: string
    title?: string | undefined
    hasBeenRead?: boolean | undefined
  }) => Promise<ReadingListEntry & { created: boolean }>
  update: (details: {
    url: string
    title?: string | undefined
    hasBeenRead?: boolean | undefined
  }) => Promise<ReadingListEntry>
  remove: (details: { url: string }) => Promise<{ url: string; removed: true }>
}

/** 扩展未声明 readingList 权限（或浏览器低于 Chrome 120）时 chrome.readingList 不存在。 */
function requireReadingListApi(): ReadingListApi {
  if (typeof chrome === 'undefined' || !chrome.readingList) {
    throw createCodedError(
      'the reading list API is unavailable: the extension does not hold the "readingList" permission',
      'READING_LIST_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "readingList" permission in the prompt, then retry. The readingList API requires Chrome 120+. Until then keep using autobrowser for everything else.',
        details: { permission: 'readingList' },
      },
    )
  }

  return {
    addEntry: async (entry: chrome.readingList.AddEntryOptions) => {
      await chrome.readingList.addEntry(entry)
    },
    query: async (info: chrome.readingList.QueryInfo) => await chrome.readingList.query(info),
    updateEntry: async (info: chrome.readingList.UpdateEntryOptions) => {
      await chrome.readingList.updateEntry(info)
    },
    removeEntry: async (info: chrome.readingList.RemoveOptions) => {
      await chrome.readingList.removeEntry(info)
    },
  }
}

/** 列表稳定排序：先按创建时间升序，同时间再按 URL 字典序，避免浏览器返回顺序不稳定。 */
function sortEntries(entries: ReadingListEntry[]): ReadingListEntry[] {
  return [...entries].sort((left, right) => {
    if (left.creationTime !== right.creationTime) return left.creationTime - right.creationTime
    if (left.url === right.url) return 0
    return left.url < right.url ? -1 : 1
  })
}

function entryNotFoundError(url: string) {
  return createCodedError(`reading list entry not found: ${url}`, 'INVALID_COMMAND_ARGS', {
    suggestedAction:
      "Run 'reading-list list' to see stored entries and their full URLs (including query and hash), then pass one of them back.",
    details: { field: 'url', url },
  })
}

/**
 * 写操作已提交但读回确认失败。
 *
 * 不能合成时间戳或合并旧快照冒充浏览器已保存的状态：调用方必须先查实际条目再决定是否重试。
 */
function writeUnverifiedError(url: string, operation: 'add' | 'update') {
  const message =
    operation === 'update'
      ? `reading list update was submitted for ${url} but the entry could not be read back; it may have been removed concurrently`
      : `reading list add was submitted for ${url} but the entry could not be read back to verify the write`
  return createCodedError(message, 'READING_LIST_WRITE_UNVERIFIED', {
    suggestedAction: `Run 'reading-list get ${url}' to verify the actual stored entry before retrying; do not blindly repeat the write.`,
    details: { field: 'url', url, operation },
  })
}

/**
 * 创建阅读清单域。
 *
 * api 省略时走真实 chrome.readingList；权限缺失时抛 READING_LIST_UNAVAILABLE，
 * 让 agent 知道是「没授权」而不是「清单为空」。
 */
export function createReadingListDomain(api?: ReadingListApi): ReadingListDomain {
  const resolveApi = (): ReadingListApi => api ?? requireReadingListApi()

  async function findEntryByUrl(
    readingListApi: ReadingListApi,
    url: string,
  ): Promise<ReadingListEntry | undefined> {
    const matches = await readingListApi.query({ url })
    return matches.find((entry) => entry.url === url)
  }

  async function requireEntry(url: string): Promise<ReadingListEntry> {
    const entry = await findEntryByUrl(resolveApi(), url)
    if (!entry) throw entryNotFoundError(url)
    return entry
  }

  function paginate(
    entries: ReadingListEntry[],
    pagination: ReadingListPagination,
    queryKey: unknown,
  ): ReadingListListResult {
    const sorted = sortEntries(entries)
    const { items, pagination: pageInfo } = paginateList(
      sorted,
      pagination.pageIdx,
      pagination.pageSize,
      {
        ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
        ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
        queryKey,
        getKey: (entry: ReadingListEntry) => entry.url,
      },
    )
    return { entries: items, total: sorted.length, pagination: pageInfo }
  }

  return {
    list: async (options, pagination) => {
      const entries = await resolveApi().query(
        options.hasBeenRead !== undefined ? { hasBeenRead: options.hasBeenRead } : {},
      )
      return paginate(entries, pagination, {
        kind: 'list',
        ...(options.hasBeenRead !== undefined ? { hasBeenRead: options.hasBeenRead } : {}),
      })
    },

    search: async (options, pagination) => {
      const query = options.query.trim()
      if (!query) {
        throw createCodedError('reading list search requires a query', 'INVALID_COMMAND_ARGS', {
          suggestedAction:
            'Pass a keyword to search titles and URLs, for example: autobrowser reading-list search docs',
          details: { field: 'query', received: options.query },
        })
      }
      const needle = query.toLowerCase()
      const entries = await resolveApi().query(
        options.hasBeenRead !== undefined ? { hasBeenRead: options.hasBeenRead } : {},
      )
      const matched = entries.filter(
        (entry) =>
          entry.title.toLowerCase().includes(needle) || entry.url.toLowerCase().includes(needle),
      )
      // 指纹与过滤口径同源：等价查询（大小写、首尾空格不同）必须能继续用同一个 cursor。
      return paginate(matched, pagination, {
        kind: 'search',
        ...(options.hasBeenRead !== undefined ? { hasBeenRead: options.hasBeenRead } : {}),
        query: needle,
      })
    },

    get: async (url) => await requireEntry(url),

    add: async ({ url, title, hasBeenRead }) => {
      const readingListApi = resolveApi()
      const existing = await findEntryByUrl(readingListApi, url)
      // 已存在的 URL 不重复添加，也不隐式覆盖已有标题或已读状态。
      if (existing) return { ...existing, created: false }

      const effectiveTitle = title ?? url
      const effectiveHasBeenRead = hasBeenRead ?? false
      await readingListApi.addEntry({
        url,
        title: effectiveTitle,
        hasBeenRead: effectiveHasBeenRead,
      })
      const stored = await findEntryByUrl(readingListApi, url)
      if (stored) return { ...stored, created: true }
      throw writeUnverifiedError(url, 'add')
    },

    update: async ({ url, title, hasBeenRead }) => {
      if (title === undefined && hasBeenRead === undefined) {
        throw createCodedError(
          'reading list update requires at least one of title or hasBeenRead',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Pass --title or --read/--unread; 'reading-list update <url>' with no change would silently do nothing.",
            details: { field: 'url', url },
          },
        )
      }
      const readingListApi = resolveApi()
      const existing = await findEntryByUrl(readingListApi, url)
      if (!existing) throw entryNotFoundError(url)

      await readingListApi.updateEntry({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(hasBeenRead !== undefined ? { hasBeenRead } : {}),
      })
      const stored = await findEntryByUrl(readingListApi, url)
      if (stored) return stored
      throw writeUnverifiedError(url, 'update')
    },

    remove: async ({ url }) => {
      const readingListApi = resolveApi()
      const existing = await findEntryByUrl(readingListApi, url)
      // Chrome 的 removeEntry 对不存在的 URL 静默成功，会误导调用方以为删掉了真实条目。
      if (!existing) throw entryNotFoundError(url)
      await readingListApi.removeEntry({ url })
      return { url, removed: true }
    },
  }
}
