import { describe, expect, test } from 'bun:test'
import { createDownloadsDomain } from '../extension/background/downloads.js'
import type { DownloadItemLike, DownloadsApi } from '../extension/background/downloads.js'
import { createExtensionState } from '../extension/background/state.js'
import type { ExtensionState } from '../extension/background/types.js'

type SearchDownloads = (query: { id: number }) => Promise<DownloadItemLike[]>

function createDownloadsHarness(searchDownloads?: SearchDownloads) {
  const state = createExtensionState(57978)
  const downloads = createDownloadsDomain(state, searchDownloads ? { searchDownloads } : undefined)
  return { state, downloads }
}

describe('downloads buffer tracking', () => {
  test('onCreated 记录完整快照，onChanged 只合并 Chrome 真实 delta 的字段', async () => {
    const searchCalls: Array<{ id: number }> = []
    const { state, downloads } = createDownloadsHarness(async (query) => {
      searchCalls.push(query)
      return [
        {
          id: 1,
          url: 'https://example.com/file.zip',
          filename: '/tmp/file.zip',
          state: 'complete',
          bytesReceived: 1000,
          totalBytes: 1000,
          danger: 'safe',
          startTime: '2026-01-01T00:00:00.000Z',
          endTime: '2026-01-01T00:00:01.000Z',
        },
      ]
    })

    downloads.handleCreated({
      id: 1,
      url: 'https://example.com/file.zip',
      filename: '/tmp/file.zip',
      state: 'in_progress',
      bytesReceived: 0,
      totalBytes: 1000,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    // DownloadDelta 没有 bytesReceived（Chrome 从不下发该字段），进度只能靠 search 快照补齐
    await downloads.handleChanged({
      id: 1,
      state: { current: 'complete' },
      endTime: { current: '2026-01-01T00:00:01.000Z' },
    })

    expect(searchCalls).toEqual([{ id: 1 }])
    expect(state.session.downloads).toHaveLength(1)
    expect(state.session.downloads[0]).toEqual({
      id: 1,
      url: 'https://example.com/file.zip',
      filename: '/tmp/file.zip',
      state: 'complete',
      paused: false,
      bytesReceived: 1000,
      totalBytes: 1000,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T00:00:01.000Z',
    })
  })

  test('下载进行中不触发 search，终态才刷新一次', async () => {
    const searchCalls: Array<{ id: number }> = []
    const { downloads } = createDownloadsHarness(async (query) => {
      searchCalls.push(query)
      return [{ id: 2, state: 'complete', bytesReceived: 5, totalBytes: 5 }]
    })

    downloads.handleCreated({
      id: 2,
      url: 'https://example.com/live.zip',
      filename: '/tmp/live.zip',
      state: 'in_progress',
      bytesReceived: 0,
      totalBytes: 5,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    await downloads.handleChanged({ id: 2, filename: { current: '/tmp/live (1).zip' } })
    await downloads.handleChanged({ id: 2, state: { current: 'complete' } })

    expect(searchCalls).toEqual([{ id: 2 }])
  })

  test('中断下载同样刷新快照，并保留 delta 给出的失败原因', async () => {
    const searchCalls: Array<{ id: number }> = []
    const { state, downloads } = createDownloadsHarness(async (query) => {
      searchCalls.push(query)
      return [
        {
          id: 3,
          state: 'interrupted',
          bytesReceived: 64,
          totalBytes: 100,
          error: 'NETWORK_FAILED',
          endTime: '2026-01-01T00:00:02.000Z',
        },
      ]
    })

    downloads.handleCreated({
      id: 3,
      url: 'https://example.com/broken.zip',
      filename: '/tmp/broken.zip',
      state: 'in_progress',
      bytesReceived: 10,
      totalBytes: 100,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    await downloads.handleChanged({
      id: 3,
      state: { current: 'interrupted' },
      error: { current: 'NETWORK_FAILED' },
      endTime: { current: '2026-01-01T00:00:02.000Z' },
    })

    expect(searchCalls).toEqual([{ id: 3 }])
    expect(state.session.downloads[0]).toMatchObject({
      id: 3,
      state: 'interrupted',
      error: 'NETWORK_FAILED',
      bytesReceived: 64,
      endTime: '2026-01-01T00:00:02.000Z',
    })
  })

  test('快照晚到时不覆盖更新的 delta 结果', async () => {
    let releaseStaleSnapshot!: (items: Array<Record<string, unknown>>) => void
    let searchCalls = 0
    const { state, downloads } = createDownloadsHarness(() => {
      searchCalls += 1
      if (searchCalls === 1) {
        return new Promise<Array<Record<string, unknown>>>((resolve) => {
          releaseStaleSnapshot = resolve
        })
      }
      return Promise.resolve([{ id: 4, state: 'interrupted', bytesReceived: 60, totalBytes: 100 }])
    })

    downloads.handleCreated({
      id: 4,
      url: 'https://example.com/race.zip',
      filename: '/tmp/race.zip',
      state: 'in_progress',
      bytesReceived: 10,
      totalBytes: 100,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    const completing = downloads.handleChanged({ id: 4, state: { current: 'complete' } })
    // 之后又收到中断事件：陈旧的 complete 快照不能把新状态改回去
    await downloads.handleChanged({
      id: 4,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_UNREACHABLE' },
    })
    expect(state.session.downloads[0]).toMatchObject({
      state: 'interrupted',
      error: 'SERVER_UNREACHABLE',
      bytesReceived: 60,
    })

    releaseStaleSnapshot([{ id: 4, state: 'complete', bytesReceived: 100, totalBytes: 100 }])
    await completing

    expect(state.session.downloads[0]).toMatchObject({
      state: 'interrupted',
      error: 'SERVER_UNREACHABLE',
      bytesReceived: 60,
    })
  })

  test('快照查询期间的 filename delta 不会让进度永久丢失', async () => {
    const snapshots = [
      // 第一次查询：拿到的是 delta 到达之前的旧 filename
      {
        id: 6,
        state: 'complete',
        bytesReceived: 800,
        totalBytes: 1000,
        filename: '/tmp/first.zip',
      },
      {
        id: 6,
        state: 'complete',
        bytesReceived: 800,
        totalBytes: 1000,
        filename: '/tmp/final.zip',
      },
    ]
    let searchCalls = 0
    let releaseStale!: () => void
    const { state, downloads } = createDownloadsHarness(() => {
      searchCalls += 1
      if (searchCalls === 1) {
        return new Promise((resolve) => {
          releaseStale = () => resolve([snapshots[0]!])
        })
      }
      return Promise.resolve([snapshots[1]!])
    })

    downloads.handleCreated({
      id: 6,
      url: 'https://example.com/rename.zip',
      filename: '/tmp/first.zip',
      state: 'in_progress',
      bytesReceived: 0,
      totalBytes: 1000,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    const completing = downloads.handleChanged({ id: 6, state: { current: 'complete' } })
    // 查询还在飞行中时 Chrome 又改了文件名（重名自动改名）
    await downloads.handleChanged({ id: 6, filename: { current: '/tmp/final.zip' } })
    releaseStale()
    await completing

    expect(searchCalls).toBe(2)
    expect(state.session.downloads[0]).toMatchObject({
      id: 6,
      state: 'complete',
      bytesReceived: 800,
      totalBytes: 1000,
      filename: '/tmp/final.zip',
    })
  })

  test('迟到的快照不会复活已被缓冲淘汰或 clear 掉的下载', async () => {
    const gates: Array<() => void> = []
    const { state, downloads } = createDownloadsHarness(
      () =>
        new Promise((resolve) => {
          gates.push(() =>
            resolve([{ id: 1, state: 'complete', bytesReceived: 10, totalBytes: 10 }]),
          )
        }),
    )

    downloads.handleCreated({
      id: 1,
      url: 'https://example.com/evicted.zip',
      filename: '/tmp/evicted.zip',
      state: 'in_progress',
      bytesReceived: 0,
      totalBytes: 10,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    const completing = downloads.handleChanged({ id: 1, state: { current: 'complete' } })
    for (let id = 2; id <= 210; id += 1) {
      downloads.handleCreated({
        id,
        url: `https://example.com/${id}`,
        filename: `/tmp/${id}`,
        state: 'complete',
        bytesReceived: 1,
        totalBytes: 1,
        danger: 'safe',
        startTime: '2026-01-01T00:00:00.000Z',
      })
    }

    for (const release of gates.splice(0)) release()
    await completing

    expect(state.session.downloads).toHaveLength(200)
    expect(state.session.downloads.some((item) => item.id === 1)).toBeFalse()

    downloads.handleCreated({
      id: 2,
      url: 'https://example.com/cleared.zip',
      filename: '/tmp/cleared.zip',
      state: 'in_progress',
      bytesReceived: 0,
      totalBytes: 10,
      danger: 'safe',
      startTime: '2026-01-01T00:00:02.000Z',
    })
    const second = downloads.handleChanged({ id: 2, state: { current: 'complete' } })
    expect(downloads.clearDownloads()).toMatchObject({ cleared: 200 })
    for (const release of gates.splice(0)) release()
    await second

    expect(state.session.downloads).toHaveLength(0)
  })

  test('FIFO 回收后的同 id 不重用写入 token：旧 rev2 快照不能污染重建的两次 delta', async () => {
    const releases: Array<(items: Array<Record<string, unknown>>) => void> = []
    const { state, downloads } = createDownloadsHarness(
      () => new Promise((resolve) => releases.push(resolve)),
    )
    downloads.handleCreated({ id: 1, filename: '/tmp/old', bytesReceived: 1 })
    // 旧实现捕获 rev2；淘汰后 filename + danger 两次写入也会得到 rev2（ABA）。
    const completing = downloads.handleChanged({ id: 1, state: { current: 'complete' } })
    for (let id = 2; id <= 201; id += 1) downloads.handleCreated({ id })
    expect(state.session.downloads.some((item) => item.id === 1)).toBeFalse()
    await downloads.handleChanged({ id: 1, filename: { current: '/tmp/new' } })
    await downloads.handleChanged({ id: 1, danger: { current: 'safe' } })
    const rebuilt = state.session.downloads.at(-1)
    releases[0]!([
      { id: 1, filename: '/tmp/stale', danger: 'dangerous', state: 'complete', bytesReceived: 999 },
    ])
    await Promise.resolve()
    expect(releases).toHaveLength(2)
    expect(state.session.downloads.at(-1)).toBe(rebuilt)
    expect(rebuilt).toMatchObject({
      id: 1,
      filename: '/tmp/new',
      danger: 'safe',
      state: 'in_progress',
      bytesReceived: 0,
    })
    // 重新捕获当前 token 的补偿查询仍可补齐最新进度。
    releases[1]!([
      { id: 1, filename: '/tmp/fresh', danger: 'safe', state: 'complete', bytesReceived: 42 },
    ])
    await completing
    expect(state.session.downloads.at(-1)).toMatchObject({
      id: 1,
      filename: '/tmp/fresh',
      danger: 'safe',
      state: 'complete',
      bytesReceived: 42,
    })
    expect(state.session.downloads).toHaveLength(200)
    expect(new Set(state.session.downloads.map((item) => item.id)).size).toBe(200)
  })

  test('快照原地合并，不清空重插，缓冲顺序与对象身份保持不变', async () => {
    const { state, downloads } = createDownloadsHarness(async () => [
      {
        id: 2,
        state: 'complete',
        bytesReceived: 900,
        totalBytes: 1000,
        filename: '/tmp/2-final.zip',
      },
    ])

    for (const id of [1, 2, 3]) {
      downloads.handleCreated({
        id,
        url: `https://example.com/${id}`,
        filename: `/tmp/${id}`,
        state: 'in_progress',
        bytesReceived: 0,
        totalBytes: 1000,
        danger: 'safe',
        startTime: `2026-01-01T00:00:0${id}.000Z`,
      })
    }
    const [first, , last] = state.session.downloads

    await downloads.handleChanged({ id: 2, state: { current: 'complete' } })

    expect(state.session.downloads.map((item) => item.id)).toEqual([1, 2, 3])
    expect(state.session.downloads[0]).toBe(first)
    expect(state.session.downloads[2]).toBe(last)
    expect(state.session.downloads[1]).toMatchObject({
      bytesReceived: 900,
      totalBytes: 1000,
      filename: '/tmp/2-final.zip',
    })
  })

  test('search 不可用或失败时保留 delta 已合并的结果', async () => {
    const { state, downloads } = createDownloadsHarness(async () => {
      throw new Error('No downloads permission')
    })

    downloads.handleCreated({
      id: 5,
      url: 'https://example.com/no-api.zip',
      filename: '/tmp/no-api.zip',
      state: 'in_progress',
      bytesReceived: 7,
      totalBytes: 100,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    await downloads.handleChanged({ id: 5, state: { current: 'complete' } })

    expect(state.session.downloads).toHaveLength(1)
    expect(state.session.downloads[0]).toMatchObject({ state: 'complete', bytesReceived: 7 })
  })

  test('onChanged creates a skeleton record when it arrives before onCreated', () => {
    const { state, downloads } = createDownloadsHarness()

    downloads.handleChanged({
      id: 7,
      url: { current: 'https://example.com/late.zip' },
      state: { current: 'complete' },
      error: { current: null },
    })

    expect(state.session.downloads).toHaveLength(1)
    expect(state.session.downloads[0]).toMatchObject({
      id: 7,
      url: 'https://example.com/late.zip',
      state: 'complete',
      paused: false,
      error: null,
    })
    expect(typeof state.session.downloads[0]?.startTime).toBe('string')
  })

  test('records interrupted downloads with their error reason', () => {
    const { state, downloads } = createDownloadsHarness()

    downloads.handleCreated({
      id: 3,
      url: 'https://example.com/broken.zip',
      filename: '/tmp/broken.zip',
      state: 'in_progress',
      bytesReceived: 10,
      totalBytes: 100,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    downloads.handleChanged({
      id: 3,
      state: { current: 'interrupted' },
      error: { current: 'NETWORK_FAILED' },
      endTime: { current: '2026-01-01T00:00:02.000Z' },
    })

    expect(state.session.downloads[0]).toMatchObject({
      id: 3,
      state: 'interrupted',
      error: 'NETWORK_FAILED',
      endTime: '2026-01-01T00:00:02.000Z',
    })
  })

  test('evicts the oldest records beyond the 200-item buffer', () => {
    const { state, downloads } = createDownloadsHarness()

    for (let id = 1; id <= 210; id += 1) {
      downloads.handleCreated({
        id,
        url: `https://example.com/${id}`,
        filename: `/tmp/${id}`,
        state: 'complete',
        bytesReceived: 1,
        totalBytes: 1,
        danger: 'safe',
        startTime: `2026-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
      })
    }

    expect(state.session.downloads).toHaveLength(200)
    // FIFO：最旧的 10 条被淘汰，剩下的是 id 11..210
    expect(state.session.downloads[0]?.id).toBe(11)
    expect(state.session.downloads[199]?.id).toBe(210)
  })

  test('listDownloads paginates with paginateList semantics', () => {
    const { downloads } = createDownloadsHarness()

    for (let id = 1; id <= 5; id += 1) {
      downloads.handleCreated({
        id,
        url: `https://example.com/${id}`,
        filename: `/tmp/${id}`,
        state: 'complete',
        bytesReceived: 1,
        totalBytes: 1,
        danger: 'safe',
        startTime: `2026-01-01T00:00:0${id}.000Z`,
      })
    }

    const page = downloads.listDownloads(1, 2)
    expect(page.downloads.map((item) => item.id)).toEqual([3, 4])
    expect(page.total).toBe(5)
    expect(page.pagination).toMatchObject({
      currentPage: 1,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
      startIndex: 2,
      endIndex: 4,
      invalidPage: false,
    })
    expect(page.pagination.nextCursor).toBeString()

    // 越界 pageIdx 回退第一页并标记 invalidPage
    const invalid = downloads.listDownloads(9, 2)
    expect(invalid.downloads.map((item) => item.id)).toEqual([1, 2])
    expect(invalid.pagination).toMatchObject({ currentPage: 0, invalidPage: true })
  })

  test('clearDownloads empties the buffer and reports the count', () => {
    const { state, downloads } = createDownloadsHarness()

    downloads.handleCreated({
      id: 1,
      url: 'https://example.com/a',
      filename: '/tmp/a',
      state: 'complete',
      bytesReceived: 1,
      totalBytes: 1,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })

    expect(downloads.clearDownloads()).toEqual({ cleared: 1 })
    expect(state.session.downloads).toHaveLength(0)
    expect(downloads.clearDownloads()).toEqual({ cleared: 0 })
  })

  test('registerChromeListeners skips silently when chrome.downloads is unavailable', () => {
    const { downloads } = createDownloadsHarness()
    const originalChrome = (globalThis as Record<string, unknown>).chrome

    try {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: { downloads: undefined },
      })
      // 不应抛错
      expect(() => downloads.registerChromeListeners()).not.toThrow()
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: originalChrome,
      })
    }
  })

  test('registerChromeListeners wires onCreated/onChanged when downloads API exists', () => {
    const { state, downloads } = createDownloadsHarness()
    const originalChrome = (globalThis as Record<string, unknown>).chrome
    const listeners: Array<(item: unknown) => void> = []

    try {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: {
          downloads: {
            onCreated: {
              addListener: (listener: (item: unknown) => void) => listeners.push(listener),
            },
            onChanged: {
              addListener: (listener: (delta: unknown) => void) => listeners.push(listener),
            },
          },
        },
      })

      downloads.registerChromeListeners()
      expect(listeners).toHaveLength(2)

      // 模拟真实 chrome 事件流：onCreated 建骨架，onChanged 推进状态
      ;(listeners[0] as (item: unknown) => void)({
        id: 9,
        url: 'https://example.com/live.zip',
        filename: '/tmp/live.zip',
        state: 'in_progress',
        bytesReceived: 0,
        totalBytes: 500,
        danger: 'safe',
        startTime: '2026-01-01T00:00:00.000Z',
      })
      ;(listeners[1] as (delta: unknown) => void)({
        id: 9,
        state: { current: 'complete' },
        endTime: { current: '2026-01-01T00:00:03.000Z' },
      })

      expect(state.session.downloads).toHaveLength(1)
      expect(state.session.downloads[0]).toMatchObject({ id: 9, state: 'complete' })
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: originalChrome,
      })
    }
  })
})

describe('downloads paused tracking', () => {
  test('onCreated 记录 paused，缺省为 false', () => {
    const { state, downloads } = createDownloadsHarness()

    downloads.handleCreated({
      id: 11,
      url: 'https://example.com/a.zip',
      filename: '/tmp/a.zip',
      state: 'in_progress',
      paused: true,
      bytesReceived: 1,
      totalBytes: 10,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    downloads.handleCreated({ id: 12, state: 'in_progress' })

    expect(state.session.downloads.find((item) => item.id === 11)?.paused).toBe(true)
    expect(state.session.downloads.find((item) => item.id === 12)?.paused).toBe(false)
  })

  test('onChanged 合并 paused delta，骨架记录默认 paused:false', async () => {
    const { state, downloads } = createDownloadsHarness()
    seedDownload(downloads, 21)

    await downloads.handleChanged({ id: 21, paused: { current: true } })
    expect(state.session.downloads.find((item) => item.id === 21)).toMatchObject({
      state: 'in_progress',
      paused: true,
    })

    await downloads.handleChanged({ id: 21, paused: { current: false } })
    expect(state.session.downloads.find((item) => item.id === 21)).toMatchObject({
      state: 'in_progress',
      paused: false,
    })

    // 晚于 onCreated 的 onChanged 只带 paused：骨架默认 false 再被 delta 覆盖为 true
    await downloads.handleChanged({ id: 22, paused: { current: true } })
    expect(state.session.downloads.find((item) => item.id === 22)).toMatchObject({
      state: 'in_progress',
      paused: true,
    })

    await downloads.handleChanged({ id: 23, state: { current: 'in_progress' } })
    expect(state.session.downloads.find((item) => item.id === 23)).toMatchObject({
      state: 'in_progress',
      paused: false,
    })
  })

  test('终态快照刷新同步 paused 字段', async () => {
    const { state, downloads } = createDownloadsHarness(async () => [
      { id: 31, state: 'interrupted', paused: true, bytesReceived: 64, totalBytes: 100 },
    ])
    seedDownload(downloads, 31)

    await downloads.handleChanged({ id: 31, state: { current: 'interrupted' } })

    expect(state.session.downloads.find((item) => item.id === 31)).toMatchObject({
      state: 'interrupted',
      paused: true,
      bytesReceived: 64,
    })
  })

  test('旧快照不会覆盖较新的 paused delta', async () => {
    let releaseStale!: (items: DownloadItemLike[]) => void
    let searchCalls = 0
    const { state, downloads } = createDownloadsHarness(() => {
      searchCalls += 1
      if (searchCalls === 1) {
        return new Promise<DownloadItemLike[]>((resolve) => {
          releaseStale = resolve
        })
      }
      return Promise.resolve([
        { id: 8, state: 'interrupted', paused: true, bytesReceived: 60, totalBytes: 100 },
      ])
    })
    seedDownload(downloads, 8)

    const completing = downloads.handleChanged({ id: 8, state: { current: 'interrupted' } })
    // 快照还在飞行中时来了 paused delta：旧快照必须整体作废并补偿重查
    await downloads.handleChanged({ id: 8, paused: { current: true } })
    expect(state.session.downloads.find((item) => item.id === 8)).toMatchObject({ paused: true })

    releaseStale([
      { id: 8, state: 'interrupted', paused: false, bytesReceived: 50, totalBytes: 100 },
    ])
    await completing

    expect(searchCalls).toBe(2)
    expect(state.session.downloads.find((item) => item.id === 8)).toMatchObject({
      state: 'interrupted',
      paused: true,
      bytesReceived: 60,
    })
  })

  test('onCreated 与 search 快照同步 canResume 和 exists，骨架记录保持未知', async () => {
    const { state, downloads } = createDownloadsHarness(async (query) => [
      {
        id: query.id,
        state: 'interrupted',
        paused: false,
        canResume: false,
        exists: false,
        bytesReceived: 10,
        totalBytes: 100,
      },
    ])

    downloads.handleCreated({
      id: 41,
      url: 'https://example.com/41.zip',
      filename: '/tmp/41.zip',
      state: 'in_progress',
      paused: false,
      canResume: true,
      exists: true,
      bytesReceived: 0,
      totalBytes: 100,
      danger: 'safe',
      startTime: '2026-01-01T00:00:00.000Z',
    })
    expect(state.session.downloads.find((item) => item.id === 41)).toMatchObject({
      canResume: true,
      exists: true,
    })

    // 只有 delta 的骨架记录：canResume/exists 缺省是“未知”，不是 false
    await downloads.handleChanged({ id: 42, state: { current: 'in_progress' } })
    const skeleton = state.session.downloads.find((item) => item.id === 42)
    expect(skeleton?.canResume).toBeUndefined()
    expect(skeleton?.exists).toBeUndefined()

    await downloads.handleChanged({ id: 41, state: { current: 'interrupted' } })
    expect(state.session.downloads.find((item) => item.id === 41)).toMatchObject({
      state: 'interrupted',
      canResume: false,
      exists: false,
      bytesReceived: 10,
    })
  })

  test('onChanged delta 合并 canResume 与 exists，search 失败也生效', async () => {
    const searchCalls: number[] = []
    const { state, downloads } = createDownloadsHarness(async (query) => {
      searchCalls.push(query.id)
      throw new Error('search failed')
    })
    seedDownload(downloads, 51, { state: 'interrupted', canResume: false, exists: true })

    await downloads.handleChanged({ id: 51, canResume: { current: true } })
    expect(state.session.downloads.find((item) => item.id === 51)).toMatchObject({
      state: 'interrupted',
      canResume: true,
    })
    await downloads.handleChanged({ id: 51, exists: { current: false } })
    expect(downloads.listDownloads().downloads[0]).toMatchObject({
      id: 51,
      state: 'interrupted',
      canResume: true,
      exists: false,
    })
    expect(searchCalls).toEqual([])

    // 终态 delta 触发快照且 search 失败：delta 的 canResume/exists 依然生效
    await downloads.handleChanged({
      id: 51,
      state: { current: 'interrupted' },
      canResume: { current: false },
      exists: { current: false },
    })
    expect(state.session.downloads.find((item) => item.id === 51)).toMatchObject({
      state: 'interrupted',
      canResume: false,
      exists: false,
    })
    expect(searchCalls).toEqual([51])
  })

  test('delta 的 exists 是最新事实，可覆盖本地 remove-file 后的 false', async () => {
    const { state, downloads } = createDownloadsHarness()
    seedDownload(downloads, 52, { state: 'complete', exists: false })

    await downloads.handleChanged({ id: 52, exists: { current: true } })

    expect(state.session.downloads.find((item) => item.id === 52)?.exists).toBe(true)
  })
})

interface ControlDownloadsOverrides {
  search?: (query: { id: number }) => Promise<DownloadItemLike[]>
  pause?: (id: number) => Promise<void>
  resume?: (id: number) => Promise<void>
  cancel?: (id: number) => Promise<void>
  removeFile?: (id: number) => Promise<void>
}

function createControlHarness(overrides: ControlDownloadsOverrides = {}) {
  const calls: Array<{ method: string; id: number }> = []
  const api: Partial<DownloadsApi> = {
    search: async (query) => {
      calls.push({ method: 'search', id: query.id })
      return overrides.search ? await overrides.search(query) : []
    },
    pause: async (id) => {
      calls.push({ method: 'pause', id })
      if (overrides.pause) await overrides.pause(id)
    },
    resume: async (id) => {
      calls.push({ method: 'resume', id })
      if (overrides.resume) await overrides.resume(id)
    },
    cancel: async (id) => {
      calls.push({ method: 'cancel', id })
      if (overrides.cancel) await overrides.cancel(id)
    },
    removeFile: async (id) => {
      calls.push({ method: 'removeFile', id })
      if (overrides.removeFile) await overrides.removeFile(id)
    },
  }
  const state = createExtensionState(57978)
  const downloads = createDownloadsDomain(state, { downloadsApi: api })
  return { state, downloads, calls }
}

function seedDownload(
  downloads: ReturnType<typeof createDownloadsDomain>,
  id: number,
  overrides: {
    state?: string
    paused?: boolean
    canResume?: boolean
    exists?: boolean
    error?: string | null
    endTime?: string | null
  } = {},
): void {
  downloads.handleCreated({
    id,
    url: `https://example.com/${id}.zip`,
    filename: `/tmp/${id}.zip`,
    state: overrides.state ?? 'in_progress',
    paused: overrides.paused ?? false,
    ...(overrides.canResume !== undefined ? { canResume: overrides.canResume } : {}),
    ...(overrides.exists !== undefined ? { exists: overrides.exists } : {}),
    bytesReceived: 0,
    totalBytes: 100,
    danger: 'safe',
    startTime: '2026-01-01T00:00:00.000Z',
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
    ...(overrides.endTime !== undefined ? { endTime: overrides.endTime } : {}),
  })
}

interface CapturedControlError {
  code?: string
  retryable?: boolean
  message?: string
  suggestedAction?: string
  details?: Record<string, unknown>
}

async function captureControlError(run: () => Promise<unknown>): Promise<CapturedControlError> {
  try {
    await run()
  } catch (error) {
    return error as CapturedControlError
  }
  throw new Error('expected the downloads control call to reject')
}

describe('downloads control actions', () => {
  test('pause 成功合并 paused=true 并刷新快照', async () => {
    const { state, downloads, calls } = createControlHarness({
      search: async (query) => [
        { id: query.id, state: 'in_progress', paused: true, bytesReceived: 40, totalBytes: 100 },
      ],
    })
    seedDownload(downloads, 1)

    const result = await downloads.pause(1)

    expect(calls).toEqual([
      { method: 'pause', id: 1 },
      { method: 'search', id: 1 },
    ])
    expect(result).toMatchObject({
      id: 1,
      action: 'pause',
      download: {
        id: 1,
        state: 'in_progress',
        paused: true,
        canResume: true,
        bytesReceived: 40,
        totalBytes: 100,
      },
    })
    expect(result).not.toHaveProperty('fileRemoved')
    expect(state.session.downloads[0]?.paused).toBe(true)
  })

  test('resume 成功合并 paused=false 并刷新快照', async () => {
    const { state, downloads, calls } = createControlHarness({
      search: async (query) => [
        { id: query.id, state: 'in_progress', paused: false, bytesReceived: 60, totalBytes: 100 },
      ],
    })
    seedDownload(downloads, 2, { paused: true })

    const result = await downloads.resume(2)

    expect(calls).toEqual([
      { method: 'resume', id: 2 },
      { method: 'search', id: 2 },
    ])
    expect(result).toMatchObject({
      id: 2,
      action: 'resume',
      download: {
        id: 2,
        state: 'in_progress',
        paused: false,
        canResume: false,
        bytesReceived: 60,
      },
    })
    expect(state.session.downloads[0]?.paused).toBe(false)
  })

  test('pause/resume 成功后本地合并 paused/canResume，快照失败也不回退', async () => {
    const { downloads } = createControlHarness({
      search: async () => {
        throw new Error('snapshot failed')
      },
    })
    seedDownload(downloads, 7)

    expect((await downloads.pause(7)).download).toMatchObject({
      id: 7,
      state: 'in_progress',
      paused: true,
      canResume: true,
    })
    expect((await downloads.resume(7)).download).toMatchObject({
      id: 7,
      state: 'in_progress',
      paused: false,
      canResume: false,
    })
  })

  test('interrupted 恢复且无 onChanged、search 失败时回执仍为 in_progress 并清理失效字段', async () => {
    const { state, downloads } = createControlHarness({
      search: async () => {
        throw new Error('snapshot failed')
      },
    })
    seedDownload(downloads, 8, {
      state: 'interrupted',
      canResume: true,
      error: 'NETWORK_FAILED',
      endTime: '2026-01-01T00:00:05.000Z',
    })

    const result = await downloads.resume(8)

    expect(result).toMatchObject({
      id: 8,
      action: 'resume',
      download: {
        id: 8,
        state: 'in_progress',
        paused: false,
        canResume: false,
        error: null,
        endTime: null,
      },
    })
    expect(state.session.downloads.find((item) => item.id === 8)).toMatchObject({
      state: 'in_progress',
      paused: false,
      canResume: false,
      error: null,
      endTime: null,
    })
  })

  test('canResume delta 到达后 resume 无需终态快照即可放行 Chrome', async () => {
    const { state, downloads, calls } = createControlHarness({
      search: async () => {
        throw new Error('search failed')
      },
    })
    seedDownload(downloads, 63, { state: 'interrupted', canResume: false })

    await downloads.handleChanged({ id: 63, canResume: { current: true } })
    expect(calls).toEqual([])

    const result = await downloads.resume(63)

    expect(calls).toContainEqual({ method: 'resume', id: 63 })
    expect(result).toMatchObject({
      id: 63,
      action: 'resume',
      download: { id: 63, state: 'in_progress', paused: false, canResume: false },
    })
    expect(state.session.downloads.find((item) => item.id === 63)).toMatchObject({
      state: 'in_progress',
      paused: false,
      canResume: false,
    })
  })

  test('cancel 成功由快照补齐 interrupted 终态，且保留下载记录', async () => {
    const { state, downloads, calls } = createControlHarness({
      search: async (query) => [
        {
          id: query.id,
          state: 'interrupted',
          paused: false,
          bytesReceived: 30,
          totalBytes: 100,
          error: 'USER_CANCELED',
          endTime: '2026-01-01T00:00:05.000Z',
        },
      ],
    })
    seedDownload(downloads, 3)

    const result = await downloads.cancel(3)

    expect(calls).toEqual([
      { method: 'cancel', id: 3 },
      { method: 'search', id: 3 },
    ])
    expect(result).toMatchObject({
      id: 3,
      action: 'cancel',
      download: {
        id: 3,
        state: 'interrupted',
        paused: false,
        bytesReceived: 30,
        error: 'USER_CANCELED',
        endTime: '2026-01-01T00:00:05.000Z',
      },
    })
    expect(result).not.toHaveProperty('fileRemoved')
    // cancel 不清除浏览器下载历史，缓冲记录仍保留
    expect(state.session.downloads).toHaveLength(1)
  })

  test('cancel 后快照缺省时由后续 onChanged 补齐终态', async () => {
    const { state, downloads } = createControlHarness()
    seedDownload(downloads, 4)

    const result = await downloads.cancel(4)
    expect(result).toMatchObject({
      id: 4,
      action: 'cancel',
      download: { id: 4, state: 'in_progress' },
    })

    await downloads.handleChanged({
      id: 4,
      state: { current: 'interrupted' },
      error: { current: 'USER_CANCELED' },
    })
    expect(state.session.downloads.find((item) => item.id === 4)).toMatchObject({
      state: 'interrupted',
      error: 'USER_CANCELED',
    })
  })

  test('removeFile 成功返回 fileRemoved 标记且保留浏览器下载历史', async () => {
    const { state, downloads, calls } = createControlHarness({
      search: async (query) => [
        {
          id: query.id,
          state: 'complete',
          paused: false,
          canResume: false,
          exists: true,
          bytesReceived: 100,
          totalBytes: 100,
        },
      ],
    })
    seedDownload(downloads, 5, { state: 'complete', exists: true })

    const result = await downloads.removeFile(5)

    expect(calls).toEqual([
      { method: 'removeFile', id: 5 },
      { method: 'search', id: 5 },
    ])
    expect(result).toMatchObject({
      id: 5,
      action: 'remove-file',
      download: {
        id: 5,
        state: 'complete',
        paused: false,
        exists: false,
        bytesReceived: 100,
      },
      fileRemoved: true,
    })
    // 不删除下载历史记录：缓冲中仍保留该条目，不调用 erase；快照回报 exists:true 也不能翻回 true
    expect(state.session.downloads.filter((item) => item.id === 5)).toHaveLength(1)
    expect(state.session.downloads[0]).toMatchObject({ id: 5, state: 'complete', exists: false })
  })

  test('resume 对 interrupted 按 canResume 判定：false 拦截，true 或未知放行给 Chrome', async () => {
    {
      const { downloads, calls } = createControlHarness()
      seedDownload(downloads, 61, { state: 'interrupted', canResume: false })

      const error = await captureControlError(() => downloads.resume(61))

      expect(error.code).toBe('DOWNLOAD_INVALID_STATE')
      expect(error.suggestedAction).toContain('canResume')
      expect(error.details).toMatchObject({
        id: 61,
        action: 'resume',
        state: 'interrupted',
        paused: false,
        canResume: false,
      })
      expect(calls.filter((call) => call.method === 'resume')).toHaveLength(0)
    }

    for (const canResume of [true, undefined] as const) {
      const { state, downloads, calls } = createControlHarness({
        search: async (query) => [
          {
            id: query.id,
            state: 'in_progress',
            paused: false,
            canResume: false,
            exists: true,
          },
        ],
      })
      seedDownload(downloads, 62, {
        state: 'interrupted',
        ...(canResume !== undefined ? { canResume } : {}),
      })

      const result = await downloads.resume(62)

      expect(calls).toContainEqual({ method: 'resume', id: 62 })
      expect(result).toMatchObject({
        id: 62,
        action: 'resume',
        download: { id: 62, state: 'in_progress', paused: false, canResume: false },
      })
      expect(state.session.downloads.find((item) => item.id === 62)).toMatchObject({
        state: 'in_progress',
        paused: false,
        canResume: false,
      })
    }
  })

  test('控制操作与在途旧快照竞态：旧快照不会把刚 pause 的 paused 覆盖回 false', async () => {
    let releaseFirst!: (items: DownloadItemLike[]) => void
    let searchCalls = 0
    const { state, downloads } = createControlHarness({
      search: () => {
        searchCalls += 1
        if (searchCalls === 1) {
          return new Promise<DownloadItemLike[]>((resolve) => {
            releaseFirst = resolve
          })
        }
        return Promise.resolve([
          { id: 71, state: 'in_progress', paused: true, canResume: true, exists: true },
        ])
      },
    })
    seedDownload(downloads, 71, { paused: true, canResume: true })

    const resuming = downloads.resume(71)
    for (let tick = 0; tick < 20 && searchCalls === 0; tick += 1) {
      await Promise.resolve()
    }
    expect(searchCalls).toBe(1)

    const paused = await downloads.pause(71)
    expect(paused.download).toMatchObject({ id: 71, paused: true })

    releaseFirst([{ id: 71, state: 'in_progress', paused: false, canResume: true, exists: true }])
    await resuming

    expect(searchCalls).toBe(3)
    expect(state.session.downloads.find((item) => item.id === 71)).toMatchObject({
      state: 'in_progress',
      paused: true,
    })
  })

  test('缓冲内前置状态不满足时抛 DOWNLOAD_INVALID_STATE 且不调用 Chrome API', async () => {
    const cases = [
      { action: 'pause', state: 'complete', paused: false, method: 'pause', next: 'remove-file' },
      { action: 'pause', state: 'in_progress', paused: true, method: 'pause', next: 'resume' },
      { action: 'resume', state: 'in_progress', paused: false, method: 'resume', next: 'cancel' },
      {
        action: 'resume',
        state: 'complete',
        paused: false,
        method: 'resume',
        next: 'downloads list',
      },
      { action: 'cancel', state: 'complete', paused: false, method: 'cancel', next: 'remove-file' },
      {
        action: 'cancel',
        state: 'interrupted',
        paused: false,
        method: 'cancel',
        next: 'downloads list',
      },
      {
        action: 'remove-file',
        state: 'in_progress',
        paused: false,
        method: 'removeFile',
        next: 'state=complete',
      },
      {
        action: 'remove-file',
        state: 'interrupted',
        paused: true,
        method: 'removeFile',
        next: 'downloads list',
      },
    ] as const

    for (const { action, state, paused, method, next } of cases) {
      const { downloads, calls } = createControlHarness()
      seedDownload(downloads, 9, { state, paused })

      const error = await captureControlError(() => downloads[method](9))

      expect(error.code).toBe('DOWNLOAD_INVALID_STATE')
      expect(error.retryable).toBe(false)
      expect(error.message).toContain(`state=${state}`)
      expect(error.message).toContain(`paused=${paused}`)
      expect(error.suggestedAction).toContain(next)
      expect(error.details).toMatchObject({ id: 9, action, state, paused })
      expect(calls.filter((call) => call.method === method)).toHaveLength(0)
      expect(calls.some((call) => call.method === 'search')).toBe(false)
    }
  })

  test('缓冲中不存在的 id 直接透传 Chrome 控制方法，不编造记录', async () => {
    const { state, downloads, calls } = createControlHarness()
    const entries = [
      { action: 'pause', method: 'pause', run: () => downloads.pause(101) },
      { action: 'resume', method: 'resume', run: () => downloads.resume(102) },
      { action: 'cancel', method: 'cancel', run: () => downloads.cancel(103) },
      { action: 'remove-file', method: 'removeFile', run: () => downloads.removeFile(104) },
    ] as const

    for (const [index, entry] of entries.entries()) {
      const id = 101 + index
      const result = await entry.run()
      expect(result).toMatchObject({
        id,
        action: entry.action,
        download: null,
        ...(entry.action === 'remove-file' ? { fileRemoved: true } : {}),
      })
      expect(calls).toContainEqual({ method: entry.method, id })
    }

    expect(calls.some((call) => call.method === 'search')).toBe(false)
    expect(state.session.downloads).toHaveLength(0)
  })

  test('缓冲内下载被 Chrome 因状态拒绝时不做 search 二次判定', async () => {
    const { downloads, calls } = createControlHarness({
      pause: async () => {
        throw new Error('Download must be in progress')
      },
    })
    seedDownload(downloads, 51)

    const error = await captureControlError(() => downloads.pause(51))

    expect(error.code).toBe('DOWNLOAD_INVALID_STATE')
    expect(error.message).toContain('Download must be in progress')
    expect(calls).toEqual([{ method: 'pause', id: 51 }])
  })

  test('缓冲外 id 的 Chrome 报错映射为 DOWNLOAD_NOT_FOUND / DOWNLOAD_INVALID_STATE', async () => {
    // Chrome 159 真实文案：Invalid downloadId；search 返回空 → 才判 DOWNLOAD_NOT_FOUND
    const notFound = createControlHarness({
      pause: async () => {
        throw new Error('Invalid downloadId')
      },
    })
    const error = await captureControlError(() => notFound.downloads.pause(404))
    expect(error.code).toBe('DOWNLOAD_NOT_FOUND')
    expect(error.retryable).toBe(false)
    expect(error.suggestedAction).toContain('downloads list')
    expect(error.details).toMatchObject({
      id: 404,
      action: 'pause',
      chromeError: 'Invalid downloadId',
    })
    expect(notFound.calls).toContainEqual({ method: 'search', id: 404 })

    // search 查到该 id：即使报错像 not found 也不能判 NOT_FOUND
    const found = createControlHarness({
      search: async (query) => [
        { id: query.id, state: 'in_progress', paused: false, canResume: false, exists: true },
      ],
      cancel: async () => {
        throw new Error('Download must be in progress')
      },
    })
    const stateError = await captureControlError(() => found.downloads.cancel(405))
    expect(stateError.code).toBe('DOWNLOAD_INVALID_STATE')
    expect(stateError.retryable).toBe(false)
    expect(stateError.message).toContain('Download must be in progress')
    expect(stateError.suggestedAction).toContain('downloads list')
    expect(stateError.suggestedAction).toContain('canResume')
    expect(stateError.details).toMatchObject({
      id: 405,
      action: 'cancel',
      chromeError: 'Download must be in progress',
    })

    // search 也失败时用正则兜底：兼容 Invalid downloadId，且不匹配状态错误
    const searchFails = createControlHarness({
      search: async () => {
        throw new Error('search unavailable')
      },
      resume: async () => {
        throw new Error('Invalid downloadId')
      },
    })
    const fallback = await captureControlError(() => searchFails.downloads.resume(406))
    expect(fallback.code).toBe('DOWNLOAD_NOT_FOUND')

    const searchFailsState = createControlHarness({
      search: async () => {
        throw new Error('search unavailable')
      },
      resume: async () => {
        throw new Error('DownloadItem.canResume must be true')
      },
    })
    const fallbackState = await captureControlError(() => searchFailsState.downloads.resume(407))
    expect(fallbackState.code).toBe('DOWNLOAD_INVALID_STATE')
    expect(fallbackState.message).toContain('DownloadItem.canResume must be true')

    const removeState = createControlHarness({
      search: async (query) => [
        { id: query.id, state: 'interrupted', paused: false, exists: true },
      ],
      removeFile: async () => {
        throw new Error('Download must be complete')
      },
    })
    const removeStateError = await captureControlError(() => removeState.downloads.removeFile(408))
    expect(removeStateError.code).toBe('DOWNLOAD_INVALID_STATE')
    expect(removeStateError.message).toContain('Download must be complete')
  })

  test('remove-file 的文件级错误映射为 DOWNLOAD_FILE_ERROR', async () => {
    for (const message of ['Download file already deleted', 'Unable to remove file']) {
      const { downloads } = createControlHarness({
        search: async (query) => [
          { id: query.id, state: 'complete', paused: false, exists: false },
        ],
        removeFile: async () => {
          throw new Error(message)
        },
      })

      const error = await captureControlError(() => downloads.removeFile(409))

      expect(error.code).toBe('DOWNLOAD_FILE_ERROR')
      expect(error.retryable).toBe(false)
      expect(error.suggestedAction).toContain('exists')
      expect(error.suggestedAction).toContain('state=complete')
      expect(error.message).toContain(message)
      expect(error.details).toMatchObject({ id: 409, action: 'remove-file', chromeError: message })
    }
  })
})

describe('downloads API availability', () => {
  test('缺少 chrome.downloads 或具体方法时报 DOWNLOADS_UNAVAILABLE', async () => {
    const state = createExtensionState(57978)
    const originalChrome = (globalThis as Record<string, unknown>).chrome

    try {
      Object.defineProperty(globalThis, 'chrome', { configurable: true, value: undefined })
      const downloads = createDownloadsDomain(state)
      for (const run of [
        () => downloads.pause(1),
        () => downloads.resume(1),
        () => downloads.cancel(1),
        () => downloads.removeFile(1),
      ]) {
        const error = await captureControlError(run)
        expect(error.code).toBe('DOWNLOADS_UNAVAILABLE')
        expect(error.retryable).toBe(false)
        expect(error.suggestedAction).toContain('downloads')
        expect(error.details).toMatchObject({ permission: 'downloads' })
      }

      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: { downloads: { search: async () => [] } },
      })
      const partial = createDownloadsDomain(state)
      const error = await captureControlError(() => partial.cancel(2))
      expect(error.code).toBe('DOWNLOADS_UNAVAILABLE')
      expect(error.details).toMatchObject({ permission: 'downloads', method: 'cancel' })
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: originalChrome,
      })
    }
  })

  test('未注入 downloadsApi 时走 chrome.downloads 的真实方法', async () => {
    const calls: Array<{ method: string; id: number }> = []
    const originalChrome = (globalThis as Record<string, unknown>).chrome

    try {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: {
          downloads: {
            search: async (query: { id: number }) => {
              calls.push({ method: 'search', id: query.id })
              return [
                {
                  id: query.id,
                  state: 'in_progress',
                  paused: true,
                  bytesReceived: 5,
                  totalBytes: 10,
                },
              ]
            },
            pause: async (id: number) => {
              calls.push({ method: 'pause', id })
            },
            resume: async (id: number) => {
              calls.push({ method: 'resume', id })
            },
            cancel: async (id: number) => {
              calls.push({ method: 'cancel', id })
            },
            removeFile: async (id: number) => {
              calls.push({ method: 'removeFile', id })
            },
          },
        },
      })
      const state = createExtensionState(57978)
      const downloads = createDownloadsDomain(state)
      seedDownload(downloads, 43)

      const result = await downloads.pause(43)

      expect(calls).toContainEqual({ method: 'pause', id: 43 })
      expect(calls).toContainEqual({ method: 'search', id: 43 })
      expect(result).toMatchObject({
        id: 43,
        action: 'pause',
        download: { id: 43, paused: true, bytesReceived: 5 },
      })
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        value: originalChrome,
      })
    }
  })
})

describe('downloads state initialization', () => {
  test('createExtensionState seeds an empty downloads buffer and default dialogAutoAccept', () => {
    const state: ExtensionState = createExtensionState(57978)
    expect(state.session.downloads).toEqual([])
    expect(state.session.dialogAutoAccept).toBe(true)
  })
})
