import { describe, expect, test } from 'bun:test'
import { createExtensionState } from '../extension/background/state.js'
import { createWorkspaceManager } from '../extension/background/workspaces.js'
import type { WorkspaceGroupApi } from '../extension/background/workspace-groups.js'
import type { TabInput, TabWithId } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'

function tabIdFromInput(input: unknown): number {
  if (typeof input === 'number') return input
  const match = /^t(\d+)$/.exec(String(input || ''))
  return match ? Number(match[1]) : 1
}

async function waitUntil(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return
    await Bun.sleep(1)
  }
  throw new Error(`timed out waiting for ${message}`)
}

function routerWithTabs() {
  return createMinimalRouter({
    getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
    listTabs: async () => [
      { id: 1, handle: 't1', title: 'A', url: 'https://a.example', active: false },
      { id: 2, handle: 't2', title: 'B', url: 'https://b.example', active: false },
    ],
  })
}

function summaryTab(id: number, url: string, active = false) {
  return {
    id,
    handle: `t${id}`,
    title: `tab ${id}`,
    url,
    active,
    pinned: false,
    status: 'complete' as const,
    windowId: 1,
  }
}

describe('workspace target isolation', () => {
  test('requires an explicit attach when no tab can be auto-attached', async () => {
    const { router, snapshotCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [],
    })

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_TARGET_REQUIRED' })
    expect(snapshotCalls).toHaveLength(0)
  })

  test('two callers reuse different existing tabs without repeating --tab', async () => {
    const { router, snapshotCalls, clickCalls, navigateCalls } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-b', handle: 't2' },
    })

    const [a, b] = await Promise.all([
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } }),
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-b' } }),
    ])

    expect(snapshotCalls.map((call) => call.tabId)).toEqual([1, 2])
    expect(a).toMatchObject({ meta: { tabId: 1, workspace: 'ai-a' } })
    expect(b).toMatchObject({ meta: { tabId: 2, workspace: 'ai-b' } })

    await Promise.all([
      router.handleCommand({ command: 'click', args: { workspace: 'ai-a', selector: '#a' } }),
      router.handleCommand({ command: 'click', args: { workspace: 'ai-b', selector: '#b' } }),
    ])
    await Promise.all([
      router.handleCommand({
        command: 'goto',
        args: { workspace: 'ai-a', url: 'https://a.example/next' },
      }),
      router.handleCommand({
        command: 'goto',
        args: { workspace: 'ai-b', url: 'https://b.example/next' },
      }),
    ])
    expect(clickCalls.map((call) => call.tabId)).toEqual([1, 2])
    expect(navigateCalls.map((call) => call.tabId)).toEqual([1, 2])
  })

  test('open without a target creates and attaches a new workspace tab', async () => {
    const { router, navigateCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      createTab: async (url) => ({ id: 9, url }),
    })

    const result = await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://new.example' },
    })

    expect(result).toMatchObject({ navigated: true, url: 'https://new.example' })
    expect(navigateCalls).toEqual([{ tabId: 9, url: 'https://new.example' }])
    await router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } })
  })

  test('atomic attachment prevents another workspace from taking the same tab', async () => {
    const { router } = routerWithTabs()
    const results = await Promise.allSettled([
      router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', handle: 't1' } }),
      router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-b', handle: 't1' } }),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({
      code: 'TAB_BUSY',
      details: { tabHandle: 't1', attachment: 'owned' },
    })
  })

  test('TAB_BUSY recovery names the actual owning workspace and tab', async () => {
    const { router, snapshotCalls } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'owner-ws', handle: 't2' },
    })

    const promise = router.handleCommand({
      command: 'snapshot',
      args: { workspace: 'caller-ws', tabId: 2 },
    })
    await expect(promise).rejects.toMatchObject({ code: 'TAB_BUSY' })
    const error = (await promise.catch((reason) => reason)) as {
      message: string
      suggestedAction: string
      details: Record<string, unknown>
    }

    // 归属校验不变：调用方没有拿到页面，也没有被静默改绑
    expect(snapshotCalls).toHaveLength(0)
    expect(error.details).toMatchObject({
      tabHandle: 't2',
      workspace: 'owner-ws',
      attachment: 'owned',
    })
    expect(error.message).toContain('t2')
    expect(error.message).toContain('owner-ws')

    // 同一工作流：给出可直接复制执行的完整命令
    expect(error.suggestedAction).toContain('autobrowser --workspace owner-ws --tab t2 <command>')
    // 不同工作流：从 tab list 选 attachable，或让持有方 detach，不得强制接管
    expect(error.suggestedAction).toContain('autobrowser tab list')
    expect(error.suggestedAction).toContain('attachable: true')
    expect(error.suggestedAction).toContain('autobrowser --workspace owner-ws tab detach t2')
    expect(error.suggestedAction).toContain('do not force takeover')
    // 单 Agent 可选的退路，但不改变默认归属语义
    expect(error.suggestedAction).toContain('autobrowser --no-workspace <command>')

    // 建议来自实际归属，而不是写死的样例
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'other-ws', handle: 't1' },
    })
    const second = router.handleCommand({
      command: 'snapshot',
      args: { workspace: 'caller-ws', tabId: 1 },
    })
    await expect(second).rejects.toMatchObject({
      code: 'TAB_BUSY',
      details: { tabHandle: 't1', workspace: 'other-ws' },
    })
    const secondError = (await second.catch((reason) => reason)) as { suggestedAction: string }
    expect(secondError.suggestedAction).toContain(
      'autobrowser --workspace other-ws --tab t1 <command>',
    )
  })

  test('readonly attachments allow snapshots but reject writes and eval', async () => {
    const { router, snapshotCalls, clickCalls, evalCalls } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1', readonly: true },
    })

    await router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-a' } })
    await expect(
      router.handleCommand({ command: 'click', args: { workspace: 'ai-a', selector: '#save' } }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })
    await expect(
      router.handleCommand({ command: 'eval', args: { workspace: 'ai-a', script: '1' } }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })
    expect(snapshotCalls).toHaveLength(1)
    expect(clickCalls).toHaveLength(0)
    expect(evalCalls).toHaveLength(0)
  })

  test('readonly attachments reject wait fn expressions including inside batch steps', async () => {
    const { router, waitTimeoutCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [{ id: 1, handle: 't1', title: 'A', url: 'https://a.example' }],
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1', readonly: true },
    })

    await expect(
      router.handleCommand({
        command: 'wait',
        args: { workspace: 'ai-a', type: 'fn', fn: 'location.reload()' },
      }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })
    await expect(
      router.handleCommand({
        command: 'wait',
        args: { workspace: 'ai-a', fn: 'document.body.remove()' },
      }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })

    await expect(
      router.handleCommand({
        command: 'batch',
        args: {
          workspace: 'ai-a',
          steps: [{ command: 'wait', args: { fn: 'fetch("/write", {method:"POST"})' } }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'BATCH_STEP_FAILED',
      details: {
        failedStep: { response: { ok: false, error: { code: 'WORKSPACE_READONLY' } } },
      },
    })

    // 纯时长等待不执行页面脚本，只读模式仍允许
    await router.handleCommand({
      command: 'wait',
      args: { workspace: 'ai-a', type: 'time', ms: 20 },
    })
    expect(waitTimeoutCalls).toEqual([20])
  })

  test('batch steps inherit the workspace and cannot bypass ownership with an explicit tab', async () => {
    const { router, snapshotCalls } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })

    const result = await router.handleCommand({
      command: 'batch',
      args: {
        workspace: 'ai-a',
        steps: [
          { command: 'snapshot', args: {} },
          { command: 'snapshot', args: {} },
        ],
      },
    })
    expect(result).toMatchObject({ summary: { succeeded: 2 } })
    expect(snapshotCalls.map((call) => call.tabId)).toEqual([1, 1])

    await expect(
      router.handleCommand({ command: 'snapshot', args: { workspace: 'ai-b', tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'TAB_BUSY' })
  })

  test('batch steps cannot override the outer workspace', async () => {
    const { router, snapshotCalls } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })

    const result = await router.handleCommand({
      command: 'batch',
      args: {
        workspace: 'ai-a',
        steps: [{ command: 'snapshot', args: { workspace: 'ai-b' } }],
      },
    })

    expect(result).toMatchObject({ summary: { succeeded: 1 } })
    expect(snapshotCalls).toHaveLength(1)
    expect(snapshotCalls[0]!.tabId).toBe(1)
  })

  test('tab list exposes ownership and attachability', async () => {
    const { router } = routerWithTabs()
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1', readonly: true },
    })

    const result = await router.handleCommand({ command: 'tab.list', args: {} })
    expect(result).toMatchObject({
      tabs: [
        { handle: 't1', workspace: 'ai-a', attachment: 'readonly', attachable: false },
        { handle: 't2', workspace: null, attachment: null, attachable: true },
      ],
    })
  })
})

describe('browser-internal pages cannot be attached', () => {
  const internalUrls = [
    'chrome://extensions',
    'edge://extensions',
    'devtools://devtools/bundled/inspector.html',
    'chrome-extension://abcdef/options.html',
    'edge-extension://abcdef/options.html',
    'chrome-untrusted://settings',
    'chrome-search://local-ntp',
    'view-source:https://example.com',
  ]

  test('tab list marks free browser-internal pages as not attachable', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [
        ...internalUrls.map((url, index) => summaryTab(index + 1, url)),
        summaryTab(internalUrls.length + 1, 'about:blank'),
        summaryTab(internalUrls.length + 2, 'https://example.com/app'),
      ],
    })

    const result = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<Record<string, unknown>>
    }

    expect(result.tabs).toMatchObject([
      ...internalUrls.map((url, index) => ({
        handle: `t${index + 1}`,
        url,
        workspace: null,
        attachment: null,
        attachable: false,
      })),
      {
        handle: `t${internalUrls.length + 1}`,
        url: 'about:blank',
        workspace: null,
        attachment: null,
        attachable: true,
      },
      {
        handle: `t${internalUrls.length + 2}`,
        url: 'https://example.com/app',
        workspace: null,
        attachment: null,
        attachable: true,
      },
    ])
  })

  test('explicit attach rejects every browser-internal page before binding it', async () => {
    for (const url of internalUrls) {
      const state = createExtensionState(1)
      const manager = createWorkspaceManager({
        state,
        getTargetTab: async () => stubTab(1, { url }),
        listTabs: async () => [],
      })

      const promise = manager.attach('ai-a', 1)
      await expect(promise).rejects.toMatchObject({
        code: 'BROWSER_CAPABILITY_UNSUPPORTED',
        details: { tabHandle: 't1', url, reason: 'undebuggable_url' },
        suggestedAction: expect.stringContaining('tab list'),
      })
      const error = (await promise.catch((reason) => reason)) as {
        message: string
        suggestedAction: string
      }
      expect(error.message).toContain(url)
      expect(error.suggestedAction).toContain('about:blank')
      expect(state.workspaces.attachments.size).toBe(0)
      expect(state.workspaces.workspaces.get('ai-a')?.targetTabId ?? null).toBeNull()
    }
  })

  test('tab attach reports the stable error instead of attached:true', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input), url: 'edge://extensions' }),
      listTabs: async () => [summaryTab(1, 'edge://extensions')],
    })

    await expect(
      router.handleCommand({ command: 'tab.attach', args: { workspace: 'ai-a', handle: 't1' } }),
    ).rejects.toMatchObject({
      code: 'BROWSER_CAPABILITY_UNSUPPORTED',
      details: { tabHandle: 't1', url: 'edge://extensions' },
    })

    const listed = await router.handleCommand({ command: 'tab.list', args: {} })
    expect(listed).toMatchObject({
      tabs: [{ handle: 't1', workspace: null, attachment: null, attachable: false }],
    })
  })

  test('rejects an internal pendingUrl before the navigation commits', async () => {
    const pendingTab = {
      ...summaryTab(1, 'https://example.com'),
      pendingUrl: 'edge://extensions',
    }
    const state = createExtensionState(1)
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async () => stub<TabWithId>(pendingTab),
      listTabs: async () => [pendingTab],
    })

    await expect(manager.decorateTabs([pendingTab])).resolves.toMatchObject([{ attachable: false }])
    await expect(manager.attach('ai-a', 1)).rejects.toMatchObject({
      code: 'BROWSER_CAPABILITY_UNSUPPORTED',
      details: { tabHandle: 't1', pendingUrl: 'edge://extensions' },
    })
    expect(state.workspaces.attachments.size).toBe(0)
  })

  test('about:blank remains attachable', async () => {
    const state = createExtensionState(1)
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async () => stubTab(1, { url: 'about:blank' }),
      listTabs: async () => [],
    })

    await expect(manager.attach('ai-a', 1)).resolves.toMatchObject({
      attached: true,
      tab: { url: 'about:blank', workspace: 'ai-a', attachment: 'owned' },
    })
  })
})

describe('workspace lease lifecycle', () => {
  test('lease renewal resolves without waiting for a blocked storage write', async () => {
    const storage = new Map<string, unknown>()
    let blocked = false
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let blockedWriteStarted!: () => void
    const blockedWriteEntered = new Promise<void>((resolve) => {
      blockedWriteStarted = resolve
    })
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
      storageGet: async () => ({}),
      storageSet: async (items: Record<string, unknown>) => {
        if (blocked) {
          blockedWriteStarted()
          await writeGate
        }
        for (const [key, value] of Object.entries(items)) storage.set(key, value)
      },
    })
    await manager.attach('ai-a', 1)

    // attach 之后让续租落盘卡住：resolveCommandTab 必须在写入完成前返回
    blocked = true
    const renewal = manager.resolveCommandTab('ai-a', 'snapshot', {})
    const outcome = await Promise.race([
      renewal.then(() => 'resolved'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 150)),
    ])
    expect(outcome).toBe('resolved')
    // 续租确实发起了后台写，只是不阻塞调用方
    await blockedWriteEntered
    await expect(renewal).resolves.toBe(1)

    blocked = false
    releaseWrite()
  })

  test('command lease timer renews attachment without rewriting workspace targetTabId', async () => {
    const state = createExtensionState(1)
    const targetCalls: TabInput[] = []
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async (input) => {
        targetCalls.push(input)
        return stubTab(tabIdFromInput(input))
      },
      listTabs: async () => [],
      storageGet: async () => ({}),
      storageSet: async () => {},
    })
    await manager.attach('ai-a', 1)
    await manager.attach('ai-a', 2)
    // attach(2) 把 workspace 目标切到 B；A 仍是同一 workspace 的 attachment
    expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(2)
    const beforeLease = state.workspaces.attachments.get(1)!.leaseExpiresAt
    const targetCallsBefore = targetCalls.length

    const stop = manager.startCommandLease('ai-a', 1, 20)
    await new Promise((resolve) => setTimeout(resolve, 70))
    stop()

    const attachment = state.workspaces.attachments.get(1)!
    expect(Date.parse(attachment.leaseExpiresAt)).toBeGreaterThan(Date.parse(beforeLease))
    // 核心回归：续租不能借 resolveCommandTab 把用户切到 B 的 workspace 目标改回旧 tab A
    expect(state.workspaces.workspaces.get('ai-a')?.targetTabId).toBe(2)
    expect(targetCalls.length).toBe(targetCallsBefore)

    const leaseAfterStop = attachment.leaseExpiresAt
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(state.workspaces.attachments.get(1)?.leaseExpiresAt).toBe(leaseAfterStop)
  })

  test('command lease timer stops renewing once the attachment is removed', async () => {
    const state = createExtensionState(1)
    const targetCalls: TabInput[] = []
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async (input) => {
        targetCalls.push(input)
        return stubTab(tabIdFromInput(input))
      },
      listTabs: async () => [],
      storageGet: async () => ({}),
      storageSet: async () => {},
    })
    await manager.attach('ai-a', 1)
    await manager.attach('ai-a', 2)
    const workspace = state.workspaces.workspaces.get('ai-a')!
    const targetCallsBefore = targetCalls.length

    const stop = manager.startCommandLease('ai-a', 1, 20)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const lastActiveBeforeDetach = workspace.lastActiveAt
    state.workspaces.attachments.delete(1)
    await new Promise((resolve) => setTimeout(resolve, 70))

    // attachment 已移除：timer 直接早退，不重新 attach、不改目标、不再 touch
    expect(workspace.lastActiveAt).toBe(lastActiveBeforeDetach)
    expect(workspace.targetTabId).toBe(2)
    expect(state.workspaces.attachments.has(1)).toBe(false)
    expect(targetCalls.length).toBe(targetCallsBefore)
    stop()
  })

  test('expiry releases ownership without closing or reloading the page', async () => {
    let timestamp = 1_000
    const state = createExtensionState(1)
    const targetCalls: TabInput[] = []
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async (input) => {
        targetCalls.push(input)
        return stubTab(tabIdFromInput(input))
      },
      now: () => timestamp,
      leaseMs: 100,
      listTabs: async () => [],
    })
    await manager.attach('ai-a', 1)

    timestamp += 101
    await expect(manager.resolveCommandTab('ai-a', 'snapshot', {})).rejects.toMatchObject({
      code: 'WORKSPACE_TARGET_REQUIRED',
    })
    const attached = await manager.attach('ai-b', 1)
    expect(attached).toMatchObject({ workspace: 'ai-b', attached: true })
    expect(targetCalls).toEqual([1, 1])
  })

  test('release detaches pages and forgets only the released workspace', async () => {
    const state = createExtensionState(1)
    const manager = createWorkspaceManager({
      state,
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
    })
    await manager.attach('ai-a', 1)
    await manager.attach('ai-b', 2)

    await expect(manager.release('ai-a')).resolves.toMatchObject({
      released: true,
      workspace: 'ai-a',
      detachedTabs: [1],
    })
    expect(state.workspaces.workspaces.has('ai-a')).toBe(false)
    expect(state.workspaces.attachments.has(1)).toBe(false)
    expect(state.workspaces.attachments.get(2)?.workspaceId).toBe('ai-b')
  })

  test('restores workspace targets and attachments from extension storage', async () => {
    const storage = new Map<string, unknown>()
    const dependencies = {
      storageGet: async (keys: string | string[] | null) => {
        const selected = Array.isArray(keys) ? keys : [keys]
        return Object.fromEntries(
          selected
            .filter((key): key is string => typeof key === 'string' && storage.has(key))
            .map((key) => [key, storage.get(key)]),
        )
      },
      storageSet: async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) storage.set(key, value)
      },
    }
    const getTargetTab = async (input: TabInput) => stubTab(tabIdFromInput(input))
    const first = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab,
      ...dependencies,
    })
    await first.attach('ai-a', 1, 'readonly')

    const restored = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab,
      ...dependencies,
    })
    await expect(restored.resolveCommandTab('ai-a', 'snapshot', {})).resolves.toBe(1)
    await expect(
      restored.resolveCommandTab('ai-a', 'click', { selector: '#save' }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_READONLY' })

    const afterBrowserRestart = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async () => {
        throw Object.assign(new Error('tab no longer exists'), { code: 'STALE_TAB_HANDLE' })
      },
      ...dependencies,
    })
    await expect(
      afterBrowserRestart.resolveCommandTab('ai-a', 'snapshot', {}),
    ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    await expect(afterBrowserRestart.current('ai-a')).resolves.toMatchObject({
      workspace: { targetTabId: null },
      tabs: [],
    })
  })
})

describe('attach tail tasks are bounded', () => {
  test('returns attached with a warning when persistence hangs after ownership is committed', async () => {
    let blocked = false
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
      storageGet: async () => ({}),
      storageSet: async () => {
        if (blocked) await writeGate
      },
      backgroundTaskTimeoutMs: 20,
    })

    // 先让 ensureWorkspace 的首次落盘完成，再卡住 attach 尾部的 touch
    await manager.attach('ai-a', 1)
    blocked = true
    const startedAt = Date.now()
    const result = await manager.attach('ai-a', 1)
    blocked = false
    releaseWrite()

    expect(result).toMatchObject({
      attached: true,
      warnings: expect.arrayContaining(['state persistence timed out; attachment kept in memory']),
    })
    expect(Date.now() - startedAt).toBeLessThan(1000)
  })

  test('returns attached with a warning when the group sync hangs', async () => {
    const groupApi = {
      tabGroupId: async () => -1,
      groupTabs: async () => await new Promise<number>(() => {}),
      ungroupTabs: async () => {},
      getGroup: async () => undefined,
      updateGroup: async () => {},
    }
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
      storageGet: async () => ({}),
      storageSet: async () => {},
      groupApi: stub<WorkspaceGroupApi>(groupApi),
      backgroundTaskTimeoutMs: 20,
    })
    await manager.groups(true)

    const result = await manager.attach('ai-a', 1)

    expect(result).toMatchObject({
      attached: true,
      warnings: expect.arrayContaining(['group sync timed out; attachment kept in memory']),
    })
  })
})

describe('workspace storage persistence resilience', () => {
  test('a failed storage read rejects commands, never overwrites disk and retries on the next call', async () => {
    const storage = new Map<string, unknown>()
    const baseDeps = {
      getTargetTab: async (input: TabInput) => stubTab(tabIdFromInput(input)),
      storageSet: async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) storage.set(key, value)
      },
    }
    const seed = createWorkspaceManager({
      state: createExtensionState(1),
      ...baseDeps,
      storageGet: async () => ({}),
    })
    await seed.attach('saved-ws', 5)
    const before = storage.get('autobrowser.workspaces.v1')

    let failReads = true
    let writes = 0
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      ...baseDeps,
      storageGet: async () => {
        if (failReads) throw new Error('storage.local transient read failure')
        return { 'autobrowser.workspaces.v1': before }
      },
      storageSet: async (items: Record<string, unknown>) => {
        writes += 1
        await baseDeps.storageSet(items)
      },
    })

    await expect(manager.list()).rejects.toMatchObject({
      code: 'WORKSPACE_STORAGE_UNAVAILABLE',
      retryable: true,
    })
    await expect(manager.attach('other-ws', 6)).rejects.toMatchObject({
      code: 'WORKSPACE_STORAGE_UNAVAILABLE',
    })
    expect(writes).toBe(0)
    expect(storage.get('autobrowser.workspaces.v1')).toBe(before)

    failReads = false
    const recovered = (await manager.list()) as {
      workspaces: Array<{ id: string }>
      persistence: { lastRestoreError: string | null; lastPersistError: string | null }
    }
    expect(recovered.workspaces.map((workspace) => workspace.id)).toContain('saved-ws')
    expect(recovered.persistence.lastRestoreError).toBeNull()
  })

  test('records post-load write failures in persistence diagnostics and clears them after recovery', async () => {
    let failWrites = false
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
      storageGet: async () => ({}),
      storageSet: async () => {
        if (failWrites) throw new Error('storage quota exceeded')
      },
    })
    await manager.attach('ai-a', 1)

    failWrites = true
    const stillAttached = await manager.attach('ai-a', 1)
    expect(stillAttached).toMatchObject({ attached: true })
    const duringFailure = (await manager.current('ai-a')) as {
      persistence: { lastPersistError: string | null }
    }
    expect(duringFailure.persistence.lastPersistError).toContain('storage quota exceeded')

    failWrites = false
    const afterRecovery = (await manager.current('ai-a')) as {
      persistence: { lastPersistError: string | null }
    }
    expect(afterRecovery.persistence.lastPersistError).toBeNull()
  })

  test('a storage write that never settles times out so later persists still run', async () => {
    const storage = new Map<string, unknown>()
    const storageKey = 'autobrowser.workspaces.v1'
    let hangNextWrite = false
    let hungWriteStarted = false
    let secondWriteStarted = false
    let rejectHungWrite: (error: Error) => void = () => {}
    let releaseSecondWrite: () => void = () => {}
    const secondWriteGate = new Promise<void>((resolve) => {
      releaseSecondWrite = resolve
    })
    const manager = createWorkspaceManager({
      state: createExtensionState(1),
      getTargetTab: async (input) => stubTab(tabIdFromInput(input)),
      storageGet: async () => ({}),
      storageSet: async (items) => {
        if (hangNextWrite) {
          hangNextWrite = false
          hungWriteStarted = true
          await new Promise<void>((_resolve, reject) => {
            rejectHungWrite = reject
          })
          return
        }
        if (hungWriteStarted && !secondWriteStarted) {
          secondWriteStarted = true
          await secondWriteGate
        }
        for (const [key, value] of Object.entries(items)) storage.set(key, value)
      },
      backgroundTaskTimeoutMs: 10,
      persistWriteTimeoutMs: 25,
    })
    await manager.attach('ai-a', 1)
    const savedBefore = storage.get(storageKey)

    hangNextWrite = true
    const hungAttach = await manager.attach('ai-a', 1)
    expect(hungAttach).toMatchObject({
      attached: true,
      warnings: expect.arrayContaining(['state persistence timed out; attachment kept in memory']),
    })
    // 第 1 次写仍在挂起时再触发 persist：它排在挂死写之后，超时解锁链后必须能真正落盘。
    const queuedAttach = manager.attach('ai-a', 1)
    await waitUntil(() => secondWriteStarted, 'second storage write to start')

    // 第 2 次写被 gate 卡在途时读取诊断：第 1 次超时已记录且尚未被后续成功写清除。
    const duringFailure = (await manager.list()) as {
      persistence: { lastPersistError: string | null }
    }
    expect(duringFailure.persistence.lastPersistError).toBe(
      'workspace state persistence timed out after 25ms',
    )

    releaseSecondWrite()
    await queuedAttach
    await waitUntil(() => storage.get(storageKey) !== savedBefore, 'queued persist to write')
    const afterRecovery = (await manager.list()) as {
      persistence: { lastPersistError: string | null }
    }
    expect(afterRecovery.persistence.lastPersistError).toBeNull()

    // 超时后迟到的失败由 Promise.race 挂上的 reject handler 吸收，不能成为未处理拒绝。
    rejectHungWrite(new Error('late storage failure'))
    await Bun.sleep(0)
  })
})

describe('workspace implicit targets and Playwright exclusive guard', () => {
  test('guard checks the workspace pinned tab rather than the global targetTabId', async () => {
    const activeTabs = new Set<number>()
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [
        { id: 1, handle: 't1', title: 'A', url: 'https://a.example', active: false },
        { id: 2, handle: 't2', title: 'B', url: 'https://b.example', active: true },
      ],
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })
    // 全局 targetTabId 是 2，工作区 pin 的 tab 是 1
    state.targeting.targetTabId = 2

    activeTabs.add(2)
    await router.handleCommand({
      command: 'click',
      args: { workspace: 'ai-a', selector: '#on-workspace-tab' },
    })
    expect(clickCalls).toHaveLength(1)
    expect(clickCalls[0]).toMatchObject({ tabId: 1 })

    activeTabs.add(1)
    await expect(
      router.handleCommand({
        command: 'click',
        args: { workspace: 'ai-a', selector: '#blocked' },
      }),
    ).rejects.toMatchObject({
      code: 'PAGE_SCRIPT_ACTIVE',
      retryable: true,
      details: { tabId: 1 },
    })
    expect(clickCalls).toHaveLength(1)
  })
})
