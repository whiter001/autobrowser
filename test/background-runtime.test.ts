import { afterEach, describe, expect, test } from 'bun:test'
import {
  ACTION_INVOCATION_STORAGE_KEY,
  normalizeActionInvocation,
} from '../extension/background/action-invocation.js'
import { createBackgroundRuntime } from '../extension/background/runtime.js'
import { createExtensionState } from '../extension/background/state.js'

type Listener = (...args: unknown[]) => unknown

function createEvent() {
  const listeners: Listener[] = []
  return {
    listeners,
    addListener: (listener: Listener) => {
      listeners.push(listener)
    },
    removeListener: (listener: Listener) => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    },
    hasListener: (listener: Listener) => listeners.includes(listener),
  }
}

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

/**
 * 最小 chrome 环境：覆盖启动副作用（连接/下载监听注册、视频握手恢复）与 status 命令需要的
 * tabs/storage 回调；不模拟真实浏览器行为，只记录哪些回调被注册。
 */
function createChromeStub() {
  const sentMessages: unknown[] = []
  const runtime = {
    id: 'test-extension',
    lastError: undefined,
    getManifest: () => ({ version: '0.1.7' }),
    getURL: (resource: string) => `chrome-extension://test/${resource}`,
    openOptionsPage: async () => {},
    reload: () => {},
    onInstalled: createEvent(),
    onStartup: createEvent(),
    onMessage: createEvent(),
    sendMessage: async (message: unknown) => {
      sentMessages.push(message)
      return { ok: true }
    },
  }
  const storageLocalGet = (keys: unknown, callback?: (items: Record<string, unknown>) => void) => {
    const result = Array.isArray(keys)
      ? Object.fromEntries(keys.map((key) => [String(key), undefined]))
      : typeof keys === 'string'
        ? { [keys]: undefined }
        : {}
    if (typeof callback === 'function') {
      callback(result)
      return undefined
    }
    return Promise.resolve(result)
  }
  // 会话级存储用内存表模拟：action.onClicked 记录与 video status 诊断都读写这里。
  const sessionStore: Record<string, unknown> = {}
  const storageSessionGet = (
    keys: unknown,
    callback?: (items: Record<string, unknown>) => void,
  ) => {
    const result = Array.isArray(keys)
      ? Object.fromEntries(keys.map((key) => [String(key), sessionStore[String(key)]]))
      : typeof keys === 'string'
        ? { [keys]: sessionStore[keys] }
        : { ...sessionStore }
    if (typeof callback === 'function') {
      callback(result)
      return undefined
    }
    return Promise.resolve(result)
  }
  const actionClicked = createEvent()
  // tabs.get 的替身数据源：需要真实走 getTargetTab 的用例（如 video start 取流参数）自行登记 tab。
  const tabsById = new Map<number, unknown>()
  // 记录 tabCapture.getMediaStreamId 收到的 options，用于断言取流参数形态。
  const getMediaStreamIdOptions: Array<Record<string, unknown>> = []
  return {
    runtime,
    sentMessages,
    tabsById,
    getMediaStreamIdOptions,
    tabCapture: {
      getMediaStreamId: async (options: Record<string, unknown> = {}) => {
        getMediaStreamIdOptions.push(options)
        return 'stream-id'
      },
    },
    action: {
      onClicked: actionClicked,
    },
    webNavigation: {
      onCommitted: createEvent(),
    },
    storage: {
      local: {
        get: storageLocalGet,
        set: (items: Record<string, unknown>, callback?: () => void) => {
          if (typeof callback === 'function') {
            callback()
            return undefined
          }
          return Promise.resolve(items)
        },
      },
      session: {
        get: storageSessionGet,
        set: (items: Record<string, unknown>, callback?: () => void) => {
          Object.assign(sessionStore, items)
          if (typeof callback === 'function') {
            callback()
            return undefined
          }
          return Promise.resolve()
        },
      },
      onChanged: createEvent(),
    },
    tabs: {
      query: (_queryInfo: unknown, callback: (tabs: unknown[]) => void) => {
        callback([])
      },
      get: (tabId: number, callback: (tab: unknown) => void) => {
        callback(tabsById.get(tabId))
      },
      create: (_props: unknown, callback: (tab: undefined) => void) => {
        callback(undefined)
      },
      update: (_tabId: number, _props: unknown, callback: (tab: undefined) => void) => {
        callback(undefined)
      },
      remove: (_tabIds: unknown, callback: () => void) => {
        callback()
      },
      reload: (_tabId: number, callback: () => void) => {
        callback()
      },
      onRemoved: createEvent(),
      onCreated: createEvent(),
    },
    debugger: {
      onEvent: createEvent(),
      onDetach: createEvent(),
      attach: (_target: unknown, _version: string, callback: () => void) => {
        callback()
      },
      detach: (_target: unknown, callback: () => void) => {
        callback()
      },
      sendCommand: (
        _target: unknown,
        _method: string,
        _params: unknown,
        callback: (result?: unknown) => void,
      ) => {
        callback({})
      },
      getTargets: async () => [],
    },
    downloads: {
      onCreated: createEvent(),
      onChanged: createEvent(),
      search: async () => [],
    },
    alarms: {
      create: () => {},
      onAlarm: createEvent(),
    },
    management: {
      getAll: async () => [],
      setEnabled: async () => {},
    },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {},
      closeDocument: async () => {},
    },
  }
}

const originalChrome = globalThis.chrome

afterEach(() => {
  defineGlobal('chrome', originalChrome)
})

function installChromeStub(): ReturnType<typeof createChromeStub> {
  const stub = createChromeStub()
  defineGlobal('chrome', stub)
  return stub
}

async function readActionInvocationFromSession() {
  const stored = (await chrome.storage.session.get(ACTION_INVOCATION_STORAGE_KEY)) as Record<
    string,
    unknown
  >
  return normalizeActionInvocation(stored[ACTION_INVOCATION_STORAGE_KEY])
}

describe('background runtime lazy domain construction', () => {
  test('创建组合根与命令路由不构造任何域', () => {
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })

    expect(runtime.initializedDomains()).toEqual([])
  })

  test('只执行 status（未触发启动副作用）仅构造 commandRouter，不构造任何业务域', async () => {
    installChromeStub()
    const state = createExtensionState(57978)
    // 真实 status 时若已有目标 tab 会走 recordAction 的视频 callout；这里固定目标为空，
    // 只验证命令执行本身不额外构造页面/网络/会话域。
    state.targeting.targetTabId = null
    const runtime = createBackgroundRuntime({ state })

    const result = (await runtime.handleCommand({
      command: 'status',
      args: {},
    })) as { tabs?: unknown[]; connected?: boolean }

    expect(result.connected).toBe(true)
    expect(result.tabs).toEqual([])
    // 仅命令路由本身被构造；tabs handler、页面输入/观察、网络、会话、脚本、媒体等域都未构造。
    expect(runtime.initializedDomains()).toEqual(['commandRouter'])
  })

  test('启动副作用按原顺序只构造 video/downloads/connection；随后 status 只补 commandRouter', async () => {
    installChromeStub()
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })

    runtime.activateStartup()
    await Promise.resolve()
    await Promise.resolve()

    const afterStartup = runtime.initializedDomains()
    expect(afterStartup).toEqual(['downloads', 'video', 'connection'])
    expect(runtime.domains.pageInput.isInitialized()).toBe(false)
    expect(runtime.domains.pageObserve.isInitialized()).toBe(false)
    expect(runtime.domains.network.isInitialized()).toBe(false)
    expect(runtime.domains.initScripts.isInitialized()).toBe(false)
    expect(runtime.domains.session.isInitialized()).toBe(false)
    expect(runtime.domains.tracing.isInitialized()).toBe(false)
    expect(runtime.domains.webmcp.isInitialized()).toBe(false)
    expect(runtime.domains.fileTransfer.isInitialized()).toBe(false)
    expect(runtime.domains.media.isInitialized()).toBe(false)
    expect(runtime.domains.playwrightCdp.isInitialized()).toBe(false)
    expect(runtime.domains.extensionControl.isInitialized()).toBe(false)

    await runtime.handleCommand({ command: 'status', args: {} })
    expect(runtime.initializedDomains()).toEqual([
      'downloads',
      'video',
      'commandRouter',
      'connection',
    ])
  })

  test('action.onClicked 只把调用记录进 storage.session（按 tabId 精确），不触发任何录制副作用', async () => {
    const stub = installChromeStub()
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })
    runtime.activateStartup()
    await Promise.resolve()

    const listeners = stub.action.onClicked.listeners
    expect(listeners.length).toBe(1)
    const onClicked = listeners[0] as (tab: { id?: number }) => void

    onClicked({ id: 42 })
    await Bun.sleep(0)
    const afterFirst = normalizeActionInvocation(
      (
        (await chrome.storage.session.get(ACTION_INVOCATION_STORAGE_KEY)) as Record<string, unknown>
      )[ACTION_INVOCATION_STORAGE_KEY],
    )
    expect(Object.keys(afterFirst.tabs)).toEqual(['42'])

    // 在另一个标签页点图标：只新增 43 的记录，42 的原记录保持不变（不会被覆盖/抹掉）。
    onClicked({ id: 43 })
    await Bun.sleep(0)
    const afterSecond = normalizeActionInvocation(
      (
        (await chrome.storage.session.get(ACTION_INVOCATION_STORAGE_KEY)) as Record<string, unknown>
      )[ACTION_INVOCATION_STORAGE_KEY],
    )
    expect(Object.keys(afterSecond.tabs).sort()).toEqual(['42', '43'])
    expect(afterSecond.tabs['42']).toBe(afterFirst.tabs['42'])

    // 非法 tabId 不写记录（不会把 undefined/0 变成一条记录）。
    onClicked({})
    await Bun.sleep(0)
    const afterInvalid = normalizeActionInvocation(
      (
        (await chrome.storage.session.get(ACTION_INVOCATION_STORAGE_KEY)) as Record<string, unknown>
      )[ACTION_INVOCATION_STORAGE_KEY],
    )
    expect(Object.keys(afterInvalid.tabs).sort()).toEqual(['42', '43'])

    // 处理器职责边界：不开始/停止录制，也不向 offscreen 发送任何 video 消息。
    expect(
      stub.sentMessages.some(
        (message) =>
          typeof message === 'object' &&
          message !== null &&
          String((message as { type?: unknown }).type || '').startsWith('autobrowser.video'),
      ),
    ).toBe(false)
  })

  test('tab 关闭时清理该 tab 的调用记录（复用既有的 tabs.onRemoved 监听）', async () => {
    const stub = installChromeStub()
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })
    runtime.activateStartup()
    await Promise.resolve()

    const onClicked = stub.action.onClicked.listeners[0] as (tab: { id?: number }) => void
    onClicked({ id: 42 })
    onClicked({ id: 43 })
    await Bun.sleep(5)
    expect(Object.keys((await readActionInvocationFromSession()).tabs).sort()).toEqual(['42', '43'])

    const onRemovedListeners = stub.tabs.onRemoved.listeners
    expect(onRemovedListeners.length).toBe(1)
    const onRemoved = onRemovedListeners[0] as (tabId: number) => void
    onRemoved(42)
    await Bun.sleep(5)
    expect(Object.keys((await readActionInvocationFromSession()).tabs)).toEqual(['43'])
  })

  test('顶层文档导航提交后清除该 tab 的调用记录，子框架导航不清', async () => {
    const stub = installChromeStub()
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })
    runtime.activateStartup()
    await Promise.resolve()

    const onClicked = stub.action.onClicked.listeners[0] as (tab: { id?: number }) => void
    onClicked({ id: 42 })
    onClicked({ id: 43 })
    await Bun.sleep(5)
    expect(Object.keys((await readActionInvocationFromSession()).tabs).sort()).toEqual(['42', '43'])

    const committedListeners = stub.webNavigation.onCommitted.listeners
    expect(committedListeners.length).toBe(1)
    const onCommitted = committedListeners[0] as (details: {
      tabId?: number
      frameId?: number
    }) => void

    onCommitted({ tabId: 42, frameId: 9 })
    await Bun.sleep(5)
    expect(Object.keys((await readActionInvocationFromSession()).tabs).sort()).toEqual(['42', '43'])

    onCommitted({ tabId: 42, frameId: 0 })
    await Bun.sleep(5)
    expect(Object.keys((await readActionInvocationFromSession()).tabs)).toEqual(['43'])
  })

  test('video start 取流只传 targetTabId，不传 consumerTabId（行为级回归锁）', async () => {
    // 回归背景（CfT 153 实测）：consumerTabId 的语义是「消费流的 tab」，会把流限制在该 tab 的
    // 渲染进程内，offscreen 文档拿同一个 streamId 调 getUserMedia 会报 "Error starting tab capture"；
    // 目标 tab 非活动时单独传 consumerTabId 还会直接报 not invoked。取流必须用 targetTabId。
    const stub = installChromeStub()
    const state = createExtensionState(57978)
    const runtime = createBackgroundRuntime({ state })
    runtime.activateStartup()
    await Promise.resolve()
    stub.tabsById.set(42, { id: 42, url: 'https://example.com/' })

    const video = runtime.domains.video()
    try {
      const started = await video.start(42)
      expect(started).toMatchObject({ recording: true })
      expect(stub.getMediaStreamIdOptions.length).toBe(1)
      const options = stub.getMediaStreamIdOptions[0]!
      // 采集目标是目标 tab。
      expect(options.targetTabId).toBe(42)
      // 本次修复的实质：consumerTabId 不能出现（用「不存在该键」而非「恰好只有一个键」断言，
      // 以后 Chromium 新增可选参数时不会误报）。
      expect(options).not.toHaveProperty('consumerTabId')
    } finally {
      // 清掉 start 留下的活动录制与计时器，避免挂起的 10 分钟 timer。
      video.handleTabRemoved(42)
    }
  })
})
