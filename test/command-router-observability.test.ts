import { describe, expect, test } from 'bun:test'
import {
  createMinimalRouter,
  explicitTabMeta,
  fallbackTabMeta,
  singlePageInfo,
} from './fixtures/minimal-router.js'

describe('command router console/errors tab isolation', () => {
  test('console returns all messages when no tab target is resolved', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'from tab 1', timestamp: 1, tabId: 1 },
      { type: 'error', text: 'from tab 2', timestamp: 2, tabId: 2 },
      { type: 'warn', text: 'no tab', timestamp: 3, tabId: null },
    )

    const result = await router.handleCommand({ command: 'console' })

    // 数据查询的过滤口径独立于页面操作目标：未解析出目标时仍是全局查询
    expect(result).toEqual({
      messages: [
        { type: 'log', text: 'from tab 1', timestamp: 1, tabId: 1 },
        { type: 'error', text: 'from tab 2', timestamp: 2, tabId: 2 },
        { type: 'warn', text: 'no tab', timestamp: 3, tabId: null },
      ],
      pagination: singlePageInfo(3),
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('console clear empties every tab buffer when no tab target is resolved', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
      { type: 'log', text: 'no tab msg', timestamp: 3, tabId: null },
    )

    const result = await router.handleCommand({ command: 'console', args: { action: 'clear' } })

    expect(result).toMatchObject({ cleared: 3 })
    expect(state.session.consoleMessages).toEqual([])
  })

  test('console clear only drops the target tab buffer when a tab resolves', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
    )

    const result = await router.handleCommand({
      command: 'console',
      args: { action: 'clear', tabId: 2 },
    })

    expect(result).toMatchObject({ cleared: 1 })
    expect(
      state.session.consoleMessages.map((message) => (message as { text: string }).text),
    ).toEqual(['tab1 msg'])
  })

  test('network requests keeps the global scope without a tab target and filters across tabs with one', async () => {
    const { router, state, listRequestsCalls } = createMinimalRouter()
    state.targeting.targetTabId = null

    await router.handleCommand({ command: 'network', args: { action: 'requests' } })
    await router.handleCommand({ command: 'network', args: { action: 'requests', tabId: 2 } })

    // 未解析出目标时不注入 tabId 过滤（全局），显式指定时按该 tab 过滤
    expect(listRequestsCalls[0]).not.toHaveProperty('tabId')
    expect(listRequestsCalls[1]).toMatchObject({ tabId: 2 })
  })

  test('network requests reports its cross-tab scope alongside the resolved fallback tab', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.targetTabId = null

    const global = await router.handleCommand({ command: 'network', args: { action: 'requests' } })
    const scoped = await router.handleCommand({
      command: 'network',
      args: { action: 'requests', tabId: 2 },
    })
    const forcedGlobal = await router.handleCommand({
      command: 'network',
      args: { action: 'requests', tabId: 2, allTabs: true },
    })

    expect(global).toMatchObject({ scope: { allTabs: true, targetTabId: 1 } })
    expect(scoped).toMatchObject({ scope: { allTabs: false, tabId: 2 } })
    // --all-tabs 显式跨 tab 时 scope 必须与过滤行为一致，同时保留当前目标 id
    expect(forcedGlobal).toMatchObject({ scope: { allTabs: true, targetTabId: 2 } })
  })

  test('console filters messages by explicit tabId', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab1 msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 },
    )

    const result = await router.handleCommand({ command: 'console', args: { tabId: 2 } })

    expect(result).toEqual({
      messages: [{ type: 'log', text: 'tab2 msg', timestamp: 2, tabId: 2 }],
      pagination: singlePageInfo(1),
      meta: explicitTabMeta(),
    })
  })

  test('console resolves handle to its tab id for filtering', async () => {
    const { router, state } = createMinimalRouter()
    state.targeting.tabIdsByHandle.set('t7', 7)
    state.session.consoleMessages.push(
      { type: 'log', text: 'tab7 msg', timestamp: 1, tabId: 7 },
      { type: 'log', text: 'tab1 msg', timestamp: 2, tabId: 1 },
    )

    const result = await router.handleCommand({ command: 'console', args: { handle: 't7' } })

    expect(result).toEqual({
      messages: [{ type: 'log', text: 'tab7 msg', timestamp: 1, tabId: 7 }],
      pagination: singlePageInfo(1),
      meta: explicitTabMeta(),
    })
  })

  test('console folds consecutive identical messages with repeatCount', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'same', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 2, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 3, tabId: 1 },
      { type: 'log', text: 'other', timestamp: 4, tabId: 1 },
      { type: 'log', text: 'same', timestamp: 5, tabId: 1 },
    )

    const result = await router.handleCommand({ command: 'console', args: { tabId: 1 } })

    expect(result).toEqual({
      messages: [
        { type: 'log', text: 'same', timestamp: 3, tabId: 1, repeatCount: 3 },
        { type: 'log', text: 'other', timestamp: 4, tabId: 1 },
        { type: 'log', text: 'same', timestamp: 5, tabId: 1 },
      ],
      pagination: singlePageInfo(3),
      meta: explicitTabMeta(),
    })
    // 折叠不改动原始数组，只影响返回快照
    expect(state.session.consoleMessages).toHaveLength(5)
  })

  test('errors are filtered by tab and not folded', async () => {
    const { router, state } = createMinimalRouter()
    state.session.pageErrors.push(
      { error: 'boom', url: 'https://a', timestamp: 1, tabId: 1 },
      { error: 'boom', url: 'https://a', timestamp: 2, tabId: 1 },
      { error: 'boom', url: 'https://b', timestamp: 3, tabId: 2 },
    )

    const result = await router.handleCommand({ command: 'errors', args: { tabId: 1 } })

    expect(result).toEqual({
      errors: [
        { error: 'boom', url: 'https://a', timestamp: 1, tabId: 1 },
        { error: 'boom', url: 'https://a', timestamp: 2, tabId: 1 },
      ],
      pagination: singlePageInfo(2),
      meta: explicitTabMeta(),
    })
  })
})

describe('command router list pagination', () => {
  test('console paginates after tab filtering with hasNextPage flags', async () => {
    const { router, state } = createMinimalRouter()
    for (let index = 1; index <= 5; index += 1) {
      state.session.consoleMessages.push({
        type: 'log',
        text: `msg ${index}`,
        timestamp: index,
        tabId: 1,
      })
    }

    const first = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 2, pageIdx: 0 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }

    expect(first.messages.map((message) => (message as { text: string }).text)).toEqual([
      'msg 1',
      'msg 2',
    ])
    expect(first.pagination).toMatchObject({
      currentPage: 0,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: false,
      startIndex: 0,
      endIndex: 2,
      invalidPage: false,
    })
    expect(first.pagination.nextCursor).toBeString()

    const middle = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 2, pageIdx: 1 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }
    expect(middle.messages.map((message) => (message as { text: string }).text)).toEqual([
      'msg 3',
      'msg 4',
    ])
    expect(middle.pagination).toMatchObject({
      currentPage: 1,
      hasNextPage: true,
      hasPreviousPage: true,
      startIndex: 2,
      endIndex: 4,
      invalidPage: false,
    })
  })

  test('console filters level before folding and paginating results', async () => {
    const { router, state } = createMinimalRouter()
    for (const [index, type] of ['log', 'error', 'debug', 'warning', 'log'].entries()) {
      state.session.consoleMessages.push({
        type,
        text: `msg ${index + 1}`,
        timestamp: index + 1,
        tabId: 1,
      })
    }

    const first = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, level: 'warning', pageSize: 1, pageIdx: 0 },
    })) as { messages: Array<{ type: string }>; pagination: Record<string, unknown> }
    expect(first.messages.map((message) => message.type)).toEqual(['error'])
    expect(first.pagination).toMatchObject({ totalPages: 2, hasNextPage: true, endIndex: 1 })

    const second = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, level: 'warning', pageSize: 1, pageIdx: 1 },
    })) as { messages: Array<{ type: string }>; pagination: Record<string, unknown> }
    expect(second.messages.map((message) => message.type)).toEqual(['warning'])
    expect(second.pagination).toMatchObject({
      currentPage: 1,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
      endIndex: 2,
    })
  })

  test('console falls back to the first page with invalidPage for an out-of-range pageIdx', async () => {
    const { router, state } = createMinimalRouter()
    state.session.consoleMessages.push(
      { type: 'log', text: 'only msg', timestamp: 1, tabId: 1 },
      { type: 'log', text: 'other tab', timestamp: 2, tabId: 2 },
    )

    const result = (await router.handleCommand({
      command: 'console',
      args: { tabId: 1, pageSize: 1, pageIdx: 9 },
    })) as { messages: unknown[]; pagination: Record<string, unknown> }

    // 越界不报错：回退第一页，只含 tabId=1 过滤后的消息
    expect(result.messages.map((message) => (message as { text: string }).text)).toEqual([
      'only msg',
    ])
    expect(result.pagination).toEqual({
      currentPage: 0,
      totalPages: 1,
      hasNextPage: false,
      hasPreviousPage: false,
      startIndex: 0,
      endIndex: 1,
      invalidPage: true,
    })
  })

  test('errors paginate after the tabId filter', async () => {
    const { router, state } = createMinimalRouter()
    state.session.pageErrors.push(
      { error: 'tab1 a', url: null, timestamp: 1, tabId: 1 },
      { error: 'tab2 x', url: null, timestamp: 2, tabId: 2 },
      { error: 'tab1 b', url: null, timestamp: 3, tabId: 1 },
    )

    const result = (await router.handleCommand({
      command: 'errors',
      args: { tabId: 1, pageSize: 1, pageIdx: 1 },
    })) as { errors: unknown[]; pagination: Record<string, unknown> }

    expect(result.errors.map((error) => (error as { error: string }).error)).toEqual(['tab1 b'])
    expect(result.pagination).toEqual({
      currentPage: 1,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
      startIndex: 1,
      endIndex: 2,
      invalidPage: false,
    })
  })
})

describe('command history diagnostics', () => {
  test('forwards requestedAt and receivedAt into the recorded history', async () => {
    const { router } = createMinimalRouter()
    const requestedAt = '2026-11-17T07:24:24.893Z'
    await router.handleCommand({
      command: 'snapshot',
      id: 'timed-router',
      requestedAt,
      args: { tabId: 1 },
    })

    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'timed-router' },
    })) as { commands: Array<Record<string, unknown>> }

    expect(status.commands[0]).toMatchObject({ id: 'timed-router', requestedAt })
    // receivedAt 由扩展收到命令时生成；只断言存在且可解析，不依赖它与 requestedAt 的时钟大小关系
    const receivedAt = status.commands[0]?.receivedAt
    expect(receivedAt).toBeString()
    expect(Number.isNaN(Date.parse(receivedAt as string))).toBe(false)
  })

  test('distinguishes an evicted command id from an unknown id', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const commands = Array.from({ length: 501 }, (_, index) => ({
      id: `hist-${index}`,
      key: 'tab:1',
      command: 'snapshot',
      workspace: null,
      state: 'completed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: null,
    }))
    const storage = {
      get: async () => ({ 'autobrowser.command-history.v1': { commands } }),
      set: async () => {},
    }
    const { router } = createMinimalRouter({ commandQueueStorage: storage })

    const evicted = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'hist-0' },
    })) as Record<string, unknown>
    expect(evicted).toMatchObject({
      commands: [],
      total: 0,
      evicted: true,
      diagnostics: {
        historyLimit: 500,
        lateResultLimit: 25,
        evictedCount: 1,
        lastRestoreError: null,
      },
    })
    expect(evicted.pagination).toBeDefined()

    const kept = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'hist-1' },
    })) as Record<string, unknown>
    expect(kept).toMatchObject({ total: 1, evicted: false })

    const unknown = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'never-seen' },
    })) as Record<string, unknown>
    expect(unknown).toMatchObject({ total: 0, evicted: false })

    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: unknown[]; total: number; diagnostics: Record<string, unknown> }
    // list 仍保持原来的 commands/total 契约，只额外附带诊断
    expect(list.total).toBe(500)
    expect(list.commands.length).toBeGreaterThan(0)
    expect(list.commands.length).toBeLessThanOrEqual(500)
    expect(list.diagnostics).toMatchObject({ restoredCount: 500, evictedCount: 1 })
  })

  test('waits for command queue restoration before cancelling a queued command', async () => {
    let releaseGet!: (value: Record<string, unknown>) => void
    const getGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseGet = resolve
    })
    const { router } = createMinimalRouter({
      commandQueueStorage: {
        get: () => getGate,
        set: async () => {},
      },
    })

    // 恢复未完成：普通命令的 enqueue 被 restoration 阻塞，尚未进入 itemsById
    const queued = router.handleCommand({
      command: 'snapshot',
      id: 'queued-during-restore',
      args: { tabId: 5 },
    })
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    )
    let cancelSettled = false
    const cancelOutcome = router
      .handleCommand({
        command: 'command',
        args: { action: 'cancel', commandId: 'queued-during-restore' },
      })
      .then((value) => {
        cancelSettled = true
        return { ok: true as const, value }
      })
    await Bun.sleep(5)
    // 旧实现不 await ready：这里会在恢复前立即返回 cancelled:false
    expect(cancelSettled).toBe(false)

    releaseGet({ 'autobrowser.command-history.v1': { commands: [] } })
    const cancelled = await cancelOutcome
    expect(cancelled.ok).toBe(true)
    if (cancelled.ok) {
      expect(cancelled.value).toMatchObject({
        commandId: 'queued-during-restore',
        cancelled: true,
      })
    }
    expect(await queuedOutcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
  })

  test('waits for command queue restoration before resetting a queued command', async () => {
    let releaseGet!: (value: Record<string, unknown>) => void
    const getGate = new Promise<Record<string, unknown>>((resolve) => {
      releaseGet = resolve
    })
    const { router } = createMinimalRouter({
      commandQueueStorage: {
        get: () => getGate,
        set: async () => {},
      },
    })

    const queued = router.handleCommand({
      command: 'snapshot',
      id: 'queued-reset-during-restore',
      args: { tabId: 5 },
    })
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error,
    )
    let resetSettled = false
    const resetOutcome = router
      .handleCommand({
        command: 'command',
        args: { action: 'reset', queueKey: 'tab:5' },
      })
      .then((value) => {
        resetSettled = true
        return value
      })
    await Bun.sleep(5)
    expect(resetSettled).toBe(false)

    releaseGet({ 'autobrowser.command-history.v1': { commands: [] } })
    await expect(resetOutcome).resolves.toMatchObject({ queueKey: 'tab:5', cancelled: 1 })
    expect(await queuedOutcome).toMatchObject({ code: 'COMMAND_CANCELLED' })
  })
})

describe('command list ordering and tab scope', () => {
  test('sorts newest first and scopes the list to one tab', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab1-a', args: { tabId: 1 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab2-a', args: { tabId: 2 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-tab1-b', args: { tabId: 1 } })

    const newest = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(newest.total).toBe(3)
    expect(newest.commands.map((entry) => entry.id)).toEqual([
      'cmd-tab1-b',
      'cmd-tab2-a',
      'cmd-tab1-a',
    ])

    const scoped = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forTab: 't2' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(scoped.total).toBe(1)
    expect(scoped.commands[0]?.id).toBe('cmd-tab2-a')

    // 裸 tabId 与 tN 句柄等价
    const byId = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forTab: '2' },
    })) as { total: number }
    expect(byId.total).toBe(1)
  })

  test('keeps the oldest-first order by default', async () => {
    const { router } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', id: 'cmd-oldest-a', args: { tabId: 1 } })
    await Bun.sleep(2)
    await router.handleCommand({ command: 'snapshot', id: 'cmd-oldest-b', args: { tabId: 1 } })

    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<{ id: string }> }

    expect(list.commands.map((entry) => entry.id)).toEqual(['cmd-oldest-a', 'cmd-oldest-b'])
  })

  test('scopes the command list to one workspace', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const commands = ['ai-a', 'ai-b'].map((workspace, index) => ({
      id: `cmd-workspace-${workspace}`,
      key: `tab:${index + 1}`,
      command: 'snapshot',
      workspace,
      state: 'completed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: null,
    }))
    const storage = {
      get: async () => ({ 'autobrowser.command-history.v1': { commands } }),
      set: async () => {},
    }
    const { router } = createMinimalRouter({ commandQueueStorage: storage })

    const scoped = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forWorkspace: 'ai-a' },
    })) as { commands: Array<{ id: string }>; total: number }

    expect(scoped.total).toBe(1)
    expect(scoped.commands[0]?.id).toBe('cmd-workspace-ai-a')

    const newest = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', forWorkspace: 'ai-b', sort: 'newest' },
    })) as { commands: Array<{ id: string }>; total: number }
    expect(newest.total).toBe(1)
    expect(newest.commands[0]?.id).toBe('cmd-workspace-ai-b')
  })

  test('paginates a newest-first list and rejects cursors from a different filter', async () => {
    const { router } = createMinimalRouter()
    for (let index = 0; index < 3; index += 1) {
      await router.handleCommand({
        command: 'snapshot',
        id: `cmd-page-${index}`,
        args: { tabId: 1 },
      })
      await Bun.sleep(2)
    }

    const first = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest', limit: 2 },
    })) as { commands: Array<{ id: string }>; pagination: { nextCursor?: string } }

    expect(first.commands.map((entry) => entry.id)).toEqual(['cmd-page-2', 'cmd-page-1'])
    expect(first.pagination.nextCursor).toBeString()

    const second = (await router.handleCommand({
      command: 'command',
      args: { action: 'list', sort: 'newest', limit: 2, cursor: first.pagination.nextCursor },
    })) as { commands: Array<{ id: string }> }
    expect(second.commands.map((entry) => entry.id)).toEqual(['cmd-page-0'])

    // 筛选条件进入 cursor 指纹，跨条件复用会被拒绝
    await expect(
      router.handleCommand({
        command: 'command',
        args: { action: 'list', forTab: 't1', cursor: first.pagination.nextCursor },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
    await expect(
      router.handleCommand({
        command: 'command',
        args: { action: 'list', forWorkspace: 'ai-a', cursor: first.pagination.nextCursor },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CURSOR' })
  })
})

describe('command history metadata', () => {
  test('records the command name and owning workspace for queued commands', async () => {
    const { router } = createMinimalRouter()
    // 先 attach 再入队，避免 workspace 解析失败掩盖元数据断言
    await router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', tabId: 1 } })
    await router.handleCommand({
      command: 'goto',
      id: 'workspace-goto',
      args: { workspace: 'ai-a', tabId: 1, url: 'https://example.com/a' },
    })
    await router.handleCommand({ command: 'snapshot', id: 'plain-snapshot', args: { tabId: 1 } })

    const result = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { commands: Array<Record<string, unknown>> }

    expect(result.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'workspace-goto',
          command: 'goto',
          workspace: 'ai-a',
          state: 'completed',
        }),
        expect.objectContaining({
          id: 'plain-snapshot',
          command: 'snapshot',
          workspace: null,
          state: 'completed',
        }),
      ]),
    )
    // 历史只记命令名和 workspace，不落 URL、selector 等参数
    expect(JSON.stringify(result.commands)).not.toContain('https://example.com/a')
  })
})
