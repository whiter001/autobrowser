import { describe, expect, test } from 'bun:test'
import {
  ACTION_INVOCATION_MAX_TABS,
  createActionInvocationStore,
  latestActionInvocation,
  normalizeActionInvocation,
  recordActionInvocation,
  removeActionInvocation,
  registerActionInvocationListener,
  registerActionInvocationNavigationListener,
  type ActionInvocationRecord,
} from '../extension/background/action-invocation.js'

function createFakeStorage(initial: unknown = undefined) {
  let stored: unknown = initial
  return {
    get: async () => stored,
    set: async (record: ActionInvocationRecord) => {
      stored = record
    },
    peek: () => stored,
  }
}

function createFakeEvent() {
  const listeners: Array<(tab: { id?: number | undefined }) => void> = []
  return {
    listeners,
    addListener: (listener: (tab: { id?: number | undefined }) => void) => {
      listeners.push(listener)
    },
  }
}

describe('action invocation session record', () => {
  test('records the invoked tabId and keeps other tabs untouched', () => {
    const first = recordActionInvocation({ tabs: {} }, 7, '2026-12-22T10:00:00.000Z')
    expect(first).toEqual({ tabs: { '7': '2026-12-22T10:00:00.000Z' } })

    // 在另一个标签页点图标：只新增 9，7 的记录原样保留。
    const second = recordActionInvocation(first, 9, '2026-12-22T10:00:01.000Z')
    expect(second).toEqual({
      tabs: { '7': '2026-12-22T10:00:00.000Z', '9': '2026-12-22T10:00:01.000Z' },
    })
    expect(first.tabs).toEqual({ '7': '2026-12-22T10:00:00.000Z' })

    // 同一标签页再次调用只刷新它自己的时间。
    const third = recordActionInvocation(second, 7, '2026-12-22T10:00:02.000Z')
    expect(third.tabs).toEqual({
      '7': '2026-12-22T10:00:02.000Z',
      '9': '2026-12-22T10:00:01.000Z',
    })
    expect(latestActionInvocation(third)).toEqual({
      tabId: 7,
      invokedAt: '2026-12-22T10:00:02.000Z',
    })
  })

  test('ignores invalid tabIds and malformed storage payloads', () => {
    const base: ActionInvocationRecord = { tabs: { '7': '2026-12-22T10:00:00.000Z' } }
    expect(recordActionInvocation(base, 0, '2026-12-22T10:00:01.000Z')).toBe(base)
    expect(recordActionInvocation(base, -1, '2026-12-22T10:00:01.000Z')).toBe(base)
    expect(recordActionInvocation(base, 7.5, '2026-12-22T10:00:01.000Z')).toBe(base)
    expect(recordActionInvocation(base, 7, 'not-a-time')).toBe(base)

    expect(normalizeActionInvocation(null)).toEqual({ tabs: {} })
    expect(normalizeActionInvocation('garbage')).toEqual({ tabs: {} })
    expect(
      normalizeActionInvocation({
        tabs: {
          '7': '2026-12-22T10:00:00.000Z',
          '0': '2026-12-22T10:00:01.000Z',
          abc: '2026-12-22T10:00:01.000Z',
          '8': 'not-a-time',
        },
      }),
    ).toEqual({ tabs: { '7': '2026-12-22T10:00:00.000Z' } })
    expect(latestActionInvocation({ tabs: {} })).toBeNull()
  })

  test('onClicked listener records only the clicked tab and stays within its boundary', async () => {
    const storage = createFakeStorage()
    const store = createActionInvocationStore(storage)
    const event = createFakeEvent()
    registerActionInvocationListener(event, store)

    expect(event.listeners.length).toBe(1)
    const onClicked = event.listeners[0]!

    onClicked({ id: 12 })
    await Bun.sleep(0)
    expect(storage.peek()).toEqual({
      tabs: { '12': expect.any(String) },
    })

    // 另一个标签页点图标：两个 tabId 都在记录里，12 的时间不变。
    const before = (storage.peek() as ActionInvocationRecord).tabs['12']
    onClicked({ id: 34 })
    await Bun.sleep(0)
    const after = storage.peek() as ActionInvocationRecord
    expect(Object.keys(after.tabs).sort()).toEqual(['12', '34'])
    expect(after.tabs['12']).toBe(before)

    // 没有 tab id（或非正数）的点击被忽略，不产生记录。
    const snapshot = JSON.stringify(storage.peek())
    onClicked({})
    onClicked({ id: 0 })
    await Bun.sleep(0)
    expect(JSON.stringify(storage.peek())).toBe(snapshot)
  })

  test('store serializes read-modify-write so rapid invocations do not overwrite each other', async () => {
    const storage = createFakeStorage()
    // 人为放大读延迟：不串行时后一次写入会用旧的空记录覆盖掉前一次的 tabId。
    const store = createActionInvocationStore({
      get: async () => {
        await Bun.sleep(5)
        return storage.peek()
      },
      set: storage.set,
    })
    await Promise.all([store.record(5), store.record(6), store.record(7)])
    expect(Object.keys((storage.peek() as ActionInvocationRecord).tabs).sort()).toEqual([
      '5',
      '6',
      '7',
    ])
  })

  test('storage read failure skips the write instead of overwriting existing tabs with an empty record', async () => {
    let stored: unknown = { tabs: { '1': '2026-12-22T10:00:00.000Z' } }
    const writes: unknown[] = []
    let failNextRead = true
    const store = createActionInvocationStore({
      get: async () => {
        if (failNextRead) {
          failNextRead = false
          throw new Error('storage jitter')
        }
        return stored
      },
      set: async (record) => {
        writes.push(record)
        stored = record
      },
    })

    // 读失败：本次写入被放弃（不拿空记录覆盖磁盘上的既有记录），错误抛给调用方兜底。
    await expect(store.record(2, '2026-12-22T10:00:01.000Z')).rejects.toThrow(
      'failed to read action invocation record; write skipped (storage jitter)',
    )
    expect(writes).toEqual([])
    expect(stored).toEqual({ tabs: { '1': '2026-12-22T10:00:00.000Z' } })

    // 下一次点击读成功后在旧记录之上补写：两个 tab 的调用都在。
    await store.record(2, '2026-12-22T10:00:01.000Z')
    expect(writes).toEqual([
      { tabs: { '1': '2026-12-22T10:00:00.000Z', '2': '2026-12-22T10:00:01.000Z' } },
    ])

    // 读失败不会堵死后继写入队列：后续 record 仍可用。
    failNextRead = false
    await store.record(3, '2026-12-22T10:00:02.000Z')
    expect(Object.keys((stored as ActionInvocationRecord).tabs).sort()).toEqual(['1', '2', '3'])
  })

  test('caps the record at ACTION_INVOCATION_MAX_TABS and evicts the oldest invocation first', async () => {
    const storage = createFakeStorage()
    const store = createActionInvocationStore(storage)
    const total = ACTION_INVOCATION_MAX_TABS + 3
    for (let tabId = 1; tabId <= total; tabId += 1) {
      // 明确的时间戳：tabId 越大调用越新，避免同毫秒默认时间导致并列。
      const invokedAt = new Date(Date.UTC(2026, 11, 22, 10, 0, tabId)).toISOString()
      await store.record(tabId, invokedAt)
    }

    const record = storage.peek() as ActionInvocationRecord
    const keys = Object.keys(record.tabs)
    expect(keys).toHaveLength(ACTION_INVOCATION_MAX_TABS)
    // 淘汰最旧：1/2/3 被丢掉，剩下的都是最新的一批。
    expect(keys.sort((left, right) => Number(left) - Number(right))).toEqual(
      Array.from({ length: ACTION_INVOCATION_MAX_TABS }, (_, index) => String(index + 4)),
    )
    expect(latestActionInvocation(record)).toEqual({
      tabId: total,
      invokedAt: new Date(Date.UTC(2026, 11, 22, 10, 0, total)).toISOString(),
    })

    // 超限的持久化数据读回时同样截断到上限（保留最新）。
    const oversized = {
      tabs: Object.fromEntries(
        Array.from({ length: ACTION_INVOCATION_MAX_TABS + 2 }, (_, index) => [
          String(index + 1),
          new Date(Date.UTC(2026, 11, 22, 10, 0, index + 1)).toISOString(),
        ]),
      ),
    }
    const normalized = normalizeActionInvocation(oversized)
    expect(Object.keys(normalized.tabs)).toHaveLength(ACTION_INVOCATION_MAX_TABS)
    expect(normalized.tabs['1']).toBeUndefined()
    expect(normalized.tabs['2']).toBeUndefined()
  })

  test('forget removes only the target tab and leaves other tabs intact', async () => {
    const storage = createFakeStorage({
      tabs: {
        '7': '2026-12-22T10:00:00.000Z',
        '8': '2026-12-22T10:00:01.000Z',
      },
    })
    const store = createActionInvocationStore(storage)
    await store.forget(7)
    expect(storage.peek()).toEqual({ tabs: { '8': '2026-12-22T10:00:01.000Z' } })

    // 本来不存在的条目：不产生写入。
    let setCalls = 0
    const noopStore = createActionInvocationStore({
      get: async () => storage.peek(),
      set: async () => {
        setCalls += 1
      },
    })
    await noopStore.forget(999)
    expect(setCalls).toBe(0)
    expect(removeActionInvocation({ tabs: {} }, 0)).toEqual({ tabs: {} })
  })

  test('navigation listener clears the tab record on top-level commits only', async () => {
    const storage = createFakeStorage({
      tabs: {
        '12': '2026-12-22T10:00:00.000Z',
        '34': '2026-12-22T10:00:01.000Z',
      },
    })
    const store = createActionInvocationStore(storage)
    const listeners: Array<(details: { tabId?: number; frameId?: number }) => void> = []
    registerActionInvocationNavigationListener(
      {
        addListener: (listener) => {
          listeners.push(listener)
        },
      },
      store,
    )
    expect(listeners.length).toBe(1)
    const onCommitted = listeners[0]!

    // 子框架导航不改变顶层文档的 activeTab，记录保留。
    onCommitted({ tabId: 12, frameId: 3 })
    await Bun.sleep(0)
    expect(Object.keys((storage.peek() as ActionInvocationRecord).tabs).sort()).toEqual([
      '12',
      '34',
    ])

    // 顶层文档导航提交：只清这个 tab，另一个 tab 的记录保留。
    onCommitted({ tabId: 12, frameId: 0 })
    await Bun.sleep(0)
    expect((storage.peek() as ActionInvocationRecord).tabs).toEqual({
      '34': '2026-12-22T10:00:01.000Z',
    })
  })
})
