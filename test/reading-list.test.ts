import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import {
  createReadingListDomain,
  type ReadingListApi,
  type ReadingListEntry,
} from '../extension/background/reading-list.js'

function makeEntry(input: {
  url: string
  title: string
  hasBeenRead?: boolean
  creationTime?: number
  lastUpdateTime?: number
}): ReadingListEntry {
  const creationTime = input.creationTime ?? 0
  return {
    url: input.url,
    title: input.title,
    hasBeenRead: input.hasBeenRead ?? false,
    creationTime,
    lastUpdateTime: input.lastUpdateTime ?? creationTime,
  }
}

/**
 * 内存假 readingList API，对齐 Chrome 关键语义：
 * - 条目以完整 URL 唯一，addEntry 对已存在 URL 不重复添加、不覆盖；
 * - query 按 url/title/hasBeenRead 精确过滤，返回顺序不保证（这里保留插入顺序）；
 * - updateEntry 以 url 定位，只能改 title 与 hasBeenRead，不能改 URL；
 * - removeEntry 对不存在的 URL 静默成功。
 */
function createFakeReadingListApi(initial: ReadingListEntry[] = []) {
  const entries = new Map<string, ReadingListEntry>()
  for (const entry of initial) entries.set(entry.url, { ...entry })
  const calls: string[] = []
  let clock = 1_700_000_000_000

  const clone = (entry: ReadingListEntry): ReadingListEntry => ({ ...entry })

  const api: ReadingListApi = {
    addEntry: async (entry) => {
      calls.push(`addEntry:${entry.url}:${entry.title}:${String(entry.hasBeenRead)}`)
      if (entries.has(entry.url)) return
      const now = clock
      clock += 10
      entries.set(entry.url, {
        url: entry.url,
        title: entry.title,
        hasBeenRead: entry.hasBeenRead,
        creationTime: now,
        lastUpdateTime: now,
      })
    },
    query: async (info) => {
      calls.push(`query:${JSON.stringify(info)}`)
      return [...entries.values()]
        .filter(
          (entry) =>
            (info.url === undefined || entry.url === info.url) &&
            (info.title === undefined || entry.title === info.title) &&
            (info.hasBeenRead === undefined || entry.hasBeenRead === info.hasBeenRead),
        )
        .map(clone)
    },
    updateEntry: async (info) => {
      calls.push(
        `updateEntry:${info.url}:${info.title ?? ''}:${info.hasBeenRead === undefined ? '' : String(info.hasBeenRead)}`,
      )
      const existing = entries.get(info.url)
      if (!existing) return
      entries.set(info.url, {
        ...existing,
        ...(info.title !== undefined ? { title: info.title } : {}),
        ...(info.hasBeenRead !== undefined ? { hasBeenRead: info.hasBeenRead } : {}),
        lastUpdateTime: clock,
      })
      clock += 10
    },
    removeEntry: async (info) => {
      calls.push(`removeEntry:${info.url}`)
      entries.delete(info.url)
    },
  }

  return { api, entries, calls }
}

describe('reading list domain', () => {
  test('list 按 creationTime 升序、再按 url 字典序排序', async () => {
    const { api } = createFakeReadingListApi([
      makeEntry({ url: 'https://b.example', title: 'Beta', creationTime: 300 }),
      makeEntry({ url: 'https://z.example', title: 'Zeta', creationTime: 100 }),
      makeEntry({ url: 'https://a.example', title: 'Alpha', creationTime: 100 }),
    ])
    const readingList = createReadingListDomain(api)

    const result = await readingList.list({}, {})

    expect(result.total).toBe(3)
    expect(result.entries.map((entry) => entry.url)).toEqual([
      'https://a.example',
      'https://z.example',
      'https://b.example',
    ])
  })

  test('list 的 --read / --unread 过滤会下发给 query，未给时不过滤', async () => {
    const { api, calls } = createFakeReadingListApi([
      makeEntry({ url: 'https://read.example', title: '已读', hasBeenRead: true }),
      makeEntry({ url: 'https://unread.example', title: '未读', hasBeenRead: false }),
    ])
    const readingList = createReadingListDomain(api)

    const all = await readingList.list({}, {})
    expect(all.entries.map((entry) => entry.url)).toEqual([
      'https://read.example',
      'https://unread.example',
    ])
    expect(calls[0]).toBe('query:{}')

    const read = await readingList.list({ hasBeenRead: true }, {})
    expect(read.entries.map((entry) => entry.url)).toEqual(['https://read.example'])
    expect(calls[1]).toBe('query:{"hasBeenRead":true}')

    const unread = await readingList.list({ hasBeenRead: false }, {})
    expect(unread.entries.map((entry) => entry.url)).toEqual(['https://unread.example'])
    expect(calls[2]).toBe('query:{"hasBeenRead":false}')
  })

  test('list 支持 cursor 续页，换过滤条件时拒绝复用 cursor', async () => {
    const { api } = createFakeReadingListApi([
      makeEntry({ url: 'https://a.example', title: 'A', creationTime: 10 }),
      makeEntry({ url: 'https://b.example', title: 'B', creationTime: 20, hasBeenRead: true }),
      makeEntry({ url: 'https://c.example', title: 'C', creationTime: 30 }),
    ])
    const readingList = createReadingListDomain(api)

    const first = await readingList.list({}, { limit: 2 })
    expect(first.entries.map((entry) => entry.url)).toEqual([
      'https://a.example',
      'https://b.example',
    ])
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await readingList.list({}, { limit: 2, cursor })
    expect(second.entries.map((entry) => entry.url)).toEqual(['https://c.example'])

    await expect(
      readingList.list({ hasBeenRead: true }, { limit: 2, cursor }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
  })

  test('search 同时匹配标题与 URL，大小写不敏感', async () => {
    const { api, calls } = createFakeReadingListApi([
      makeEntry({
        url: 'https://docs.example/Guide?Lang=EN#Intro',
        title: 'Getting Started',
        hasBeenRead: true,
        creationTime: 10,
      }),
      makeEntry({
        url: 'https://blog.example/post',
        title: 'Docs Release Notes',
        creationTime: 20,
      }),
      makeEntry({ url: 'https://other.example', title: 'Unrelated', creationTime: 30 }),
    ])
    const readingList = createReadingListDomain(api)

    const byTitle = await readingList.search({ query: 'DOCS' }, {})
    expect(byTitle.entries.map((entry) => entry.url)).toEqual([
      'https://docs.example/Guide?Lang=EN#Intro',
      'https://blog.example/post',
    ])

    const byUrl = await readingList.search({ query: 'lang=en' }, {})
    expect(byUrl.entries.map((entry) => entry.url)).toEqual([
      'https://docs.example/Guide?Lang=EN#Intro',
    ])

    const unreadDocs = await readingList.search({ query: '  docs  ', hasBeenRead: false }, {})
    expect(unreadDocs.entries.map((entry) => entry.url)).toEqual(['https://blog.example/post'])
    expect(calls.at(-1)).toBe('query:{"hasBeenRead":false}')
  })

  test('search 空白查询直接报 INVALID_COMMAND_ARGS，不调用浏览器 API', async () => {
    const { api, calls } = createFakeReadingListApi()
    const readingList = createReadingListDomain(api)

    await expect(readingList.search({ query: '   ' }, {})).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(calls).toEqual([])
  })

  test('search 的 cursor 对等价查询（大小写/首尾空格）可用，不同查询报 INVALID_CURSOR', async () => {
    const { api } = createFakeReadingListApi([
      makeEntry({ url: 'https://docs.example/1', title: 'Docs One', creationTime: 10 }),
      makeEntry({ url: 'https://docs.example/2', title: 'Docs Two', creationTime: 20 }),
      makeEntry({ url: 'https://docs.example/3', title: 'Docs Three', creationTime: 30 }),
    ])
    const readingList = createReadingListDomain(api)

    const first = await readingList.search({ query: 'docs' }, { limit: 1 })
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await readingList.search({ query: '  DOCS  ' }, { limit: 1, cursor })
    expect(second.entries.map((entry) => entry.url)).toEqual(['https://docs.example/2'])

    await expect(
      readingList.search({ query: 'three' }, { limit: 1, cursor }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
  })

  test('get 按完整 URL 精确命中；不存在时报 INVALID_COMMAND_ARGS 并提示先 list', async () => {
    const url = 'https://docs.example/Guide?Lang=EN#Intro'
    const { api } = createFakeReadingListApi([
      makeEntry({ url, title: 'Guide', hasBeenRead: true, creationTime: 42 }),
    ])
    const readingList = createReadingListDomain(api)

    const entry = await readingList.get(url)
    expect(entry).toEqual({
      url,
      title: 'Guide',
      hasBeenRead: true,
      creationTime: 42,
      lastUpdateTime: 42,
    })

    await expect(readingList.get('https://docs.example/Guide')).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('reading list entry not found'),
      suggestedAction: expect.stringContaining('reading-list list'),
    })
  })

  test('add 新建条目：默认未读、省略 title 时用 URL 兜底，并回读浏览器时间戳', async () => {
    const { api, calls } = createFakeReadingListApi()
    const readingList = createReadingListDomain(api)

    const url = 'https://new.example/article?x=1#top'
    const created = await readingList.add({ url })

    expect(created).toMatchObject({
      url,
      title: url,
      hasBeenRead: false,
      creationTime: 1_700_000_000_000,
      lastUpdateTime: 1_700_000_000_000,
      created: true,
    })
    expect(calls.filter((call) => call.startsWith('addEntry:'))).toEqual([
      `addEntry:${url}:${url}:false`,
    ])
  })

  test('add 支持显式标题与已读状态', async () => {
    const { api, calls } = createFakeReadingListApi()
    const readingList = createReadingListDomain(api)

    const created = await readingList.add({
      url: 'https://explicit.example',
      title: '显式标题',
      hasBeenRead: true,
    })

    expect(created).toMatchObject({
      url: 'https://explicit.example',
      title: '显式标题',
      hasBeenRead: true,
      created: true,
    })
    expect(calls.filter((call) => call.startsWith('addEntry:'))).toEqual([
      'addEntry:https://explicit.example:显式标题:true',
    ])
  })

  test('add 重复 URL 幂等：不调用 addEntry，也不覆盖原标题或已读状态', async () => {
    const existing = makeEntry({
      url: 'https://dup.example',
      title: '原标题',
      hasBeenRead: true,
      creationTime: 42,
    })
    const { api, calls } = createFakeReadingListApi([existing])
    const readingList = createReadingListDomain(api)

    const result = await readingList.add({
      url: 'https://dup.example',
      title: '新标题',
      hasBeenRead: false,
    })

    expect(result).toEqual({ ...existing, created: false })
    expect(calls).toEqual(['query:{"url":"https://dup.example"}'])
  })

  test('add 读回为空时报 READING_LIST_WRITE_UNVERIFIED，不伪造浏览器时间戳', async () => {
    let added: chrome.readingList.AddEntryOptions | undefined
    const emptyApi: ReadingListApi = {
      addEntry: async (entry) => {
        added = entry
      },
      query: async () => [],
      updateEntry: async () => {},
      removeEntry: async () => {},
    }
    const readingList = createReadingListDomain(emptyApi)

    await expect(
      readingList.add({ url: 'https://ghost.example', hasBeenRead: true }),
    ).rejects.toMatchObject({
      code: 'READING_LIST_WRITE_UNVERIFIED',
      message: expect.stringContaining('could not be read back'),
      suggestedAction: expect.stringContaining('reading-list get'),
      details: {
        field: 'url',
        url: 'https://ghost.example',
        operation: 'add',
      },
    })
    expect(added).toEqual({
      url: 'https://ghost.example',
      title: 'https://ghost.example',
      hasBeenRead: true,
    })
  })

  test('update 支持只改标题、只改已读状态与组合更新，URL 保持不变', async () => {
    const url = 'https://update.example/path?k=v#h'
    const { api, calls, entries } = createFakeReadingListApi([
      makeEntry({ url, title: '旧标题', hasBeenRead: false, creationTime: 100 }),
    ])
    const readingList = createReadingListDomain(api)

    const titleOnly = await readingList.update({ url, title: '新标题' })
    expect(titleOnly).toMatchObject({ url, title: '新标题', hasBeenRead: false })
    expect(titleOnly.lastUpdateTime).toBeGreaterThan(titleOnly.creationTime)
    expect(calls.filter((call) => call.startsWith('updateEntry:'))).toEqual([
      `updateEntry:${url}:新标题:`,
    ])

    const readOnly = await readingList.update({ url, hasBeenRead: true })
    expect(readOnly).toMatchObject({ url, title: '新标题', hasBeenRead: true })

    const combined = await readingList.update({
      url,
      title: '最终标题',
      hasBeenRead: false,
    })
    expect(combined).toMatchObject({ url, title: '最终标题', hasBeenRead: false })
    expect([...entries.keys()]).toEqual([url])
    expect(calls.filter((call) => call.startsWith('updateEntry:'))).toEqual([
      `updateEntry:${url}:新标题:`,
      `updateEntry:${url}::true`,
      `updateEntry:${url}:最终标题:false`,
    ])
  })

  test('update 没有任何改动时直接报错，不做静默空操作', async () => {
    const url = 'https://update.example'
    const { api, calls } = createFakeReadingListApi([
      makeEntry({ url, title: '原标题', hasBeenRead: false }),
    ])
    const readingList = createReadingListDomain(api)

    await expect(readingList.update({ url })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(calls).toEqual([])
  })

  test('update 不存在的条目直接报错，不调用 updateEntry', async () => {
    const { api, calls } = createFakeReadingListApi()
    const readingList = createReadingListDomain(api)

    await expect(
      readingList.update({ url: 'https://missing.example', title: 'x' }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('reading list entry not found'),
    })
    expect(calls.some((call) => call.startsWith('updateEntry:'))).toBe(false)
  })

  test('update 读回为空时报 READING_LIST_WRITE_UNVERIFIED，不返回合并后的旧快照', async () => {
    const url = 'https://concurrent.example'
    let updated = false
    let queries = 0
    const calls: string[] = []
    const api: ReadingListApi = {
      addEntry: async () => {},
      query: async () => {
        queries += 1
        // 第一次确认存在；updateEntry 之后条目被并发移除，读回为空。
        if (queries === 1) return [makeEntry({ url, title: '旧标题', hasBeenRead: false })]
        return []
      },
      updateEntry: async () => {
        updated = true
        calls.push(`updateEntry:${url}`)
      },
      removeEntry: async () => {},
    }
    const readingList = createReadingListDomain(api)

    await expect(readingList.update({ url, title: '新标题' })).rejects.toMatchObject({
      code: 'READING_LIST_WRITE_UNVERIFIED',
      message: expect.stringContaining('could not be read back'),
      suggestedAction: expect.stringContaining('reading-list get'),
      details: { field: 'url', url, operation: 'update' },
    })
    expect(updated).toBe(true)
    expect(calls).toEqual([`updateEntry:${url}`])
  })

  test('remove 删除条目并返回 { url, removed: true }', async () => {
    const url = 'https://remove.example'
    const { api, calls, entries } = createFakeReadingListApi([makeEntry({ url, title: '待删除' })])
    const readingList = createReadingListDomain(api)

    const removed = await readingList.remove({ url })

    expect(removed).toEqual({ url, removed: true })
    expect(entries.has(url)).toBe(false)
    expect(calls).toContain(`removeEntry:${url}`)
  })

  test('remove 不存在的条目直接报错，不静默成功', async () => {
    const { api, calls } = createFakeReadingListApi()
    const readingList = createReadingListDomain(api)

    await expect(readingList.remove({ url: 'https://missing.example' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('reading list entry not found'),
    })
    expect(calls.some((call) => call.startsWith('removeEntry:'))).toBe(false)
  })

  test('扩展缺少 readingList 权限时报 READING_LIST_UNAVAILABLE', async () => {
    const readingList = createReadingListDomain()

    await expect(readingList.list({}, {})).rejects.toMatchObject({
      code: 'READING_LIST_UNAVAILABLE',
      details: { permission: 'readingList' },
    })
  })
})

describe('reading-list command args validation', () => {
  test('各 action 只接受自己的业务字段，允许字段校验通过', () => {
    for (const args of [
      { action: 'list' },
      {
        action: 'list',
        hasBeenRead: true,
        pageIdx: 0,
        pageSize: 1,
        limit: 1,
        cursor: 'abc',
      },
      {
        action: 'search',
        query: 'docs',
        hasBeenRead: false,
        pageIdx: 0,
        pageSize: 50,
        limit: 20,
        cursor: 'abc',
      },
      { action: 'get', url: 'https://example.com' },
      { action: 'add', url: 'https://example.com', title: '', hasBeenRead: true },
      { action: 'update', url: 'https://example.com', title: '标题', hasBeenRead: false },
      { action: 'remove', url: 'https://example.com' },
      // 外层注入的通用字段不能被 reading-list 的 per-action 校验误伤。
      {
        action: 'remove',
        url: 'https://example.com',
        workspace: 'ws-1',
        autoAttach: false,
        responseFormat: 'detailed',
      },
    ]) {
      expect(() => validateCommandArgs('reading-list', args)).not.toThrow()
    }
  })

  test('跨 action 的业务字段直接报 INVALID_COMMAND_ARGS', () => {
    const invalidCases: Array<Record<string, unknown>> = [
      { action: 'remove', url: 'https://example.com', hasBeenRead: false },
      { action: 'get', url: 'https://example.com', hasBeenRead: true },
      { action: 'list', title: 'x' },
      { action: 'search', query: 'docs', title: 'x' },
      { action: 'remove', url: 'https://example.com', title: 'x' },
      { action: 'list', url: 'https://example.com' },
      { action: 'search', query: 'docs', url: 'https://example.com' },
      { action: 'get', url: 'https://example.com', query: 'docs' },
      { action: 'add', url: 'https://example.com', query: 'docs' },
      { action: 'update', url: 'https://example.com', query: 'docs' },
      { action: 'remove', url: 'https://example.com', query: 'docs' },
      { action: 'get', url: 'https://example.com', pageIdx: 0 },
      { action: 'get', url: 'https://example.com', pageSize: 10 },
      { action: 'get', url: 'https://example.com', limit: 10 },
      { action: 'get', url: 'https://example.com', cursor: 'abc' },
      { action: 'add', url: 'https://example.com', pageIdx: 0 },
      { action: 'update', url: 'https://example.com', limit: 10 },
      { action: 'remove', url: 'https://example.com', pageSize: 10 },
    ]

    for (const args of invalidCases) {
      expect(() => validateCommandArgs('reading-list', args)).toThrow(
        /invalid command arguments for reading-list:/,
      )
      try {
        validateCommandArgs('reading-list', args)
      } catch (error) {
        expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
      }
    }
  })

  test('必填字段缺失时报错', () => {
    for (const action of ['get', 'add', 'update', 'remove']) {
      expect(() => validateCommandArgs('reading-list', { action })).toThrow(/url/)
    }
    expect(() => validateCommandArgs('reading-list', { action: 'search' })).toThrow(/query/)
  })

  test('limit/pageSize 必须是 >=1 的正整数，pageIdx 允许 0', () => {
    for (const args of [
      { action: 'list', limit: 0 },
      { action: 'list', limit: -1 },
      { action: 'list', limit: 1.5 },
      { action: 'list', pageSize: 0 },
      { action: 'search', query: 'q', pageSize: 0 },
      { action: 'list', pageIdx: -1 },
    ]) {
      expect(() => validateCommandArgs('reading-list', args)).toThrow(
        /invalid command arguments for reading-list:/,
      )
    }
    expect(() =>
      validateCommandArgs('reading-list', { action: 'list', limit: 1, pageIdx: 0 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('reading-list', { action: 'list', pageSize: 1 })).not.toThrow()
  })

  test('batch 步骤走同一套 reading-list 协议校验', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          {
            command: 'reading-list',
            args: { action: 'remove', url: 'https://example.com', hasBeenRead: false },
          },
        ],
      }),
    ).toThrow(/url|hasBeenRead/)
  })
})
