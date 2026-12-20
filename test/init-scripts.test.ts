import { describe, expect, spyOn, test } from 'bun:test'
import {
  createInitScriptDomain,
  INIT_SCRIPTS_STORAGE_KEY,
  type InitScriptStorage,
} from '../extension/background/init-scripts.js'
import { createExtensionState } from '../extension/background/state.js'

interface DebuggerCall {
  tabId: number
  method: string
  params: Record<string, unknown>
}

/**
 * 内存版 InitScriptStorage：生产是 chrome.storage.local（SW 回收、扩展重载后仍在），
 * 这里用同一个对象跨 createDomain 模拟"换了 SW 但存储还在"。
 */
function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const items: Record<string, unknown> = { ...initial }
  const storage: InitScriptStorage = {
    get: async <T extends Record<string, unknown> = Record<string, unknown>>(
      keys: string | string[] | null,
    ) => {
      const wanted = keys === null ? Object.keys(items) : Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(
        wanted.filter((key) => key in items).map((key) => [key, items[key]]),
      ) as T
    },
    set: async (next: Record<string, unknown>) => {
      Object.assign(items, next)
    },
  }
  return { items, storage }
}

function createDomain(
  attachedTabs: number[] = [],
  failingTabs: number[] = [],
  storage?: InitScriptStorage,
) {
  const state = createExtensionState(57978)
  for (const tabId of attachedTabs) {
    state.targeting.attachedTabs.add(tabId)
  }

  const calls: DebuggerCall[] = []
  let nextIdentifier = 1
  const domain = createInitScriptDomain({
    state,
    ...(storage ? { storage } : {}),
    sendRawDebuggerCommand: async <TResult = unknown>(
      tabId: number,
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<TResult> => {
      calls.push({ tabId, method, params })
      if (failingTabs.includes(tabId) && method === 'Page.addScriptToEvaluateOnNewDocument') {
        throw new Error(`debugger is not attached to tab ${tabId}`)
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: `cdp-${nextIdentifier++}` } as TResult
      }
      return {} as TResult
    },
  })

  return { state, domain, calls }
}

describe('init script domain', () => {
  test('global add registers the script on every attached tab and returns a preview', async () => {
    const { state, domain, calls } = createDomain([1, 2])

    const result = (await domain.addScript('window.__flag = true', { global: true })) as {
      script: {
        id: string
        preview: string
        sourceLength: number
        scope: string
        targetTabId: number | null
        registeredTabs: number[]
      }
      scripts: unknown[]
      registration: { scope: string; targetTabId: number | null }
    }

    expect(result.script.id).toMatch(/^script_/)
    expect(result.script.preview).toBe('window.__flag = true')
    expect(result.script.sourceLength).toBe('window.__flag = true'.length)
    expect(result.script.scope).toBe('global')
    expect(result.script.targetTabId).toBeNull()
    expect(result.script.registeredTabs).toEqual([1, 2])
    expect(result.registration).toMatchObject({ scope: 'global', targetTabId: null })
    expect(result.scripts).toHaveLength(1)
    expect(state.initScripts).toHaveLength(1)
    expect(calls.filter((call) => call.method === 'Page.addScriptToEvaluateOnNewDocument')).toEqual(
      [
        {
          tabId: 1,
          method: 'Page.addScriptToEvaluateOnNewDocument',
          params: { source: 'window.__flag = true' },
        },
        {
          tabId: 2,
          method: 'Page.addScriptToEvaluateOnNewDocument',
          params: { source: 'window.__flag = true' },
        },
      ],
    )
  })

  test('tab scoped add registers only on the target tab when several tabs are attached', async () => {
    // 现象：默认作用域曾经是"全部已附加 tab"，同 state 下多个 workspace 会被一起注入。
    const { state, domain, calls } = createDomain([1, 2, 3])

    const result = (await domain.addScript('window.__scoped = true', { targetTabId: 2 })) as {
      script: { scope: string; targetTabId: number | null; registeredTabs: number[] }
      registration: { scope: string; targetTabId: number | null; attachedTabs: number[] }
    }

    expect(result.script.scope).toBe('tab')
    expect(result.script.targetTabId).toBe(2)
    expect(result.script.registeredTabs).toEqual([2])
    expect(result.registration).toMatchObject({
      scope: 'tab',
      targetTabId: 2,
      attachedTabs: [2],
    })
    expect([...state.targeting.attachedTabs]).toEqual([1, 2, 3])
    expect(calls).toEqual([
      {
        tabId: 2,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'window.__scoped = true' },
      },
    ])
  })

  test('tab scoped add warns instead of falling back to every attached tab', async () => {
    const { domain, calls } = createDomain([1, 2])

    const result = (await domain.addScript('window.__scoped = true', { targetTabId: 7 })) as {
      script: { registeredTabs: number[] }
      registration: { attachedTabs: number[]; warnings: string[] }
    }

    expect(result.script.registeredTabs).toEqual([])
    expect(result.registration.attachedTabs).toEqual([])
    expect(result.registration.warnings[0]).toContain('target tab 7 is not attached')
    expect(calls).toEqual([])
  })

  test('add without a scope is rejected instead of silently going global', async () => {
    const { state, domain } = createDomain([1])

    await expect(domain.addScript('a = 1', {})).rejects.toThrow(
      'init script add requires a target tab',
    )
    expect(state.initScripts).toEqual([])
  })

  test('replayForTab only replays global scripts and scripts bound to that tab', async () => {
    const { domain, calls } = createDomain([1])

    await domain.addScript('global = 1', { global: true })
    await domain.addScript('tab1 = 2', { targetTabId: 1 })
    await domain.addScript('tab2 = 3', { targetTabId: 2 })
    calls.length = 0

    // 模拟新 tab attach（或 debugger 重连）后的 replay
    await domain.replayForTab(9)

    expect(calls).toEqual([
      {
        tabId: 9,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'global = 1' },
      },
    ])

    calls.length = 0
    await domain.replayForTab(2)
    expect(calls).toEqual([
      {
        tabId: 2,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'global = 1' },
      },
      {
        tabId: 2,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'tab2 = 3' },
      },
    ])
  })

  test('replayForTab rejects with INIT_SCRIPT_REPLAY_FAILED and lists failed scripts', async () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    const calls: DebuggerCall[] = []
    let nextIdentifier = 1
    const domain = createInitScriptDomain({
      state,
      sendRawDebuggerCommand: async <TResult = unknown>(
        tabId: number,
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<TResult> => {
        calls.push({ tabId, method, params })
        if (method !== 'Page.addScriptToEvaluateOnNewDocument') return {} as TResult
        if (params.source === 'broken = 1') throw new Error('source rejected')
        return { identifier: `cdp-${nextIdentifier++}` } as TResult
      },
    })
    await domain.addScript('good = 1', { global: true })
    const bad = (await domain.addScript('broken = 1', { global: true })) as {
      script: { id: string }
    }
    calls.length = 0

    let failure: unknown
    try {
      await domain.replayForTab(9)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'INIT_SCRIPT_REPLAY_FAILED',
      retryable: true,
      details: {
        tabId: 9,
        failedScriptIds: [bad.script.id],
        failureCount: 1,
      },
    })
    expect((failure as Error).message).toContain('source rejected')
    // 失败脚本之外的其他脚本仍被重放（全部 settle 后才汇总报错）
    expect(calls.map((call) => call.params.source).sort()).toEqual(['broken = 1', 'good = 1'])
  })

  test('replayForTab resolves when every matching script registers cleanly', async () => {
    const { domain } = createDomain([1])
    await domain.addScript('ok = 1', { global: true })
    await expect(domain.replayForTab(9)).resolves.toBeUndefined()
  })

  test('list returns machine-readable summaries without full sources', async () => {
    const { domain } = createDomain()

    await domain.addScript(`// ${'x'.repeat(500)}`, { global: true })

    const result = (await domain.listScripts()) as {
      scripts: Array<{ id: string; preview: string; sourceLength: number; createdAt: string }>
    }

    expect(result.scripts).toHaveLength(1)
    expect(result.scripts[0]!.sourceLength).toBe(503)
    expect(result.scripts[0]!.preview.length).toBeLessThanOrEqual(121)
    expect(result.scripts[0]!.preview.endsWith('…')).toBe(true)
    expect(result.scripts[0]!.createdAt.length).toBeGreaterThan(0)
  })

  test('remove unregisters on attached tabs only and drops the record', async () => {
    const { state, domain, calls } = createDomain([1, 2])

    const added = (await domain.addScript('window.x = 1', { global: true })) as {
      script: { id: string }
    }
    // tab 2 之后 detach，remove 时不应再向它发 CDP 命令
    state.targeting.attachedTabs.delete(2)
    calls.length = 0

    const result = (await domain.removeScript(added.script.id)) as {
      removed: string
      scripts: unknown[]
    }

    expect(result.removed).toBe(added.script.id)
    expect(result.scripts).toEqual([])
    expect(state.initScripts).toEqual([])
    expect(calls).toEqual([
      {
        tabId: 1,
        method: 'Page.removeScriptToEvaluateOnNewDocument',
        params: { identifier: 'cdp-1' },
      },
    ])

    await expect(domain.removeScript(added.script.id)).rejects.toThrow('init script not found')
  })

  test('removeAllScripts unregisters everything and clears state', async () => {
    const { state, domain } = createDomain([1])

    await domain.addScript('a = 1', { global: true })
    await domain.addScript('b = 2', { targetTabId: 1 })

    const result = (await domain.removeAllScripts()) as { removed: string[]; scripts: unknown[] }

    expect(result.removed).toHaveLength(2)
    expect(result.scripts).toEqual([])
    expect(state.initScripts).toEqual([])
  })

  test('addScript says it only stored configuration when no tab is attached', async () => {
    // 现象：ok: true + registeredTabs: [] 看不出脚本到底有没有生效。
    const { domain } = createDomain()

    const result = (await domain.addScript('window.__flag = true', { global: true })) as {
      script: { registeredTabs: number[] }
      registration: {
        appliesTo: string
        attachedTabs: number[]
        failures: unknown[]
        warnings: string[]
      }
    }

    expect(result.script.registeredTabs).toEqual([])
    expect(result.registration).toMatchObject({
      appliesTo: 'next-document-load',
      attachedTabs: [],
      failures: [],
    })
    expect(result.registration.warnings[0]).toContain('no tab is attached')
  })

  test('addScript reports per-tab registration failures instead of swallowing them', async () => {
    const { domain } = createDomain([1, 2], [2])

    const result = (await domain.addScript('window.__flag = true', { global: true })) as {
      script: { registeredTabs: number[] }
      registration: { failures: Array<{ tabId: number; message: string }>; warnings: string[] }
    }

    expect(result.script.registeredTabs).toEqual([1])
    expect(result.registration.failures).toEqual([
      { tabId: 2, message: 'debugger is not attached to tab 2' },
    ])
    expect(result.registration.warnings[0]).toContain('failed to register')
  })

  test('restores scripts from storage.local after the service worker restarts', async () => {
    // 现象：SW 被回收后内存态清空，重连后 script list 为空、导航也不再注入。
    const { items, storage } = createMemoryStorage()
    const first = createDomain([1], [], storage)
    const added = (await first.domain.addScript('window.__flag = true', { global: true })) as {
      script: { id: string; createdAt: string }
    }
    expect(items[INIT_SCRIPTS_STORAGE_KEY]).toBeDefined()

    // 新 state 模拟 SW 重启：内存全空，只剩 storage.local
    const restarted = createDomain([], [], storage)
    const listed = (await restarted.domain.listScripts()) as {
      scripts: Array<{
        id: string
        sourceLength: number
        createdAt: string
        scope: string
        registeredTabs: number[]
      }>
    }

    expect(listed.scripts).toHaveLength(1)
    expect(listed.scripts[0]!.id).toBe(added.script.id)
    expect(listed.scripts[0]!.createdAt).toBe(added.script.createdAt)
    expect(listed.scripts[0]!.sourceLength).toBe('window.__flag = true'.length)
    expect(listed.scripts[0]!.scope).toBe('global')
    // identifier 属于旧 CDP 会话，恢复后必须为空，等重新 attach 时 replay 重建
    expect(listed.scripts[0]!.registeredTabs).toEqual([])

    // 重新 attach 后的 replay 能把恢复出来的脚本注册到新会话
    await restarted.domain.replayForTab(9)
    expect(restarted.calls).toEqual([
      {
        tabId: 9,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'window.__flag = true' },
      },
    ])
  })

  test('keeps tab scope across a service worker restart and replays only on that tab', async () => {
    const { storage } = createMemoryStorage()
    const first = createDomain([2], [], storage)
    await first.domain.addScript('window.__scoped = true', { targetTabId: 2 })

    const restarted = createDomain([], [], storage)
    const listed = (await restarted.domain.listScripts()) as {
      scripts: Array<{ scope: string; targetTabId: number | null; registeredTabs: number[] }>
    }
    expect(listed.scripts).toHaveLength(1)
    expect(listed.scripts[0]).toMatchObject({ scope: 'tab', targetTabId: 2, registeredTabs: [] })

    await restarted.domain.replayForTab(9)
    expect(restarted.calls).toEqual([])

    await restarted.domain.replayForTab(2)
    expect(restarted.calls).toEqual([
      {
        tabId: 2,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'window.__scoped = true' },
      },
    ])
  })

  test('browser startup clears tab scoped records and keeps global ones', async () => {
    // 现象：tabId 可能跨浏览器重启复用，旧记录会把脚本注入到无关页面。
    const { storage } = createMemoryStorage()
    const first = createDomain([1, 2], [], storage)
    await first.domain.addScript('global = 1', { global: true })
    const scoped = (await first.domain.addScript('tab = 2', { targetTabId: 2 })) as {
      script: { id: string }
    }
    first.calls.length = 0

    // onStartup 时 CDP 会话全都没了，清理只应删记录，不再向旧 tab 发命令
    const restarted = createDomain([], [], storage)
    const cleared = (await restarted.domain.clearTabScopedScripts()) as { removed: string[] }

    expect(cleared.removed).toEqual([scoped.script.id])
    const listed = (await restarted.domain.listScripts()) as {
      scripts: Array<{ scope: string; preview: string }>
    }
    expect(listed.scripts).toHaveLength(1)
    expect(listed.scripts[0]).toMatchObject({ scope: 'global', preview: 'global = 1' })
    expect(restarted.calls).toEqual([])
  })

  test('treats persisted records without a scope field as global', async () => {
    // 旧版本落盘的数据没有 scope，当时的语义就是"对所有 tab 生效"
    const legacy = {
      id: 'script_legacy',
      source: 'window.__legacy = true',
      createdAt: '2026-01-01',
    }
    const { storage } = createMemoryStorage({
      [INIT_SCRIPTS_STORAGE_KEY]: { version: 1, scripts: [legacy] },
    })
    const { domain, calls } = createDomain([], [], storage)

    const listed = (await domain.listScripts()) as {
      scripts: Array<{ id: string; scope: string; targetTabId: number | null }>
    }
    expect(listed.scripts[0]).toMatchObject({ id: 'script_legacy', scope: 'global' })

    await domain.replayForTab(5)
    expect(calls).toEqual([
      {
        tabId: 5,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'window.__legacy = true' },
      },
    ])

    // global 项在浏览器启动清理时必须保留
    expect(await domain.clearTabScopedScripts()).toEqual({ removed: [] })
  })

  test('drops corrupted tab scoped records instead of falling back to global', async () => {
    // fail closed：scope=tab 但 tabId 缺失/非法时必须整条丢弃。
    // 回退成 global 会让损坏记录变成对所有 tab（含其他 workspace）的注入。
    const { storage } = createMemoryStorage({
      [INIT_SCRIPTS_STORAGE_KEY]: {
        version: 1,
        scripts: [
          { id: 'script_no_tab', scope: 'tab', source: 'a = 1', createdAt: '' },
          { id: 'script_zero', scope: 'tab', targetTabId: 0, source: 'b = 2', createdAt: '' },
          { id: 'script_negative', scope: 'tab', targetTabId: -3, source: 'c = 3', createdAt: '' },
          { id: 'script_float', scope: 'tab', targetTabId: 2.5, source: 'd = 4', createdAt: '' },
          { id: 'script_string', scope: 'tab', targetTabId: '2', source: 'e = 5', createdAt: '' },
          { id: 'script_null', scope: 'tab', targetTabId: null, source: 'f = 6', createdAt: '' },
          {
            id: 'script_unknown_scope',
            scope: 'workspace',
            targetTabId: 2,
            source: 'g = 7',
            createdAt: '',
          },
        ],
      },
    })

    const { state, domain, calls } = createDomain([2, 7], [], storage)

    expect(await domain.listScripts()).toEqual({ scripts: [] })
    expect(state.initScripts).toEqual([])

    await domain.replayForTab(2)
    await domain.replayForTab(7)
    expect(calls).toEqual([])
  })

  test('restores explicit global records and valid tab records side by side', async () => {
    const { storage } = createMemoryStorage({
      [INIT_SCRIPTS_STORAGE_KEY]: {
        version: 1,
        scripts: [
          { id: 'script_global', scope: 'global', source: 'global = 1', createdAt: '' },
          { id: 'script_tab', scope: 'tab', targetTabId: 4, source: 'tab = 2', createdAt: '' },
        ],
      },
    })

    const { domain, calls } = createDomain([], [], storage)
    const listed = (await domain.listScripts()) as {
      scripts: Array<{
        id: string
        preview: string
        sourceLength: number
        createdAt: string
        scope: string
        targetTabId: number | null
        registeredTabs: number[]
      }>
    }
    expect(listed.scripts).toEqual([
      {
        id: 'script_global',
        preview: 'global = 1',
        sourceLength: 10,
        createdAt: '',
        scope: 'global',
        targetTabId: null,
        registeredTabs: [],
      },
      {
        id: 'script_tab',
        preview: 'tab = 2',
        sourceLength: 7,
        createdAt: '',
        scope: 'tab',
        targetTabId: 4,
        registeredTabs: [],
      },
    ])

    await domain.replayForTab(9)
    expect(calls).toEqual([
      {
        tabId: 9,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'global = 1' },
      },
    ])

    calls.length = 0
    await domain.replayForTab(4)
    expect(calls).toEqual([
      {
        tabId: 4,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'global = 1' },
      },
      {
        tabId: 4,
        method: 'Page.addScriptToEvaluateOnNewDocument',
        params: { source: 'tab = 2' },
      },
    ])
  })

  test('removeScript drops the persisted entry too', async () => {
    const { storage } = createMemoryStorage()
    const first = createDomain([], [], storage)
    const added = (await first.domain.addScript('a = 1', { global: true })) as {
      script: { id: string }
    }

    await first.domain.removeScript(added.script.id)

    const restarted = createDomain([], [], storage)
    const listed = (await restarted.domain.listScripts()) as { scripts: unknown[] }
    expect(listed.scripts).toEqual([])
  })

  test('ignores persisted payloads with the wrong shape or version', async () => {
    const { storage } = createMemoryStorage({
      [INIT_SCRIPTS_STORAGE_KEY]: { version: 99, scripts: [{ id: 'x', source: 'y' }] },
    })

    const { domain } = createDomain([], [], storage)

    expect(await domain.listScripts()).toEqual({ scripts: [] })
  })

  test('keeps working when storage is unavailable or failing', async () => {
    const failing: InitScriptStorage = {
      get: async () => {
        throw new Error('storage is not available')
      },
      set: async () => {
        throw new Error('storage is not available')
      },
    }
    const { domain } = createDomain([1], [], failing)
    // 存储故障只应降级为"不跨重启"，命令本身必须成功；这条路径会打 warn，测试里静音
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = (await domain.addScript('a = 1', { targetTabId: 1 })) as {
        script: { registeredTabs: number[] }
      }

      expect(result.script.registeredTabs).toEqual([1])
      const listed = (await domain.listScripts()) as { scripts: unknown[] }
      expect(listed.scripts).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })
})
