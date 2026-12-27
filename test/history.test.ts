import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import {
  createHistoryDomain,
  type HistoryApi,
  type HistoryTimeRange,
} from '../extension/background/history.js'
import { createHistoryCommandHandler } from '../extension/background/command-router-history.js'
import { createCodedError } from '../extension/background/errors.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import type { HistoryListResult } from '../extension/background/history.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

interface FakeHistoryItem {
  url: string
  title?: string
  lastVisitTime?: number
  visitCount?: number
  typedCount?: number
}

interface FakeVisitItem {
  id: string
  visitTime?: number
  referringVisitId?: string
  transition?: string
}

/**
 * 内存假 chrome.history API：
 * - search 按 text 对标题/URL 做大小写不敏感匹配，空 text 返回全部；
 * - startTime/endTime 按闭区间过滤，再按 lastVisitTime 降序（同时间按 URL）排序后只返回前 maxResults 条，
 *   与 Chrome 一样会截断窗口，才能真实暴露分页窗口不足；
 * - getVisits 按 url 返回访问明细。
 */
function createFakeHistoryApi(
  options: { items?: FakeHistoryItem[]; visits?: Record<string, FakeVisitItem[]> } = {},
) {
  const items = options.items ?? []
  const visits = options.visits ?? {}
  const searchCalls: chrome.history.HistoryQuery[] = []
  const visitCalls: chrome.history.UrlDetails[] = []
  const deletedUrls: string[] = []

  const api: HistoryApi = {
    search: async (query) => {
      searchCalls.push(query)
      const needle = query.text.toLowerCase()
      const matched = items
        .filter(
          (item) =>
            needle === '' ||
            item.url.toLowerCase().includes(needle) ||
            (item.title ?? '').toLowerCase().includes(needle),
        )
        .filter(
          (item) =>
            (query.startTime === undefined || (item.lastVisitTime ?? 0) >= query.startTime) &&
            (query.endTime === undefined || (item.lastVisitTime ?? 0) <= query.endTime),
        )
        .sort((left, right) => {
          const leftTime = left.lastVisitTime ?? 0
          const rightTime = right.lastVisitTime ?? 0
          if (leftTime !== rightTime) return rightTime - leftTime
          if (left.url === right.url) return 0
          return left.url < right.url ? -1 : 1
        })
      return matched.slice(0, query.maxResults ?? matched.length).map((item, index) => ({
        id: `item-${index}`,
        url: item.url,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.lastVisitTime !== undefined ? { lastVisitTime: item.lastVisitTime } : {}),
        ...(item.visitCount !== undefined ? { visitCount: item.visitCount } : {}),
        ...(item.typedCount !== undefined ? { typedCount: item.typedCount } : {}),
      }))
    },
    getVisits: async (details) => {
      visitCalls.push(details)
      return (visits[details.url] ?? []).map(
        (visit) =>
          ({
            id: visit.id,
            visitId: visit.id,
            isLocal: true,
            referringVisitId: visit.referringVisitId ?? '0',
            transition: visit.transition ?? 'link',
            ...(visit.visitTime !== undefined ? { visitTime: visit.visitTime } : {}),
          }) as unknown as chrome.history.VisitItem,
      )
    },
    deleteUrl: async (details) => {
      deletedUrls.push(details.url)
      for (let index = items.length - 1; index >= 0; index -= 1) {
        if (items[index]!.url === details.url) items.splice(index, 1)
      }
      delete visits[details.url]
    },
  }

  return { api, items, visits, searchCalls, visitCalls, deletedUrls }
}

describe('history domain', () => {
  test('list 默认下发 text 空串，按最近访问时间降序、同时间按 URL 排序并补齐缺省字段', async () => {
    const { api, searchCalls } = createFakeHistoryApi({
      items: [
        { url: 'https://a.example', title: 'A', lastVisitTime: 100, visitCount: 2, typedCount: 1 },
        { url: 'https://c.example', title: 'C', lastVisitTime: 300 },
        { url: 'https://b.example', title: 'B', lastVisitTime: 100 },
        { url: 'https://bare.example' },
      ],
    })
    const history = createHistoryDomain(api)

    const result = await history.list({}, {})

    expect(searchCalls[0]).toEqual({ text: '', maxResults: 10_000 })
    expect(result.total).toBe(4)
    expect(result.entries.map((entry) => entry.url)).toEqual([
      'https://c.example',
      'https://a.example',
      'https://b.example',
      'https://bare.example',
    ])
    expect(result.entries[0]).toEqual({
      url: 'https://c.example',
      title: 'C',
      lastVisitTime: 300,
      lastVisitIso: new Date(300).toISOString(),
      visitCount: 0,
      typedCount: 0,
    })
    expect(result.entries[1]).toMatchObject({
      url: 'https://a.example',
      visitCount: 2,
      typedCount: 1,
    })
    expect(result.entries[3]).toEqual({
      url: 'https://bare.example',
      title: '',
      lastVisitTime: null,
      lastVisitIso: null,
      visitCount: 0,
      typedCount: 0,
    })
  })

  test('maxResults 自适应窗口：10_000 下限、按分页窗口放大、满窗翻倍与 500_000 上限拒绝', async () => {
    const { api, searchCalls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)

    await history.list({}, { pageIdx: 120, limit: 100 })
    await history.list({}, { pageIdx: 2_000, limit: 100 })
    await history.list({}, { pageIdx: 150, pageSize: 200 })
    await history.list({}, { pageIdx: 0, pageSize: 5, limit: 20 })

    expect(searchCalls.map((call) => call.maxResults)).toEqual([12_101, 200_101, 30_201, 10_000])

    // 10_001 条超过初始 10_000 窗口：满窗后翻倍到 20_000 再取一次，而不是直接截断。
    const tenThousandItems: FakeHistoryItem[] = Array.from({ length: 10_001 }, (_, index) => ({
      url: `https://history.example/item-${String(index).padStart(5, '0')}`,
      lastVisitTime: 10_001 - index,
    }))
    const doubling = createFakeHistoryApi({ items: tenThousandItems })
    const doublingHistory = createHistoryDomain(doubling.api)
    const listed = await doublingHistory.list({}, { limit: 100 })
    expect(doubling.searchCalls.map((call) => call.maxResults)).toEqual([10_000, 20_000])
    expect(listed.total).toBe(10_001)

    // 达到 500_000 窗口仍被截断时明确报错，不回退第一页也不虚报结束。
    const capCalls: number[] = []
    const cappedHistory = createHistoryDomain({
      search: async (query) => {
        const maxResults = query.maxResults ?? 0
        capCalls.push(maxResults)
        // 用稀疏数组模拟「返回条数恰好等于窗口上限」，只关心长度，不分配 50 万个对象。
        const truncated: chrome.history.HistoryItem[] = []
        truncated.length = maxResults
        return truncated
      },
      getVisits: async () => [],
      deleteUrl: async () => {},
    })
    await expect(cappedHistory.list({}, { limit: 100 })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      suggestedAction: expect.stringContaining('--start/--end'),
    })
    expect(capCalls).toEqual([10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 500_000])
  })

  test('list 把 ISO 字符串、数字字符串和 epoch 毫秒归一化后透传时间过滤', async () => {
    const { api, searchCalls } = createFakeHistoryApi({
      items: [
        { url: 'https://early.example', lastVisitTime: Date.parse('2026-01-01T00:00:00Z') },
        { url: 'https://late.example', lastVisitTime: Date.parse('2026-06-01T00:00:00Z') },
      ],
    })
    const history = createHistoryDomain(api)

    const iso = await history.list(
      { startTime: '2026-03-01T00:00:00Z', endTime: '2026-12-01T00:00:00Z' },
      {},
    )
    expect(searchCalls[0]).toMatchObject({
      text: '',
      startTime: Date.parse('2026-03-01T00:00:00Z'),
      endTime: Date.parse('2026-12-01T00:00:00Z'),
    })
    expect(iso.entries.map((entry) => entry.url)).toEqual(['https://late.example'])

    await history.list({ startTime: '1700000000000' }, {})
    expect(searchCalls[1]?.startTime).toBe(1_700_000_000_000)

    await history.list({ endTime: 1_800_000_000_000 }, {})
    expect(searchCalls[2]?.endTime).toBe(1_800_000_000_000)
    expect(searchCalls[2] !== undefined && 'startTime' in searchCalls[2]).toBe(false)
  })

  test('无法解析的时间字符串、负数与 start > end 报 INVALID_COMMAND_ARGS，不调用 API', async () => {
    const { api, searchCalls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)
    const invalidRanges: HistoryTimeRange[] = [
      { startTime: 'not-a-date' },
      { endTime: '   ' },
      { startTime: -1 },
      { startTime: Number.NaN },
      { startTime: 2_000, endTime: 1_000 },
      { startTime: '2026-12-01T00:00:00Z', endTime: '2026-01-01T00:00:00Z' },
    ]

    for (const options of invalidRanges) {
      await expect(history.list(options, {})).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }
    expect(searchCalls).toEqual([])
  })

  test('search trim 查询下发，并用小写/时间归一化后的指纹复用 cursor，不同查询报 INVALID_CURSOR', async () => {
    const { api, searchCalls } = createFakeHistoryApi({
      items: [
        { url: 'https://docs.example/1', title: 'Docs One', lastVisitTime: 300 },
        { url: 'https://docs.example/2', title: 'Docs Two', lastVisitTime: 200 },
        { url: 'https://docs.example/3', title: 'Docs Three', lastVisitTime: 100 },
      ],
    })
    const history = createHistoryDomain(api)

    const first = await history.search({ query: '  DOCS  ' }, { limit: 1 })
    expect(searchCalls[0]).toMatchObject({ text: 'DOCS', maxResults: 10_000 })
    expect(first.entries.map((entry) => entry.url)).toEqual(['https://docs.example/1'])
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await history.search({ query: 'docs' }, { limit: 1, cursor })
    expect(second.entries.map((entry) => entry.url)).toEqual(['https://docs.example/2'])

    await expect(history.search({ query: 'other' }, { limit: 1, cursor })).rejects.toMatchObject({
      code: 'INVALID_CURSOR',
    })
    await expect(
      history.search({ query: 'docs', startTime: '2026-01-01T00:00:00Z' }, { limit: 1, cursor }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })

    // ISO 与等价 epoch 毫秒属于同一过滤条件，必须能继续用同一个 cursor。
    const byIso = await history.search(
      { query: 'docs', startTime: '1970-01-01T00:00:00Z' },
      { limit: 1 },
    )
    const isoCursor = byIso.pagination.nextCursor
    expect(isoCursor).toBeTruthy()
    const byEpoch = await history.search(
      { query: ' DOCS ', startTime: 0 },
      { limit: 1, cursor: isoCursor! },
    )
    expect(byEpoch.entries.map((entry) => entry.url)).toEqual(['https://docs.example/2'])
  })

  test('search 空白查询直接报 INVALID_COMMAND_ARGS，不调用浏览器 API', async () => {
    const { api, searchCalls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)

    await expect(history.search({ query: '   ' }, {})).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(searchCalls).toEqual([])
  })

  test('visits 按 visitTime 降序返回明细、带 ISO 时间与 transition，并按 url 绑定 cursor', async () => {
    const url = 'https://docs.example/guide'
    const { api, visitCalls } = createFakeHistoryApi({
      visits: {
        [url]: [
          { id: 'v1', visitTime: 100, transition: 'link', referringVisitId: '0' },
          { id: 'v2', visitTime: 300, transition: 'typed', referringVisitId: 'v1' },
          { id: 'v3', visitTime: 200, transition: 'reload', referringVisitId: '' },
        ],
        'https://other.example': [{ id: 'v4', visitTime: 400 }],
      },
    })
    const history = createHistoryDomain(api)

    const first = await history.visits(url, { limit: 2 })
    expect(visitCalls[0]).toEqual({ url })
    expect(first.url).toBe(url)
    expect(first.total).toBe(3)
    expect(first.visits).toEqual([
      {
        id: 'v2',
        visitTime: 300,
        visitTimeIso: new Date(300).toISOString(),
        referringVisitId: 'v1',
        transition: 'typed',
      },
      {
        id: 'v3',
        visitTime: 200,
        visitTimeIso: new Date(200).toISOString(),
        referringVisitId: '',
        transition: 'reload',
      },
    ])
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()

    const second = await history.visits(url, { limit: 2, cursor })
    expect(second.visits.map((visit) => visit.id)).toEqual(['v1'])

    await expect(
      history.visits('https://other.example', { limit: 2, cursor }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
  })

  test('visits 缺少 visitTime 时返回 null，不伪造时间', async () => {
    const url = 'https://missing-time.example'
    const { api } = createFakeHistoryApi({
      visits: { [url]: [{ id: 'v1', visitTime: 100 }, { id: 'v2' }] },
    })
    const history = createHistoryDomain(api)

    const result = await history.visits(url, {})

    expect(result.visits).toEqual([
      {
        id: 'v1',
        visitTime: 100,
        visitTimeIso: new Date(100).toISOString(),
        referringVisitId: '0',
        transition: 'link',
      },
      {
        id: 'v2',
        visitTime: null,
        visitTimeIso: null,
        referringVisitId: '0',
        transition: 'link',
      },
    ])
  })

  test('分页支持 limit/pageIdx/pageSize/cursor，cursor 与 pageIdx 同用报 INVALID_COMMAND_ARGS', async () => {
    const { api } = createFakeHistoryApi({
      items: [
        { url: 'https://a.example', lastVisitTime: 400 },
        { url: 'https://b.example', lastVisitTime: 300 },
        { url: 'https://c.example', lastVisitTime: 200 },
        { url: 'https://d.example', lastVisitTime: 100 },
      ],
    })
    const history = createHistoryDomain(api)

    const secondPage = await history.list({}, { limit: 2, pageIdx: 1 })
    expect(secondPage.entries.map((entry) => entry.url)).toEqual([
      'https://c.example',
      'https://d.example',
    ])
    expect(secondPage.pagination).toMatchObject({
      currentPage: 1,
      totalPages: 2,
      hasPreviousPage: true,
      hasNextPage: false,
    })

    const pageSized = await history.list({}, { pageSize: 3 })
    expect(pageSized.entries.map((entry) => entry.url)).toEqual([
      'https://a.example',
      'https://b.example',
      'https://c.example',
    ])
    expect(pageSized.pagination.nextCursor).toBeTruthy()

    const first = await history.list({}, { limit: 2 })
    const cursor = first.pagination.nextCursor
    expect(cursor).toBeTruthy()
    const continued = await history.list({}, { limit: 2, cursor })
    expect(continued.entries.map((entry) => entry.url)).toEqual([
      'https://c.example',
      'https://d.example',
    ])

    await expect(history.list({}, { limit: 2, cursor, pageIdx: 1 })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
  })

  test('10,001 条记录用 cursor + limit 100 全量翻页，无重复无遗漏且单页窗口循环有界', async () => {
    const total = 10_001
    const items: FakeHistoryItem[] = Array.from({ length: total }, (_, index) => ({
      url: `https://history.example/item-${String(index).padStart(5, '0')}`,
      lastVisitTime: total - index,
    }))
    const { api, searchCalls } = createFakeHistoryApi({ items })
    const history = createHistoryDomain(api)

    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    for (;;) {
      const callsBefore = searchCalls.length
      const page = await history.list(
        {},
        { limit: 100, ...(cursor !== undefined ? { cursor } : {}) },
      )
      // 每次请求的窗口扩展循环（10_000 → 20_000 翻倍）应保持常数级，不随数据量线性增长。
      expect(searchCalls.length - callsBefore).toBeLessThanOrEqual(4)
      expect(page.total).toBe(total)
      seen.push(...page.entries.map((entry) => entry.url))
      pages += 1
      if (!page.pagination.hasNextPage) {
        expect(page.pagination.nextCursor).toBeUndefined()
        break
      }
      expect(page.pagination.nextCursor).toBeTruthy()
      cursor = page.pagination.nextCursor
    }

    expect(pages).toBe(101)
    expect(seen).toHaveLength(total)
    expect(new Set(seen).size).toBe(total)
    expect(seen[0]).toBe('https://history.example/item-00000')
    expect(seen[total - 1]).toBe('https://history.example/item-10000')
  })

  test('未传 limit 时 pageSize 沿用旧上限 200，深页码不会因窗口不足回退第一页', async () => {
    const total = 12_000
    const items: FakeHistoryItem[] = Array.from({ length: total }, (_, index) => ({
      url: `https://history.example/item-${String(index).padStart(5, '0')}`,
      lastVisitTime: total - index,
    }))
    const { api, searchCalls } = createFakeHistoryApi({ items })
    const history = createHistoryDomain(api)

    const result = await history.list({}, { pageIdx: 50, pageSize: 200 })

    expect(searchCalls[0]?.maxResults).toBe(10_201)
    expect(result.total).toBe(total)
    expect(result.entries).toHaveLength(200)
    expect(result.entries[0]?.url).toBe('https://history.example/item-10000')
    expect(result.pagination).toMatchObject({
      currentPage: 50,
      invalidPage: false,
    })
  })

  test('共享时间解析严格性：UTC 语义等价，拒绝不存在日期与 null，0 合法', async () => {
    const { api, searchCalls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)

    const accepted: Array<{ input: string | number; expected: number }> = [
      { input: '2026-12-01', expected: Date.UTC(2026, 11, 1) },
      { input: '2026-12-01T08:00:00+08:00', expected: Date.UTC(2026, 11, 1) },
      { input: '2026-12-01T00:00:00Z', expected: Date.UTC(2026, 11, 1) },
      { input: '2026-12-01T00:00:00', expected: Date.UTC(2026, 11, 1) },
      { input: 0, expected: 0 },
    ]
    for (const { input, expected } of accepted) {
      expect(() =>
        validateCommandArgs('history', { action: 'list', startTime: input }),
      ).not.toThrow()
      await history.list({ startTime: input }, {})
      expect(searchCalls.at(-1)?.startTime).toBe(expected)
    }
    expect(searchCalls[1]?.startTime).toBe(searchCalls[2]?.startTime)
    expect(searchCalls[2]?.startTime).toBe(searchCalls[3]?.startTime)

    const rejected: unknown[] = [
      '2026-02-30',
      '2026-02-30T00:00:00Z',
      '12/01/2026',
      '2026-13-01',
      null,
    ]
    for (const input of rejected) {
      expect(() => validateCommandArgs('history', { action: 'list', startTime: input })).toThrow(
        /invalid command arguments for history:/,
      )
      await expect(
        history.list({ startTime: input } as unknown as HistoryTimeRange, {}),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    }
  })

  test('pageIdx: 0 与 cursor 同用被协议层、域入口与 CLI 一致拒绝', async () => {
    const protocolCases: Array<Record<string, unknown>> = [
      { action: 'list', pageIdx: 0, cursor: 'abc' },
      { action: 'search', query: 'docs', pageIdx: 0, cursor: 'abc' },
      { action: 'visits', url: 'https://example.com', pageIdx: 0, cursor: 'abc' },
    ]
    for (const args of protocolCases) {
      expect(() => validateCommandArgs('history', args)).toThrow(
        /cursor cannot be combined with pageIdx/,
      )
    }

    const { api, searchCalls, visitCalls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)
    const pagination = { pageIdx: 0, cursor: 'abc' }
    await expect(history.list({}, pagination)).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    await expect(history.search({ query: 'docs' }, pagination)).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    await expect(history.visits('https://example.com', pagination)).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(searchCalls).toEqual([])
    expect(visitCalls).toEqual([])

    const cli = await runCli(['history', 'list', '--page-idx', '0', '--cursor', 'abc'])
    expect(cli.exitCode).toBe(1)
    expect(cli.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(cli.stdout).error
    expect(error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(error.message).toBe('--cursor cannot be combined with --page-idx')
  })

  test('扩展缺少 history 权限时报 HISTORY_UNAVAILABLE', async () => {
    const globals = globalThis as { chrome?: unknown }
    const hadChrome = 'chrome' in globals
    const originalChrome = globals.chrome
    try {
      for (const chromeValue of [undefined, {}]) {
        globals.chrome = chromeValue
        const history = createHistoryDomain()
        await expect(history.list({}, {})).rejects.toMatchObject({
          code: 'HISTORY_UNAVAILABLE',
          details: { permission: 'history' },
          suggestedAction: expect.stringContaining('chrome://extensions'),
        })
      }
    } finally {
      if (hadChrome) globals.chrome = originalChrome
      else delete globals.chrome
    }
  })
})

describe('history deleteUrl', () => {
  const url = 'https://example.com/a?x=1'
  const otherUrl = 'https://example.com/b'

  test('按精确 URL 删除：只删该 URL，返回 visitCountBeforeDelete 与 remainingVisits', async () => {
    const { api, items, visits, deletedUrls } = createFakeHistoryApi({
      items: [
        { url, title: 'A', lastVisitTime: 200 },
        { url: otherUrl, title: 'B', lastVisitTime: 100 },
      ],
      visits: {
        [url]: [
          { id: 'v1', visitTime: 100 },
          { id: 'v2', visitTime: 200 },
        ],
        [otherUrl]: [{ id: 'v3', visitTime: 50 }],
      },
    })
    const history = createHistoryDomain(api)

    const result = await history.deleteUrl(url)

    expect(result).toEqual({
      deleted: true,
      url,
      visitCountBeforeDelete: 2,
      remainingVisits: 0,
    })
    expect(deletedUrls).toEqual([url])
    expect(items.map((item) => item.url)).toEqual([otherUrl])
    expect(visits[url]).toBeUndefined()
    expect(await history.visits(otherUrl, {})).toMatchObject({ total: 1 })
  })

  test('历史里不存在的精确 URL 报 INVALID_COMMAND_ARGS，不调用 deleteUrl', async () => {
    const { api, deletedUrls } = createFakeHistoryApi({
      items: [{ url: otherUrl }],
      visits: { [otherUrl]: [{ id: 'v1', visitTime: 50 }] },
    })
    const history = createHistoryDomain(api)

    await expect(history.deleteUrl(url)).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'url' },
    })
    expect(deletedUrls).toEqual([])
  })

  test('空白 url 报 INVALID_COMMAND_ARGS，且 getVisits/deleteUrl 均未调用', async () => {
    const { api, visitCalls, deletedUrls } = createFakeHistoryApi()
    const history = createHistoryDomain(api)

    await expect(history.deleteUrl('  ')).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'url' },
    })
    expect(visitCalls).toEqual([])
    expect(deletedUrls).toEqual([])
  })

  test('deleteUrl 抛普通错误时报 HISTORY_DELETE_FAILED 且只尝试一次', async () => {
    const { api, visitCalls } = createFakeHistoryApi({
      items: [{ url }],
      visits: { [url]: [{ id: 'v1', visitTime: 100 }] },
    })
    let deleteCalls = 0
    const history = createHistoryDomain({
      ...api,
      deleteUrl: async () => {
        deleteCalls += 1
        throw new Error('native fail')
      },
    })

    await expect(history.deleteUrl(url)).rejects.toMatchObject({
      code: 'HISTORY_DELETE_FAILED',
      details: { field: 'url', stage: 'delete', reason: 'native fail' },
    })
    expect(deleteCalls).toBe(1)
    expect(visitCalls).toHaveLength(1)
  })

  test('预查 getVisits 抛普通错误时报 HISTORY_DELETE_FAILED（stage=precheck），不调用 deleteUrl', async () => {
    const { api } = createFakeHistoryApi({
      items: [{ url }],
      visits: { [url]: [{ id: 'v1', visitTime: 100 }] },
    })
    let getVisitsCalls = 0
    let deleteCalls = 0
    const history = createHistoryDomain({
      ...api,
      getVisits: async () => {
        getVisitsCalls += 1
        throw new Error('precheck io error')
      },
      deleteUrl: async () => {
        deleteCalls += 1
      },
    })

    let caught: unknown
    try {
      await history.deleteUrl(url)
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'HISTORY_DELETE_FAILED',
      message: expect.stringContaining('before delete'),
      details: { field: 'url', stage: 'precheck', reason: 'precheck io error' },
    })
    expect((caught as Error).message).not.toContain('not found')
    expect(getVisitsCalls).toBe(1)
    expect(deleteCalls).toBe(0)
  })

  test('预查与 deleteUrl 的 coded 错误原样透传，不被二次包装', async () => {
    const { api } = createFakeHistoryApi({
      items: [{ url }],
      visits: { [url]: [{ id: 'v1', visitTime: 100 }] },
    })

    const precheckHistory = createHistoryDomain({
      ...api,
      getVisits: async () => {
        throw createCodedError('precheck coded', 'SOME_CODE')
      },
    })
    await expect(precheckHistory.deleteUrl(url)).rejects.toMatchObject({ code: 'SOME_CODE' })

    let deleteCalls = 0
    const deleteHistory = createHistoryDomain({
      ...api,
      deleteUrl: async () => {
        deleteCalls += 1
        throw createCodedError('delete coded', 'OTHER_CODE')
      },
    })
    await expect(deleteHistory.deleteUrl(url)).rejects.toMatchObject({ code: 'OTHER_CODE' })
    expect(deleteCalls).toBe(1)
  })

  test('删后复核 getVisits 失败时返回 remainingVisits: null 且带非空 warning', async () => {
    const { api } = createFakeHistoryApi({
      items: [{ url }],
      visits: { [url]: [{ id: 'v1', visitTime: 100 }] },
    })
    let getVisitsCalls = 0
    const history = createHistoryDomain({
      ...api,
      getVisits: async (details) => {
        getVisitsCalls += 1
        if (getVisitsCalls > 1) throw new Error('readback failed')
        return await api.getVisits(details)
      },
    })

    const result = await history.deleteUrl(url)

    expect(result).toMatchObject({
      deleted: true,
      url,
      visitCountBeforeDelete: 1,
      remainingVisits: null,
    })
    expect('warning' in result).toBe(true)
    expect(typeof result.warning).toBe('string')
    expect((result.warning ?? '').length).toBeGreaterThan(0)
    expect(getVisitsCalls).toBe(2)
  })

  test('删后复核仍有残留访问时返回 remainingVisits 与 warning', async () => {
    const { api } = createFakeHistoryApi({
      items: [{ url }],
      visits: {
        [url]: [
          { id: 'v1', visitTime: 100 },
          { id: 'v2', visitTime: 200 },
        ],
      },
    })
    const history = createHistoryDomain({
      ...api,
      deleteUrl: async () => {
        // 模拟原生只删掉部分访问或并发访问：数据仍有残留。
      },
    })

    const result = await history.deleteUrl(url)

    expect(result.deleted).toBe(true)
    expect(result.visitCountBeforeDelete).toBe(2)
    expect(result.remainingVisits).toBe(2)
    expect(result.warning).toContain('remaining')
  })
})

describe('history command args validation', () => {
  test('三个 action 的合法业务字段与分页字段通过校验', () => {
    for (const args of [
      { action: 'list' },
      {
        action: 'list',
        startTime: '2026-01-01T00:00:00Z',
        endTime: '2026-12-01T00:00:00Z',
        pageIdx: 0,
        pageSize: 10,
        limit: 20,
      },
      { action: 'list', cursor: 'abc' },
      { action: 'list', startTime: 1_700_000_000_000, endTime: '1900000000000' },
      { action: 'search', query: 'docs', startTime: '2026-01-01', limit: 5 },
      {
        action: 'visits',
        url: 'https://example.com',
        limit: 5,
        pageIdx: 0,
        pageSize: 10,
      },
      { action: 'visits', url: 'https://example.com', cursor: 'abc' },
      { action: 'delete', url: 'https://example.com/a?x=1' },
      {
        action: 'visits',
        url: 'https://example.com',
        workspace: 'ws-1',
        autoAttach: false,
        responseFormat: 'detailed',
      },
    ]) {
      expect(() => validateCommandArgs('history', args)).not.toThrow()
    }
  })

  test('未知 action、缺失必填、越界字段与非法取值都报 INVALID_COMMAND_ARGS', () => {
    const invalidCases: Array<Record<string, unknown>> = [
      { action: 'search' },
      { action: 'search', query: '   ' },
      { action: 'visits' },
      { action: 'visits', url: '' },
      { action: 'delete' },
      { action: 'delete', url: '' },
      { action: 'delete', url: 'https://example.com', query: 'x' },
      { action: 'delete', url: 'https://example.com', startTime: '2026-01-01T00:00:00Z' },
      { action: 'delete', url: 'https://example.com', endTime: 1_000 },
      { action: 'delete', url: 'https://example.com', limit: 5 },
      { action: 'delete', url: 'https://example.com', cursor: 'abc' },
      { action: 'delete', url: 'https://example.com', pageIdx: 1 },
      { action: 'delete', url: 'https://example.com', pageSize: 10 },
      { action: 'visits', url: 'https://example.com', startTime: '2026-01-01T00:00:00Z' },
      { action: 'visits', url: 'https://example.com', endTime: 1_000 },
      { action: 'list', query: 'docs' },
      { action: 'search', query: 'docs', url: 'https://example.com' },
      { action: 'list', url: 'https://example.com' },
      { action: 'list', pageSize: 0 },
      { action: 'list', limit: 0 },
      { action: 'list', pageIdx: -1 },
      { action: 'search', query: 'docs', pageSize: 1.5 },
      { action: 'list', startTime: 'not-a-date' },
      { action: 'list', endTime: '   ' },
      { action: 'list', startTime: -1 },
      { action: 'list', startTime: true },
      { action: 'list', startTime: 2_000, endTime: 1_000 },
      { action: 'list', startTime: '2026-12-01T00:00:00Z', endTime: '2026-01-01T00:00:00Z' },
      { action: 'list', bogus: true },
    ]

    for (const args of invalidCases) {
      expect(() => validateCommandArgs('history', args)).toThrow(
        /invalid command arguments for history:/,
      )
      try {
        validateCommandArgs('history', args)
      } catch (error) {
        expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
      }
    }
  })

  test('未知 action 与非法时间字段的 details 带 field/expected/value', () => {
    try {
      validateCommandArgs('history', { action: 'expunge' })
      throw new Error('expected validation to fail')
    } catch (error) {
      const err = error as { code?: string; details?: Record<string, unknown> }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details).toMatchObject({
        field: 'action',
        value: 'expunge',
        expected: 'list|search|visits|delete',
      })
    }

    try {
      validateCommandArgs('history', { action: 'list', startTime: 'nope' })
      throw new Error('expected validation to fail')
    } catch (error) {
      const err = error as { code?: string; details?: Record<string, unknown> }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details).toMatchObject({ field: 'startTime', value: 'nope' })
    }
  })

  test('delete 下禁用字段显式传 null 也被拒绝', () => {
    for (const key of ['query', 'startTime', 'endTime', 'pageIdx', 'pageSize', 'limit', 'cursor']) {
      const args: Record<string, unknown> = {
        action: 'delete',
        url: 'https://example.com',
        [key]: null,
      }
      expect(() => validateCommandArgs('history', args)).toThrow(
        /invalid command arguments for history:/,
      )
      try {
        validateCommandArgs('history', args)
      } catch (error) {
        const err = error as { code?: string; details?: { field?: string } }
        expect(err.code).toBe('INVALID_COMMAND_ARGS')
        expect(err.details?.field).toBe(key)
      }
    }
  })

  test('batch 步骤走同一套 history 协议校验', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          {
            command: 'history',
            args: { action: 'visits', url: 'https://example.com', startTime: 1_000 },
          },
        ],
      }),
    ).toThrow(/startTime/)
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'history', args: { action: 'search', query: 'docs' } }],
      }),
    ).not.toThrow()
  })
})

describe('history 超大页码与初始窗口防御', () => {
  test('超过 500,000 窗口或非法 pageIdx 在调用 chrome.history.search 前直接拒绝', async () => {
    const { api, searchCalls } = createFakeHistoryApi()
    const domain = createHistoryDomain(api)
    const badPages: number[] = [
      1_000_000,
      Number.MAX_VALUE,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      -1,
    ]
    for (const pageIdx of badPages) {
      let error: unknown
      try {
        await domain.list({}, { pageIdx, limit: 100 })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    }
    expect(searchCalls).toHaveLength(0)
  })
})

describe('history 路由参数透传', () => {
  test('scope.pageIdx 被路由默认填 0 时，未显式传 pageIdx 的 cursor 续页正常翻页且显式 pageIdx:0 仍拒绝', async () => {
    const { api } = createFakeHistoryApi({
      items: [
        { url: 'https://example.com/1', title: 'one', lastVisitTime: 300 },
        { url: 'https://example.com/2', title: 'two', lastVisitTime: 200 },
        { url: 'https://example.com/3', title: 'three', lastVisitTime: 100 },
      ],
    })
    const { handleHistoryCommand } = createHistoryCommandHandler({
      history: createHistoryDomain(api),
    })
    const scopeOf = (args: Record<string, unknown>, cursor = '') =>
      stub<CommandRunScope>({ command: 'history', action: 'list', args, pageIdx: 0, cursor })

    const first = (await handleHistoryCommand(
      scopeOf({ action: 'list', limit: 1 }),
    )) as HistoryListResult
    const token = first.pagination.nextCursor ?? ''
    expect(token).not.toBe('')

    const second = (await handleHistoryCommand(
      scopeOf({ action: 'list', limit: 1, cursor: token }, token),
    )) as HistoryListResult
    expect(second.entries[0]?.url).toBe('https://example.com/2')
    expect(second.pagination.hasPreviousPage).toBe(true)

    let caught: unknown
    try {
      await handleHistoryCommand(
        scopeOf({ action: 'list', limit: 1, pageIdx: 0, cursor: token }, token),
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })
})
