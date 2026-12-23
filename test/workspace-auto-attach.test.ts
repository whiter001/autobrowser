import { describe, expect, test } from 'bun:test'
import { createExtensionState } from '../extension/background/state.js'
import { createWorkspaceManager } from '../extension/background/workspaces.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { runCli } from './command-line-test-utils.js'
import { stubTab } from './test-doubles.js'

type RouterOverrides = NonNullable<Parameters<typeof createMinimalRouter>[0]>

interface TabFixture {
  id: number
  url: string
  active?: boolean
}

function tab(id: number, url: string, active = false) {
  return {
    id,
    handle: `t${id}`,
    title: `tab ${id}`,
    url,
    active,
    pinned: false,
    status: 'complete',
    windowId: 1,
  }
}

function tabIdFromInput(input: unknown): number {
  if (typeof input === 'number') return input
  const match = /^t(\d+)$/.exec(String(input || ''))
  return match ? Number(match[1]) : 1
}

/** 直接驱动 workspaceManager，便于断言自动认领的选择顺序 */
function createManager(tabs: TabFixture[]) {
  return createWorkspaceManager({
    state: createExtensionState(1),
    listTabs: async () => tabs,
    getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
  })
}

/** 通过完整路由器验证 meta 与命令级行为 */
function routerWithTabs(tabs: TabFixture[], overrides: RouterOverrides = {}) {
  return createMinimalRouter({
    listTabs: async () => tabs,
    getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
    ...overrides,
  })
}

function metaOf(result: unknown): Record<string, unknown> {
  return (result as { meta: Record<string, unknown> }).meta
}

describe('workspace auto attach candidate selection', () => {
  test('prefers active unattached tabs and otherwise keeps tabId order', async () => {
    const manager = createManager([
      tab(9, 'https://nine.example', true),
      tab(5, 'https://five.example'),
      tab(3, 'https://three.example', true),
      tab(1, 'https://one.example'),
    ])

    expect(await manager.resolveCommandTab('ai-a', 'snapshot', {})).toBe(3)
    // 剩下的 active tab 仍优先于 id 更小的普通 tab
    expect(await manager.resolveCommandTab('ai-b', 'snapshot', {})).toBe(9)
    expect(await manager.resolveCommandTab('ai-c', 'snapshot', {})).toBe(1)
    expect(await manager.resolveCommandTab('ai-d', 'snapshot', {})).toBe(5)
  })

  test('accepts localhost and about:blank pages regardless of scheme', async () => {
    const manager = createManager([
      tab(2, 'http://localhost:3000/dashboard'),
      tab(1, 'about:blank'),
    ])

    expect(await manager.resolveCommandTab('ai-a', 'snapshot', {})).toBe(1)
    expect(await manager.resolveCommandTab('ai-b', 'snapshot', {})).toBe(2)
  })

  test('skips undebuggable browser pages and reports no candidate otherwise', async () => {
    const manager = createManager([
      tab(1, 'chrome://settings'),
      tab(2, 'edge://settings'),
      tab(3, 'devtools://devtools/bundled/inspector.html'),
      tab(4, 'chrome-extension://abcdef/page.html'),
      tab(5, 'edge-extension://abcdef/page.html'),
      tab(6, 'https://example.com/app'),
    ])

    expect(await manager.resolveCommandTab('ai-a', 'snapshot', {})).toBe(6)

    const blocked = createManager([
      tab(1, 'chrome://settings'),
      tab(2, 'edge-extension://abcdef/page.html'),
    ])
    await expect(blocked.resolveCommandTab('ai-a', 'snapshot', {})).rejects.toMatchObject({
      code: 'WORKSPACE_TARGET_REQUIRED',
      message: expect.stringContaining('auto-attach'),
    })

    // 用独立 manager 观察展示层，避免上面自动认领的 attachment 影响 attachable 判定
    const listing = createManager([])
    const listed = await listing.decorateTabs([
      tab(1, 'chrome://settings'),
      tab(2, 'edge-extension://abcdef/page.html'),
      tab(6, 'https://example.com/app'),
      tab(7, 'about:blank'),
    ])
    expect(listed).toMatchObject([
      { id: 1, attachable: false },
      { id: 2, attachable: false },
      { id: 6, attachable: true },
      { id: 7, attachable: true },
    ])
  })

  test('skips a candidate that navigated to a browser-internal page before attach', async () => {
    const state = createExtensionState(1)
    const manager = createWorkspaceManager({
      state,
      listTabs: async () => [tab(1, 'https://one.example'), tab(2, 'https://two.example')],
      getTargetTab: async (input) => {
        const id = tabIdFromInput(input)
        return stubTab(id, {
          url: id === 1 ? 'chrome://settings' : 'https://two.example',
        })
      },
    })

    expect(await manager.resolveCommandTab('ai-a', 'snapshot', {})).toBe(2)
    expect(state.workspaces.attachments.has(1)).toBe(false)
    expect(state.workspaces.attachments.get(2)?.workspaceId).toBe('ai-a')
  })

  test('does not turn a tab enumeration failure into an empty candidate list', async () => {
    const state = createExtensionState(1)
    const manager = createWorkspaceManager({
      state,
      listTabs: async () => {
        throw new Error('browser tab enumeration failed')
      },
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
    })

    await expect(manager.resolveCommandTab('ai-a', 'snapshot', {})).rejects.toThrow(
      'browser tab enumeration failed',
    )
    expect(state.workspaces.attachments.size).toBe(0)
  })

  test('falls back to the next candidate after TAB_BUSY instead of stealing ownership', async () => {
    const state = createExtensionState(1)
    let firstTargetEntered!: () => void
    const firstTargetStarted = new Promise<void>((resolve) => {
      firstTargetEntered = resolve
    })
    let releaseFirstTarget!: () => void
    const firstTargetGate = new Promise<void>((resolve) => {
      releaseFirstTarget = resolve
    })
    const calls: number[] = []
    const manager = createWorkspaceManager({
      state,
      listTabs: async () => [tab(1, 'https://one.example'), tab(2, 'https://two.example')],
      getTargetTab: async (input) => {
        const id = tabIdFromInput(input)
        calls.push(id)
        // 第一次解析 tab 1 时挂起，让另一个 workspace 先完成绑定，从而制造 TAB_BUSY
        if (id === 1 && calls.filter((call) => call === 1).length === 1) {
          firstTargetEntered()
          await firstTargetGate
        }
        return stubTab(id)
      },
    })

    const first = manager.resolveCommandTab('ai-a', 'snapshot', {})
    await firstTargetStarted
    const second = await manager.resolveCommandTab('ai-b', 'snapshot', {})
    releaseFirstTarget()

    expect(second).toBe(1)
    expect(await first).toBe(2)
    expect(state.workspaces.attachments.get(1)?.workspaceId).toBe('ai-b')
    expect(state.workspaces.attachments.get(2)?.workspaceId).toBe('ai-a')
  })
})

describe('workspace auto attach through the command router', () => {
  test('reports autoAttached only on the first command and keeps the target stable', async () => {
    const { router } = routerWithTabs([
      tab(2, 'https://two.example'),
      tab(1, 'https://one.example', true),
    ])

    const first = await router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } })
    expect(first).toMatchObject({
      meta: { workspace: 'ai-a', tabId: 1, autoAttached: true, autoAttachedTabId: 1 },
    })
    expect(first).not.toHaveProperty('targetFallback')
    expect(metaOf(first).target).toMatchObject({ explicit: false })
    expect((metaOf(first).target as Record<string, unknown>).note).toBeUndefined()

    const second = await router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } })
    expect(second).toMatchObject({ meta: { workspace: 'ai-a', tabId: 1 } })
    expect(metaOf(second)).not.toHaveProperty('autoAttached')
    expect(metaOf(second)).not.toHaveProperty('autoAttachedTabId')
  })

  test('run assertions consume their own auto-attach marker', async () => {
    const { router } = routerWithTabs([tab(1, 'http://localhost:5173')])

    const assertion = await router.handleCommand({
      command: 'workspace',
      args: { workspace: 'ai-a', action: 'assert' },
    })
    expect(assertion).toMatchObject({
      tabId: 1,
      autoAttached: true,
      autoAttachedTabId: 1,
    })

    const snapshot = await router.handleCommand({
      command: 'snapshot',
      args: { workspace: 'ai-a' },
    })
    expect(metaOf(snapshot)).not.toHaveProperty('autoAttached')
  })

  test('attaches an explicitly targeted free tab and reports it only once', async () => {
    const { router, snapshotCalls } = routerWithTabs([
      tab(1, 'https://one.example'),
      tab(2, 'https://two.example'),
    ])

    const first = await router.handleCommand({
      command: 'snapshot',
      args: { workspace: 'ai-a', tabId: 2 },
    })
    expect(first).toMatchObject({
      meta: { workspace: 'ai-a', tabId: 2, autoAttached: true, autoAttachedTabId: 2 },
    })
    expect(metaOf(first).target).toMatchObject({ tabId: 2, explicit: true })

    // 只认领被显式指定的标签，其他空闲标签保持 attachable，不能被顺带认领
    const listed = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<{ id: number | null; workspace: string | null; attachable: boolean }>
    }
    expect(listed.tabs).toMatchObject([
      { id: 1, workspace: null, attachable: true },
      { id: 2, workspace: 'ai-a', attachable: false },
    ])

    // 同一 workspace 后续不带 tabId 的命令沿用刚认领的目标，且不再重复报告
    const second = await router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } })
    expect(second).toMatchObject({ meta: { workspace: 'ai-a', tabId: 2 } })
    expect(metaOf(second)).not.toHaveProperty('autoAttached')
    expect(metaOf(second)).not.toHaveProperty('autoAttachedTabId')
    expect(snapshotCalls.map((call) => call.tabId)).toEqual([2, 2])
  })

  test('attaches an explicitly targeted free tab addressed as a tN handle', async () => {
    const { router, snapshotCalls } = routerWithTabs([tab(3, 'https://three.example')])

    const result = await router.handleCommand({
      command: 'snapshot',
      args: { workspace: 'ai-a', tabId: 't3' },
    })
    expect(result).toMatchObject({
      meta: { workspace: 'ai-a', tabId: 3, autoAttached: true, autoAttachedTabId: 3 },
    })
    expect(metaOf(result).target).toMatchObject({ tabId: 3, handle: 't3', explicit: true })
    expect(snapshotCalls.map((call) => call.tabId)).toEqual([3])
  })

  test('keeps TAB_NOT_ATTACHED for an explicit free tab when auto attach is disabled', async () => {
    const { router } = routerWithTabs([
      tab(1, 'https://one.example'),
      tab(2, 'https://two.example'),
    ])

    await expect(
      router.handleCommand({
        command: 'snapshot',
        args: { workspace: 'ai-a', tabId: 1, autoAttach: false },
      }),
    ).rejects.toMatchObject({ code: 'TAB_NOT_ATTACHED' })

    const listed = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<{ workspace: string | null }>
    }
    expect(listed.tabs.every((item) => item.workspace === null)).toBe(true)
  })

  test('rejects an explicit tab owned by another workspace instead of taking it over', async () => {
    const { router, snapshotCalls } = routerWithTabs([tab(1, 'https://one.example')])

    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'owner-ws', handle: 't1' },
    })

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'caller-ws', tabId: 1 } }),
    ).rejects.toMatchObject({
      code: 'TAB_BUSY',
      details: { tabHandle: 't1', workspace: 'owner-ws' },
    })

    // 没有偷偷执行命令，也没有把归属改到 caller-ws
    expect(snapshotCalls).toHaveLength(0)
    const listed = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<{ id: number | null; workspace: string | null }>
    }
    expect(listed.tabs.find((item) => item.id === 1)?.workspace).toBe('owner-ws')
  })

  test('honors autoAttach:false sent by the CLI', async () => {
    const { router } = routerWithTabs([tab(1, 'https://one.example')])

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a', autoAttach: false } }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_TARGET_REQUIRED' })

    const listed = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<{ workspace: string | null }>
    }
    expect(listed.tabs.every((item) => item.workspace === null)).toBe(true)
  })

  test('propagates the outer autoAttach:false to every batch step without override', async () => {
    const { router } = routerWithTabs([tab(1, 'https://one.example')])

    const objectSteps = (await router
      .handleCommand({
        command: 'batch',
        args: {
          workspace: 'ai-a',
          autoAttach: false,
          steps: [{ command: 'snapshot', args: { autoAttach: true } }],
        },
      })
      .catch((error) => error)) as {
      code?: string
      details?: { failedStep?: { response?: { error?: { code?: string } } } }
    }
    expect(objectSteps.code).toBe('BATCH_STEP_FAILED')
    expect(objectSteps.details?.failedStep?.response?.error?.code).toBe('WORKSPACE_TARGET_REQUIRED')

    // 字符串步骤同样继承外层开关，避免以"省略 args"的方式重新开启自动认领
    const stringSteps = (await router
      .handleCommand({
        command: 'batch',
        args: { workspace: 'ai-a', autoAttach: false, steps: ['snapshot'] },
      })
      .catch((error) => error)) as {
      code?: string
      details?: { failedStep?: { response?: { error?: { code?: string } } } }
    }
    expect(stringSteps.code).toBe('BATCH_STEP_FAILED')
    expect(stringSteps.details?.failedStep?.response?.error?.code).toBe('WORKSPACE_TARGET_REQUIRED')
  })

  test('keeps invalid batch step arguments as errors when applying outer overrides', async () => {
    const { router, snapshotCalls } = routerWithTabs([tab(1, 'https://one.example')])

    await expect(
      router.handleCommand({
        command: 'batch',
        args: {
          workspace: 'ai-a',
          autoAttach: false,
          steps: [{ command: 'snapshot', args: [] }],
        },
      }),
    ).rejects.toThrow('args must be an object')
    expect(snapshotCalls).toHaveLength(0)
  })

  test('fails a plain command with no candidate but lets open create a tab', async () => {
    const { router, navigateCalls } = createMinimalRouter({
      listTabs: async () => [tab(1, 'chrome://settings')],
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      createTab: async (url) => ({ id: 9, url }),
    })

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } }),
    ).rejects.toMatchObject({
      code: 'WORKSPACE_TARGET_REQUIRED',
      message: expect.stringContaining('auto-attach'),
    })

    const opened = await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://new.example' },
    })
    expect(opened).toMatchObject({ navigated: true, url: 'https://new.example' })
    expect(navigateCalls).toEqual([{ tabId: 9, url: 'https://new.example' }])
  })

  test('open does not create a tab when the command deadline expires during target resolution', async () => {
    const created: number[] = []
    const originalChrome = globalThis.chrome
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        runtime: { lastError: undefined },
        storage: {
          local: {
            // 工作区目标解析要先读 storage.local；让它慢于 deadline，观察到期后是否仍新建 tab
            get: (_keys: unknown, callback: (items: Record<string, unknown>) => void) => {
              setTimeout(() => callback({}), 40)
            },
            set: (_items: unknown, callback?: () => void) => callback?.(),
          },
        },
      },
    })
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
        createTab: async (url) => {
          created.push(9)
          return { id: 9, url }
        },
      })
      const deadlineAt = new Date(Date.now() + 25).toISOString()
      const error = await router
        .handleCommand({
          command: 'open',
          id: 'open-pre-enqueue-deadline',
          deadlineAt,
          args: { workspace: 'ai-a', url: 'https://late.example' },
        })
        .catch((caught: unknown) => caught)
      expect(error).toMatchObject({
        code: 'COMMAND_DEADLINE_EXCEEDED',
        retryable: false,
        details: {
          commandId: 'open-pre-enqueue-deadline',
          command: 'open',
          deadlineAt,
          deadlineSource: 'relay',
        },
      })
      // 等慢 I/O 落地：到期后不再新建 tab，也没有入队历史
      await Bun.sleep(40)
      expect(created).toEqual([])
      const listed = (await router.handleCommand({
        command: 'command',
        args: { action: 'list' },
      })) as { commands: Array<Record<string, unknown>> }
      expect(listed.commands.filter((entry) => entry.id === 'open-pre-enqueue-deadline')).toEqual(
        [],
      )
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalChrome,
      })
    }
  })

  test('an explicit browser-internal tab fails before auto-claiming or running the command', async () => {
    const { router, snapshotCalls } = routerWithTabs([tab(1, 'chrome://settings')], {
      getTargetTab: async (input) => stubTab(tabIdFromInput(input), { url: 'chrome://settings' }),
    })

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a', tabId: 1 } }),
    ).rejects.toMatchObject({
      code: 'BROWSER_CAPABILITY_UNSUPPORTED',
      details: { tabHandle: 't1', url: 'chrome://settings', reason: 'undebuggable_url' },
    })
    expect(snapshotCalls).toHaveLength(0)

    const listed = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<{ id: number | null; workspace: string | null; attachable: boolean }>
    }
    expect(listed.tabs).toMatchObject([{ id: 1, workspace: null, attachable: false }])
  })

  test('open without a target creates a tab and later reuses the workspace target', async () => {
    const created: number[] = []
    const { router, navigateCalls } = routerWithTabs([tab(4, 'https://existing.example')], {
      createTab: async (url) => {
        created.push(9)
        return { id: 9, url }
      },
    })

    const result = (await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://next.example' },
    })) as { meta: Record<string, unknown> }

    expect(navigateCalls).toEqual([{ tabId: 9, url: 'https://next.example' }])
    expect(result).toMatchObject({ meta: { workspace: 'ai-a' } })
    expect(result.meta).not.toHaveProperty('autoAttached')
    expect(created).toEqual([9])

    await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://second.example' },
    })
    expect(navigateCalls.at(-1)).toEqual({ tabId: 9, url: 'https://second.example' })
    expect(created).toEqual([9])
  })

  test('open with an explicit tabId navigates only that tab, not the workspace default target', async () => {
    const { router, navigateCalls } = routerWithTabs([
      tab(4, 'https://four.example'),
      tab(5, 'https://five.example'),
    ])
    await router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', handle: 't4' } })

    const opened = await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', tabId: 5, url: 'https://five.example' },
    })
    expect(opened).toMatchObject({ navigated: true, url: 'https://five.example' })
    expect(navigateCalls).toEqual([{ tabId: 5, url: 'https://five.example' }])

    // 显式目标成为工作区新目标，后续不带 tabId 的 open 也继续导航 5，不会再碰 4
    await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://next.example' },
    })
    expect(navigateCalls.at(-1)).toEqual({ tabId: 5, url: 'https://next.example' })
  })

  test('open with a tabId owned by another workspace fails with TAB_BUSY without navigating', async () => {
    const { router, navigateCalls } = routerWithTabs([
      tab(4, 'https://four.example'),
      tab(5, 'https://five.example'),
    ])
    await router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', handle: 't4' } })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'owner-ws', handle: 't5' },
    })

    await expect(
      router.handleCommand({
        command: 'open',
        args: { workspace: 'ai-a', tabId: 5, url: 'https://five.example' },
      }),
    ).rejects.toMatchObject({
      code: 'TAB_BUSY',
      details: { tabHandle: 't5', workspace: 'owner-ws' },
    })

    // 不得静默回落到工作区当前目标 tab 4 去导航
    expect(navigateCalls).toHaveLength(0)
  })

  test('open still auto-attaches an explicitly targeted free tab', async () => {
    const { router, navigateCalls } = routerWithTabs([tab(4, 'https://existing.example')], {
      createTab: async (url) => ({ id: 9, url }),
    })

    const result = await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', tabId: 4, url: 'https://next.example' },
    })

    expect(navigateCalls).toEqual([{ tabId: 4, url: 'https://next.example' }])
    expect(result).toMatchObject({ meta: { autoAttached: true, autoAttachedTabId: 4 } })
  })
})

describe('workspace auto attach CLI flag', () => {
  test('forwards --no-auto-attach only when the flag is set', async () => {
    const disabled = await runCli(['--workspace', 'ai-a', '--no-auto-attach', 'snapshot'])
    expect(disabled.exitCode).toBe(0)
    expect(disabled.fetchCalls[0]!.body).toMatchObject({
      command: 'snapshot',
      args: { workspace: 'ai-a', autoAttach: false },
    })

    const defaults = await runCli(['--workspace', 'ai-a', 'snapshot'])
    expect(defaults.fetchCalls[0]!.body?.args).not.toHaveProperty('autoAttach')
  })

  test('forwards an explicit --tab handle without disabling auto attach', async () => {
    const explicit = await runCli(['--workspace', 'ai-a', '--tab', 't2', 'snapshot'])
    expect(explicit.exitCode).toBe(0)
    expect(explicit.fetchCalls[0]!.body).toMatchObject({
      command: 'snapshot',
      args: { workspace: 'ai-a', tabId: 't2' },
    })
    expect(explicit.fetchCalls[0]!.body?.args).not.toHaveProperty('autoAttach')
  })

  test('forwards an explicit --tab handle for open so it cannot fall back to the workspace target', async () => {
    const explicit = await runCli([
      '--workspace',
      'ai-a',
      '--tab',
      't2',
      'open',
      'https://example.com',
    ])
    expect(explicit.exitCode).toBe(0)
    expect(explicit.fetchCalls[0]!.body).toMatchObject({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://example.com', tabId: 't2' },
    })
    expect(explicit.fetchCalls[0]!.body?.args).not.toHaveProperty('autoAttach')
  })
})
