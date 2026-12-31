import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { runCli } from './command-line-test-utils.js'
import { tabsDuplicate, windowsGetAll, windowsRemove } from '../extension/background/chrome.js'
import { createTabLifecycleHandlers } from '../extension/background/handlers/tabs.js'
import { createExtensionState } from '../extension/background/state.js'
import { PERSISTENCE_KEYS } from '../extension/background/state-persistence.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stub, stubTab } from './test-doubles.js'
import type { GetTargetTab } from '../extension/background/types.js'

const TAB_CONTROL_COMMANDS = ['tab.pin', 'tab.unpin', 'tab.mute', 'tab.unmute', 'tab.duplicate']

describe('tab and window command args validation', () => {
  test('tab control commands accept optional handle and reject extra fields', () => {
    for (const command of TAB_CONTROL_COMMANDS) {
      expect(() => validateCommandArgs(command, {})).not.toThrow()
      expect(() => validateCommandArgs(command, { handle: 't123' })).not.toThrow()
      expect(() => validateCommandArgs(command, { handle: 123 })).not.toThrow()
      expect(() =>
        validateCommandArgs(command, { handle: 't123', url: 'https://example.com' }),
      ).toThrow('unexpected argument: url')
    }
  })

  test('window actions validate windowId scoping and positivity', () => {
    expect(() => validateCommandArgs('window', { action: 'new' })).not.toThrow()
    expect(() => validateCommandArgs('window', { action: 'list' })).not.toThrow()
    expect(() => validateCommandArgs('window', { action: 'focus', windowId: 12 })).not.toThrow()
    expect(() => validateCommandArgs('window', { action: 'close', windowId: 12 })).not.toThrow()

    for (const action of ['focus', 'close']) {
      expect(() => validateCommandArgs('window', { action })).toThrow(
        'windowId is required for window focus/close',
      )
      for (const windowId of [0, -1, 1.5]) {
        expect(() => validateCommandArgs('window', { action, windowId })).toThrow(
          'windowId must be',
        )
      }
    }

    expect(() => validateCommandArgs('window', { action: 'list', windowId: 1 })).toThrow(
      'windowId is not allowed for window action list',
    )
    expect(() => validateCommandArgs('window', { action: 'new', windowId: 1 })).toThrow(
      'windowId is not allowed for window action new',
    )
  })
})

describe('tab and window CLI requests', () => {
  test('routes the five tab control subcommands with optional handle', async () => {
    const cases: Array<{ argv: string[]; command: string; args: Record<string, unknown> }> = [
      { argv: ['tab', 'pin', 't123'], command: 'tab.pin', args: { handle: 't123' } },
      { argv: ['tab', 'unpin', 't123'], command: 'tab.unpin', args: { handle: 't123' } },
      { argv: ['tab', 'mute'], command: 'tab.mute', args: {} },
      { argv: ['tab', 'unmute'], command: 'tab.unmute', args: {} },
      { argv: ['tab', 'duplicate', 't123'], command: 'tab.duplicate', args: { handle: 't123' } },
    ]
    for (const entry of cases) {
      const result = await runCli(entry.argv)

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({ command: entry.command, args: entry.args })
    }
  })

  test('uses global --tab as fallback handle for tab control subcommands', async () => {
    const cases: Array<{ argv: string[]; command: string; args: Record<string, unknown> }> = [
      { argv: ['--tab', 't9', 'tab', 'mute'], command: 'tab.mute', args: { handle: 't9' } },
      { argv: ['--tab', 't9', 'tab', 'pin'], command: 'tab.pin', args: { handle: 't9' } },
      {
        argv: ['--tab', 't9', 'tab', 'duplicate'],
        command: 'tab.duplicate',
        args: { handle: 't9' },
      },
      // 位置参数优先于全局 --tab
      { argv: ['--tab', 't9', 'tab', 'mute', 't2'], command: 'tab.mute', args: { handle: 't2' } },
      { argv: ['--tab', 't9', 'tab', 'close'], command: 'tab.close', args: { handle: 't9' } },
      { argv: ['--tab', 't9', 'tab', 'detach'], command: 'tab.detach', args: { handle: 't9' } },
      // 既无位置参数也无 --tab 时仍用当前目标标签
      { argv: ['tab', 'mute'], command: 'tab.mute', args: {} },
    ]
    for (const entry of cases) {
      const result = await runCli(entry.argv)

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({ command: entry.command, args: entry.args })
    }
  })

  test('rejects extra arguments and unknown options before sending a request', async () => {
    for (const argv of [
      ['tab', 'pin', 't1', 'extra'],
      ['tab', 'mute', '--bad'],
      ['window', 'list', 'extra'],
      ['window', 'focus'],
      ['window', 'close'],
      ['window', 'focus', '12', 'extra'],
      ['window', 'close', '--bad'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).not.toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
    }
  })

  test('routes window list/focus/close and honors help', async () => {
    const list = await runCli(['window', 'list'])
    expect(list.fetchCalls[0]!.body).toEqual({ command: 'window', args: { action: 'list' } })

    const focus = await runCli(['window', 'focus', '12'])
    expect(focus.fetchCalls[0]!.body).toEqual({
      command: 'window',
      args: { action: 'focus', windowId: 12 },
    })

    const close = await runCli(['window', 'close', '12'])
    expect(close.fetchCalls[0]!.body).toEqual({
      command: 'window',
      args: { action: 'close', windowId: 12 },
    })

    const help = await runCli(['window', 'close', '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.fetchCalls).toHaveLength(0)
    expect(help.stdout).toContain('autobrowser window close <window-id>')
  })
})

interface ChromeMock {
  runtime: { lastError?: { message: string } }
  tabs?: {
    duplicate?: (tabId: number, callback: (tab?: unknown) => void) => void
    get?: (tabId: number, callback: (tab?: unknown) => void) => void
    query?: (queryInfo: unknown, callback: (tabs: unknown[]) => void) => void
    update?: (tabId: number, props: unknown, callback: (tab?: unknown) => void) => void
  }
  windows?: {
    getAll?: (queryInfo: unknown, callback: (windows: unknown[]) => void) => void
    get?: (windowId: number, callback: (win?: unknown) => void) => void
    update?: (windowId: number, info: unknown, callback: (win?: unknown) => void) => void
    remove?: (windowId: number, callback: () => void) => void
  }
  storage?: {
    local?: {
      get?: (keys: unknown, callback: (items: unknown) => void) => void
      set?: (items: unknown, callback: () => void) => void
    }
  }
}

/** 临时注入全局 chrome mock，返回恢复函数；调用方必须在 finally 里恢复原值。 */
function installChromeMock(mock: ChromeMock): () => void {
  const originalChrome = globalThis.chrome
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: mock,
  })
  return () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: originalChrome,
    })
  }
}

function createLifecycle() {
  return createTabLifecycleHandlers({
    state: createExtensionState(57978),
    getTargetTab: stub<GetTargetTab>(async () => stubTab(1)),
  })
}

function chromeTabFixture(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    url: `https://example.com/${id}`,
    title: `tab ${id}`,
    active: false,
    pinned: false,
    status: 'complete',
    windowId: 1,
    ...extra,
  }
}

/** tab 控制命令的路由测试夹具：记录 chrome.tabs 调用，并按 update props 回显 pinned/muted 状态 */
function installTabControlChromeMock(
  options: { activeTabId?: number; storage?: ChromeMock['storage'] } = {},
) {
  const updates: Array<{ tabId: number; props: unknown }> = []
  const duplicates: number[] = []
  const queries: unknown[] = []
  const gets: number[] = []
  const restore = installChromeMock({
    runtime: {},
    ...(options.storage ? { storage: options.storage } : {}),
    tabs: {
      get: (tabId, callback) => {
        gets.push(tabId)
        callback(chromeTabFixture(tabId))
      },
      query: (queryInfo, callback) => {
        queries.push(queryInfo)
        callback(
          options.activeTabId === undefined
            ? []
            : [chromeTabFixture(options.activeTabId, { active: true })],
        )
      },
      update: (tabId, props, callback) => {
        updates.push({ tabId, props })
        const change = props as { pinned?: boolean; muted?: boolean }
        callback(
          chromeTabFixture(tabId, {
            pinned: change.pinned ?? false,
            mutedInfo: { muted: change.muted ?? false },
          }),
        )
      },
      duplicate: (tabId, callback) => {
        duplicates.push(tabId)
        callback(chromeTabFixture(tabId + 7))
      },
    },
  })
  return { restore, updates, duplicates, queries, gets }
}

describe('chrome.ts window and duplicate wrappers', () => {
  test('tabsDuplicate forwards tabId and resolves the duplicated tab', async () => {
    const duplicateCalls: number[] = []
    const restore = installChromeMock({
      runtime: {},
      tabs: {
        duplicate: (tabId, callback) => {
          duplicateCalls.push(tabId)
          callback({ id: 9, url: 'https://example.com/copy' })
        },
      },
    })
    try {
      const duplicated = await tabsDuplicate(7)
      expect(duplicated?.id).toBe(9)
      expect(duplicated?.url).toBe('https://example.com/copy')
      expect(duplicateCalls).toEqual([7])
    } finally {
      restore()
    }
  })

  test('windowsGetAll defaults to an empty query and forwards populate', async () => {
    const queries: unknown[] = []
    const restore = installChromeMock({
      runtime: {},
      windows: {
        getAll: (queryInfo, callback) => {
          queries.push(queryInfo)
          callback([{ id: 1 }])
        },
      },
    })
    try {
      const defaultResult = await windowsGetAll()
      expect(defaultResult).toHaveLength(1)
      expect(defaultResult[0]?.id).toBe(1)
      const populatedResult = await windowsGetAll({ populate: true })
      expect(populatedResult).toHaveLength(1)
      expect(populatedResult[0]?.id).toBe(1)
      expect(queries).toEqual([{}, { populate: true }])
    } finally {
      restore()
    }
  })

  test('windowsRemove forwards windowId and rejects on runtime.lastError', async () => {
    const removeCalls: number[] = []
    const runtime: { lastError?: { message: string } } = {}
    const restore = installChromeMock({
      runtime,
      windows: {
        remove: (windowId, callback) => {
          removeCalls.push(windowId)
          callback()
        },
      },
    })
    try {
      await expect(windowsRemove(3)).resolves.toBeUndefined()
      expect(removeCalls).toEqual([3])
    } finally {
      restore()
    }

    const failingRestore = installChromeMock({
      runtime,
      windows: {
        remove: (_windowId, callback) => {
          runtime.lastError = { message: 'no such window' }
          callback()
          delete runtime.lastError
        },
      },
    })
    try {
      await expect(windowsRemove(3)).rejects.toThrow('no such window')
    } finally {
      failingRestore()
    }
  })
})

describe('window lifecycle handlers', () => {
  test('listWindows returns compact window summaries', async () => {
    const queries: unknown[] = []
    const restore = installChromeMock({
      runtime: {},
      windows: {
        getAll: (queryInfo, callback) => {
          queries.push(queryInfo)
          callback([
            { id: 1, focused: true, state: 'normal', type: 'normal', tabs: [{}, {}, {}] },
            { id: 2, focused: false, state: 'minimized', tabs: [] },
            { focused: false },
          ])
        },
      },
    })
    try {
      const { listWindows } = createLifecycle()
      await expect(listWindows()).resolves.toEqual({
        windows: [
          { id: 1, focused: true, state: 'normal', type: 'normal', tabCount: 3 },
          { id: 2, focused: false, state: 'minimized', type: 'normal', tabCount: 0 },
          { id: null, focused: false, state: 'normal', type: 'normal', tabCount: 0 },
        ],
        total: 3,
      })
      expect(queries).toEqual([{ populate: true }])
    } finally {
      restore()
    }
  })

  test('focusWindow restores minimized windows and only focuses others', async () => {
    const updates: Array<{ windowId: number; info: unknown }> = []
    let minimized = true
    let minimizedState = 'normal'
    const restoreMinimized = installChromeMock({
      runtime: {},
      windows: {
        get: (windowId, callback) => {
          callback({ id: windowId, state: minimized ? 'minimized' : minimizedState })
        },
        update: (windowId, info, callback) => {
          updates.push({ windowId, info })
          minimized = false
          minimizedState = 'normal'
          callback({ id: windowId, state: 'normal' })
        },
      },
    })
    try {
      const { focusWindow } = createLifecycle()
      await expect(focusWindow(5)).resolves.toEqual({
        focused: true,
        window: { id: 5, state: 'normal' },
      })
      expect(updates).toEqual([{ windowId: 5, info: { focused: true, state: 'normal' } }])
    } finally {
      restoreMinimized()
    }

    const maximizedUpdates: Array<{ windowId: number; info: unknown }> = []
    const restoreMaximized = installChromeMock({
      runtime: {},
      windows: {
        get: (windowId, callback) => {
          callback({ id: windowId, state: 'maximized' })
        },
        update: (windowId, info, callback) => {
          maximizedUpdates.push({ windowId, info })
          callback({ id: windowId, state: 'maximized' })
        },
      },
    })
    try {
      const { focusWindow } = createLifecycle()
      await expect(focusWindow(6)).resolves.toEqual({
        focused: true,
        window: { id: 6, state: 'maximized' },
      })
      // 非最小化窗口不带 state，避免把最大化/全屏窗口降级
      expect(maximizedUpdates).toEqual([{ windowId: 6, info: { focused: true } }])
    } finally {
      restoreMaximized()
    }
  })

  test('focusWindow and closeWindow reject unknown windows', async () => {
    const runtime: { lastError?: { message: string } } = {}
    const updates: unknown[] = []
    const removals: number[] = []
    const restore = installChromeMock({
      runtime,
      windows: {
        get: (_windowId, callback) => {
          runtime.lastError = { message: 'No window with id: 99.' }
          callback(undefined)
          delete runtime.lastError
        },
        update: (windowId, info, callback) => {
          updates.push({ windowId, info })
          callback(undefined)
        },
        remove: (windowId, callback) => {
          removals.push(windowId)
          callback()
        },
      },
    })
    try {
      const { focusWindow, closeWindow } = createLifecycle()
      await expect(focusWindow(99)).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
        message: 'window not found: 99',
      })
      await expect(closeWindow(99)).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
        message: 'window not found: 99',
      })
      expect(updates).toEqual([])
      expect(removals).toEqual([])
    } finally {
      restore()
    }
  })

  test('closeWindow removes an existing window and reports its id', async () => {
    const removals: number[] = []
    const restore = installChromeMock({
      runtime: {},
      windows: {
        get: (windowId, callback) => {
          callback({ id: windowId, state: 'normal' })
        },
        remove: (windowId, callback) => {
          removals.push(windowId)
          callback()
        },
      },
    })
    try {
      const { closeWindow } = createLifecycle()
      await expect(closeWindow(5)).resolves.toEqual({ closed: true, windowId: 5 })
      expect(removals).toEqual([5])
    } finally {
      restore()
    }
  })
})

describe('tab and window command routing', () => {
  test('tab.pin and tab.mute update the tab and report pinned/muted state', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router } = createMinimalRouter()
      const pinned = await router.handleCommand({ command: 'tab.pin', args: { tabId: 2 } })
      expect(pinned).toMatchObject({ updated: true, pinned: true, muted: false })
      const muted = await router.handleCommand({ command: 'tab.mute', args: { tabId: 2 } })
      expect(muted).toMatchObject({ updated: true, pinned: false, muted: true })
      expect(chromeMock.updates).toEqual([
        { tabId: 2, props: { pinned: true } },
        { tabId: 2, props: { muted: true } },
      ])
    } finally {
      chromeMock.restore()
    }
  })

  test('five tab control commands never hijack the global target tab', async () => {
    const chromeMock = installTabControlChromeMock()
    const targetLookups: unknown[] = []
    let routerState: { targeting: { targetTabId: number | null } } | undefined
    try {
      const { router, state } = createMinimalRouter({
        // 模拟真实 runtime.getTargetTab：解析目标时内部 rememberTargetTab
        getTargetTab: async (input) => {
          targetLookups.push(input)
          const id = typeof input === 'number' ? input : 1
          if (routerState) routerState.targeting.targetTabId = id
          return stubTab(id)
        },
      })
      routerState = state
      // 全局当前目标是 tab A (1)，被操作的是显式指定 handle 的 tab B (2)
      state.targeting.targetTabId = 1

      for (const command of ['tab.pin', 'tab.unpin', 'tab.mute', 'tab.unmute']) {
        const result = await router.handleCommand({ command, args: { handle: 't2' } })
        expect(result).toMatchObject({ updated: true })
        expect(state.targeting.targetTabId).toBe(1)
      }
      const duplicated = await router.handleCommand({
        command: 'tab.duplicate',
        args: { handle: 't2' },
      })
      expect(duplicated).toMatchObject({ duplicated: true, tab: { id: 9 } })
      expect(state.targeting.targetTabId).toBe(1)

      // getTargetTab（其 rememberTargetTab 会把目标改成 tab 2）从未被调用
      expect(targetLookups).toEqual([])
      expect(chromeMock.gets).toEqual([2, 2, 2, 2, 2])
      expect(chromeMock.duplicates).toEqual([2])
      expect(chromeMock.updates).toEqual([
        { tabId: 2, props: { pinned: true } },
        { tabId: 2, props: { pinned: false } },
        { tabId: 2, props: { muted: true } },
        { tabId: 2, props: { muted: false } },
      ])
    } finally {
      chromeMock.restore()
    }
  })

  test('workspace tab control keeps workspace target and does not auto-attach', async () => {
    const chromeMock = installTabControlChromeMock()
    const targetLookups: unknown[] = []
    try {
      const { router, state } = createMinimalRouter({
        getTargetTab: async (input) => {
          targetLookups.push(input)
          throw new Error('unexpected getTargetTab call')
        },
      })
      const stamp = new Date().toISOString()
      const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      state.workspaces.workspaces.set('ai-a', {
        id: 'ai-a',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: 5,
      })
      state.workspaces.attachments.set(5, {
        tabId: 5,
        workspaceId: 'ai-a',
        mode: 'owned',
        origin: 'created',
        attachedAt: stamp,
        lastActiveAt: stamp,
        leaseExpiresAt,
      })
      const attachmentsBefore = state.workspaces.attachments.size

      // 显式操作已属于本 workspace 的 tab 2：不改写 workspace 当前目标（仍是 tab 5）
      state.workspaces.attachments.set(2, {
        tabId: 2,
        workspaceId: 'ai-a',
        mode: 'owned',
        origin: 'attached',
        attachedAt: stamp,
        lastActiveAt: stamp,
        leaseExpiresAt,
      })
      const attachmentsWithTab2 = state.workspaces.attachments.size
      const pinned = await router.handleCommand({
        command: 'tab.pin',
        args: { workspace: 'ai-a', handle: 't2' },
      })
      expect(pinned).toMatchObject({ updated: true, pinned: true })
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(5)
      expect(state.workspaces.attachments.size).toBe(attachmentsWithTab2)
      expect(attachmentsWithTab2).toBe(attachmentsBefore + 1)
      expect(state.targeting.targetTabId).toBeNull()
      expect(targetLookups).toEqual([])

      // 未传 handle 时回落到 workspace 当前目标 tab 5，同样不改写目标
      const muted = await router.handleCommand({
        command: 'tab.mute',
        args: { workspace: 'ai-a' },
      })
      expect(muted).toMatchObject({ updated: true, muted: true })
      expect(chromeMock.gets).toEqual([2, 5])
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(5)
      expect(state.workspaces.attachments.size).toBe(attachmentsWithTab2)
    } finally {
      chromeMock.restore()
    }
  })

  test('workspace tab control rejects a tab owned by another workspace without side effects', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter({
        getTargetTab: async () => {
          throw new Error('unexpected getTargetTab call')
        },
      })
      const stamp = new Date().toISOString()
      const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      state.workspaces.workspaces.set('ai-a', {
        id: 'ai-a',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: null,
      })
      state.workspaces.workspaces.set('owner-ws', {
        id: 'owner-ws',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: 2,
      })
      state.workspaces.attachments.set(2, {
        tabId: 2,
        workspaceId: 'owner-ws',
        mode: 'owned',
        origin: 'attached',
        attachedAt: stamp,
        lastActiveAt: stamp,
        leaseExpiresAt,
      })

      await expect(
        router.handleCommand({ command: 'tab.pin', args: { workspace: 'ai-a', handle: 't2' } }),
      ).rejects.toMatchObject({
        code: 'TAB_BUSY',
        details: { tabHandle: 't2', workspace: 'owner-ws' },
      })
      expect(chromeMock.gets).toEqual([])
      expect(chromeMock.updates).toEqual([])
      expect(state.workspaces.workspaces.get('owner-ws')?.targetTabId).toBe(2)
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBeNull()
      expect(state.targeting.targetTabId).toBeNull()
    } finally {
      chromeMock.restore()
    }
  })

  test('non-workspace tab control rejects malformed explicit handles without falling back', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter()
      // 当前目标 tab 1 存在；非法显式 handle 绝不能静默回落到它
      state.targeting.targetTabId = 1
      for (const handle of ['not-a-handle', '-1', 0]) {
        await expect(
          router.handleCommand({ command: 'tab.pin', args: { handle } }),
        ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
      }
      expect(state.targeting.targetTabId).toBe(1)
      expect(chromeMock.gets).toEqual([])
      expect(chromeMock.updates).toEqual([])
    } finally {
      chromeMock.restore()
    }
  })

  test('workspace tab control rejects read-only attachments with WORKSPACE_READONLY', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter({
        getTargetTab: async () => {
          throw new Error('unexpected getTargetTab call')
        },
      })
      const stamp = new Date().toISOString()
      const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      state.workspaces.workspaces.set('ai-a', {
        id: 'ai-a',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: 5,
      })
      state.workspaces.attachments.set(5, {
        tabId: 5,
        workspaceId: 'ai-a',
        mode: 'readonly',
        origin: 'attached',
        attachedAt: stamp,
        lastActiveAt: stamp,
        leaseExpiresAt,
      })

      for (const command of ['tab.pin', 'tab.mute']) {
        await expect(
          router.handleCommand({ command, args: { workspace: 'ai-a', handle: 't5' } }),
        ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })
      }
      // 省略 handle 时解析到 workspace 目标 tab 5，同样被只读模式拦下
      await expect(
        router.handleCommand({ command: 'tab.pin', args: { workspace: 'ai-a' } }),
      ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })
      expect(chromeMock.gets).toEqual([])
      expect(chromeMock.updates).toEqual([])
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(5)
      expect(state.targeting.targetTabId).toBeNull()
    } finally {
      chromeMock.restore()
    }
  })

  test('workspace tab control hydrates persisted ownership before TAB_BUSY checks', async () => {
    const stamp = new Date().toISOString()
    const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    const storageKey = PERSISTENCE_KEYS.workspaces.key
    const persisted = {
      workspaces: [
        { id: 'ai-a', createdAt: stamp, lastActiveAt: stamp, targetTabId: null },
        { id: 'owner-ws', createdAt: stamp, lastActiveAt: stamp, targetTabId: 2 },
      ],
      attachments: [
        {
          tabId: 2,
          workspaceId: 'owner-ws',
          mode: 'owned',
          origin: 'attached',
          keep: null,
          attachedAt: stamp,
          lastActiveAt: stamp,
          leaseExpiresAt,
        },
      ],
    }
    const storageWrites: unknown[] = []
    const chromeMock = installTabControlChromeMock({
      storage: {
        local: {
          get: (_keys, callback) => callback({ [storageKey]: persisted }),
          set: (items, callback) => {
            storageWrites.push(items)
            callback()
          },
        },
      },
    })
    try {
      const { router, state } = createMinimalRouter({
        getTargetTab: async () => {
          throw new Error('unexpected getTargetTab call')
        },
      })
      // SW 刚重启：内存里没有任何 workspace 归属，只有 storage.local 落盘记录
      expect(state.workspaces.workspaces.size).toBe(0)
      expect(state.workspaces.attachments.size).toBe(0)

      await expect(
        router.handleCommand({ command: 'tab.pin', args: { workspace: 'ai-a', handle: 't2' } }),
      ).rejects.toMatchObject({
        code: 'TAB_BUSY',
        details: { tabHandle: 't2', workspace: 'owner-ws' },
      })
      // 必须先 hydrate 持久化归属再校验，不能因为内存为空就放行
      expect(state.workspaces.attachments.get(2)?.workspaceId).toBe('owner-ws')
      expect(state.workspaces.workspaces.get('owner-ws')?.targetTabId).toBe(2)
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBeNull()
      expect(state.targeting.targetTabId).toBeNull()
      expect(chromeMock.gets).toEqual([])
      expect(chromeMock.updates).toEqual([])
      expect(storageWrites).toEqual([])
    } finally {
      chromeMock.restore()
    }
  })

  test('workspace tab control rejects an explicitly unattached tab without auto-attaching', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter({
        getTargetTab: async () => {
          throw new Error('unexpected getTargetTab call')
        },
      })
      const stamp = new Date().toISOString()
      const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      state.workspaces.workspaces.set('ai-a', {
        id: 'ai-a',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: 5,
      })
      state.workspaces.attachments.set(5, {
        tabId: 5,
        workspaceId: 'ai-a',
        mode: 'owned',
        origin: 'created',
        attachedAt: stamp,
        lastActiveAt: stamp,
        leaseExpiresAt,
      })
      const attachmentsBefore = state.workspaces.attachments.size

      await expect(
        router.handleCommand({ command: 'tab.pin', args: { workspace: 'ai-a', handle: 't2' } }),
      ).rejects.toMatchObject({
        code: 'TAB_NOT_ATTACHED',
        details: { workspace: 'ai-a', tabHandle: 't2' },
      })
      expect(state.workspaces.attachments.size).toBe(attachmentsBefore)
      expect(state.workspaces.attachments.has(2)).toBe(false)
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(5)
      expect(state.targeting.targetTabId).toBeNull()
      expect(chromeMock.gets).toEqual([])
      expect(chromeMock.updates).toEqual([])
    } finally {
      chromeMock.restore()
    }
  })

  test('tab control without handle falls back to current target or active tab', async () => {
    // 有当前目标时直接用它，不查询活动标签
    const withTarget = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter()
      state.targeting.targetTabId = 3
      const result = await router.handleCommand({ command: 'tab.mute', args: {} })
      expect(result).toMatchObject({ updated: true, muted: true })
      expect(withTarget.gets).toEqual([3])
      expect(withTarget.queries).toEqual([])
      expect(withTarget.updates).toEqual([{ tabId: 3, props: { muted: true } }])
      expect(state.targeting.targetTabId).toBe(3)
    } finally {
      withTarget.restore()
    }

    // 没有当前目标时回落到前台活动标签，且只读解析不改写全局目标
    const activeFallback = installTabControlChromeMock({ activeTabId: 7 })
    try {
      const { router, state } = createMinimalRouter()
      const result = await router.handleCommand({ command: 'tab.duplicate', args: {} })
      expect(result).toMatchObject({ duplicated: true, tab: { id: 14 } })
      expect(activeFallback.queries).toEqual([{ active: true, lastFocusedWindow: true }])
      expect(activeFallback.gets).toEqual([7])
      expect(activeFallback.duplicates).toEqual([7])
      expect(state.targeting.targetTabId).toBeNull()
    } finally {
      activeFallback.restore()
    }
  })

  test('tab control reports INVALID_COMMAND_ARGS when no target tab is available', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router } = createMinimalRouter()
      await expect(router.handleCommand({ command: 'tab.pin', args: {} })).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
        message: 'no target tab available',
      })
      expect(chromeMock.queries).toEqual([{ active: true, lastFocusedWindow: true }])
      expect(chromeMock.gets).toEqual([])
    } finally {
      chromeMock.restore()
    }
  })

  test('tab control reports STALE_TAB_HANDLE when the target tab no longer exists', async () => {
    const runtime: { lastError?: { message: string } } = {}
    const restore = installChromeMock({
      runtime,
      tabs: {
        get: (_tabId, callback) => {
          runtime.lastError = { message: 'No tab with id: 77.' }
          callback(undefined)
          delete runtime.lastError
        },
      },
    })
    try {
      const { router, state } = createMinimalRouter()
      state.targeting.targetTabId = 1
      await expect(
        router.handleCommand({ command: 'tab.mute', args: { handle: 't77' } }),
      ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
      expect(state.targeting.targetTabId).toBe(1)
    } finally {
      restore()
    }
  })

  test('tab.duplicate returns the new tab without hijacking the current target', async () => {
    const chromeMock = installTabControlChromeMock()
    try {
      const { router, state } = createMinimalRouter()
      state.targeting.targetTabId = 1
      const result = await router.handleCommand({ command: 'tab.duplicate', args: { tabId: 2 } })
      expect(result).toMatchObject({ duplicated: true, tab: { id: 9, handle: 't9' } })
      expect(state.targeting.targetTabId).toBe(1)
    } finally {
      chromeMock.restore()
    }
  })

  test('tab.duplicate reports INVALID_COMMAND_ARGS when chrome returns no tab', async () => {
    const restore = installChromeMock({
      runtime: {},
      tabs: {
        get: (tabId, callback) => callback(chromeTabFixture(tabId)),
        duplicate: (_tabId, callback) => callback(undefined),
      },
    })
    try {
      const { router } = createMinimalRouter()
      await expect(
        router.handleCommand({ command: 'tab.duplicate', args: { tabId: 2 } }),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    } finally {
      restore()
    }
  })

  test('window list/focus/close route through the command handler', async () => {
    const updates: Array<{ windowId: number; info: unknown }> = []
    const removals: number[] = []
    const restore = installChromeMock({
      runtime: {},
      windows: {
        getAll: (_queryInfo, callback) => {
          callback([
            { id: 12, focused: true, state: 'normal', type: 'normal', tabs: [{}] },
            { id: 13, focused: false, state: 'minimized', tabs: [] },
          ])
        },
        get: (windowId, callback) => {
          callback({ id: windowId, state: 'normal' })
        },
        update: (windowId, info, callback) => {
          updates.push({ windowId, info })
          callback({ id: windowId, state: 'normal' })
        },
        remove: (windowId, callback) => {
          removals.push(windowId)
          callback()
        },
      },
    })
    try {
      const { router } = createMinimalRouter()
      const list = await router.handleCommand({ command: 'window', args: { action: 'list' } })
      expect(list).toMatchObject({
        windows: [
          { id: 12, focused: true, state: 'normal', type: 'normal', tabCount: 1 },
          { id: 13, focused: false, state: 'minimized', type: 'normal', tabCount: 0 },
        ],
        total: 2,
      })
      const focused = await router.handleCommand({
        command: 'window',
        args: { action: 'focus', windowId: 12 },
      })
      expect(focused).toMatchObject({ focused: true, window: { id: 12, state: 'normal' } })
      const closed = await router.handleCommand({
        command: 'window',
        args: { action: 'close', windowId: 13 },
      })
      expect(closed).toMatchObject({ closed: true, windowId: 13 })
      expect(updates).toEqual([{ windowId: 12, info: { focused: true } }])
      expect(removals).toEqual([13])
    } finally {
      restore()
    }
  })

  test('workspace window commands work without a workspace target or auto-attach', async () => {
    const updates: Array<{ windowId: number; info: unknown }> = []
    const removals: number[] = []
    const tabQueries: unknown[] = []
    const tabGets: number[] = []
    const restore = installChromeMock({
      runtime: {},
      tabs: {
        get: (tabId, callback) => {
          tabGets.push(tabId)
          callback(undefined)
        },
        query: (queryInfo, callback) => {
          tabQueries.push(queryInfo)
          callback([])
        },
      },
      windows: {
        getAll: (_queryInfo, callback) => {
          callback([{ id: 12, focused: true, state: 'normal', type: 'normal', tabs: [{}] }])
        },
        get: (windowId, callback) => {
          callback({ id: windowId, state: 'normal' })
        },
        update: (windowId, info, callback) => {
          updates.push({ windowId, info })
          callback({ id: windowId, state: 'normal' })
        },
        remove: (windowId, callback) => {
          removals.push(windowId)
          callback()
        },
      },
    })
    try {
      const { router, state } = createMinimalRouter({
        listTabs: async () => [],
        getTargetTab: async () => {
          throw new Error('no target tab available')
        },
      })
      const stamp = new Date().toISOString()
      state.workspaces.workspaces.set('ai-a', {
        id: 'ai-a',
        createdAt: stamp,
        lastActiveAt: stamp,
        targetTabId: null,
      })

      const list = await router.handleCommand({
        command: 'window',
        args: { workspace: 'ai-a', action: 'list' },
      })
      expect(list).toMatchObject({ windows: [{ id: 12, tabCount: 1 }], total: 1 })
      const focused = await router.handleCommand({
        command: 'window',
        args: { workspace: 'ai-a', action: 'focus', windowId: 12 },
      })
      expect(focused).toMatchObject({ focused: true, window: { id: 12, state: 'normal' } })
      const closed = await router.handleCommand({
        command: 'window',
        args: { workspace: 'ai-a', action: 'close', windowId: 12 },
      })
      expect(closed).toMatchObject({ closed: true, windowId: 12 })

      // 不触发 workspace 目标预解析 / 自动认领 / 全局目标改写
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBeNull()
      expect(state.workspaces.attachments.size).toBe(0)
      expect(state.targeting.targetTabId).toBeNull()
      expect(tabQueries).toEqual([])
      expect(tabGets).toEqual([])
      expect(updates).toEqual([{ windowId: 12, info: { focused: true } }])
      expect(removals).toEqual([12])
    } finally {
      restore()
    }
  })
})
