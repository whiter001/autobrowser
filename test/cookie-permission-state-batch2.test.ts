import { describe, expect, test } from 'bun:test'
import { createSessionDomain } from '../extension/background/session.js'
import type { ContentSettingHandleLike } from '../extension/background/session.js'
import { PERSISTENCE_KEYS } from '../extension/background/state-persistence.js'
import type { ExtensionState, TabWithId } from '../extension/background/types.js'
import { validateCommandArgs } from '../src/core/command-spec.js'
import type { CookieSetOptions } from '../src/core/cookie-options.js'
import type {
  IndexedDbRestoreResult,
  IndexedDbSnapshotData,
} from '../src/core/indexeddb-snapshot.js'
import {
  parseCookiesGetArgs,
  parseCookiesSetArgs,
  parseSetPermissionArgs,
  parseStateSaveArgs,
} from '../src/cli/parse.js'
import { stub, stubStorageLocalGet } from './test-doubles.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('batch2 protocol validation', () => {
  test('accepts new cookies/permission/state fields', () => {
    expect(() => validateCommandArgs('cookies', { action: 'get', all: true })).not.toThrow()
    expect(() =>
      validateCommandArgs('cookies', {
        action: 'list',
        all: true,
        domain: 'example.com',
        path: '/',
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('cookies', {
        action: 'set',
        name: 'n',
        value: 'v',
        domain: '.example.com',
        path: '/app',
        url: 'https://foo.example/app',
        expires: 1900000000,
        httpOnly: true,
        secure: true,
        sameSite: 'None',
        partitionKey: { topLevelSite: 'https://top.example' },
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('cookies', {
        action: 'set',
        name: 'n',
        value: 'v',
        sameSite: 'lax',
        secure: true,
        partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true },
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('set', {
        type: 'permission',
        name: 'geolocation',
        deny: true,
        origin: 'https://example.com',
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('set', { type: 'permission', name: 'geolocation', query: true }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('set', {
        type: 'permission',
        name: 'geolocation',
        origin: 'https://example.com/app',
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('state', {
        action: 'save',
        name: 's',
        allCookies: true,
        indexedDB: true,
      }),
    ).not.toThrow()
  })

  test('rejects invalid or misplaced new fields', () => {
    const invalid: Array<[string, Record<string, unknown>]> = [
      ['cookies', { action: 'get', expires: 100 }],
      ['cookies', { action: 'list', expires: 100 }],
      ['cookies', { action: 'set', name: 'n', value: 'v', all: true }],
      ['cookies', { action: 'set', name: 'n', value: 'v', sameSite: 'None' }],
      ['cookies', { action: 'set', name: 'n', value: 'v', sameSite: 'None', secure: false }],
      ['cookies', { action: 'set', name: 'n', value: 'v', expires: 0 }],
      ['cookies', { action: 'set', name: 'n', value: 'v', expires: -1 }],
      ['cookies', { action: 'set', name: 'n', value: 'v', url: 'ftp://example.com' }],
      ['cookies', { action: 'set', name: 'n', value: 'v', url: 'notaurl' }],
      ['cookies', { action: 'set', name: 'n', value: 'v', partitionKey: {} }],
      ['cookies', { action: 'set', name: 'n', value: 'v', partitionKey: { topLevelSite: '  ' } }],
      ['set', { type: 'permission', name: 'geolocation', deny: true, reset: true }],
      ['set', { type: 'permission', name: 'geolocation', query: true, deny: true }],
      ['set', { type: 'permission', name: 'geolocation', query: true, reset: true }],
      ['set', { type: 'permission', name: 'geolocation', origin: 'chrome://extensions' }],
      ['state', { action: 'load', name: 's', allCookies: true }],
      ['state', { action: 'load', name: 's', indexedDB: true }],
      ['state', { action: 'load', data: { name: 's' }, indexedDB: true }],
    ]
    for (const [command, args] of invalid) {
      expect(() => validateCommandArgs(command, args)).toThrow()
    }
  })
})

interface DebuggerCall {
  tabId: number
  method: string
  params?: Record<string, unknown> | undefined
}

interface SessionHarnessOptions {
  tabUrl?: string
  cookies?: { get?: unknown[]; getAll?: unknown[] }
  evalResult?: (expression: string) => unknown
  evalError?: Error
  setCookieResult?: Record<string, unknown>
  contentSettingsBehavior?: {
    getSetting?: string
    setError?: Error
    getError?: Error
    omitApi?: boolean
  }
}

type ContentSettingCall =
  | { apiKey: string; method: 'set'; params: { primaryPattern: string; setting: string } }
  | { apiKey: string; method: 'get'; params: { primaryUrl: string } }
  | { apiKey: string; method: 'clear' }

function createHarness(options: SessionHarnessOptions = {}) {
  const tabUrl = options.tabUrl ?? 'https://app.example.com/'
  const debuggerCalls: DebuggerCall[] = []
  const evalCalls: Array<{ expression: string }> = []
  const stored: Record<string, unknown> = {}
  const csCalls: ContentSettingCall[] = []
  const contentSettingsApi: Record<string, ContentSettingHandleLike | undefined> = {}
  if (!options.contentSettingsBehavior?.omitApi) {
    const apiKeys = [
      'location',
      'camera',
      'microphone',
      'notifications',
      'clipboard',
      'popups',
      'javascript',
      'images',
      'automaticDownloads',
      'cookies',
    ] as const
    for (const apiKey of apiKeys) {
      const handle: ContentSettingHandleLike & { clear: () => Promise<void> } = {
        set: (params: { primaryPattern: string; setting: string }) => {
          csCalls.push({ apiKey, method: 'set', params })
          return options.contentSettingsBehavior?.setError
            ? Promise.reject(options.contentSettingsBehavior.setError)
            : Promise.resolve()
        },
        get: (params: { primaryUrl: string }) => {
          csCalls.push({ apiKey, method: 'get', params })
          return options.contentSettingsBehavior?.getError
            ? Promise.reject(options.contentSettingsBehavior.getError)
            : Promise.resolve({ setting: options.contentSettingsBehavior?.getSetting ?? 'ask' })
        },
        clear: () => {
          csCalls.push({ apiKey, method: 'clear' })
          return Promise.resolve()
        },
      }
      contentSettingsApi[apiKey] = handle
    }
  }
  const session = createSessionDomain({
    state: stub<ExtensionState>({
      session: stub<ExtensionState['session']>({ emulation: new Map() }),
    }),
    getTargetTab: async () => ({ id: 7, url: tabUrl }) as TabWithId,
    evaluateInTabContext: async <TValue = unknown>(
      _tabId: unknown,
      expression: string,
    ): Promise<{ tab: TabWithId; response: { result: unknown }; value: TValue | null }> => {
      evalCalls.push({ expression })
      if (options.evalError) throw options.evalError
      const value = options.evalResult ? options.evalResult(expression) : null
      return {
        tab: { id: 7 } as TabWithId,
        response: { result: null },
        value: value as TValue | null,
      }
    },
    sendDebuggerCommand: async <TResult>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      debuggerCalls.push({ tabId, method, params })
      if (method === 'Network.getAllCookies') {
        return { cookies: options.cookies?.getAll ?? [] } as TResult
      }
      if (method === 'Network.getCookies') {
        return { cookies: options.cookies?.get ?? [] } as TResult
      }
      if (method === 'Network.setCookie') {
        return (options.setCookieResult ?? { success: true }) as TResult
      }
      return {} as TResult
    },
    storageLocalGet: stubStorageLocalGet(async () => stored),
    storageLocalSet: async (items) => {
      Object.assign(stored, items)
    },
    contentSettingsApi,
  })
  return { session, debuggerCalls, evalCalls, stored, csCalls }
}

describe('session batch2 cookies', () => {
  const cookies = [
    { name: 'a', domain: '.example.com', path: '/' },
    { name: 'b', domain: 'api.example.com', path: '/v1' },
    { name: 'c', domain: '.other-site.com', path: '/' },
  ]

  test('cookiesGet all uses Network.getAllCookies and applies domain/path filters', async () => {
    const { session, debuggerCalls } = createHarness({
      cookies: { get: [], getAll: cookies },
    })

    const result = (await session.cookiesGet(7, {
      all: true,
      domain: 'example.com',
      path: '/v1',
    })) as { cookies: Array<{ name: string }>; total: number }

    expect(debuggerCalls.map((call) => call.method)).toEqual(['Network.getAllCookies'])
    expect(result.cookies.map((cookie) => cookie.name)).toEqual(['b'])
    expect(result.total).toBe(1)
  })

  test('cookiesGet without all still uses Network.getCookies', async () => {
    const { session, debuggerCalls } = createHarness({
      cookies: { get: cookies, getAll: [] },
    })

    await session.cookiesGet(7, { domain: 'example.com' })

    expect(debuggerCalls.map((call) => call.method)).toEqual(['Network.getCookies'])
  })

  test('cookiesSet sends full options and defaults partitionKey.hasCrossSiteAncestor', async () => {
    const { session, debuggerCalls } = createHarness()

    const result = await session.cookiesSet(7, 'n', 'v', {
      url: 'https://foo.example/app',
      path: '/app',
      expires: 1900000000,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      partitionKey: { topLevelSite: 'https://top.example' },
    })

    const call = debuggerCalls.find((item) => item.method === 'Network.setCookie')
    expect(call?.params).toEqual({
      name: 'n',
      value: 'v',
      url: 'https://foo.example/app',
      path: '/app',
      expires: 1900000000,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: false },
    })
    expect(result).toMatchObject({ set: true, name: 'n', value: 'v' })
  })

  test('cookiesSet normalizes lowercase sameSite at runtime', async () => {
    const { session, debuggerCalls } = createHarness()

    await session.cookiesSet(7, 'n', 'v', {
      domain: 'example.com',
      sameSite: 'none',
    } as unknown as CookieSetOptions)

    const call = debuggerCalls.find((item) => item.method === 'Network.setCookie')
    expect(call?.params?.sameSite).toBe('None')
  })

  test('cookiesSet keeps string fourth argument domain compatibility', async () => {
    const { session, debuggerCalls } = createHarness()

    const result = await session.cookiesSet(7, 'n', 'v', '.example.com')

    expect(debuggerCalls.find((item) => item.method === 'Network.setCookie')?.params).toEqual({
      name: 'n',
      value: 'v',
      domain: '.example.com',
    })
    expect(result).toMatchObject({ set: true, domain: '.example.com' })
  })

  test('cookiesSet with url succeeds on about:blank tab without tab scope', async () => {
    const { session, debuggerCalls } = createHarness({ tabUrl: 'about:blank' })

    const result = await session.cookiesSet(7, 'n', 'v', { url: 'https://foo.example/app' })

    expect(debuggerCalls.find((item) => item.method === 'Network.setCookie')?.params).toEqual({
      name: 'n',
      value: 'v',
      url: 'https://foo.example/app',
    })
    expect(result).toMatchObject({ set: true, domain: 'foo.example' })
  })
})

describe('session batch2 setPermission', () => {
  test('deny writes block via contentSettings.location without CDP', async () => {
    const { session, csCalls, debuggerCalls } = createHarness()

    const result = await session.setPermission(7, 'geolocation', { deny: true })

    expect(csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'set',
        params: { primaryPattern: 'https://app.example.com/*', setting: 'block' },
      },
    ])
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
    expect(result).toEqual({
      permission: 'geolocation',
      setting: 'denied',
      contentSetting: 'block',
      origin: 'https://app.example.com',
    })
  })

  test('deny without origin on about:blank throws without touching content settings', async () => {
    const { session, csCalls } = createHarness({ tabUrl: 'about:blank' })

    await expect(session.setPermission(7, 'geolocation', { deny: true })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(csCalls).toHaveLength(0)
  })

  test('explicit origin URL is normalized before writing content setting', async () => {
    const { session, csCalls, debuggerCalls } = createHarness()

    const result = await session.setPermission(7, 'camera', {
      origin: 'https://example.com/app?x=1',
    })

    expect(csCalls).toEqual([
      {
        apiKey: 'camera',
        method: 'set',
        params: { primaryPattern: 'https://example.com/*', setting: 'allow' },
      },
    ])
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
    expect(result).toEqual({
      permission: 'camera',
      setting: 'granted',
      contentSetting: 'allow',
      origin: 'https://example.com',
    })
  })

  test('mapped query reads contentSettings and maps block to denied', async () => {
    const { session, csCalls, evalCalls } = createHarness({
      contentSettingsBehavior: { getSetting: 'block' },
    })

    const result = await session.setPermission(7, 'geolocation', { query: true })

    expect(csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'get',
        params: { primaryUrl: 'https://app.example.com' },
      },
    ])
    expect(evalCalls).toHaveLength(0)
    expect(result).toEqual({
      permission: 'geolocation',
      origin: 'https://app.example.com',
      contentSetting: 'block',
      state: 'denied',
      setting: 'denied',
    })
  })

  test('mapped query supports cross-origin contentSettings lookup', async () => {
    const { session, csCalls, evalCalls } = createHarness({
      contentSettingsBehavior: { getSetting: 'ask' },
    })

    const result = await session.setPermission(7, 'geolocation', {
      query: true,
      origin: 'https://other.example',
    })

    expect(csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'get',
        params: { primaryUrl: 'https://other.example' },
      },
    ])
    expect(evalCalls).toHaveLength(0)
    expect(result).toEqual({
      permission: 'geolocation',
      origin: 'https://other.example',
      contentSetting: 'ask',
      state: 'prompt',
      setting: 'default',
    })
  })

  test('unmapped query falls back to page navigator.permissions.query', async () => {
    const promptHarness = createHarness({ evalResult: () => 'prompt' })
    const promptResult = await promptHarness.session.setPermission(7, 'persistent-storage', {
      query: true,
    })

    expect(promptHarness.csCalls).toHaveLength(0)
    expect(promptHarness.evalCalls).toHaveLength(1)
    expect(promptHarness.evalCalls[0]?.expression).toContain('navigator.permissions.query')
    expect(promptResult).toEqual({
      permission: 'persistent-storage',
      origin: 'https://app.example.com',
      state: 'prompt',
      setting: 'default',
    })

    const deniedHarness = createHarness({ evalResult: () => 'denied' })
    const deniedResult = await deniedHarness.session.setPermission(7, 'persistent-storage', {
      query: true,
    })

    expect(deniedHarness.csCalls).toHaveLength(0)
    expect(deniedHarness.evalCalls).toHaveLength(1)
    expect(deniedResult).toEqual({
      permission: 'persistent-storage',
      origin: 'https://app.example.com',
      state: 'denied',
      setting: 'denied',
    })
  })

  test('unmapped query explicit origin differing from tab origin throws before evaluating', async () => {
    const { session, evalCalls, csCalls } = createHarness({ evalResult: () => 'prompt' })

    await expect(
      session.setPermission(7, 'persistent-storage', {
        query: true,
        origin: 'https://other.example',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(evalCalls).toHaveLength(0)
    expect(csCalls).toHaveLength(0)
  })

  test('unmapped query evaluate failure surfaces PERMISSION_QUERY_FAILED', async () => {
    const { session } = createHarness({ evalError: new Error('unknown permission') })

    await expect(
      session.setPermission(7, 'persistent-storage', { query: true }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_QUERY_FAILED',
    })
  })

  test('unmapped permission set throws INVALID_COMMAND_ARGS with allowedValues and writes nothing', async () => {
    const { session, csCalls, debuggerCalls } = createHarness()

    await expect(session.setPermission(7, 'made-up')).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('geolocation'),
      details: {
        allowedValues: [
          'geolocation',
          'camera',
          'microphone',
          'notifications',
          'clipboard',
          'popups',
          'javascript',
          'images',
          'automaticDownloads',
          'cookies',
        ],
      },
    })
    expect(csCalls).toHaveLength(0)
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
  })

  test('missing contentSettings API surfaces CONTENT_SETTINGS_UNAVAILABLE without CDP', async () => {
    const { session, csCalls, debuggerCalls } = createHarness({
      contentSettingsBehavior: { omitApi: true },
    })

    await expect(session.setPermission(7, 'geolocation')).rejects.toMatchObject({
      code: 'CONTENT_SETTINGS_UNAVAILABLE',
    })
    expect(csCalls).toHaveLength(0)
    expect(debuggerCalls).toHaveLength(0)
  })

  test('contentSettings set failure surfaces CONTENT_SETTINGS_OPERATION_FAILED', async () => {
    const { session, csCalls, debuggerCalls } = createHarness({
      contentSettingsBehavior: { setError: new Error('set rejected') },
    })

    await expect(session.setPermission(7, 'geolocation')).rejects.toMatchObject({
      code: 'CONTENT_SETTINGS_OPERATION_FAILED',
    })
    expect(csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'set',
        params: { primaryPattern: 'https://app.example.com/*', setting: 'allow' },
      },
    ])
    expect(debuggerCalls.some((item) => item.method === 'Browser.setPermission')).toBeFalse()
  })

  test('contentSettings get failure surfaces CONTENT_SETTINGS_OPERATION_FAILED', async () => {
    const { session, csCalls, evalCalls } = createHarness({
      contentSettingsBehavior: { getError: new Error('get rejected') },
    })

    await expect(session.setPermission(7, 'geolocation', { query: true })).rejects.toMatchObject({
      code: 'CONTENT_SETTINGS_OPERATION_FAILED',
    })
    expect(csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'get',
        params: { primaryUrl: 'https://app.example.com' },
      },
    ])
    expect(evalCalls).toHaveLength(0)
  })

  test('reset writes content setting defaults via set for allow and ask classes without clear', async () => {
    const popupsHarness = createHarness()
    const popupsResult = await popupsHarness.session.setPermission(7, 'popups', { reset: true })

    expect(popupsHarness.csCalls).toEqual([
      {
        apiKey: 'popups',
        method: 'set',
        params: { primaryPattern: 'https://app.example.com/*', setting: 'allow' },
      },
    ])
    expect(popupsHarness.csCalls.some((call) => call.method === 'clear')).toBeFalse()
    expect(popupsResult).toEqual({
      permission: 'popups',
      setting: 'default',
      contentSetting: 'allow',
      origin: 'https://app.example.com',
    })

    const geoHarness = createHarness()
    const geoResult = await geoHarness.session.setPermission(7, 'geolocation', { reset: true })

    expect(geoHarness.csCalls).toEqual([
      {
        apiKey: 'location',
        method: 'set',
        params: { primaryPattern: 'https://app.example.com/*', setting: 'ask' },
      },
    ])
    expect(geoHarness.csCalls.some((call) => call.method === 'clear')).toBeFalse()
    expect(geoResult).toEqual({
      permission: 'geolocation',
      setting: 'default',
      contentSetting: 'ask',
      origin: 'https://app.example.com',
    })
  })
})

describe('session batch2 saveState/loadState', () => {
  const snapshotData: IndexedDbSnapshotData = {
    capturedAt: '2026-01-01T00:00:00.000Z',
    origin: 'https://app.example.com',
    databases: [
      {
        name: 'appdb',
        version: 1,
        stores: [
          {
            name: 'items',
            keyPath: 'id',
            autoIncrement: false,
            records: [],
            skippedRecords: 0,
          },
        ],
      },
    ],
    skippedDatabases: 0,
    skippedRecords: 0,
    truncated: false,
    bytesApprox: 123,
    limits: { maxDatabases: 20, maxRecordsPerStore: 1000, maxTotalBytes: 4 * 1024 * 1024 },
  }

  const restoreStats: IndexedDbRestoreResult = {
    restoredDatabases: 1,
    restoredRecords: 2,
    skippedRecords: 0,
    skippedStores: [],
  }

  function storageEvalResult(expression: string): unknown {
    if (expression.includes('sessionStorage.length')) return { sid: 'sess-1' }
    if (expression.includes('localStorage.length')) return { token: 'local-1' }
    return null
  }

  test('saveState stores localStorage and sessionStorage with tab cookie scope', async () => {
    const { session, debuggerCalls } = createHarness({
      cookies: {
        get: [{ name: 'sid', value: '1', domain: 'app.example.com', path: '/' }],
        getAll: [],
      },
      evalResult: storageEvalResult,
    })

    const result = (await session.saveState(7, 'snap')) as {
      name?: string
      cookies?: unknown[]
      storage?: Record<string, string | null>
      sessionStorage?: Record<string, string | null>
      cookiesScope?: string
      saved?: boolean
    }

    expect(debuggerCalls.map((call) => call.method)).toEqual(['Network.getCookies'])
    expect(result).toMatchObject({
      name: 'snap',
      storage: { token: 'local-1' },
      sessionStorage: { sid: 'sess-1' },
      cookiesScope: 'tab',
      saved: true,
    })
    expect(result.cookies).toEqual([
      { name: 'sid', value: '1', domain: 'app.example.com', path: '/' },
    ])
  })

  test('saveState allCookies reads profile cookies and marks cookie scope profile', async () => {
    const { session, debuggerCalls } = createHarness({
      cookies: {
        get: [{ name: 'tab-only', domain: 'app.example.com', path: '/' }],
        getAll: [{ name: 'profile-wide', domain: '.example.com', path: '/' }],
      },
    })

    const result = (await session.saveState(7, 'profile', { allCookies: true })) as {
      cookies?: unknown[]
      cookiesScope?: string
    }

    expect(debuggerCalls.map((call) => call.method)).toEqual(['Network.getAllCookies'])
    expect(result.cookiesScope).toBe('profile')
    expect(result.cookies).toEqual([{ name: 'profile-wide', domain: '.example.com', path: '/' }])
  })

  test('loadState restores sessionStorage keys with legacy result shape', async () => {
    const { session, evalCalls } = createHarness()

    const result = await session.loadState(7, {
      name: 's',
      cookies: [],
      storage: {},
      sessionStorage: { a: '1', b: '2' },
    })

    expect(result).toEqual({ loaded: true, name: 's' })
    expect(evalCalls.map((call) => call.expression)).toEqual([
      'sessionStorage.setItem("a", "1")',
      'sessionStorage.setItem("b", "2")',
    ])
  })

  test('saveState indexedDB stores snapshot in result and chrome.storage.local', async () => {
    const { session, evalCalls, stored } = createHarness({
      evalResult: (expression) => {
        if (expression.includes('localStorage.length')) return { token: 'local' }
        if (expression.includes('sessionStorage.length')) return { sid: 'sess' }
        if (expression.includes('dumpIndexedDbSnapshot')) return snapshotData
        return null
      },
    })

    const result = (await session.saveState(7, 'with-idb', { indexedDB: true })) as {
      indexedDB?: IndexedDbSnapshotData
    }

    expect(evalCalls.some((call) => call.expression.includes('dumpIndexedDbSnapshot'))).toBeTrue()
    expect(result.indexedDB).toEqual(snapshotData)
    const savedStates = stored[PERSISTENCE_KEYS.savedStates.key] as Record<
      string,
      { indexedDB?: IndexedDbSnapshotData }
    >
    expect(savedStates['with-idb']?.indexedDB).toEqual(snapshotData)
  })

  test('loadState with indexedDB invokes restore expression and returns stats', async () => {
    const { session, evalCalls } = createHarness({
      evalResult: (expression) => {
        if (expression.includes('restoreIndexedDbSnapshot')) return restoreStats
        return null
      },
    })

    const result = await session.loadState(7, {
      name: 'with-idb',
      cookies: [],
      storage: {},
      indexedDB: snapshotData,
    })

    expect(result).toEqual({ loaded: true, name: 'with-idb', indexedDB: restoreStats })
    expect(evalCalls).toHaveLength(1)
    expect(evalCalls[0]?.expression).toContain('restoreIndexedDbSnapshot')
    expect(evalCalls[0]?.expression).toContain('appdb')
  })
})

describe('batch2 CLI parsing', () => {
  test('cookies get --all forwards all:true with domain filter', async () => {
    const result = await runCli(['cookies', 'get', '--all', '--domain', 'example.com'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: { action: 'get', domain: 'example.com', all: true },
    })
  })

  test('cookies list --all forwards all:true', async () => {
    const result = await runCli(['cookies', 'list', '--all'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: { action: 'get', all: true },
    })
  })

  test('cookies set forwards all flags with ISO expiry conversion and sameSite normalization', async () => {
    const isoTime = '2030-01-01T00:00:00Z'
    const result = await runCli([
      'cookies',
      'set',
      'sid',
      'abc',
      '.example.com',
      '--domain',
      '.example.com',
      '--path',
      '/app',
      '--url',
      'https://foo.example/app',
      '--expires',
      isoTime,
      '--http-only',
      '--secure',
      '--same-site',
      'none',
      '--partition-key',
      'https://top.example',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: {
        action: 'set',
        name: 'sid',
        value: 'abc',
        domain: '.example.com',
        path: '/app',
        url: 'https://foo.example/app',
        expires: Math.floor(Date.parse(isoTime) / 1000),
        httpOnly: true,
        secure: true,
        sameSite: 'None',
        partitionKey: { topLevelSite: 'https://top.example' },
      },
    })
  })

  test('cookies set accepts numeric expires and preserves legacy body without new flags', async () => {
    const result = await runCli([
      'cookies',
      'set',
      'sid',
      'abc',
      '.example.com',
      '--expires',
      '1900000000',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: {
        action: 'set',
        name: 'sid',
        value: 'abc',
        domain: '.example.com',
        expires: 1900000000,
      },
    })
  })

  test('cookies set rejects sameSite=None without --secure', async () => {
    const result = await runCli(['cookies', 'set', 'sid', 'abc', '--same-site', 'None'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      '--same-site None requires --secure',
    )
  })

  test('cookies set rejects conflicting positional domain and --domain', async () => {
    const result = await runCli([
      'cookies',
      'set',
      'sid',
      'abc',
      'one.example',
      '--domain',
      'two.example',
    ])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain('conflicting domain')
  })

  test('cookies set rejects duplicate flags', async () => {
    const result = await runCli(['cookies', 'set', 'sid', 'abc', '--path', '/a', '--path', '/b'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain('duplicate option: --path')
  })

  test('parseCookiesSetArgs supports literal -- separator, invalid same-site and partition-key checks', () => {
    expect(parseCookiesSetArgs(['--', '--weird', 'value'])).toEqual({
      name: '--weird',
      value: 'value',
    })
    expect(() => parseCookiesSetArgs(['n', 'v', '--same-site', 'bogus'])).toThrow(
      'expected one of Strict, Lax, None',
    )
    expect(() => parseCookiesSetArgs(['n', 'v', '--partition-key', ''])).toThrow(
      'missing value for --partition-key',
    )
    expect(() => parseCookiesSetArgs(['n', 'v', '--url', 'ftp://x'])).toThrow(
      'expected an http(s) URL',
    )
    expect(() => parseCookiesSetArgs(['n', 'v', '--expires', 'not-a-date'])).toThrow(
      'invalid expires',
    )
    expect(parseCookiesGetArgs(['--domain', 'example.com', '--all'], 'list')).toEqual({
      domain: 'example.com',
      all: true,
    })
  })

  test('set permission --deny --origin forwards flags', async () => {
    const result = await runCli([
      'set',
      'permission',
      'geolocation',
      '--deny',
      '--origin',
      'https://example.com',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: {
        type: 'permission',
        name: 'geolocation',
        deny: true,
        origin: 'https://example.com',
      },
    })
  })

  test('set permission --query forwards query:true', async () => {
    const result = await runCli(['set', 'permission', 'geolocation', '--query'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'permission', name: 'geolocation', query: true },
    })
  })

  test('set permission without new flags keeps legacy wire shape; --grant/--allow are default grants', async () => {
    for (const argv of [
      ['set', 'permission', 'geolocation'],
      ['set', 'permission', 'geolocation', '--grant'],
      ['set', 'permission', 'geolocation', '--allow'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'set',
        args: { type: 'permission', name: 'geolocation' },
      })
    }
  })

  test('set permission rejects conflicting flags and missing --origin value', async () => {
    for (const [argv, message] of [
      [['set', 'permission', 'geolocation', '--deny', '--reset'], '--deny cannot be combined'],
      [['set', 'permission', 'geolocation', '--deny', '--grant'], '--deny cannot be combined'],
      [['set', 'permission', 'geolocation', '--query', '--reset'], '--query cannot be combined'],
      [['set', 'permission', 'geolocation', '--origin'], 'missing value for --origin'],
      [['set', 'permission', 'geolocation', '--bogus'], 'unsupported set permission option'],
    ] as const) {
      const result = await runCli([...argv])
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.message).toContain(message)
    }
  })

  test('parseSetPermissionArgs validates name count and duplicates directly', () => {
    expect(parseSetPermissionArgs(['geolocation', '--reset'])).toEqual({
      name: 'geolocation',
      reset: true,
    })
    expect(() => parseSetPermissionArgs(['geolocation', 'extra'])).toThrow(
      'unexpected extra argument for set permission',
    )
    expect(() => parseSetPermissionArgs(['geolocation', '--deny', '--deny'])).toThrow(
      'duplicate option: --deny',
    )
    expect(() =>
      parseSetPermissionArgs(['geolocation', '--origin', 'chrome://extensions']),
    ).toThrow('expected an http(s) origin or URL')
  })

  test('state save forwards new flags and preserves legacy body', async () => {
    const flagged = await runCli(['state', 'save', 'myname', '--all-cookies', '--indexeddb'])
    expect(flagged.exitCode).toBe(0)
    expect(flagged.fetchCalls[0]!.body).toEqual({
      command: 'state',
      args: {
        action: 'save',
        name: 'myname',
        allCookies: true,
        indexedDB: true,
      },
    })

    const plain = await runCli(['state', 'save', 'myname'])
    expect(plain.exitCode).toBe(0)
    expect(plain.fetchCalls[0]!.body).toEqual({
      command: 'state',
      args: { action: 'save', name: 'myname' },
    })

    const defaultName = await runCli(['state', 'save'])
    expect(defaultName.exitCode).toBe(0)
    expect(defaultName.fetchCalls[0]!.body).toEqual({
      command: 'state',
      args: { action: 'save', name: 'default' },
    })
  })

  test('state save rejects unknown/duplicate flags and supports literal -- name', async () => {
    const unknown = await runCli(['state', 'save', '--bogus'])
    expect(unknown.exitCode).toBe(1)
    expect(unknown.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(unknown.stdout).error.message).toContain(
      'unsupported state save option: --bogus',
    )

    const duplicate = await runCli(['state', 'save', '--all-cookies', '--all-cookies'])
    expect(duplicate.exitCode).toBe(1)
    expect(duplicate.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(duplicate.stdout).error.message).toContain(
      'duplicate option: --all-cookies',
    )

    expect(parseStateSaveArgs(['--', '--all-cookies'])).toEqual({ name: '--all-cookies' })
    expect(parseStateSaveArgs(['name', '--indexeddb'])).toEqual({
      name: 'name',
      indexedDB: true,
    })
  })
})
