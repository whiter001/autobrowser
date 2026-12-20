import { describe, expect, test } from 'bun:test'
import { createBookmarksDomain, type BookmarksApi } from '../extension/background/bookmarks.js'

interface FakeNode {
  id: string
  title: string
  url?: string
  children?: FakeNode[]
}

/**
 * 假 bookmarks API：内存里维护一棵树，记录写操作。
 *
 * 语义对齐 Chrome 的关键约束（这几条决定了实现不能想当然）：
 * - create 省略 parentId 时落到「其他书签」，不是根节点；
 * - update 只接受 title 与 url，不接受 parentId（换文件夹必须走 move）；
 * - remove 只能删书签，删非空文件夹会报错（要删整棵树得用 removeTree）。
 */
function createFakeApi(root: FakeNode) {
  const calls: string[] = []

  const toChromeNode = (node: FakeNode, parentId?: string): chrome.bookmarks.BookmarkTreeNode => ({
    id: node.id,
    title: node.title,
    ...(node.url ? { url: node.url } : {}),
    ...(parentId ? { parentId } : {}),
    dateAdded: 1700000000000,
    dateGroupModified: 1700000000000,
    syncing: false,
    ...(node.children
      ? { children: node.children.map((child) => toChromeNode(child, node.id)) }
      : {}),
  })

  const findNode = (nodes: FakeNode[], id: string): FakeNode | undefined => {
    for (const node of nodes) {
      if (node.id === id) return node
      const found = node.children ? findNode(node.children, id) : undefined
      if (found) return found
    }
    return undefined
  }

  const removeNode = (nodes: FakeNode[], id: string): boolean => {
    const index = nodes.findIndex((node) => node.id === id)
    if (index !== -1) {
      nodes.splice(index, 1)
      return true
    }
    for (const node of nodes) {
      if (node.children && removeNode(node.children, id)) return true
    }
    return false
  }

  const api: BookmarksApi = {
    getTree: async () => [toChromeNode(root)],
    get: async (id: string) => {
      const found = findNode(root.children ?? [], id)
      return found ? [toChromeNode(found)] : []
    },
    create: async (details) => {
      calls.push(`create:${details.parentId ?? ''}:${details.title ?? ''}:${details.url ?? ''}`)
      // Chrome 省略 parentId 时默认落到「其他书签」（根下的那个）。
      const defaultParent =
        (root.children ?? []).find(
          (node) => node.children && /^(其他书签|other bookmarks)$/i.test(node.title),
        ) ?? (root.children ?? [])[1]!
      const parent = details.parentId
        ? findNode(root.children ?? [], details.parentId)
        : defaultParent
      if (!parent) throw new Error(`no such parent: ${details.parentId}`)
      parent.children ??= []
      const created: FakeNode = {
        id: String(100 + parent.children.length),
        title: details.title ?? details.url ?? '',
        ...(details.url ? { url: details.url } : {}),
      }
      parent.children.push(created)
      return toChromeNode(created, parent.id)
    },
    update: async (id, changes) => {
      calls.push(`update:${id}:${changes.title ?? ''}:${changes.url ?? ''}`)
      const found = findNode(root.children ?? [], id)
      if (!found) throw new Error(`no such bookmark: ${id}`)
      if (changes.title !== undefined) found.title = changes.title
      if (changes.url !== undefined) found.url = changes.url
      return toChromeNode(found)
    },
    move: async (id, destination) => {
      calls.push(`move:${id}:${destination.parentId ?? ''}`)
      const found = findNode(root.children ?? [], id)
      if (!found) throw new Error(`no such bookmark: ${id}`)
      const parent = findNode(root.children ?? [], destination.parentId ?? '')
      if (!parent) throw new Error(`no such parent: ${destination.parentId}`)
      removeNode(root.children ?? [], id)
      parent.children ??= []
      parent.children.push(found)
      return toChromeNode(found, parent.id)
    },
    remove: async (id: string) => {
      calls.push(`remove:${id}`)
      const found = findNode(root.children ?? [], id)
      // Chrome 的 remove 删不掉非空文件夹，删整棵树必须显式用 removeTree。
      if (found?.children?.length) throw new Error(`cannot remove a non-empty folder: ${id}`)
      removeNode(root.children ?? [], id)
    },
    removeTree: async (id: string) => {
      calls.push(`removeTree:${id}`)
      removeNode(root.children ?? [], id)
    },
  }

  return { api, calls }
}

function createTree(): FakeNode {
  return {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: '书签栏',
        children: [
          { id: '10', title: '示例站点', url: 'https://example.com' },
          {
            id: '11',
            title: '工作',
            children: [{ id: '110', title: '内部文档', url: 'https://intranet.example/doc' }],
          },
        ],
      },
      {
        id: '2',
        title: '其他书签',
        children: [{ id: '20', title: '备用链接', url: 'https://backup.example' }],
      },
    ],
  }
}

describe('bookmarks domain', () => {
  test('list 把树拍平成带路径的列表，只返回书签条目', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.list({}, {})

    expect(result.total).toBe(3)
    expect(result.bookmarks.map((entry) => entry.id)).toEqual(['10', '110', '20'])
    expect(result.bookmarks.map((entry) => entry.path)).toEqual([
      '书签栏/示例站点',
      '书签栏/工作/内部文档',
      '其他书签/备用链接',
    ])
    expect(result.bookmarks[0]).toMatchObject({
      title: '示例站点',
      url: 'https://example.com',
      parentId: '1',
      type: 'bookmark',
    })
  })

  test('list 支持按文件夹过滤，包含该文件夹下的后代', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.list({ folderId: '11' }, {})

    expect(result.bookmarks.map((entry) => entry.id)).toEqual(['110'])
    expect(result.bookmarks[0]?.path).toBe('书签栏/工作/内部文档')
  })

  test('同名文件夹不会互相串数据：按 parentId 链判定后代，而不是比对标题路径', async () => {
    // 「书签栏」下有两个同名文件夹「工作」（id 11 / 12）：用标题拼出的 path 完全一样，
    // 按 path 前缀过滤会把 12 的内容也算进 11。
    const tree: FakeNode = {
      id: '0',
      title: '',
      children: [
        {
          id: '1',
          title: '书签栏',
          children: [
            { id: '11', title: '工作', children: [{ id: '110', title: 'A', url: 'https://a' }] },
            { id: '12', title: '工作', children: [{ id: '120', title: 'B', url: 'https://b' }] },
          ],
        },
      ],
    }
    const { api } = createFakeApi(tree)
    const bookmarks = createBookmarksDomain(api)

    expect((await bookmarks.list({ folderId: '11' }, {})).bookmarks.map((e) => e.id)).toEqual([
      '110',
    ])
    expect((await bookmarks.list({ folderId: '12' }, {})).bookmarks.map((e) => e.id)).toEqual([
      '120',
    ])
  })

  test('标题里带 / 的文件夹不会串进同名嵌套目录的内容', async () => {
    // 「A/B」（单层，标题带斜杠）与「A > B」（两层）path 相同，靠 path 前缀会串。
    const tree: FakeNode = {
      id: '0',
      title: '',
      children: [
        {
          id: '2',
          title: '其他书签',
          children: [
            { id: '21', title: 'A/B', children: [{ id: '210', title: 'C', url: 'https://c' }] },
            {
              id: '22',
              title: 'A',
              children: [
                { id: '23', title: 'B', children: [{ id: '230', title: 'D', url: 'https://d' }] },
              ],
            },
          ],
        },
      ],
    }
    const { api } = createFakeApi(tree)
    const bookmarks = createBookmarksDomain(api)

    expect((await bookmarks.list({ folderId: '21' }, {})).bookmarks.map((e) => e.id)).toEqual([
      '210',
    ])
  })

  test('list 遇到不存在的文件夹直接报错，不静默返回空列表', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.list({ folderId: '999' }, {})).rejects.toThrow(/folder not found/)
  })

  test('--folder 指向书签 id 时报错，不把它当文件夹用', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.list({ folderId: '10' }, {})).rejects.toThrow(/is not a folder/)
    await expect(bookmarks.add({ url: 'https://x', folderId: '10' })).rejects.toThrow(
      /is not a folder/,
    )
    await expect(bookmarks.update({ id: '110', folderId: '10' })).rejects.toThrow(/is not a folder/)
  })

  test('list --folder 0 表示整棵树', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.list({ folderId: '0' }, {})

    expect(result.bookmarks.map((entry) => entry.id)).toEqual(['10', '110', '20'])
  })

  test('search 同时匹配标题与 URL，且大小写不敏感', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const byTitle = await bookmarks.search({ query: '内部' }, {})
    expect(byTitle.bookmarks.map((entry) => entry.id)).toEqual(['110'])

    const byUrl = await bookmarks.search({ query: 'BACKUP.EXAMPLE' }, {})
    expect(byUrl.bookmarks.map((entry) => entry.id)).toEqual(['20'])
  })

  test('search 默认不返回文件夹节点', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.search({ query: '工作' }, {})

    expect(result.bookmarks).toEqual([])
  })

  test('folders 列出全部文件夹及路径', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.folders({})

    expect(result.total).toBe(3)
    expect(result.folders.map((folder) => folder.id)).toEqual(['1', '11', '2'])
    expect(result.folders.map((folder) => folder.path)).toEqual([
      '书签栏',
      '书签栏/工作',
      '其他书签',
    ])
  })

  test('folders 支持分页', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const result = await bookmarks.folders({ limit: 2 })

    expect(result.folders.map((folder) => folder.id)).toEqual(['1', '11'])
    expect(result.total).toBe(3)
    expect(result.pagination.hasNextPage).toBe(true)
  })

  test('add 省略 parentId 时交给浏览器默认落点，不自己猜文件夹', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const created = await bookmarks.add({ url: 'https://new.example' })

    // 不下发 parentId：Chrome/Edge 的「其他书签」id 不一致，猜名字会命中同名嵌套目录。
    expect(calls).toEqual(['create:::https://new.example'])
    expect(created.parentId).toBe('2')
    // 省略 title 时浏览器用 URL 当标题，路径也跟着用 URL。
    expect(created.path).toBe('其他书签/https://new.example')
  })

  test('add 指定文件夹与标题时按传入值创建', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const created = await bookmarks.add({
      url: 'https://new.example',
      title: '新书签',
      folderId: '11',
    })

    expect(calls).toEqual(['create:11:新书签:https://new.example'])
    expect(created.path).toBe('书签栏/工作/新书签')
  })

  test('get 返回单个条目及其路径', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const entry = await bookmarks.get('110')

    expect(entry).toMatchObject({
      id: '110',
      title: '内部文档',
      url: 'https://intranet.example/doc',
      parentId: '11',
      path: '书签栏/工作/内部文档',
    })
  })

  test('get 不存在的条目直接报错', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.get('999')).rejects.toThrow(/not found/)
  })

  test('update 可以改标题、改地址，也可以换文件夹', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const updated = await bookmarks.update({ id: '10', title: '改过的标题' })
    expect(calls).toEqual(['update:10:改过的标题:'])
    expect(updated.title).toBe('改过的标题')

    await bookmarks.update({ id: '10', url: 'https://moved.example' })
    expect(calls[1]).toBe('update:10::https://moved.example')

    const moved = await bookmarks.update({ id: '10', folderId: '2' })
    expect(calls[2]).toBe('move:10:2')
    expect(moved.parentId).toBe('2')
    expect(moved.path).toBe('其他书签/改过的标题')
  })

  test('update 同时改标题和文件夹时先改标题再移动', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await bookmarks.update({ id: '10', title: '新标题', folderId: '2' })

    expect(calls).toEqual(['update:10:新标题:', 'move:10:2'])
  })

  test('update 没有任何改动时报错，不做静默空操作', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.update({ id: '10' })).rejects.toThrow(
      /at least one of title, url or folder/,
    )
    expect(calls).toEqual([])
  })

  test('update 不存在的书签直接报错', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.update({ id: '999', title: 'x' })).rejects.toThrow(/not found/)
  })

  test('update 不允许移到自己或自己的后代里', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.update({ id: '11', folderId: '11' })).rejects.toThrow(
      /cannot be moved into itself/,
    )
    // 「工作」(11) 是「书签栏」(1) 的子文件夹：把 1 移进 11 同样会成环。
    await expect(bookmarks.update({ id: '1', folderId: '11' })).rejects.toThrow(
      /cannot be moved into itself/,
    )
    expect(calls).toEqual([])
  })

  test('update 不允许给文件夹改 url', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.update({ id: '11', url: 'https://x' })).rejects.toThrow(
      /cannot have a url/,
    )
    expect(calls).toEqual([])
  })

  test('delete 删除书签节点；删除文件夹必须显式 recursive', async () => {
    const { api, calls } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const removed = await bookmarks.remove({ id: '10' })
    expect(removed).toEqual({ id: '10', removed: 'node' })
    expect(calls).toEqual(['remove:10'])

    await expect(bookmarks.remove({ id: '11' })).rejects.toThrow(/--recursive/)
    expect(calls).toEqual(['remove:10'])

    const tree = await bookmarks.remove({ id: '11', recursive: true })
    expect(tree).toEqual({ id: '11', removed: 'tree' })
    expect(calls).toEqual(['remove:10', 'removeTree:11'])
  })

  test('delete 不存在的书签直接报错', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    await expect(bookmarks.remove({ id: '999' })).rejects.toThrow(/not found/)
  })

  test('cursor 续页：同一查询可以接着翻，换过滤条件会被拒绝', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const first = await bookmarks.search({ query: 'e' }, { limit: 1 })
    expect(first.bookmarks).toHaveLength(1)
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await bookmarks.search({ query: 'e' }, { limit: 1, cursor })
    expect(second.bookmarks).toHaveLength(1)
    expect(second.bookmarks[0]?.id).not.toBe(first.bookmarks[0]?.id)

    // 换一个查询就不能复用同一个 cursor。
    await expect(bookmarks.search({ query: 'a' }, { limit: 1, cursor })).rejects.toThrow(
      /different list query/,
    )
  })

  test('cursor 续页对等价查询仍然可用（大小写与首尾空格不影响指纹）', async () => {
    const { api } = createFakeApi(createTree())
    const bookmarks = createBookmarksDomain(api)

    const first = await bookmarks.search({ query: 'example' }, { limit: 1 })
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await bookmarks.search({ query: '  EXAMPLE  ' }, { limit: 1, cursor })
    expect(second.bookmarks).toHaveLength(1)
  })

  test('扩展缺少 bookmarks 权限时报 BOOKMARKS_UNAVAILABLE', async () => {
    const bookmarks = createBookmarksDomain()

    await expect(bookmarks.list({}, {})).rejects.toMatchObject({ code: 'BOOKMARKS_UNAVAILABLE' })
  })
})
