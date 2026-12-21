import { afterEach, describe, expect, test } from 'bun:test'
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
    sendMessage: async () => ({ ok: true }),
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
  return {
    runtime,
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
      onChanged: createEvent(),
    },
    tabs: {
      query: (_queryInfo: unknown, callback: (tabs: unknown[]) => void) => {
        callback([])
      },
      get: (_tabId: number, callback: (tab: undefined) => void) => {
        callback(undefined)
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

function installChromeStub(): void {
  defineGlobal('chrome', createChromeStub())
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
})
