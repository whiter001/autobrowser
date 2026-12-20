import { createCodedError } from './errors.js'
import { paginateList } from './pagination.js'

/**
 * 收藏夹域：读取、搜索与维护浏览器书签。
 *
 * 直接依赖 chrome.bookmarks 的 Promise 版本（MV3 起可用），但抽成接口后单测可以
 * 注入假实现，不必起真实浏览器。
 */
export interface BookmarksApi {
  getTree: () => Promise<chrome.bookmarks.BookmarkTreeNode[]>
  get: (id: string) => Promise<chrome.bookmarks.BookmarkTreeNode[]>
  create: (details: chrome.bookmarks.CreateDetails) => Promise<chrome.bookmarks.BookmarkTreeNode>
  update: (
    id: string,
    changes: chrome.bookmarks.UpdateChanges,
  ) => Promise<chrome.bookmarks.BookmarkTreeNode>
  /**
   * 移动书签到别的文件夹。
   *
   * chrome.bookmarks.update 只认 title 与 url，改所在文件夹必须走 move。
   */
  move: (
    id: string,
    destination: chrome.bookmarks.MoveDestination,
  ) => Promise<chrome.bookmarks.BookmarkTreeNode>
  remove: (id: string) => Promise<void>
  removeTree: (id: string) => Promise<void>
}

/** 扁平化后的书签节点：带上从根到自身的文件夹路径，agent 才能判断归属。 */
export interface BookmarkEntry {
  id: string
  title: string
  type: 'bookmark' | 'folder'
  parentId: string | null
  /** 从根开始的文件夹路径，例如「书签栏/工作」；根节点为空串。 */
  path: string
  index: number
  url: string | null
  dateAdded: number | null
  dateGroupModified: number | null
  /** 浏览器托管、不可修改的节点（企业策略下发的文件夹等）。 */
  unmodifiable: boolean
}

export interface BookmarkQueryOptions {
  /** 只保留该文件夹下的节点（含其子文件夹）；省略表示全树。 */
  folderId?: string | undefined
  /** 只保留书签节点或只保留文件夹节点；省略表示按动作语义决定。 */
  type?: 'bookmark' | 'folder' | undefined
  /** 搜索关键词：标题或 URL 子串匹配，大小写不敏感。 */
  query?: string | undefined
  /** 是否把文件夹也放进结果；搜索默认只回书签。 */
  includeFolders?: boolean | undefined
}

export interface BookmarkPagination {
  pageIdx?: number | undefined
  pageSize?: number | undefined
  limit?: number | undefined
  cursor?: string | undefined
}

export interface BookmarkListResult {
  bookmarks: BookmarkEntry[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
}

export interface BookmarkFolderResult {
  folders: BookmarkEntry[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
}

export interface BookmarksDomain {
  list: (
    options: BookmarkQueryOptions,
    pagination: BookmarkPagination,
  ) => Promise<BookmarkListResult>
  search: (
    options: BookmarkQueryOptions,
    pagination: BookmarkPagination,
  ) => Promise<BookmarkListResult>
  folders: (pagination: BookmarkPagination) => Promise<BookmarkFolderResult>
  get: (id: string) => Promise<BookmarkEntry>
  add: (details: { url: string; title?: string; folderId?: string }) => Promise<BookmarkEntry>
  update: (details: {
    id: string
    url?: string
    title?: string
    folderId?: string
  }) => Promise<BookmarkEntry>
  remove: (details: { id: string; recursive?: boolean }) => Promise<{
    id: string
    removed: 'tree' | 'node'
  }>
}

/** 扩展未声明 bookmarks 权限（或浏览器未授予）时 chrome.bookmarks 不存在。 */
function requireBookmarksApi(): BookmarksApi {
  if (typeof chrome === 'undefined' || !chrome.bookmarks) {
    throw createCodedError(
      'the bookmarks API is unavailable: the extension does not hold the "bookmarks" permission',
      'BOOKMARKS_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "bookmarks" permission in the prompt, then retry. Until then keep using autobrowser for everything else.',
        details: { permission: 'bookmarks' },
      },
    )
  }

  return {
    getTree: async () => await chrome.bookmarks.getTree(),
    get: async (id: string) => await chrome.bookmarks.get(id),
    create: async (details: chrome.bookmarks.CreateDetails) =>
      await chrome.bookmarks.create(details),
    update: async (id: string, changes: chrome.bookmarks.UpdateChanges) =>
      await chrome.bookmarks.update(id, changes),
    move: async (id: string, destination: chrome.bookmarks.MoveDestination) =>
      await chrome.bookmarks.move(id, destination),
    remove: async (id: string) => {
      await chrome.bookmarks.remove(id)
    },
    removeTree: async (id: string) => {
      await chrome.bookmarks.removeTree(id)
    },
  }
}

/**
 * 把书签树拍平成带路径的列表。
 *
 * 树本身是嵌套的，但分页、筛选与搜索都更适合在平铺列表上做：agent 拿到一条记录就能
 * 知道自己在哪个文件夹里，不必再回头解析嵌套结构。
 */
function flattenTree(nodes: chrome.bookmarks.BookmarkTreeNode[]): BookmarkEntry[] {
  const entries: BookmarkEntry[] = []

  const walk = (
    node: chrome.bookmarks.BookmarkTreeNode,
    parentPath: string,
    fallbackParentId: string | null,
    fallbackIndex: number,
  ): void => {
    // 根节点没有标题也没有父级，只是整棵树的容器。
    const isRoot = node.id === '0'
    const title = isRoot ? '' : (node.title ?? '')
    const path = parentPath ? `${parentPath}/${title}` : title

    if (!isRoot) {
      entries.push({
        id: node.id,
        title,
        type: node.url ? 'bookmark' : 'folder',
        parentId: node.parentId ?? fallbackParentId,
        path,
        index: node.index ?? fallbackIndex,
        url: node.url ?? null,
        dateAdded: typeof node.dateAdded === 'number' ? node.dateAdded : null,
        dateGroupModified:
          typeof node.dateGroupModified === 'number' ? node.dateGroupModified : null,
        unmodifiable: node.unmodifiable === 'managed',
      })
    }

    const children = node.children ?? []
    for (const [childIndex, child] of children.entries()) {
      walk(child, isRoot ? '' : path, node.id, childIndex)
    }
  }

  for (const [index, node] of nodes.entries()) {
    walk(node, '', null, index)
  }

  return entries
}

/** Chrome 的根节点 id；它只作为整棵树的容器，不出现在列表里。 */
const ROOT_FOLDER_ID = '0'

/**
 * 判断 candidateId 是否在 ancestorId 之下（含自身）。
 *
 * 沿 parentId 链向上走，而不是比对展示用的 path：path 由标题拼成，同名文件夹
 * （同级允许重名）和标题里带 `/` 的文件夹都会让 path 前缀判定串目录。
 */
function isUnderFolderId(
  candidateId: string,
  ancestorId: string,
  entriesById: Map<string, BookmarkEntry>,
): boolean {
  let currentId: string | null = candidateId
  const visited = new Set<string>()
  while (currentId) {
    if (currentId === ancestorId) return true
    // 环保护：损坏的数据不该让命令死循环。
    if (visited.has(currentId)) return false
    visited.add(currentId)
    currentId = entriesById.get(currentId)?.parentId ?? null
  }
  return false
}

function matchesQuery(entry: BookmarkEntry, query: string): boolean {
  const needle = query.toLowerCase()
  if (entry.title.toLowerCase().includes(needle)) return true
  return (entry.url ?? '').toLowerCase().includes(needle)
}

/**
 * 解析 --folder 指向的文件夹。
 *
 * 既要存在，也要是文件夹：把书签 id 当文件夹传给 Chrome，只会在浏览器侧抛出
 * 一句无法据以修复的原生错误。
 */
function requireFolder(entriesById: Map<string, BookmarkEntry>, folderId: string): BookmarkEntry {
  const folder = entriesById.get(folderId)
  if (!folder) {
    throw createCodedError(`bookmark folder not found: ${folderId}`, 'INVALID_COMMAND_ARGS', {
      suggestedAction:
        "Run 'bookmark folders' to list the available folder ids, then pass one of them to --folder.",
      details: { field: 'folderId', received: folderId },
    })
  }
  if (folder.type !== 'folder') {
    throw createCodedError(`bookmark ${folderId} is not a folder`, 'INVALID_COMMAND_ARGS', {
      suggestedAction:
        "--folder only accepts folder ids; run 'bookmark folders' to list them, and 'bookmark list' to see bookmark ids.",
      details: { field: 'folderId', received: folderId, type: folder.type },
    })
  }
  return folder
}

/** 过滤条件的归一化结果：过滤与 cursor 指纹必须用同一份口径。 */
interface EffectiveFilter {
  folder: BookmarkEntry | null
  type: 'bookmark' | 'folder'
  includeFolders: boolean
  query: string
}

function resolveFilter(
  options: BookmarkQueryOptions,
  entriesById: Map<string, BookmarkEntry>,
): EffectiveFilter {
  const type = options.type ?? 'bookmark'
  // 根节点（id=0）代表整棵树：过滤时等价于不筛选。
  const folder = options.folderId
    ? options.folderId === ROOT_FOLDER_ID
      ? null
      : requireFolder(entriesById, options.folderId)
    : null

  return {
    folder,
    type,
    includeFolders: options.includeFolders ?? type === 'folder',
    query: options.query?.trim() ?? '',
  }
}

function filterEntries(
  entries: BookmarkEntry[],
  filter: EffectiveFilter,
  entriesById: Map<string, BookmarkEntry>,
): BookmarkEntry[] {
  return entries.filter((entry) => {
    if (filter.folder && !isUnderFolderId(entry.id, filter.folder.id, entriesById)) return false
    if (filter.type === 'bookmark' && entry.type !== 'bookmark') return false
    if (filter.type === 'folder' && entry.type !== 'folder') return false
    if (!filter.includeFolders && entry.type === 'folder') return false
    if (filter.query && !matchesQuery(entry, filter.query)) return false
    return true
  })
}

/**
 * cursor 的查询指纹。
 *
 * 必须与过滤口径同源：过滤侧对 query 做了 trim 与小写匹配，指纹若用原始输入，
 * 等价查询（`内部` 与 ` 内部 `）会被误判成「cursor 属于另一个查询」。
 */
function filterFingerprint(filter: EffectiveFilter): Record<string, unknown> {
  return {
    ...(filter.folder ? { folderId: filter.folder.id } : {}),
    type: filter.type,
    includeFolders: filter.includeFolders,
    ...(filter.query ? { query: filter.query.toLowerCase() } : {}),
  }
}

/** 把 chrome.bookmarks 节点转成扁平条目，供写操作的回执复用。 */
function toEntry(node: chrome.bookmarks.BookmarkTreeNode, parentId: string | null): BookmarkEntry {
  const title = node.title ?? ''
  return {
    id: node.id,
    title,
    type: node.url ? 'bookmark' : 'folder',
    parentId: node.parentId ?? parentId,
    path: title,
    index: node.index ?? 0,
    url: node.url ?? null,
    dateAdded: typeof node.dateAdded === 'number' ? node.dateAdded : null,
    dateGroupModified: typeof node.dateGroupModified === 'number' ? node.dateGroupModified : null,
    unmodifiable: node.unmodifiable === 'managed',
  }
}

/**
 * 创建收藏夹域。
 *
 * api 省略时走真实 chrome.bookmarks；权限缺失时抛 BOOKMARKS_UNAVAILABLE，
 * 让 agent 知道是「没授权」而不是「书签不存在」。
 */
export function createBookmarksDomain(api?: BookmarksApi): BookmarksDomain {
  const resolveApi = (): BookmarksApi => api ?? requireBookmarksApi()

  async function loadTree(): Promise<{
    entries: BookmarkEntry[]
    entriesById: Map<string, BookmarkEntry>
  }> {
    const tree = await resolveApi().getTree()
    const entries = flattenTree(tree)
    return { entries, entriesById: new Map(entries.map((entry) => [entry.id, entry])) }
  }

  function paginate(
    entries: BookmarkEntry[],
    pagination: BookmarkPagination,
    queryKey: unknown,
  ): BookmarkListResult {
    const { items, pagination: pageInfo } = paginateList(
      entries,
      pagination.pageIdx,
      pagination.pageSize,
      {
        ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
        ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
        queryKey,
        getKey: (entry: BookmarkEntry) => entry.id,
      },
    )
    return { bookmarks: items, total: entries.length, pagination: pageInfo }
  }

  return {
    list: async (options, pagination) => {
      const { entries, entriesById } = await loadTree()
      const filter = resolveFilter(options, entriesById)
      const filtered = filterEntries(entries, filter, entriesById)
      return paginate(filtered, pagination, { kind: 'list', ...filterFingerprint(filter) })
    },

    search: async (options, pagination) => {
      const { entries, entriesById } = await loadTree()
      const filter = resolveFilter({ ...options, type: options.type ?? 'bookmark' }, entriesById)
      const filtered = filterEntries(entries, filter, entriesById)
      return paginate(filtered, pagination, { kind: 'search', ...filterFingerprint(filter) })
    },

    folders: async (pagination) => {
      const { entries } = await loadTree()
      const folders = entries.filter((entry) => entry.type === 'folder')
      const { items, pagination: pageInfo } = paginateList(
        folders,
        pagination.pageIdx,
        pagination.pageSize,
        {
          ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
          ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
          queryKey: { kind: 'folders' },
          getKey: (entry: BookmarkEntry) => entry.id,
        },
      )
      return { folders: items, total: folders.length, pagination: pageInfo }
    },

    get: async (id) => {
      const { entriesById } = await loadTree()
      const entry = entriesById.get(id)
      if (!entry) {
        throw createCodedError(`bookmark not found: ${id}`, 'INVALID_COMMAND_ARGS', {
          suggestedAction:
            "Run 'bookmark list' to see the current bookmarks and their ids before acting on one.",
          details: { field: 'id', received: id },
        })
      }
      return entry
    },

    add: async ({ url, title, folderId }) => {
      const bookmarksApi = resolveApi()
      const { entriesById } = await loadTree()
      if (folderId !== undefined) {
        requireFolder(entriesById, folderId)
      }

      const created = await bookmarksApi.create({
        url,
        ...(title !== undefined ? { title } : {}),
        // 不给 parentId 时浏览器按文档默认落到「其他书签」：Chrome 与 Edge 的
        // 默认文件夹 id 不一样，自己按名字猜会命中同名的嵌套文件夹。
        ...(folderId !== undefined ? { parentId: folderId } : {}),
      })
      const parentId = created.parentId ?? folderId ?? ''
      const entry = toEntry(created, parentId)
      const parent = entriesById.get(parentId)
      return {
        ...entry,
        // 回执里的路径要带上父文件夹，否则调用方只知道新书签的 id。
        path: parent ? `${parent.path}/${entry.title}` : entry.title,
      }
    },

    update: async ({ id, url, title, folderId }) => {
      const bookmarksApi = resolveApi()
      const { entriesById } = await loadTree()
      const existing = entriesById.get(id)
      if (!existing) {
        throw createCodedError(`bookmark not found: ${id}`, 'INVALID_COMMAND_ARGS', {
          suggestedAction:
            "Run 'bookmark list' to see the current bookmarks and their ids before acting on one.",
          details: { field: 'id', received: id },
        })
      }
      if (folderId !== undefined) {
        requireFolder(entriesById, folderId)
      }
      if (existing.unmodifiable) {
        throw createCodedError(
          `bookmark ${id} is managed by the browser and cannot be modified`,
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              'Pick a bookmark the user can edit; managed nodes come from browser policy.',
            details: { field: 'id', received: id },
          },
        )
      }
      if (existing.type === 'folder' && url !== undefined) {
        throw createCodedError(
          `bookmark ${id} is a folder and cannot have a url`,
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              'Pass --title or --folder to change a folder; --url only applies to bookmarks.',
            details: { field: 'url', received: url },
          },
        )
      }
      if (url === undefined && title === undefined && folderId === undefined) {
        throw createCodedError(
          'bookmark update requires at least one of title, url or folder',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Pass --title, --url or --folder; 'bookmark update <id>' with no change would silently do nothing.",
            details: { field: 'id', received: id },
          },
        )
      }
      // 移到自己或自己的后代里会形成环，Chrome 只回一句原生错误。
      if (folderId !== undefined && isUnderFolderId(folderId, id, entriesById)) {
        throw createCodedError(
          `bookmark ${id} cannot be moved into itself or one of its own folders`,
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Pick a folder outside the bookmark's own subtree; run 'bookmark folders' to see the tree.",
            details: { field: 'folderId', received: folderId, id },
          },
        )
      }

      const changes: chrome.bookmarks.UpdateChanges = {
        ...(url !== undefined ? { url } : {}),
        ...(title !== undefined ? { title } : {}),
      }
      let node: chrome.bookmarks.BookmarkTreeNode | undefined
      if (url !== undefined || title !== undefined) {
        node = await bookmarksApi.update(id, changes)
      }
      // 换所在文件夹必须走 move：update 只认 title 与 url，不接受 parentId。
      const targetParentId = folderId ?? existing.parentId ?? ''
      if (folderId !== undefined) {
        node = await bookmarksApi.move(id, { parentId: folderId })
      }

      const entry = node ? toEntry(node, targetParentId) : existing
      const parent = entriesById.get(targetParentId)
      return {
        ...entry,
        path: parent ? `${parent.path}/${entry.title}` : entry.title,
      }
    },

    remove: async ({ id, recursive }) => {
      const bookmarksApi = resolveApi()
      const { entriesById } = await loadTree()
      const existing = entriesById.get(id)
      if (!existing) {
        throw createCodedError(`bookmark not found: ${id}`, 'INVALID_COMMAND_ARGS', {
          suggestedAction:
            "Run 'bookmark list' to see the current bookmarks and their ids before acting on one.",
          details: { field: 'id', received: id },
        })
      }

      if (existing.unmodifiable) {
        throw createCodedError(
          `bookmark ${id} is managed by the browser and cannot be deleted`,
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              'Pick a bookmark the user can delete; managed nodes come from browser policy.',
            details: { field: 'id', received: id },
          },
        )
      }

      if (existing.type === 'folder') {
        if (!recursive) {
          throw createCodedError(
            `bookmark ${id} is a folder; deleting it removes everything inside it (pass --recursive to confirm)`,
            'INVALID_COMMAND_ARGS',
            {
              suggestedAction:
                'Pass --recursive to delete the folder and its contents, or delete the bookmarks inside it one by one.',
              details: { field: 'id', received: id, type: 'folder' },
            },
          )
        }
        await bookmarksApi.removeTree(id)
        return { id, removed: 'tree' }
      }

      await bookmarksApi.remove(id)
      return { id, removed: 'node' }
    },
  }
}
