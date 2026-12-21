import { lazyValue } from '../extension/background/lazy.js'
import { describe, expect, spyOn, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../src/core/har.js'
import { createCommandQueue } from '../extension/background/command-queue.js'
import { createConnectionRuntime } from '../extension/background/connection.js'
import { createInitScriptDomain } from '../extension/background/init-scripts.js'
import { createNetworkDomain } from '../extension/background/network.js'
import { createExtensionState, resetDiscardedRuntimeState } from '../extension/background/state.js'
import {
  PERSISTENCE_KEYS,
  RESTORE_ORDER,
  RESTORE_PHASES,
  RUNTIME_STATE_SPECS,
  discardedRuntimeStateIds,
  getPersistenceTracker,
  orderedPersistenceKeys,
} from '../extension/background/state-persistence.js'
import { invalidatePageRefs } from '../extension/background/targeting.js'
import { createWorkspaceManager } from '../extension/background/workspaces.js'
import type { GetTargetTab, TabInput } from '../extension/background/types.js'
import {
  CONNECTION_DIAGNOSTICS_STORAGE_KEY,
  RELAY_PORT_STORAGE_KEY,
  STORAGE_KEY,
} from '../extension/shared.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stubDebuggerCommand, stubStorageLocalGet, stubTab } from './test-doubles.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function flushMicrotasks(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defineGlobalValue(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

function tabIdFromInput(input: TabInput): number {
  if (typeof input === 'number') return input
  const match = /^t(\d+)$/.exec(String(input || ''))
  return match ? Number(match[1]) : 1
}

const getTargetTab: GetTargetTab = async (input) => stubTab(tabIdFromInput(input))

describe('state persistence manifest', () => {
  test('registers every persistence key with version, timing, limits and restart disposition', () => {
    const specs = orderedPersistenceKeys()
    expect(specs.map((spec) => spec.key)).toEqual([
      'autobrowser.command-history.v1',
      'autobrowser.workspaces.v1',
      'autobrowserToken',
      'autobrowserRelayPort',
      'autobrowserConnectionDiagnostics',
      'autobrowser.initScripts',
      'autobrowserSavedStates',
      'autobrowser.harCheckpoint',
    ])
    expect(specs.every((spec) => spec.version === 1)).toBe(true)
    for (const spec of specs) {
      expect(spec.writeTiming.length).toBeGreaterThan(0)
      expect(spec.restoreTiming.length).toBeGreaterThan(0)
      expect(spec.restoreFailure.length).toBeGreaterThan(0)
      expect(spec.maxSize.length).toBeGreaterThan(0)
      expect(spec.truncation.length).toBeGreaterThan(0)
      expect(spec.conflictPolicy.length).toBeGreaterThan(0)
      expect(spec.rationale.length).toBeGreaterThan(0)
      expect(['rebuild', 'discard', 'keep']).toContain(spec.restartDisposition)
    }
    // 恢复顺序：命令历史与工作区归属（正确性）必须先于采集缓冲 harCheckpoint
    const order = [...RESTORE_ORDER]
    expect(order.indexOf('commandHistory')).toBeLessThan(order.indexOf('harCheckpoint'))
    expect(order.indexOf('workspaces')).toBeLessThan(order.indexOf('harCheckpoint'))
    expect(RESTORE_PHASES[0]?.keys).toEqual(['commandHistory', 'workspaces'])
    expect(RESTORE_PHASES[2]?.keys).toEqual(['harCheckpoint'])
    const orderedPhases = specs.map((spec) => spec.restorePhase)
    expect(orderedPhases).toEqual([...orderedPhases].sort((a, b) => a - b))
  })

  test('classifies all runtime states and marks discardable buffers for restart cleanup', () => {
    expect(RUNTIME_STATE_SPECS).toHaveLength(10)
    const dispositions = Object.fromEntries(
      RUNTIME_STATE_SPECS.map((spec) => [spec.id, spec.disposition]),
    )
    expect(dispositions).toEqual({
      dialogs: 'rebuild',
      consolePageErrors: 'discard',
      emulation: 'discard',
      networkRoutes: 'discard',
      networkRequests: 'discard',
      harRecordingFlags: 'discard',
      initScripts: 'rebuild',
      workspaces: 'rebuild',
      targetingFrames: 'keep',
      activeVideo: 'keep',
    })
    for (const spec of RUNTIME_STATE_SPECS) {
      expect(spec.reason.length).toBeGreaterThan(0)
      expect(spec.afterRestart.length).toBeGreaterThan(0)
    }
    expect(discardedRuntimeStateIds()).toEqual([
      'consolePageErrors',
      'emulation',
      'networkRoutes',
      'networkRequests',
      'harRecordingFlags',
    ])
  })

  test('modules read key names from the manifest instead of hardcoding literals', async () => {
    const files: string[] = []
    async function collect(dirRel: string): Promise<void> {
      const entries = await readdir(path.join(ROOT_DIR, dirRel), { withFileTypes: true })
      for (const entry of entries) {
        const rel = path.posix.join(dirRel, entry.name)
        if (entry.isDirectory()) await collect(rel)
        else if (entry.name.endsWith('.ts')) files.push(rel)
      }
    }
    await collect('extension')
    const manifestFile = 'extension/background/state-persistence.ts'
    const keys = Object.values(PERSISTENCE_KEYS).map((spec) => spec.key)
    const violations: string[] = []
    for (const file of files) {
      if (file === manifestFile) continue
      const source = await readFile(path.join(ROOT_DIR, file), 'utf8')
      for (const key of keys) {
        if (source.includes(`'${key}'`) || source.includes(`"${key}"`)) {
          violations.push(`${file} hardcodes ${key}`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})

describe('service worker restart recovery', () => {
  test('restores command history and workspace ownership first and clears discardable buffers', async () => {
    const storageMap = new Map<string, unknown>()
    const storageGet = async (keys: string | string[] | null) => {
      const wanted = keys === null ? [...storageMap.keys()] : Array.isArray(keys) ? keys : [keys]
      return Object.fromEntries(
        wanted.filter((key) => storageMap.has(key)).map((key) => [key, storageMap.get(key)]),
      )
    }
    const storageSet = async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) storageMap.set(key, value)
    }
    const storage = {
      get: async (keys: string[]) => await storageGet(keys),
      set: storageSet,
    }

    // 第一个后台上下文：写入命令历史、工作区归属与一批仅内存的采集缓冲
    const state1 = createExtensionState(57978)
    const queue1 = createCommandQueue({ storage, persistence: getPersistenceTracker(state1) })
    await queue1.ready()
    await queue1.enqueue('tab:1', async () => 'done', {
      id: 'cmd-before-restart',
      command: 'snapshot',
      workspace: 'ai-a',
      connectionId: 'conn_old',
    })
    const workspaces1 = createWorkspaceManager({
      state: state1,
      getTargetTab,
      storageGet,
      storageSet,
    })
    await workspaces1.attach('ai-a', 1)
    await flushMicrotasks()

    const now = Date.now()
    state1.session.dialogs.set(1, {
      open: true,
      type: 'confirm',
      message: 'Continue?',
      defaultPrompt: '',
      url: null,
      openedAt: new Date(now).toISOString(),
    })
    state1.session.consoleMessages.push({ type: 'error', text: 'boom', timestamp: now, tabId: 1 })
    state1.session.pageErrors.push({ error: 'boom', url: null, timestamp: now, tabId: 1 })
    state1.session.emulation.set(1, { ua: true })
    state1.network.routes.push({ id: 'route_1', tabId: 1, pattern: '**/api/*', abort: true })
    state1.network.requests.push({
      id: '1:r1',
      tabId: 1,
      url: 'https://example.com/api',
      method: 'GET',
      status: 200,
    })
    state1.network.harRecording = true
    state1.network.harStartedAt = new Date(now).toISOString()
    state1.network.harMaxRequests = 5
    state1.network.harMaxBodyBytes = 1024

    // 模拟 SW 重启：重新构造后台上下文（新 state、新队列、新 workspace manager），只共享 storage.local
    const state2 = createExtensionState(57978)
    resetDiscardedRuntimeState(state2)
    const queue2 = createCommandQueue({ storage, persistence: getPersistenceTracker(state2) })
    await queue2.ready()
    const workspaces2 = createWorkspaceManager({
      state: state2,
      getTargetTab,
      storageGet,
      storageSet,
    })

    // 阶段 1：命令历史与工作区归属先恢复
    expect(queue2.list().find((entry) => entry.id === 'cmd-before-restart')).toMatchObject({
      id: 'cmd-before-restart',
      state: 'completed',
      workspace: 'ai-a',
      connectionId: 'conn_old',
    })
    await expect(workspaces2.resolveCommandTab('ai-a', 'snapshot', {})).resolves.toBe(1)

    // 可丢弃的运行期状态：重启后为空，不存在半恢复
    expect(state2.session.dialogs.size).toBe(0)
    expect(state2.session.consoleMessages).toEqual([])
    expect(state2.session.pageErrors).toEqual([])
    expect(state2.session.emulation.size).toBe(0)
    expect(state2.network.routes).toEqual([])
    expect(state2.network.requests).toEqual([])
    expect(state2.network.harRecording).toBe(false)
    expect(state2.network.harStartedAt).toBeNull()
    expect(state2.network.harMaxRequests).toBe(DEFAULT_HAR_MAX_REQUESTS)
    expect(state2.network.harMaxBodyBytes).toBe(DEFAULT_HAR_MAX_BODY_BYTES)

    // 诊断里明确标注这些状态因 SW 重启丢失，且 bootId 能区分两个后台上下文
    const snapshot = getPersistenceTracker(state2).snapshot()
    expect(snapshot.discardedOnRestart).toEqual(discardedRuntimeStateIds())
    expect(snapshot.bootId).not.toBe(getPersistenceTracker(state1).snapshot().bootId)
    expect(snapshot.bootId).toMatch(/^boot_/)
  })
})

describe('persistence failure observability', () => {
  test('shares the last persist failure across persistence points and exposes it to command list and diagnose', async () => {
    const state = createExtensionState(57978)
    const workspaceKey = PERSISTENCE_KEYS.workspaces.key
    const workspaces = createWorkspaceManager({
      state,
      getTargetTab,
      storageGet: async () => ({}),
      storageSet: async (items: Record<string, unknown>) => {
        if (Object.prototype.hasOwnProperty.call(items, workspaceKey)) {
          throw Object.assign(new Error('quota exceeded'), { code: 'STORAGE_QUOTA' })
        }
      },
    })
    await workspaces.attach('ai-a', 1)

    // 队列写自己的键成功，但共享记录仍保留工作区写入失败：所有持久化点共用同一份错误记录
    const stored: Record<string, unknown> = {}
    const queue = createCommandQueue({
      storage: {
        get: async () => ({}),
        set: async (items) => {
          Object.assign(stored, items)
        },
      },
      persistence: getPersistenceTracker(state),
    })
    await queue.ready()
    await expect(
      queue.enqueue('tab:1', async () => 'done', { id: 'cmd-shared-failure', command: 'snapshot' }),
    ).resolves.toBe('done')
    await flushMicrotasks()

    const diagnostics = queue.diagnostics()
    expect(diagnostics).toMatchObject({
      lastPersistError: 'quota exceeded',
      lastPersistedAt: expect.any(String),
      persistence: {
        lastPersistError: 'quota exceeded',
        lastPersistErrorCode: 'STORAGE_QUOTA',
        lastPersistKey: workspaceKey,
      },
    })
    expect(diagnostics.persistence.lastPersistErrorAt).toBeString()
    expect(diagnostics.persistence.writeFailureCount).toBeGreaterThan(0)
    expect(queue.list()).toEqual([
      expect.objectContaining({ id: 'cmd-shared-failure', state: 'completed' }),
    ])

    // command list 与 diagnose 都能读到共享失败记录，且命令本身未被存储失败阻塞
    const failingStorage = {
      get: async () => ({}),
      set: async () => {
        throw new Error('quota exceeded')
      },
    }
    const { router } = createMinimalRouter({ commandQueueStorage: failingStorage })
    await router.handleCommand({
      command: 'snapshot',
      id: 'cmd-list-failure',
      args: { tabId: 1 },
    })
    await flushMicrotasks()
    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { diagnostics: Record<string, unknown>; commands: Array<Record<string, unknown>> }
    expect(list.commands).toEqual([
      expect.objectContaining({ id: 'cmd-list-failure', state: 'completed' }),
    ])
    expect(list.diagnostics).toMatchObject({
      lastPersistError: 'quota exceeded',
      persistence: {
        lastPersistError: 'quota exceeded',
        lastPersistErrorCode: 'PERSISTENCE_WRITE_FAILED',
        lastPersistKey: PERSISTENCE_KEYS.commandHistory.key,
      },
    })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-list-failure' },
    })) as { persistence: Record<string, unknown>; correlation: Record<string, unknown> }
    expect(report.persistence).toMatchObject({
      lastPersistError: 'quota exceeded',
      lastPersistErrorCode: 'PERSISTENCE_WRITE_FAILED',
      lastPersistKey: PERSISTENCE_KEYS.commandHistory.key,
    })
    expect(report.correlation).toMatchObject({
      bootId: expect.any(String),
      connectionId: null,
      currentConnectionId: null,
    })
  })

  test('records restore failures in shared diagnostics visible to command list and diagnose', async () => {
    const { router } = createMinimalRouter({
      commandQueueStorage: {
        get: async () => {
          throw new Error('storage unavailable')
        },
        set: async () => {},
      },
    })
    await router.handleCommand({
      command: 'snapshot',
      id: 'cmd-restore-failure',
      args: { tabId: 1 },
    })
    const list = (await router.handleCommand({
      command: 'command',
      args: { action: 'list' },
    })) as { diagnostics: Record<string, unknown> }
    expect(list.diagnostics).toMatchObject({
      lastRestoreError: 'storage unavailable',
      persistence: {
        lastRestoreError: 'storage unavailable',
        lastRestoreErrorCode: 'PERSISTENCE_RESTORE_FAILED',
        lastRestoreKey: PERSISTENCE_KEYS.commandHistory.key,
      },
    })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-restore-failure' },
    })) as { persistence: Record<string, unknown> }
    expect(report.persistence).toMatchObject({
      lastRestoreError: 'storage unavailable',
      lastRestoreErrorCode: 'PERSISTENCE_RESTORE_FAILED',
      lastRestoreKey: PERSISTENCE_KEYS.commandHistory.key,
    })
  })

  test('records init script restore and persist failures without blocking commands', async () => {
    const state = createExtensionState(57978)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const domain = createInitScriptDomain({
        state,
        storage: {
          get: async () => {
            throw new Error('storage is not available')
          },
          set: async () => {
            throw new Error('storage is not available')
          },
        },
        sendRawDebuggerCommand: stubDebuggerCommand({}),
      })
      await domain.listScripts()
      expect(getPersistenceTracker(state).snapshot()).toMatchObject({
        lastRestoreError: 'storage is not available',
        lastRestoreErrorCode: 'PERSISTENCE_RESTORE_FAILED',
        lastRestoreKey: PERSISTENCE_KEYS.initScripts.key,
      })

      const result = (await domain.addScript('window.__flag = true', { targetTabId: 1 })) as {
        script: { scope: string; targetTabId: number | null }
      }
      expect(result.script).toMatchObject({ scope: 'tab', targetTabId: 1 })
      expect(getPersistenceTracker(state).snapshot()).toMatchObject({
        lastPersistError: 'storage is not available',
        lastPersistErrorCode: 'PERSISTENCE_WRITE_FAILED',
        lastPersistKey: PERSISTENCE_KEYS.initScripts.key,
      })
    } finally {
      warn.mockRestore()
    }
  })

  test('records HAR checkpoint write and read failures in shared diagnostics', async () => {
    const writeState = createExtensionState(57978)
    const network = createNetworkDomain({
      state: writeState,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      storageLocalGet: async (key) => ({ [key]: undefined }),
      storageLocalSet: async () => {
        throw Object.assign(new Error('checkpoint quota'), { code: 'STORAGE_QUOTA' })
      },
    })
    const started = (await network.startHar(1)) as { checkpoint?: { saved?: boolean } }
    expect(started.checkpoint).toMatchObject({ saved: false })
    expect(getPersistenceTracker(writeState).snapshot()).toMatchObject({
      lastPersistError: 'checkpoint quota',
      lastPersistErrorCode: 'STORAGE_QUOTA',
      lastPersistKey: PERSISTENCE_KEYS.harCheckpoint.key,
    })

    const readState = createExtensionState(57978)
    const readFailing = createNetworkDomain({
      state: readState,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      storageLocalGet: async () => {
        throw new Error('checkpoint read failed')
      },
      storageLocalSet: async () => {},
    })
    await expect(readFailing.getHarStatus()).rejects.toThrow('checkpoint read failed')
    expect(getPersistenceTracker(readState).snapshot()).toMatchObject({
      lastRestoreError: 'checkpoint read failed',
      lastRestoreErrorCode: 'PERSISTENCE_RESTORE_FAILED',
      lastRestoreKey: PERSISTENCE_KEYS.harCheckpoint.key,
    })
  })
})

describe('diagnose correlation id', () => {
  test('carries connectionId from internal command message into history and diagnose report', async () => {
    const { router } = createMinimalRouter({ listTabs: async () => [] })
    await router.handleCommand({
      command: 'snapshot',
      id: 'cmd-correlated',
      connectionId: 'conn_test_1',
      args: { tabId: 1 },
    })
    const status = (await router.handleCommand({
      command: 'command',
      args: { action: 'status', commandId: 'cmd-correlated' },
    })) as { commands: Array<Record<string, unknown>> }
    expect(status.commands[0]).toMatchObject({ id: 'cmd-correlated', connectionId: 'conn_test_1' })

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-correlated' },
    })) as {
      command: Record<string, unknown>
      correlation: Record<string, unknown>
      persistence: Record<string, unknown>
    }
    expect(report.command.connectionId).toBe('conn_test_1')
    expect(report.correlation).toMatchObject({
      connectionId: 'conn_test_1',
      currentConnectionId: null,
      bootId: expect.any(String),
    })
    expect(report.persistence.bootId).toBe(report.correlation.bootId)
  })

  test('connection runtime assigns per-connection id, passes it to commands and records diagnostics write failures', async () => {
    const originalGlobals = { chrome: globalThis.chrome, WebSocket: globalThis.WebSocket }
    const diagnosticsWrites: Array<Record<string, unknown>> = []
    const receivedCommands: Array<Record<string, unknown>> = []
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    class MockWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      static instances: MockWebSocket[] = []

      readyState = MockWebSocket.CONNECTING
      readonly sentMessages: string[] = []
      private readonly listeners = new Map<string, Array<(event?: unknown) => void>>()

      constructor(_url: string) {
        MockWebSocket.instances.push(this)
      }

      addEventListener(type: string, listener: (event?: unknown) => void): void {
        const existing = this.listeners.get(type) || []
        existing.push(listener)
        this.listeners.set(type, existing)
      }

      send(message: string): void {
        this.sentMessages.push(message)
      }

      close(): void {
        this.readyState = MockWebSocket.CLOSED
      }

      dispatch(type: string, event: unknown = {}): void {
        if (type === 'open') this.readyState = MockWebSocket.OPEN
        for (const listener of this.listeners.get(type) || []) listener(event)
      }
    }

    defineGlobalValue('chrome', {
      runtime: {
        id: 'ext-id',
        getManifest: () => ({ version: '1.2.3' }),
        lastError: undefined,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      storage: {
        local: { set: async () => {}, get: async () => ({}) },
        onChanged: { addListener: () => {} },
      },
      tabs: { onRemoved: { addListener: () => {} } },
      debugger: { onEvent: { addListener: () => {} } },
      alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    })
    defineGlobalValue('WebSocket', MockWebSocket)
    MockWebSocket.instances.length = 0

    const state = createExtensionState(57978)
    state.connection.shouldReconnect = false
    const runtime = createConnectionRuntime({
      state,
      handleDebuggerDetach: (tabId) => state.targeting.attachedTabs.delete(tabId),
      handlePageNavigation: (tabId) => invalidatePageRefs(state, tabId),
      network: lazyValue({ handleRequestPaused: async () => {}, handleEvent: async () => {} }),
      listTabs: async () => [],
      handleCommand: async (message) => {
        receivedCommands.push({ ...message })
        return { ok: true }
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalGet: stubStorageLocalGet(async (keys: string | string[] | null) => {
        const wanted = Array.isArray(keys) ? keys : keys ? [keys] : []
        const result: Record<string, unknown> = {}
        for (const key of wanted) {
          if (key === STORAGE_KEY) result[key] = 'test-token'
          if (key === RELAY_PORT_STORAGE_KEY) result[key] = 57978
        }
        return result
      }),
      storageLocalSet: async (items: Record<string, unknown>) => {
        diagnosticsWrites.push(items)
        throw Object.assign(new Error('quota exceeded'), { code: 'STORAGE_QUOTA' })
      },
      clearTabRuntimeState: () => {},
      detachDebugger: async () => {},
      getDialogStatus: () => ({}),
    })

    try {
      runtime.registerChromeListeners()
      runtime.initialize()
      await flushMicrotasks()
      await flushMicrotasks()
      expect(MockWebSocket.instances).toHaveLength(1)
      expect(state.connection.connectionId).toMatch(/^conn_/)

      const socket = MockWebSocket.instances[0]!
      socket.dispatch('open')
      await flushMicrotasks()
      socket.dispatch('message', {
        data: JSON.stringify({ type: 'command', id: 'cmd-conn', command: 'snapshot', args: {} }),
      })
      await flushMicrotasks()

      // 连接内部附加的关联 id 随命令进入命令历史（不改变 wire 协议字段）
      expect(receivedCommands[0]?.connectionId).toBe(state.connection.connectionId)
      const latest = diagnosticsWrites.at(-1)?.[CONNECTION_DIAGNOSTICS_STORAGE_KEY] as
        | { connectionId?: string | null }
        | undefined
      expect(latest?.connectionId).toBe(state.connection.connectionId)

      // 诊断持久化失败不阻塞连接/命令，但进入共享错误记录
      const snapshot = getPersistenceTracker(state).snapshot()
      expect(snapshot).toMatchObject({
        lastPersistError: 'quota exceeded',
        lastPersistErrorCode: 'STORAGE_QUOTA',
        lastPersistKey: PERSISTENCE_KEYS.connectionDiagnostics.key,
      })
      expect(snapshot.lastPersistErrorAt).toBeString()
    } finally {
      state.connection.shouldReconnect = false
      if (state.connection.heartbeatTimer) clearInterval(state.connection.heartbeatTimer)
      if (state.connection.heartbeatTimeoutTimer)
        clearTimeout(state.connection.heartbeatTimeoutTimer)
      if (state.connection.reconnectTimer) clearTimeout(state.connection.reconnectTimer)
      errorSpy.mockRestore()
      defineGlobalValue('chrome', originalGlobals.chrome)
      defineGlobalValue('WebSocket', originalGlobals.WebSocket)
      MockWebSocket.instances.length = 0
    }
  })
})
