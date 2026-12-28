import { getDevicePreset } from '../../src/core/devices.js'
import { buildPrintToPDFParams, type PdfPrintOptions } from '../../src/core/pdf-options.js'
import { matchCookieSameSite, type CookieSetOptions } from '../../src/core/cookie-options.js'
import {
  SUPPORTED_SITE_PERMISSION_NAMES,
  mapContentSettingState,
  resolveContentSettingSpec,
} from '../../src/core/site-permissions.js'
import type {
  IndexedDbRestoreResult,
  IndexedDbSnapshotData,
} from '../../src/core/indexeddb-snapshot.js'
import {
  buildIndexedDbRestoreExpression,
  buildIndexedDbSnapshotExpression,
} from './page-script-sources.js'
import {
  deriveUserAgentOverrideHints,
  type UserAgentOverrideHints,
} from '../../src/core/ua-metadata.js'
import type {
  NetworkConditionValues,
  NetworkConditionsPatch,
} from '../../src/core/network-options.js'
import { DIALOG_HANDLE_TIMEOUT_MS } from '../../src/core/timeouts.js'
import { toTextValue } from '../../src/core/text.js'
import { withFrameSelectorOptions } from './targeting.js'
import { createCodedError } from './errors.js'
import { PERSISTENCE_KEYS, getPersistenceTracker } from './state-persistence.js'
import { NETWORK_ENABLE_PARAMS } from './network-enable-params.js'
import type {
  EmulationOverrides,
  EvaluateInTabContext,
  ExtensionState,
  FrameSelector,
  GetTargetTab,
  MediaEmulationState,
  SavedStateData,
  SavedStatesMap,
  SendDebuggerCommand,
  TabInput,
} from './types.js'

// 键名从持久化协议清单读取
const SAVED_STATES_STORAGE_KEY = PERSISTENCE_KEYS.savedStates.key
// 模态框打开时禁止重发 Page.enable（Chromium 可能不回执，卡满默认 60s）：Page 域在 attach 时已启用。
// handleJavaScriptDialog 走 10s 短超时，且失败绝不能触发 recoverDebugger detach 会话，否则弹窗没关还会把调试器弄掉。

interface SessionDomainDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  evaluateInTabContext: EvaluateInTabContext
  sendDebuggerCommand: SendDebuggerCommand
  storageLocalGet: <T extends Record<string, unknown> = Record<string, unknown>>(
    keys: string | string[] | null,
  ) => Promise<T>
  storageLocalSet: (items: Record<string, unknown>) => Promise<void>
  /** 可选注入站点 contentSettings API；缺省在调用时从全局 chrome.contentSettings 读取（便于单测替身）。 */
  contentSettingsApi?: Record<string, ContentSettingHandleLike | undefined>
}

function resolveTabHostname(tabUrl: string | undefined): string {
  try {
    return new URL(tabUrl || '').hostname.toLowerCase()
  } catch {
    // chrome:// 等无法解析的 URL 没有可匹配的域名
    return ''
  }
}

/** tab URL 能否作为 cookie 的作用域来源：只有 HTTP(S) 页面能安全推出 host/path */
function resolveCookieScopeUrl(tabUrl: string | undefined): URL | null {
  try {
    const parsed = new URL(tabUrl || '')
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null
  } catch {
    // chrome://、about:blank 等没有可用的 cookie 作用域
    return null
  }
}

function cookieMatchesHostname(cookieDomain: string, hostname: string): boolean {
  // cookie 的 domain 可能带前导点（如 .example.com），归一化后按域名后缀匹配父域/子域
  const normalizedDomain = String(cookieDomain || '')
    .replace(/^\.+/, '')
    .toLowerCase()
  return Boolean(
    normalizedDomain &&
    hostname &&
    (normalizedDomain === hostname ||
      hostname.endsWith(`.${normalizedDomain}`) ||
      normalizedDomain.endsWith(`.${hostname}`)),
  )
}

/** 记录/清除单 tab 的仿真覆盖摘要：更新后为空则整条删除，避免残留空记录 */
function updateEmulation(
  state: ExtensionState,
  tabId: number,
  update: (overrides: EmulationOverrides) => void,
): void {
  const overrides = state.session.emulation.get(tabId) ?? {}
  update(overrides)
  if (Object.keys(overrides).length === 0) {
    state.session.emulation.delete(tabId)
  } else {
    state.session.emulation.set(tabId, overrides)
  }
}

export interface PermissionSetOptions {
  reset?: boolean
  deny?: boolean
  query?: boolean
  origin?: string
}

export interface ContentSettingHandleLike {
  set(details: { primaryPattern: string; setting: string }): Promise<void>
  get(details: { primaryUrl: string }): Promise<{ setting: string }>
}

function originFromUrl(parsed: URL): string | null {
  return parsed.origin === 'null' ? null : parsed.origin
}

/**
 * 创建会话域命令：保存与恢复登录态（cookies、storage）。
 */
export function createSessionDomain({
  state,
  getTargetTab,
  evaluateInTabContext,
  sendDebuggerCommand,
  storageLocalGet,
  storageLocalSet,
  contentSettingsApi,
}: SessionDomainDependencies) {
  const persistenceTracker = getPersistenceTracker(state)

  async function getSavedStates(): Promise<SavedStatesMap> {
    try {
      const result = await storageLocalGet(SAVED_STATES_STORAGE_KEY)
      persistenceTracker.recordRestoreSuccess(SAVED_STATES_STORAGE_KEY)
      const savedStates = result?.[SAVED_STATES_STORAGE_KEY]
      return savedStates && typeof savedStates === 'object' ? (savedStates as SavedStatesMap) : {}
    } catch (error) {
      // 保留现有抛错语义（命令失败），但失败必须进入共享诊断
      persistenceTracker.recordRestoreFailure(SAVED_STATES_STORAGE_KEY, error)
      throw error
    }
  }

  async function readAllLocalStorage(tabId: TabInput, frameSelector?: FrameSelector) {
    return await readAllStorage(tabId, false, frameSelector)
  }

  // sessionStorage 是 per-tab per-origin，与 localStorage 一样直接走页面内 evaluate，
  // 用同一个表达式模板切换 store 对象，避免两套读取逻辑漂移
  async function readAllStorage(
    tabId: TabInput,
    sessionOnly: boolean,
    frameSelector?: FrameSelector,
  ) {
    const store = sessionOnly ? 'sessionStorage' : 'localStorage'
    const { value } = await evaluateInTabContext<Record<string, string | null>>(
      tabId,
      `(() => {
        const items = {};
        for (let i = 0; i < ${store}.length; i++) {
          const k = ${store}.key(i);
          items[k] = ${store}.getItem(k);
        }
        return items;
      })()`,
      withFrameSelectorOptions(frameSelector),
    )

    return value || {}
  }

  async function cookiesGet(
    tabId: TabInput,
    filters: {
      domain?: string | undefined
      path?: string | undefined
      all?: boolean | undefined
    } = {},
  ) {
    const tab = await getTargetTab(tabId)
    const result = await sendDebuggerCommand<{ cookies?: unknown[] }>(
      tab.id,
      filters.all === true ? 'Network.getAllCookies' : 'Network.getCookies',
      {},
    )
    const domainFilter = String(filters.domain || '')
      .replace(/^\.+/, '')
      .toLowerCase()
    const pathFilter = typeof filters.path === 'string' ? filters.path : ''
    const cookies = (result.cookies || []).filter((cookie) => {
      if (!cookie || typeof cookie !== 'object') {
        return false
      }

      const record = cookie as { domain?: string; path?: string }
      // domain 过滤复用域名后缀匹配，允许按父域/子域收敛结果
      if (domainFilter && !cookieMatchesHostname(String(record.domain || ''), domainFilter)) {
        return false
      }

      if (pathFilter && String(record.path || '') !== pathFilter) {
        return false
      }

      return true
    })
    return {
      cookies,
      total: cookies.length,
      empty: cookies.length === 0,
      ...(cookies.length === 0
        ? { emptyReason: result.cookies?.length ? 'FILTERED_OUT' : 'NO_DATA' }
        : {}),
    }
  }

  async function cookiesDelete(tabId: TabInput, name: string) {
    const tab = await getTargetTab(tabId)
    const hostname = resolveTabHostname(tab.url)
    if (!hostname) {
      return { deleted: 0, name, domain: null }
    }

    const result = await sendDebuggerCommand<{
      cookies?: Array<{ name?: string; domain?: string; path?: string }>
    }>(tab.id, 'Network.getCookies', {})

    let deleted = 0
    for (const cookie of result.cookies || []) {
      if (
        String(cookie.name || '') === name &&
        cookieMatchesHostname(String(cookie.domain || ''), hostname)
      ) {
        await sendDebuggerCommand(tab.id, 'Network.deleteCookies', {
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
        })
        deleted += 1
      }
    }

    return { deleted, name, domain: hostname }
  }

  async function cookiesSet(
    tabId: TabInput,
    name: string,
    value: string,
    domainOrOptions?: string | CookieSetOptions,
  ) {
    const tab = await getTargetTab(tabId)
    const options: CookieSetOptions =
      typeof domainOrOptions === 'string' ? { domain: domainOrOptions } : (domainOrOptions ?? {})
    const domain = options.domain
    // 未显式给 domain/url 时使用 tab 的 HTTP(S) URL 推导 cookie 作用域，避免无作用域设置失败
    const scope = resolveCookieScopeUrl(tab.url)
    if (!domain && !options.url && !scope) {
      throw new Error(
        `cannot set cookie ${name} without domain: tab url ${tab.url || '(unknown)'} is not an HTTP(S) page`,
      )
    }

    const cookie: Record<string, unknown> = { name, value }
    if (domain) cookie.domain = domain
    if (options.url) cookie.url = options.url
    if (!domain && !options.url) cookie.url = scope!.href
    if (options.path !== undefined) cookie.path = options.path
    if (options.expires !== undefined) cookie.expires = options.expires
    if (options.httpOnly !== undefined) cookie.httpOnly = options.httpOnly
    if (options.secure !== undefined) cookie.secure = options.secure
    const sameSite = options.sameSite ? matchCookieSameSite(options.sameSite) : undefined
    if (sameSite) cookie.sameSite = sameSite
    if (options.partitionKey) {
      cookie.partitionKey = {
        topLevelSite: options.partitionKey.topLevelSite,
        hasCrossSiteAncestor: options.partitionKey.hasCrossSiteAncestor ?? false,
      }
    }

    const result = await sendDebuggerCommand<{ success?: boolean }>(
      tab.id,
      'Network.setCookie',
      cookie,
    )
    // 老协议不返回 success 字段，只能把显式 false 当失败
    if (result?.success === false) {
      throw new Error(`cannot set cookie ${name}: Network.setCookie returned success:false`)
    }
    let fallbackHost = ''
    if (options.url) {
      try {
        fallbackHost = new URL(options.url).hostname
      } catch {
        fallbackHost = options.url
      }
    }
    return { set: true, name, value, domain: domain || scope?.hostname || fallbackHost }
  }

  async function cookiesClear(tabId: TabInput) {
    const tab = await getTargetTab(tabId)
    // 只清当前 tab 站点域名的 cookie，避免误清用户其他站点的登录态
    const hostname = resolveTabHostname(tab.url)

    if (!hostname) {
      return { cleared: 0, domain: null }
    }

    const result = await sendDebuggerCommand<{
      cookies?: Array<{ name?: string; domain?: string; path?: string }>
    }>(tab.id, 'Network.getCookies', {})

    let cleared = 0
    for (const cookie of result.cookies || []) {
      if (cookieMatchesHostname(String(cookie.domain || ''), hostname)) {
        await sendDebuggerCommand(tab.id, 'Network.deleteCookies', {
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
        })
        cleared += 1
      }
    }

    return { cleared, domain: hostname }
  }

  async function storageGet(
    tabId: TabInput,
    key: string | null | undefined,
    frameSelector: FrameSelector,
    sessionOnly = false,
  ) {
    if (!key) {
      const storage = await readAllStorage(tabId, sessionOnly, frameSelector)
      const total = Object.keys(storage).length
      return {
        storage,
        total,
        empty: total === 0,
        ...(total === 0 ? { emptyReason: 'NO_DATA' } : {}),
      }
    }

    const store = sessionOnly ? 'sessionStorage' : 'localStorage'
    const { value } = await evaluateInTabContext(
      tabId,
      `${store}.getItem(${JSON.stringify(key)})`,
      withFrameSelectorOptions(frameSelector),
    )
    return {
      key,
      value,
      empty: value === null || value === undefined,
      ...(value === null || value === undefined ? { emptyReason: 'NO_MATCH' } : {}),
    }
  }

  async function storageSet(
    tabId: TabInput,
    key: string,
    value: string,
    frameSelector: FrameSelector,
    sessionOnly = false,
  ) {
    const store = sessionOnly ? 'sessionStorage' : 'localStorage'
    await evaluateInTabContext(
      tabId,
      `${store}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`,
      withFrameSelectorOptions(frameSelector),
    )
    return { key, value, set: true }
  }

  async function storageDelete(
    tabId: TabInput,
    key: string,
    frameSelector: FrameSelector,
    sessionOnly = false,
  ) {
    const store = sessionOnly ? 'sessionStorage' : 'localStorage'
    await evaluateInTabContext(
      tabId,
      `${store}.removeItem(${JSON.stringify(key)})`,
      withFrameSelectorOptions(frameSelector),
    )
    return { key, deleted: true }
  }

  async function storageClear(tabId: TabInput, frameSelector: FrameSelector, sessionOnly = false) {
    const store = sessionOnly ? 'sessionStorage' : 'localStorage'
    await evaluateInTabContext(tabId, `${store}.clear()`, withFrameSelectorOptions(frameSelector))
    return { cleared: true }
  }

  async function setViewport(
    tabId: TabInput,
    width: number,
    height: number,
    deviceScaleFactor = 1,
    mobile = false,
  ) {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(tab.id, 'Emulation.setDeviceMetricsOverride', {
      width: Number(width),
      height: Number(height),
      deviceScaleFactor: Number(deviceScaleFactor),
      mobile,
    })
    updateEmulation(state, tab.id, (overrides) => {
      overrides.viewport = true
    })
    return { viewport: { width, height, deviceScaleFactor, mobile } }
  }

  type EffectiveNetworkConditions = NetworkConditionValues & { offline: boolean }

  function readNetworkConditionState(tabId: number): EffectiveNetworkConditions {
    const overrides = state.session.emulation.get(tabId)
    return {
      offline: overrides?.offline === true,
      latency: overrides?.network?.latency ?? 0,
      downloadThroughput: overrides?.network?.downloadThroughput ?? -1,
      uploadThroughput: overrides?.network?.uploadThroughput ?? -1,
      ...(overrides?.network?.connectionType !== undefined
        ? { connectionType: overrides.network.connectionType }
        : {}),
    }
  }

  async function applyNetworkConditions(
    tabId: number,
    next: EffectiveNetworkConditions,
  ): Promise<void> {
    await sendDebuggerCommand(tabId, 'Network.emulateNetworkConditions', {
      offline: next.offline,
      latency: next.latency,
      downloadThroughput: next.downloadThroughput,
      uploadThroughput: next.uploadThroughput,
      ...(next.connectionType !== undefined ? { connectionType: next.connectionType } : {}),
    })
    updateEmulation(state, tabId, (overrides) => {
      if (next.offline) {
        overrides.offline = true
      } else {
        delete overrides.offline
      }
      // 全默认限速时不留 network 子对象，保持 set offline 单独使用时的 meta 形状不变
      if (
        next.latency !== 0 ||
        next.downloadThroughput !== -1 ||
        next.uploadThroughput !== -1 ||
        next.connectionType !== undefined
      ) {
        overrides.network = {
          latency: next.latency,
          downloadThroughput: next.downloadThroughput,
          uploadThroughput: next.uploadThroughput,
          ...(next.connectionType !== undefined ? { connectionType: next.connectionType } : {}),
        }
      } else {
        delete overrides.network
      }
    })
  }

  async function setOffline(tabId: TabInput, enabled: boolean) {
    const tab = await getTargetTab(tabId)
    const current = readNetworkConditionState(tab.id)
    await applyNetworkConditions(tab.id, { ...current, offline: enabled })
    return { offline: enabled }
  }

  async function setNetwork(tabId: TabInput, patch?: NetworkConditionsPatch) {
    const tab = await getTargetTab(tabId)
    const hasConditionField =
      patch?.offline !== undefined ||
      patch?.latency !== undefined ||
      patch?.downloadThroughput !== undefined ||
      patch?.uploadThroughput !== undefined ||
      patch?.connectionType !== undefined
    if (patch?.reset === true || hasConditionField) {
      const base: EffectiveNetworkConditions = patch?.reset
        ? { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
        : readNetworkConditionState(tab.id)
      const connectionType = patch?.connectionType ?? base.connectionType
      await applyNetworkConditions(tab.id, {
        offline: patch?.offline ?? base.offline,
        latency: patch?.latency ?? base.latency,
        downloadThroughput: patch?.downloadThroughput ?? base.downloadThroughput,
        uploadThroughput: patch?.uploadThroughput ?? base.uploadThroughput,
        ...(connectionType !== undefined ? { connectionType } : {}),
      })
    }

    const bypass =
      patch?.bypassServiceWorker !== undefined
        ? patch.bypassServiceWorker
        : patch?.reset === true
          ? false
          : undefined
    if (bypass !== undefined) {
      await sendDebuggerCommand(tab.id, 'Network.setBypassServiceWorker', { bypass })
      updateEmulation(state, tab.id, (overrides) => {
        if (bypass) {
          overrides.bypassServiceWorker = true
        } else {
          delete overrides.bypassServiceWorker
        }
      })
    }

    return {
      ...readNetworkConditionState(tab.id),
      bypassServiceWorker: state.session.emulation.get(tab.id)?.bypassServiceWorker === true,
    }
  }

  async function setCache(tabId: TabInput, enabled?: boolean) {
    const tab = await getTargetTab(tabId)
    const currentDisabled = state.session.emulation.get(tab.id)?.cacheDisabled === true
    if (enabled === undefined) {
      return { cacheEnabled: !currentDisabled, cacheDisabled: currentDisabled }
    }
    await sendDebuggerCommand(tab.id, 'Network.enable', NETWORK_ENABLE_PARAMS)
    await sendDebuggerCommand(tab.id, 'Network.setCacheDisabled', { cacheDisabled: !enabled })
    updateEmulation(state, tab.id, (overrides) => {
      if (!enabled) {
        overrides.cacheDisabled = true
      } else {
        delete overrides.cacheDisabled
      }
    })
    return { cacheEnabled: enabled, cacheDisabled: !enabled }
  }

  async function setBlockedUrls(tabId: TabInput, urls?: string[]) {
    const tab = await getTargetTab(tabId)
    if (urls === undefined) {
      return { urls: [...(state.session.emulation.get(tab.id)?.blockedUrls ?? [])] }
    }
    const nextUrls = [...urls]
    await sendDebuggerCommand(tab.id, 'Network.enable', NETWORK_ENABLE_PARAMS)
    await sendDebuggerCommand(tab.id, 'Network.setBlockedURLs', { urls: nextUrls })
    updateEmulation(state, tab.id, (overrides) => {
      if (nextUrls.length > 0) {
        overrides.blockedUrls = [...nextUrls]
      } else {
        delete overrides.blockedUrls
      }
    })
    return { urls: [...nextUrls] }
  }

  async function setFocus(tabId: TabInput, enabled: boolean) {
    const tab = await getTargetTab(tabId)
    // 只对目标 tab 打开焦点仿真，不激活 tab、也不触碰其他仿真项
    await sendDebuggerCommand(tab.id, 'Emulation.setFocusEmulationEnabled', { enabled })
    updateEmulation(state, tab.id, (overrides) => {
      if (enabled) {
        overrides.focus = true
      } else {
        delete overrides.focus
      }
    })
    return { focus: enabled }
  }

  async function setHeaders(
    tabId: TabInput,
    headers: Array<{ name?: string; value?: unknown }> | Record<string, unknown> | null | undefined,
  ) {
    const tab = await getTargetTab(tabId)
    const normalizedHeaders = Array.isArray(headers)
      ? Object.fromEntries(
          headers
            .filter((header) => header?.name)
            .map((header) => [String(header.name), toTextValue(header.value)]),
        )
      : Object.fromEntries(
          Object.entries(headers && typeof headers === 'object' ? headers : {}).map(
            ([name, value]) => [String(name), toTextValue(value)],
          ),
        )
    await sendDebuggerCommand(tab.id, 'Network.enable', NETWORK_ENABLE_PARAMS)
    await sendDebuggerCommand(tab.id, 'Network.setExtraHTTPHeaders', {
      headers: normalizedHeaders,
    })
    updateEmulation(state, tab.id, (overrides) => {
      if (Object.keys(normalizedHeaders).length > 0) {
        // headers 只回显键名列表，不暴露值
        overrides.headers = Object.keys(normalizedHeaders)
      } else {
        delete overrides.headers
      }
    })
    return { headers: normalizedHeaders }
  }

  async function setGeo(tabId: TabInput, latitude: number, longitude: number, accuracy = 1) {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(tab.id, 'Emulation.setGeolocationOverride', {
      latitude: Number(latitude),
      longitude: Number(longitude),
      accuracy: Number(accuracy),
    })
    updateEmulation(state, tab.id, (overrides) => {
      overrides.geo = true
    })
    return { geo: { latitude, longitude, accuracy } }
  }

  async function applyMediaEmulation(
    tabId: TabInput,
    mediaType: string | null | undefined,
    featureUpdates: Record<string, string | null>,
  ) {
    const tab = await getTargetTab(tabId)
    state.session.mediaEmulation ||= new Map()
    const current = state.session.mediaEmulation.get(tab.id) || { features: {} }
    const nextMedia = mediaType === undefined ? current.media : mediaType || undefined
    const next: MediaEmulationState = {
      features: { ...current.features },
    }
    if (nextMedia !== undefined) next.media = nextMedia
    for (const [name, value] of Object.entries(featureUpdates)) {
      if (value) next.features[name] = value
      else delete next.features[name]
    }
    await sendDebuggerCommand(tab.id, 'Emulation.setEmulatedMedia', {
      ...(next.media ? { media: next.media } : {}),
      features: Object.entries(next.features).map(([name, value]) => ({ name, value })),
    })
    state.session.mediaEmulation.set(tab.id, next)
    updateEmulation(state, tab.id, (overrides) => {
      if (next.media || Object.keys(next.features).length) overrides.media = true
      else delete overrides.media
    })
    return next
  }

  async function setMedia(tabId: TabInput, media: string | null | undefined) {
    await applyMediaEmulation(tabId, undefined, { 'prefers-color-scheme': media || null })
    return { media }
  }

  async function setMediaType(tabId: TabInput, mediaType: string | null | undefined) {
    const current = await applyMediaEmulation(tabId, mediaType || null, {})
    return { mediaType: current.media || null }
  }

  async function setMediaFeature(tabId: TabInput, name: string, value: string | null | undefined) {
    const current = await applyMediaEmulation(tabId, undefined, { [name]: value || null })
    return { [name]: value || null, features: current.features }
  }

  async function setDevice(tabId: TabInput, name: string | null | undefined) {
    const tab = await getTargetTab(tabId)
    const preset = name ? getDevicePreset(name) : null
    if (name && !preset) {
      throw createCodedError(`unknown device preset: ${name}`, 'INVALID_DEVICE_PRESET')
    }
    if (preset) {
      await sendDebuggerCommand(tab.id, 'Emulation.setDeviceMetricsOverride', {
        width: preset.width,
        height: preset.height,
        deviceScaleFactor: preset.deviceScaleFactor,
        mobile: preset.mobile,
      })
    } else {
      await sendDebuggerCommand(tab.id, 'Emulation.clearDeviceMetricsOverride')
    }
    await setUserAgent(tab.id, preset?.userAgent || '')
    updateEmulation(state, tab.id, (overrides) => {
      delete overrides.viewport
      if (name) overrides.device = name
      else delete overrides.device
    })
    return { device: name || null, preset: preset || null }
  }

  function resolveHttpOrigin(raw: string): string | null {
    try {
      const parsed = new URL(raw.trim())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      return parsed.origin === 'null' ? null : parsed.origin
    } catch {
      return null
    }
  }

  function getContentSettingHandle(apiKey: string): ContentSettingHandleLike {
    const rawApi: unknown =
      contentSettingsApi ??
      (globalThis as { chrome?: { contentSettings?: unknown } }).chrome?.contentSettings
    if (!rawApi || typeof rawApi !== 'object') {
      throw createCodedError(
        'chrome.contentSettings API is unavailable; reload the autobrowser extension and grant the "contentSettings" permission',
        'CONTENT_SETTINGS_UNAVAILABLE',
        { retryable: false, details: { apiKey } },
      )
    }
    const handle = (rawApi as Record<string, unknown>)[apiKey]
    if (
      !handle ||
      typeof handle !== 'object' ||
      typeof (handle as { set?: unknown }).set !== 'function' ||
      typeof (handle as { get?: unknown }).get !== 'function'
    ) {
      throw createCodedError(
        `chrome.contentSettings.${apiKey} is unavailable; check the "contentSettings" permission and Chrome version`,
        'CONTENT_SETTINGS_UNAVAILABLE',
        { retryable: false, details: { apiKey } },
      )
    }
    const typed = handle as ContentSettingHandleLike
    return {
      set: (details) => typed.set.call(handle, details),
      get: (details) => typed.get.call(handle, details),
    }
  }

  async function queryPermissionViaPage(
    tabId: number,
    name: string,
    targetOrigin: string,
  ): Promise<{ permission: string; origin: string; state: string; setting: string }> {
    let queried: string | null = null
    try {
      const result = await evaluateInTabContext<string | null>(
        tabId,
        `navigator.permissions.query({ name: ${JSON.stringify(name)} }).then((status) => status.state)`,
      )
      queried = result.value
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw createCodedError(
        `cannot query permission ${name} on ${targetOrigin}: ${reason} (navigator.permissions.query only supports standard web permission names such as geolocation, camera, microphone, notifications, clipboard-read)`,
        'PERMISSION_QUERY_FAILED',
        { retryable: false, details: { permission: name, origin: targetOrigin } },
      )
    }
    const state = queried || 'prompt'
    return {
      permission: name,
      origin: targetOrigin,
      state,
      setting: state === 'prompt' ? 'default' : state,
    }
  }

  async function setPermission(
    tabId: TabInput,
    name: string,
    resetOrOptions: boolean | PermissionSetOptions = false,
  ) {
    const tab = await getTargetTab(tabId)
    const options: PermissionSetOptions =
      typeof resetOrOptions === 'boolean' ? { reset: resetOrOptions } : resetOrOptions
    const explicitOrigin =
      options.origin !== undefined ? resolveHttpOrigin(options.origin) : undefined
    if (options.origin !== undefined && explicitOrigin === null) {
      throw createCodedError(
        `invalid permission origin: ${options.origin} (expected an http(s) origin or URL)`,
        'INVALID_COMMAND_ARGS',
        { retryable: false, details: { field: 'origin', value: options.origin } },
      )
    }
    let tabOrigin: string | undefined
    try {
      const parsed = new URL(tab.url || '')
      tabOrigin = originFromUrl(parsed) ?? undefined
    } catch {
      // chrome:// 等无法解析的 URL 不带 origin
    }

    if (options.query && (options.reset || options.deny)) {
      throw createCodedError(
        'query cannot be combined with deny or reset',
        'INVALID_COMMAND_ARGS',
        {
          retryable: false,
        },
      )
    }
    if (options.reset && options.deny) {
      throw createCodedError(
        'permission deny and reset cannot be combined',
        'INVALID_COMMAND_ARGS',
        {
          retryable: false,
        },
      )
    }

    const spec = resolveContentSettingSpec(name)
    if (options.query) {
      const targetOrigin = explicitOrigin ?? tabOrigin
      if (!targetOrigin) {
        throw createCodedError(
          'permission query requires an http(s) origin via --origin or an http(s) page',
          'INVALID_COMMAND_ARGS',
          { retryable: false, details: { field: 'origin' } },
        )
      }
      if (spec) {
        // contentSettings.get 支持任意 primaryUrl，因此映射权限可按 --origin 跨 origin 查询
        const handle = getContentSettingHandle(spec.apiKey)
        let result: { setting: string }
        try {
          result = await handle.get({ primaryUrl: targetOrigin })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          throw createCodedError(
            `chrome.contentSettings get failed for ${spec.apiKey} on ${targetOrigin}: ${reason}`,
            'CONTENT_SETTINGS_OPERATION_FAILED',
            {
              retryable: false,
              details: { permission: name, origin: targetOrigin, apiKey: spec.apiKey },
            },
          )
        }
        const mapped = mapContentSettingState(String(result.setting || ''))
        return { permission: name, origin: targetOrigin, ...mapped }
      }
      // 非映射的 Web 权限回退到页面 navigator.permissions.query（仅反映当前页 origin）
      if (explicitOrigin && tabOrigin !== explicitOrigin) {
        throw createCodedError(
          `permission query --origin ${explicitOrigin} differs from current tab origin ${tabOrigin}; navigator.permissions.query only reads the current page origin, use --tab to switch`,
          'INVALID_COMMAND_ARGS',
          {
            retryable: false,
            details: { field: 'origin', targetOrigin: explicitOrigin, tabOrigin },
          },
        )
      }
      return await queryPermissionViaPage(tab.id, name, targetOrigin)
    }

    if (!spec) {
      // Chrome 扩展 debugger 屏蔽 Browser.setPermission；只开放映射到 contentSettings 的权限写入
      throw createCodedError(
        `unsupported permission for set: ${name}. Chrome blocks Browser.setPermission from extension debugger sessions; supported contentSettings-backed names: ${SUPPORTED_SITE_PERMISSION_NAMES.join(', ')}`,
        'INVALID_COMMAND_ARGS',
        {
          retryable: false,
          details: {
            field: 'name',
            value: name,
            allowedValues: [...SUPPORTED_SITE_PERMISSION_NAMES],
          },
        },
      )
    }

    const origin = explicitOrigin ?? tabOrigin
    if (!origin) {
      throw createCodedError(
        'set permission requires an http(s) origin via --origin or an http(s) page (never writes browser-wide content setting)',
        'INVALID_COMMAND_ARGS',
        { retryable: false, details: { field: 'origin' } },
      )
    }

    const rawSetting = options.deny ? 'block' : options.reset ? spec.resetSetting : 'allow'
    const handle = getContentSettingHandle(spec.apiKey)
    try {
      // Chrome contentSettings pattern 不允许空 path（裸 origin 会报 "Empty path."），必须带 /* 覆盖该 origin 全路径
      await handle.set({ primaryPattern: `${origin}/*`, setting: rawSetting })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw createCodedError(
        `chrome.contentSettings set failed for ${spec.apiKey} on ${origin}: ${reason}`,
        'CONTENT_SETTINGS_OPERATION_FAILED',
        {
          retryable: false,
          details: { permission: name, origin, apiKey: spec.apiKey, contentSetting: rawSetting },
        },
      )
    }

    return {
      permission: name,
      setting: options.deny ? 'denied' : options.reset ? 'default' : 'granted',
      contentSetting: rawSetting,
      origin,
    }
  }

  async function setUserAgent(
    tabId: TabInput,
    userAgent: string | null | undefined,
    hints?: UserAgentOverrideHints,
  ) {
    const tab = await getTargetTab(tabId)
    // CDP 语义：空字符串即恢复默认 UA（不传 metadata 让 UA-CH 覆盖一并复位）
    if (!userAgent) {
      await sendDebuggerCommand(tab.id, 'Emulation.setUserAgentOverride', { userAgent: '' })
    } else {
      const derived = deriveUserAgentOverrideHints(userAgent)
      const metadata = hints?.userAgentMetadata ?? derived.userAgentMetadata
      const platform = hints?.platform ?? derived.platform
      const acceptLanguage = hints?.acceptLanguage
      await sendDebuggerCommand(tab.id, 'Emulation.setUserAgentOverride', {
        userAgent,
        ...(platform ? { platform } : {}),
        ...(acceptLanguage ? { acceptLanguage } : {}),
        ...(metadata ? { userAgentMetadata: metadata } : {}),
      })
    }
    updateEmulation(state, tab.id, (overrides) => {
      if (userAgent) {
        overrides.ua = true
      } else {
        delete overrides.ua
      }
    })
    return { userAgent: userAgent || null }
  }

  async function setTimezone(tabId: TabInput, timezone: string | null | undefined) {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(tab.id, 'Emulation.setTimezoneOverride', {
      timezoneId: timezone || '',
    })
    updateEmulation(state, tab.id, (overrides) => {
      if (timezone) {
        overrides.timezone = true
      } else {
        delete overrides.timezone
      }
    })
    return { timezone: timezone || null }
  }

  async function setLocale(tabId: TabInput, locale: string | null | undefined) {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(tab.id, 'Emulation.setLocaleOverride', {
      locale: locale || '',
    })
    updateEmulation(state, tab.id, (overrides) => {
      if (locale) {
        overrides.locale = true
      } else {
        delete overrides.locale
      }
    })
    return { locale: locale || null }
  }

  async function generatePdf(tabId: TabInput, options?: PdfPrintOptions) {
    const tab = await getTargetTab(tabId)
    const result = await sendDebuggerCommand<{ data: string }>(
      tab.id,
      'Page.printToPDF',
      buildPrintToPDFParams(options ?? {}),
    )
    return {
      tabId: tab.id,
      mimeType: 'application/pdf',
      dataUrl: `data:application/pdf;base64,${result.data}`,
    }
  }

  async function clipboardRead(tabId: TabInput) {
    const tab = await getTargetTab(tabId)
    try {
      await sendDebuggerCommand(tab.id, 'Browser.setPermission', {
        permission: { name: 'clipboardReadWrite' },
        setting: 'granted',
      })
    } catch (error) {
      console.warn('clipboard read permission request failed', error)
    }

    const { value } = await evaluateInTabContext(
      tabId,
      `(() => {
        return navigator.clipboard.readText().catch(() => '');
      })()`,
    )
    return { text: value || '' }
  }

  async function clipboardWrite(tabId: TabInput, text: string) {
    const tab = await getTargetTab(tabId)
    try {
      await sendDebuggerCommand(tab.id, 'Browser.setPermission', {
        permission: { name: 'clipboardReadWrite' },
        setting: 'granted',
      })
    } catch (error) {
      console.warn('clipboard write permission request failed', error)
    }

    await evaluateInTabContext(
      tabId,
      `navigator.clipboard.writeText(${JSON.stringify(text)}).catch(() => {})`,
    )
    return { written: true, text }
  }

  async function saveState(
    tabId: TabInput,
    name: string,
    options?: { allCookies?: boolean; indexedDB?: boolean },
  ) {
    const tab = await getTargetTab(tabId)
    const cookiesResult = await sendDebuggerCommand<{ cookies?: unknown[] }>(
      tab.id,
      options?.allCookies ? 'Network.getAllCookies' : 'Network.getCookies',
      {},
    )
    const storage = await readAllLocalStorage(tab.id)
    const sessionStorage = await readAllStorage(tab.id, true)
    const savedState: SavedStateData = {
      name,
      cookies: (cookiesResult.cookies || []) as SavedStateData['cookies'],
      storage,
      sessionStorage: sessionStorage || {},
      cookiesScope: options?.allCookies ? 'profile' : 'tab',
    }
    if (options?.indexedDB) {
      const { value } = await evaluateInTabContext<IndexedDbSnapshotData | null>(
        tab.id,
        buildIndexedDbSnapshotExpression(),
      )
      if (!value || typeof value !== 'object') {
        throw new Error('indexedDB snapshot evaluation did not return snapshot data')
      }
      savedState.indexedDB = value
    }
    const savedStates = await getSavedStates()
    try {
      await storageLocalSet({
        [SAVED_STATES_STORAGE_KEY]: {
          ...savedStates,
          [name]: savedState,
        },
      })
      persistenceTracker.recordWriteSuccess(SAVED_STATES_STORAGE_KEY)
    } catch (error) {
      persistenceTracker.recordWriteFailure(SAVED_STATES_STORAGE_KEY, error)
      throw error
    }

    return {
      ...savedState,
      saved: true,
    }
  }

  async function loadState(tabId: TabInput, stateData: SavedStateData) {
    const tab = await getTargetTab(tabId)

    if (stateData.cookies && stateData.cookies.length > 0) {
      for (const cookie of stateData.cookies) {
        if (cookie.partitionKeyOpaque) {
          throw new Error(
            `cannot restore cookie ${cookie.name}: opaque partition key cannot be reconstructed`,
          )
        }
        const params: Record<string, unknown> = { name: cookie.name, value: cookie.value }
        for (const field of [
          'path',
          'secure',
          'httpOnly',
          'sameSite',
          'priority',
          'sameParty',
          'sourceScheme',
          'sourcePort',
          'partitionKey',
        ] as const) {
          if (cookie[field] !== undefined) params[field] = cookie[field]
        }
        if (cookie.domain?.startsWith('.')) {
          params.domain = cookie.domain
          if (cookie.url) params.url = cookie.url
        } else if (cookie.url) {
          params.url = cookie.url
        } else if (cookie.domain) {
          // 不传 domain 才能保留 host-only 作用域；IPv6 URL 必须带方括号。
          const host =
            cookie.domain.includes(':') && !cookie.domain.startsWith('[')
              ? `[${cookie.domain}]`
              : cookie.domain
          const url = new URL(`${cookie.secure ? 'https' : 'http'}://${host}`)
          url.pathname = cookie.path || '/'
          params.url = url.href
        }
        if (cookie.session !== true && typeof cookie.expires === 'number' && cookie.expires > 0) {
          params.expires = cookie.expires
        }
        try {
          const result = await sendDebuggerCommand<{ success?: boolean }>(
            tab.id,
            'Network.setCookie',
            params,
          )
          if (result?.success === false) throw new Error('Network.setCookie returned success:false')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new Error(`cannot restore cookie ${cookie.name}: ${message}`)
        }
      }
    }

    if (stateData.storage) {
      for (const [key, value] of Object.entries(stateData.storage)) {
        await evaluateInTabContext(
          tab.id,
          `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`,
        )
      }
    }

    if (stateData.sessionStorage) {
      for (const [key, value] of Object.entries(stateData.sessionStorage)) {
        await evaluateInTabContext(
          tab.id,
          `sessionStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)})`,
        )
      }
    }

    if (stateData.indexedDB) {
      const { value } = await evaluateInTabContext<IndexedDbRestoreResult | null>(
        tab.id,
        buildIndexedDbRestoreExpression(stateData.indexedDB),
      )
      if (value) return { loaded: true, name: stateData.name, indexedDB: value }
    }

    return { loaded: true, name: stateData.name }
  }

  async function loadStateByName(tabId: TabInput, name: string) {
    const savedStates = await getSavedStates()
    const savedState = savedStates[name]
    if (!savedState) {
      throw new Error(`saved state not found: ${name}`)
    }

    return await loadState(tabId, savedState)
  }

  async function handleDialog(tabId: TabInput, accept: boolean, promptText?: string) {
    const tab = await getTargetTab(tabId)

    try {
      await sendDebuggerCommand(
        tab.id,
        'Page.handleJavaScriptDialog',
        {
          accept,
          promptText: accept ? promptText || '' : undefined,
        },
        undefined,
        DIALOG_HANDLE_TIMEOUT_MS,
        { recoverOnDeadline: false },
      )
      const openDialog = state.session.dialogs.get(tab.id)
      state.session.dialogs.delete(tab.id)
      if (openDialog) {
        state.session.lastDialog = {
          tabId: tab.id,
          type: openDialog.type,
          message: openDialog.message,
          handledBy: 'dialog-command',
          accepted: accept,
          openedAt: openDialog.openedAt,
          handledAt: new Date().toISOString(),
        }
      }
      return { handled: true, accepted: accept }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      if (errorMessage.toLowerCase().includes('no dialog')) {
        return { handled: false, reason: 'no dialog opened' }
      }

      throw error
    }
  }

  function resolveDialogTab(tabInput?: TabInput): number | null {
    if (typeof tabInput === 'number') {
      return tabInput
    }
    if (typeof tabInput === 'string') {
      return state.targeting.tabIdsByHandle.get(tabInput) ?? null
    }
    return state.targeting.targetTabId
  }

  function getDialogStatus(tabInput?: TabInput): Record<string, unknown> {
    const tabId = resolveDialogTab(tabInput)
    const openDialog = tabId !== null ? state.session.dialogs.get(tabId) : undefined

    if (!openDialog) {
      return {
        open: false,
        type: null,
        message: null,
        defaultPrompt: null,
        url: null,
        openedAt: null,
        lastDialog: state.session.lastDialog,
      }
    }

    return {
      ...openDialog,
      lastDialog: state.session.lastDialog,
    }
  }

  function getDialogAutoAccept(): boolean {
    return state.session.dialogAutoAccept !== false
  }

  function setDialogAutoAccept(enabled: boolean): { autoAccept: boolean; note: string } {
    // 不持久化：扩展重启后回到默认 true，命令返回里说明即可
    state.session.dialogAutoAccept = enabled
    return {
      autoAccept: enabled,
      note: 'dialogAutoAccept is a runtime-only setting; it resets to true when the extension restarts',
    }
  }

  return {
    clipboardRead,
    clipboardWrite,
    cookiesClear,
    cookiesDelete,
    cookiesGet,
    cookiesSet,
    generatePdf,
    getDialogAutoAccept,
    getDialogStatus,
    handleDialog,
    loadState,
    loadStateByName,
    saveState,
    setDialogAutoAccept,
    setFocus,
    setGeo,
    setHeaders,
    setLocale,
    setMedia,
    setDevice,
    setMediaType,
    setMediaFeature,
    setOffline,
    setPermission,
    setTimezone,
    setUserAgent,
    setViewport,
    storageClear,
    storageDelete,
    storageGet,
    storageSet,
    setBlockedUrls,
    setCache,
    setNetwork,
  }
}
