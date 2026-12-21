import { describe, expect, test } from 'bun:test'
import {
  createActionInvocationStore,
  latestActionInvocation,
  normalizeActionInvocation,
  recordActionInvocation,
  registerActionInvocationListener,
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
})
