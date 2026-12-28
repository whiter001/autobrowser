import { describe, expect, test } from 'bun:test'
import { createSessionDomain } from '../extension/background/session.js'
import type { ContentSettingHandleLike } from '../extension/background/session.js'
import type {
  EvaluateInTabContext,
  ExtensionState,
  TabWithId,
} from '../extension/background/types.js'
import { stub, stubStorageLocalGet } from './test-doubles.js'

interface DebuggerCall {
  tabId: number
  method: string
  params?: Record<string, unknown> | undefined
}

function createCookiesClearHarness(tabUrl: string, cookies: unknown[]) {
  const debuggerCalls: DebuggerCall[] = []
  const session = createSessionDomain({
    // 只给 session.emulation 最小结构：set 系列命令会记录覆盖摘要
    state: stub<ExtensionState>({
      session: stub<ExtensionState['session']>({ emulation: new Map() }),
    }),
    getTargetTab: async () => ({ id: 7, url: tabUrl }) as TabWithId,
    evaluateInTabContext: async () => {
      throw new Error('not used in this test')
    },
    sendDebuggerCommand: async <TResult>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      debuggerCalls.push({ tabId, method, params })
      if (method === 'Network.getCookies') {
        return { cookies } as TResult
      }
      return {} as TResult
    },
    storageLocalGet: stubStorageLocalGet(async () => ({})),
    storageLocalSet: async () => {},
  })

  return { session, debuggerCalls }
}

describe('session cookiesClear', () => {
  test('只删除当前站点域名（含父域/子域）的 cookie', async () => {
    const { session, debuggerCalls } = createCookiesClearHarness('https://app.example.com/path', [
      { name: 'session', domain: '.example.com', path: '/' },
      { name: 'sub', domain: 'api.app.example.com', path: '/' },
      { name: 'host-only', domain: 'app.example.com', path: '/' },
      { name: 'other', domain: '.other-site.com', path: '/' },
      { name: 'similar', domain: 'notexample.com', path: '/' },
    ])

    const result = (await session.cookiesClear(7)) as { cleared: number; domain: string }

    expect(result).toEqual({ cleared: 3, domain: 'app.example.com' })
    const deletions = debuggerCalls.filter((call) => call.method === 'Network.deleteCookies')
    expect(deletions.map((call) => call.params?.name)).toEqual(['session', 'sub', 'host-only'])
    expect(debuggerCalls.some((call) => call.method === 'Network.clearBrowserCookies')).toBeFalse()
  })

  test('无法解析 tab URL 域名时不清除任何 cookie', async () => {
    const { session, debuggerCalls } = createCookiesClearHarness('about:blank', [
      { name: 'session', domain: '.example.com', path: '/' },
    ])

    const result = (await session.cookiesClear(7)) as { cleared: number; domain: string | null }

    expect(result).toEqual({ cleared: 0, domain: null })
    expect(debuggerCalls.some((call) => call.method === 'Network.deleteCookies')).toBeFalse()
  })
})

describe('session cookiesDelete', () => {
  test('只删除当前站点域名下指定名字的 cookie', async () => {
    const { session, debuggerCalls } = createCookiesClearHarness('https://app.example.com/path', [
      { name: 'session', domain: '.example.com', path: '/' },
      { name: 'session', domain: '.other-site.com', path: '/' },
      { name: 'theme', domain: '.example.com', path: '/' },
    ])

    const result = (await session.cookiesDelete(7, 'session')) as {
      deleted: number
      name: string
      domain: string
    }

    expect(result).toEqual({ deleted: 1, name: 'session', domain: 'app.example.com' })
    const deletions = debuggerCalls.filter((call) => call.method === 'Network.deleteCookies')
    expect(deletions).toHaveLength(1)
    expect(deletions[0]?.params).toEqual({ name: 'session', domain: '.example.com', path: '/' })
  })

  test('tab URL 无法解析域名时不删除任何 cookie', async () => {
    const { session, debuggerCalls } = createCookiesClearHarness('about:blank', [
      { name: 'session', domain: '.example.com', path: '/' },
    ])

    const result = (await session.cookiesDelete(7, 'session')) as { deleted: number }
    expect(result.deleted).toBe(0)
    expect(debuggerCalls.some((call) => call.method === 'Network.deleteCookies')).toBeFalse()
  })
})

describe('session cookiesGet filters', () => {
  const cookies = [
    { name: 'a', domain: '.example.com', path: '/' },
    { name: 'b', domain: 'api.example.com', path: '/v1' },
    { name: 'c', domain: '.other-site.com', path: '/' },
  ]

  test('按 domain 后缀匹配过滤', async () => {
    const { session } = createCookiesClearHarness('https://app.example.com/', cookies)

    const result = (await session.cookiesGet(7, { domain: 'example.com' })) as {
      cookies: Array<{ name: string }>
    }
    expect(result.cookies.map((cookie) => cookie.name)).toEqual(['a', 'b'])
  })

  test('按 path 精确匹配过滤', async () => {
    const { session } = createCookiesClearHarness('https://app.example.com/', cookies)

    const result = (await session.cookiesGet(7, { path: '/v1' })) as {
      cookies: Array<{ name: string }>
    }
    expect(result.cookies.map((cookie) => cookie.name)).toEqual(['b'])
  })

  test('无过滤时返回全部 cookie', async () => {
    const { session } = createCookiesClearHarness('https://app.example.com/', cookies)

    const result = (await session.cookiesGet(7)) as { cookies: unknown[] }
    expect(result.cookies).toHaveLength(3)
  })

  test('过滤后无 cookie 是成功的 FILTERED_OUT 空结果', async () => {
    const { session } = createCookiesClearHarness('https://app.example.com/', cookies)

    await expect(session.cookiesGet(7, { domain: 'missing.example' })).resolves.toMatchObject({
      cookies: [],
      total: 0,
      empty: true,
      emptyReason: 'FILTERED_OUT',
    })
  })
})

function createCookiesSetHarness(tabUrl: string, setCookieResult?: Record<string, unknown>) {
  const debuggerCalls: DebuggerCall[] = []
  const session = createSessionDomain({
    state: stub<ExtensionState>({
      session: stub<ExtensionState['session']>({ emulation: new Map() }),
    }),
    getTargetTab: async () => ({ id: 7, url: tabUrl }) as TabWithId,
    evaluateInTabContext: async () => {
      throw new Error('not used in this test')
    },
    sendDebuggerCommand: async <TResult>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      debuggerCalls.push({ tabId, method, params })
      if (method === 'Network.setCookie') return setCookieResult as TResult
      return {} as TResult
    },
    storageLocalGet: stubStorageLocalGet(async () => ({})),
    storageLocalSet: async () => {},
  })

  return { session, debuggerCalls }
}

describe('session cookiesSet', () => {
  test('未指定 domain 时用当前 tab 的 HTTP(S) URL 作为 cookie 作用域', async () => {
    const { session, debuggerCalls } = createCookiesSetHarness('https://app.example.com/app?x=1')

    const result = (await session.cookiesSet(7, 'auth', 'secret')) as {
      set: boolean
      name: string
      value: string
      domain: string
    }

    const call = debuggerCalls.find((item) => item.method === 'Network.setCookie')
    // CDP 的 setCookie 必须给 url 或 domain+path，否则报 “Either url or domain and path must be provided”
    expect(call?.params).toEqual({
      name: 'auth',
      value: 'secret',
      url: 'https://app.example.com/app?x=1',
    })
    expect(result).toEqual({ set: true, name: 'auth', value: 'secret', domain: 'app.example.com' })
  })

  test('显式 domain 原样保留，且不与 url 混用', async () => {
    const { session, debuggerCalls } = createCookiesSetHarness('https://app.example.com/app')

    await session.cookiesSet(7, 'auth', 'secret', '.example.com')

    const call = debuggerCalls.find((item) => item.method === 'Network.setCookie')
    expect(call?.params).toEqual({ name: 'auth', value: 'secret', domain: '.example.com' })
  })

  test('tab URL 不是 HTTP(S) 页面且没有 domain 时明确报错，不静默丢 cookie', async () => {
    const { session, debuggerCalls } = createCookiesSetHarness('about:blank')

    await expect(session.cookiesSet(7, 'auth', 'secret')).rejects.toThrow('about:blank')
    expect(debuggerCalls.some((item) => item.method === 'Network.setCookie')).toBeFalse()
  })

  test('Network.setCookie 返回 success:false 时报错并回显实际 cookie', async () => {
    const { session } = createCookiesSetHarness('https://app.example.com/', { success: false })

    await expect(session.cookiesSet(7, 'auth', 'secret')).rejects.toThrow('success:false')
  })

  test('新协议未返回 success 字段时按成功处理', async () => {
    const { session } = createCookiesSetHarness('https://app.example.com/', {})

    expect(await session.cookiesSet(7, 'auth', 'secret')).toMatchObject({ set: true })
  })
})

interface SessionEvalHarnessOptions {
  tabUrl?: string
  contentSettingsApi?: Record<string, ContentSettingHandleLike | undefined> | undefined
}

function createSessionEvalHarness(options: SessionEvalHarnessOptions = {}) {
  const evalCalls: Array<{ tabId: unknown; expression: string }> = []
  const debuggerCalls: DebuggerCall[] = []
  const session = createSessionDomain({
    state: stub<ExtensionState>({
      session: stub<ExtensionState['session']>({ emulation: new Map() }),
    }),
    getTargetTab: async () =>
      ({ id: 7, url: options.tabUrl || 'https://app.example.com/' }) as TabWithId,
    evaluateInTabContext: async <TValue = unknown>(
      tabId: unknown,
      expression: string,
    ): Promise<{ tab: TabWithId; response: { result: unknown }; value: TValue | null }> => {
      evalCalls.push({ tabId, expression })
      return { tab: { id: 7 } as TabWithId, response: { result: null }, value: null }
    },
    sendDebuggerCommand: async <TResult>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      debuggerCalls.push({ tabId, method, params })
      return {} as TResult
    },
    storageLocalGet: stubStorageLocalGet(async () => ({})),
    storageLocalSet: async () => {},
    ...(options.contentSettingsApi !== undefined
      ? { contentSettingsApi: options.contentSettingsApi }
      : {}),
  })

  return { session, evalCalls, debuggerCalls }
}

describe('session storage --session', () => {
  test('session 模式下的 get/set/clear/delete 走 sessionStorage', async () => {
    const { session, evalCalls } = createSessionEvalHarness()

    await session.storageGet(7, 'k', null, true)
    await session.storageSet(7, 'k', 'v', null, true)
    await session.storageDelete(7, 'k', null, true)
    await session.storageClear(7, null, true)

    expect(evalCalls[0]?.expression).toContain('sessionStorage.getItem("k")')
    expect(evalCalls[1]?.expression).toContain('sessionStorage.setItem("k", "v")')
    expect(evalCalls[2]?.expression).toContain('sessionStorage.removeItem("k")')
    expect(evalCalls[3]?.expression).toContain('sessionStorage.clear()')
  })

  test('默认仍走 localStorage', async () => {
    const { session, evalCalls } = createSessionEvalHarness()

    await session.storageGet(7, 'k', null)
    await session.storageDelete(7, 'k', null)

    expect(evalCalls[0]?.expression).toContain('localStorage.getItem("k")')
    expect(evalCalls[1]?.expression).toContain('localStorage.removeItem("k")')
  })

  test('session 模式下读取全部 key 枚举 sessionStorage', async () => {
    const { session, evalCalls } = createSessionEvalHarness()

    await session.storageGet(7, null, null, true)

    expect(evalCalls[0]?.expression).toContain('sessionStorage.length')
    expect(evalCalls[0]?.expression).not.toContain('localStorage')
  })

  test('缺失 key 和空 storage 分别返回 NO_MATCH 与 NO_DATA', async () => {
    const { session } = createSessionEvalHarness()

    await expect(session.storageGet(7, 'missing', null)).resolves.toMatchObject({
      key: 'missing',
      value: null,
      empty: true,
      emptyReason: 'NO_MATCH',
    })
    await expect(session.storageGet(7, null, null)).resolves.toMatchObject({
      storage: {},
      total: 0,
      empty: true,
      emptyReason: 'NO_DATA',
    })
  })
})

describe('session set permission/ua/timezone/locale', () => {
  test('setPermission 授权到当前 tab origin', async () => {
    const locationSetCalls: Array<{ primaryPattern: string; setting: string }> = []
    const locationGetCalls: Array<{ primaryUrl: string }> = []
    const { session, debuggerCalls } = createSessionEvalHarness({
      tabUrl: 'https://app.example.com/path?q=1',
      contentSettingsApi: {
        location: {
          set: (details) => {
            locationSetCalls.push(details)
            return Promise.resolve()
          },
          get: (details) => {
            locationGetCalls.push(details)
            return Promise.resolve({ setting: 'ask' })
          },
        },
      },
    })

    const result = await session.setPermission(7, 'geolocation')

    expect(locationSetCalls).toEqual([
      { primaryPattern: 'https://app.example.com/*', setting: 'allow' },
    ])
    expect(locationGetCalls).toEqual([])
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
    expect(result).toEqual({
      permission: 'geolocation',
      setting: 'granted',
      contentSetting: 'allow',
      origin: 'https://app.example.com',
    })
  })

  test('setPermission --reset 恢复默认设置', async () => {
    const clipboardSetCalls: Array<{ primaryPattern: string; setting: string }> = []
    const clipboardGetCalls: Array<{ primaryUrl: string }> = []
    const { session, debuggerCalls } = createSessionEvalHarness({
      contentSettingsApi: {
        clipboard: {
          set: (details) => {
            clipboardSetCalls.push(details)
            return Promise.resolve()
          },
          get: (details) => {
            clipboardGetCalls.push(details)
            return Promise.resolve({ setting: 'ask' })
          },
        },
      },
    })

    const result = await session.setPermission(7, 'clipboard-read', true)

    expect(clipboardSetCalls).toEqual([
      { primaryPattern: 'https://app.example.com/*', setting: 'ask' },
    ])
    expect(clipboardGetCalls).toEqual([])
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
    expect(result).toEqual({
      permission: 'clipboard-read',
      setting: 'default',
      contentSetting: 'ask',
      origin: 'https://app.example.com',
    })
  })

  test('setUserAgent 空字符串恢复默认', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()

    await session.setUserAgent(7, 'My Agent 1.0')
    await session.setUserAgent(7, null)

    const calls = debuggerCalls.filter((item) => item.method === 'Emulation.setUserAgentOverride')
    expect(calls[0]?.params).toEqual({ userAgent: 'My Agent 1.0' })
    expect(calls[1]?.params).toEqual({ userAgent: '' })
  })

  test('setTimezone / setLocale 透传覆盖值，空值恢复', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()

    await session.setTimezone(7, 'Asia/Shanghai')
    await session.setLocale(7, 'zh-CN')
    await session.setLocale(7, null)

    const timezoneCall = debuggerCalls.find(
      (item) => item.method === 'Emulation.setTimezoneOverride',
    )
    const localeCalls = debuggerCalls.filter(
      (item) => item.method === 'Emulation.setLocaleOverride',
    )
    expect(timezoneCall?.params).toEqual({ timezoneId: 'Asia/Shanghai' })
    expect(localeCalls[0]?.params).toEqual({ locale: 'zh-CN' })
    expect(localeCalls[1]?.params).toEqual({ locale: '' })
  })

  test('媒体特性和 print 仿真保留其他覆盖，reset 只清理目标项', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()
    const mediaCalls = () =>
      debuggerCalls.filter((item) => item.method === 'Emulation.setEmulatedMedia')

    await session.setMedia(7, 'dark')
    await session.setMediaType(7, 'print')
    await session.setMediaFeature(7, 'prefers-reduced-motion', 'reduce')
    await session.setMediaFeature(7, 'forced-colors', 'active')
    await session.setMediaFeature(7, 'prefers-contrast', 'more')

    expect(mediaCalls().at(-1)?.params).toEqual({
      media: 'print',
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
        { name: 'forced-colors', value: 'active' },
        { name: 'prefers-contrast', value: 'more' },
      ],
    })

    await session.setMediaFeature(7, 'prefers-reduced-motion', null)
    await session.setMediaFeature(7, 'forced-colors', null)
    await session.setMediaFeature(7, 'prefers-contrast', null)
    await session.setMediaType(7, null)
    expect(mediaCalls().at(-1)?.params).toEqual({
      features: [{ name: 'prefers-color-scheme', value: 'dark' }],
    })

    await session.setMedia(7, null)
    expect(mediaCalls().at(-1)?.params).toEqual({ features: [] })
  })

  test('手机和桌面设备预设统一设置 viewport、DPR、mobile 和 UA', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()

    await session.setDevice(7, 'iphone-15')
    expect(debuggerCalls[0]).toMatchObject({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    })
    expect(debuggerCalls[1]?.params?.userAgent).toContain('iPhone')

    await session.setDevice(7, 'desktop-chrome')
    expect(debuggerCalls[2]).toMatchObject({
      method: 'Emulation.setDeviceMetricsOverride',
      params: { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
    })
    expect(debuggerCalls[3]?.params).toEqual({ userAgent: '' })

    const callCount = debuggerCalls.length
    await expect(session.setDevice(7, 'not-a-device')).rejects.toMatchObject({
      code: 'INVALID_DEVICE_PRESET',
    })
    expect(debuggerCalls).toHaveLength(callCount)

    await session.setDevice(7, null)
    expect(debuggerCalls.at(-2)?.method).toBe('Emulation.clearDeviceMetricsOverride')
    expect(debuggerCalls.at(-1)?.params).toEqual({ userAgent: '' })
  })
})

function createEmulationHarness() {
  const state = stub<ExtensionState>({
    session: stub<ExtensionState['session']>({ emulation: new Map() }),
  })
  const session = createSessionDomain({
    state,
    getTargetTab: async () => ({ id: 7 }) as TabWithId,
    evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
      tab: { id: 7 },
      response: { result: null },
      value: null,
    })),
    sendDebuggerCommand: async <TResult>(): Promise<TResult> => ({}) as TResult,
    storageLocalGet: stubStorageLocalGet(async () => ({})),
    storageLocalSet: async () => {},
  })
  return { session, state }
}

describe('session emulation overrides tracking', () => {
  test('records the keys that are actively overridden', async () => {
    const { session, state } = createEmulationHarness()

    await session.setViewport(7, 1280, 720)
    await session.setOffline(7, true)
    await session.setGeo(7, 31.2, 121.5)
    await session.setUserAgent(7, 'My Agent 1.0')
    await session.setHeaders(7, { 'x-api-key': 'secret' })
    await session.setMedia(7, 'dark')
    await session.setTimezone(7, 'Asia/Shanghai')
    await session.setLocale(7, 'zh-CN')

    expect(state.session.emulation.get(7)).toEqual({
      viewport: true,
      offline: true,
      geo: true,
      ua: true,
      headers: ['x-api-key'],
      media: true,
      timezone: true,
      locale: true,
    })
  })

  test('reset values remove their override keys and empty records are dropped', async () => {
    const { session, state } = createEmulationHarness()

    await session.setUserAgent(7, 'My Agent 1.0')
    await session.setLocale(7, 'zh-CN')
    await session.setTimezone(7, 'Asia/Shanghai')
    await session.setMedia(7, 'dark')
    await session.setOffline(7, true)
    await session.setHeaders(7, { 'x-api-key': 'secret' })

    // 空值/恢复默认：对应键从覆盖摘要里删除
    await session.setUserAgent(7, null)
    await session.setLocale(7, '')
    await session.setTimezone(7, null)
    await session.setMedia(7, null)
    await session.setOffline(7, false)
    await session.setHeaders(7, {})

    // 全部恢复默认后整条记录删除，meta 不再回显 emulation
    expect(state.session.emulation.get(7)).toBeUndefined()
  })
})

describe('saved state cookie restoration', () => {
  test('restores legacy host-only/domain cookies and IPv6 URL scope', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()
    await session.loadState(7, {
      name: 'legacy',
      storage: {},
      cookies: [
        { name: 'host', value: 'v', domain: 'app.example.com', path: '/app', secure: true },
        { name: 'domain', value: 'v', domain: '.example.com', path: '/', secure: false },
        { name: 'ipv6', value: 'v', domain: '::1', path: '/', secure: false },
        { name: 'bracketed', value: 'v', domain: '[::1]', path: '/', secure: true },
        { name: 'url', value: 'v', domain: 'example.com', url: 'https://example.com:8443/x' },
      ],
    })
    expect(debuggerCalls.map((call) => call.params)).toEqual([
      { name: 'host', value: 'v', url: 'https://app.example.com/app', path: '/app', secure: true },
      { name: 'domain', value: 'v', domain: '.example.com', path: '/', secure: false },
      { name: 'ipv6', value: 'v', url: 'http://[::1]/', path: '/', secure: false },
      { name: 'bracketed', value: 'v', url: 'https://[::1]/', path: '/', secure: true },
      { name: 'url', value: 'v', url: 'https://example.com:8443/x' },
    ])
  })

  test('omits expiry for session cookies and nonpositive expiries', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()
    await session.loadState(7, {
      name: 'expiry',
      storage: {},
      cookies: [
        { name: 'session', value: 'v', session: true, expires: 1900000000 },
        { name: 'negative', value: 'v', expires: -1 },
        { name: 'zero', value: 'v', expires: 0 },
        { name: 'persistent', value: 'v', session: false, expires: 1900000000 },
      ],
    })
    expect(debuggerCalls.map((call) => call.params?.expires)).toEqual([
      undefined,
      undefined,
      undefined,
      1900000000,
    ])
    for (const call of debuggerCalls) expect(call.params).not.toHaveProperty('session')
  })

  function savedCookieHarness(cookies: unknown[], failure?: 'false' | 'unsupported') {
    const stored: Record<string, unknown> = {}
    const calls: DebuggerCall[] = []
    const session = createSessionDomain({
      state: {} as ExtensionState,
      getTargetTab: async () => ({ id: 7 }) as TabWithId,
      evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
        tab: { id: 7 },
        response: { result: null },
        value: null,
      })),
      storageLocalGet: stubStorageLocalGet(async () => stored),
      storageLocalSet: async (items) => {
        Object.assign(stored, items)
      },
      sendDebuggerCommand: async <TResult>(
        tabId: number,
        method: string,
        params?: Record<string, unknown>,
      ): Promise<TResult> => {
        calls.push({ tabId, method, params })
        if (method === 'Network.getCookies') return { cookies } as TResult
        if (failure === 'unsupported') throw new Error('unsupported partitionKey')
        return { success: failure !== 'false' } as TResult
      },
    })
    return { session, calls }
  }

  test('save/load roundtrip preserves security, partition, expiry and source fields through a whitelist', async () => {
    const cookie = {
      name: 'auth',
      value: 'secret',
      domain: 'example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'None' as const,
      expires: 1900000000,
      session: false,
      partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true },
      partitionKeyOpaque: false,
      priority: 'High' as const,
      sameParty: false,
      sourceScheme: 'Secure' as const,
      sourcePort: 443,
      size: 42,
    }
    const { session, calls } = savedCookieHarness([cookie])
    expect((await session.saveState(7, 'auth')).cookies).toEqual([cookie])
    expect(await session.loadStateByName(7, 'auth')).toEqual({ loaded: true, name: 'auth' })
    const params = calls.find((call) => call.method === 'Network.setCookie')?.params
    const {
      domain: _domain,
      session: _session,
      partitionKeyOpaque: _opaque,
      size: _size,
      ...rest
    } = cookie
    expect(params).toEqual({ ...rest, url: 'https://example.com/' })
  })

  test('opaque partitions fail explicitly before setting a cookie', async () => {
    const { session, debuggerCalls } = createSessionEvalHarness()
    await expect(
      session.loadState(7, {
        name: 'opaque',
        storage: {},
        cookies: [{ name: 'auth', value: 'v', partitionKeyOpaque: true }],
      }),
    ).rejects.toThrow('opaque partition key cannot be reconstructed')
    expect(debuggerCalls).toHaveLength(0)
  })

  for (const failure of ['false', 'unsupported'] as const) {
    test(`does not report loaded or retry unpartitioned when setCookie returns ${failure}`, async () => {
      const { session, calls } = savedCookieHarness([], failure)
      await expect(
        session.loadState(7, {
          name: 'failed',
          storage: {},
          cookies: [
            {
              name: 'auth',
              value: 'v',
              partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: false },
            },
          ],
        }),
      ).rejects.toThrow(failure === 'false' ? 'success:false' : 'unsupported partitionKey')
      expect(calls).toHaveLength(1)
      expect(calls[0]?.params).toHaveProperty('partitionKey')
    })
  }
})
