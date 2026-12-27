import { isRecord } from '../../src/core/record.js'
import { createCodedError } from './errors.js'

/**
 * 只读代理查询域：通过 chrome.proxy.settings.get 读取当前代理配置与控制权归属。
 *
 * 本域只提供 get()，刻意不暴露 set/clear，也不在扩展里写代理配置。
 */
export interface ProxyDomainApi {
  getSettings: () => Promise<{ value: chrome.proxy.ProxyConfig; levelOfControl: string }>
  getAllExtensions: () => Promise<chrome.management.ExtensionInfo[]>
}

export interface ProxyServerSummary {
  host: string
  port: number | null
  scheme: string
}

export interface ProxyRulesSummary {
  singleProxy?: ProxyServerSummary
  proxyForHttp?: ProxyServerSummary
  proxyForHttps?: ProxyServerSummary
  proxyForFtp?: ProxyServerSummary
  fallbackProxy?: ProxyServerSummary
  bypassList?: string[]
}

export interface ProxyPacScriptSummary {
  url: string | null
  hasData: boolean
  dataLength: number
  mandatory: boolean
}

export interface ProxyCapableExtension {
  id: string
  name: string
  version: string
  enabled: true
}

export interface ProxyDomainResult {
  levelOfControl: string
  mode: string
  hasRules: boolean
  rules: ProxyRulesSummary | null
  pacScript: ProxyPacScriptSummary | null
  proxyCapableExtensions: ProxyCapableExtension[] | null
  note: string
}

export interface ProxyDomain {
  get: () => Promise<ProxyDomainResult>
}

export interface ProxyDomainOptions {
  /** 注入测试用 chrome-like 对象，避免触碰全局 chrome。 */
  root?: unknown
  /** 显式指定 bridge 自身扩展 id，用于从候选列表里排除自身。 */
  selfId?: string
}

type RawProxySettingsGetter = (details: Record<string, never>) => Promise<{
  value: chrome.proxy.ProxyConfig
  levelOfControl: string
}>

type RawExtensionsGetter = () => Promise<unknown>

/**
 * 默认 chrome.proxy API 工厂。
 *
 * root 可注入测试对象（不动 globalThis.chrome）；缺少 proxy.settings.get 抛
 * PROXY_UNAVAILABLE，让 agent 知道是扩展还没拿到 proxy 权限。
 */
export function requireProxyApi(root?: unknown): ProxyDomainApi {
  const source = root !== undefined ? root : typeof chrome === 'undefined' ? undefined : chrome
  const proxy = isRecord(source) ? source['proxy'] : undefined
  const settings = isRecord(proxy) ? proxy['settings'] : undefined
  const get = isRecord(settings) ? settings['get'] : undefined
  if (typeof get !== 'function') {
    throw createCodedError(
      'the proxy API is unavailable: the extension does not hold the "proxy" permission',
      'PROXY_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "proxy" permission, then retry proxy get.',
        details: { permission: 'proxy' },
      },
    )
  }

  const management = isRecord(source) ? source['management'] : undefined
  const getAll = isRecord(management) ? management['getAll'] : undefined

  return {
    getSettings: async () => await (get as RawProxySettingsGetter).call(settings, {}),
    getAllExtensions: async () => {
      if (typeof getAll !== 'function') {
        throw new Error('management.getAll is unavailable')
      }
      const result: unknown = await (getAll as RawExtensionsGetter).call(management)
      if (!Array.isArray(result)) {
        throw new Error('management.getAll returned an unexpected shape')
      }
      return result as chrome.management.ExtensionInfo[]
    },
  }
}

/** 安全读取 root.runtime.id；缺失或类型不符时返回空串。 */
function readSelfId(root: unknown): string {
  if (!isRecord(root)) return ''
  const runtime = root['runtime']
  if (!isRecord(runtime)) return ''
  const id = runtime['id']
  return typeof id === 'string' ? id : ''
}

function summarizeServer(server: unknown): ProxyServerSummary | null {
  if (!isRecord(server)) return null
  const host = server['host']
  if (typeof host !== 'string') return null
  const port = server['port']
  const scheme = server['scheme']
  return {
    host,
    port: typeof port === 'number' ? port : null,
    scheme: typeof scheme === 'string' ? scheme : 'http',
  }
}

function summarizeRules(rules: unknown): { rules: ProxyRulesSummary | null; hasRules: boolean } {
  if (!isRecord(rules)) return { rules: null, hasRules: false }
  const singleProxy = summarizeServer(rules['singleProxy'])
  const proxyForHttp = summarizeServer(rules['proxyForHttp'])
  const proxyForHttps = summarizeServer(rules['proxyForHttps'])
  const proxyForFtp = summarizeServer(rules['proxyForFtp'])
  const fallbackProxy = summarizeServer(rules['fallbackProxy'])
  const bypassList = Array.isArray(rules['bypassList'])
    ? rules['bypassList'].filter((entry): entry is string => typeof entry === 'string')
    : []
  const summary: ProxyRulesSummary = {
    ...(singleProxy ? { singleProxy } : {}),
    ...(proxyForHttp ? { proxyForHttp } : {}),
    ...(proxyForHttps ? { proxyForHttps } : {}),
    ...(proxyForFtp ? { proxyForFtp } : {}),
    ...(fallbackProxy ? { fallbackProxy } : {}),
    ...(bypassList.length > 0 ? { bypassList } : {}),
  }
  const hasRules = Object.keys(summary).length > 0
  return { rules: hasRules ? summary : null, hasRules }
}

/**
 * PAC 脚本只返回摘要，不回显 pac.data 原始源码：PAC 脚本可能很大且可能包含内网域名或代理地址，
 * 放进命令回执会膨胀输出并泄漏内网配置。需要源码请直接查看对应 PAC URL 或浏览器策略。
 */
function summarizePacScript(pacScript: unknown): ProxyPacScriptSummary | null {
  if (!isRecord(pacScript)) return null
  const url = pacScript['url']
  const data = pacScript['data']
  return {
    url: typeof url === 'string' ? url : null,
    hasData: typeof data === 'string' && data.length > 0,
    dataLength: typeof data === 'string' ? data.length : 0,
    mandatory: pacScript['mandatory'] === true,
  }
}

/** 按 levelOfControl 给出英文解读，帮助 agent 判断谁在控制代理。 */
function describeLevelOfControl(levelOfControl: string): string {
  switch (levelOfControl) {
    case 'controlled_by_other_extensions':
      return 'Proxy settings are controlled by another extension; Chrome does not report which one. proxyCapableExtensions lists enabled extensions declaring the "proxy" permission as candidates.'
    case 'controlled_by_this_extension':
      return 'levelOfControl is controlled_by_this_extension; autobrowser never writes proxy settings.'
    case 'not_controllable':
      return 'Proxy settings are not controllable by extensions (likely enforced by system or enterprise policy).'
    default:
      return 'Proxy settings are readable and not currently overridden by another extension; autobrowser only reads them.'
  }
}

function proxyReadFailed(reason: string) {
  return createCodedError('failed to read chrome proxy settings', 'PROXY_READ_FAILED', {
    suggestedAction:
      'Confirm the "proxy" permission is granted and no browser policy blocks reading proxy settings, then retry manually.',
    details: { reason },
  })
}

/**
 * 创建只读代理查询域。
 *
 * api 省略时惰性走 requireProxyApi(options.root)，未调用 get() 前不会因权限缺失抛错。
 */
export function createProxyDomain(
  api?: ProxyDomainApi,
  options: ProxyDomainOptions = {},
): ProxyDomain {
  let cachedApi: ProxyDomainApi | undefined = api
  const resolveApi = (): ProxyDomainApi => {
    if (cachedApi) return cachedApi
    cachedApi = requireProxyApi(options.root)
    return cachedApi
  }
  const resolveRoot = (): unknown => {
    if (options.root !== undefined) return options.root
    return typeof chrome === 'undefined' ? undefined : chrome
  }
  const resolveSelfId = (): string =>
    options.selfId !== undefined ? options.selfId : readSelfId(resolveRoot())

  return {
    get: async () => {
      let raw: unknown
      try {
        raw = await resolveApi().getSettings()
      } catch (error) {
        if (isRecord(error) && typeof error['code'] === 'string') throw error
        const reason =
          error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : 'unknown error'
        throw proxyReadFailed(reason)
      }

      if (!isRecord(raw) || !isRecord(raw['value'])) {
        throw proxyReadFailed('unexpected proxy settings shape')
      }
      const value = raw['value']
      const levelOfControl =
        typeof raw['levelOfControl'] === 'string' ? raw['levelOfControl'] : 'unknown'
      const mode = typeof value['mode'] === 'string' ? value['mode'] : 'unknown'
      const { rules, hasRules } = summarizeRules(value['rules'])
      const pacScript = summarizePacScript(value['pacScript'])

      // Chrome 不返回具体是哪个扩展控制了代理，只能列出已启用、声明了 proxy 权限且
      // 不是 bridge 自身的候选扩展供人工判断；查询失败时为 null（未知），区别于空数组。
      let proxyCapableExtensions: ProxyCapableExtension[] | null = null
      try {
        const extensions = await resolveApi().getAllExtensions()
        const selfId = resolveSelfId()
        proxyCapableExtensions = extensions
          .filter((extension) => extension.enabled === true)
          .filter((extension) => typeof extension.id === 'string' && extension.id !== selfId)
          .filter(
            (extension) =>
              Array.isArray(extension.permissions) && extension.permissions.includes('proxy'),
          )
          .map((extension) => ({
            id: extension.id,
            name: extension.name ?? '',
            version: extension.version ?? '',
            enabled: true as const,
          }))
      } catch {
        proxyCapableExtensions = null
      }

      return {
        levelOfControl,
        mode,
        hasRules,
        rules,
        pacScript,
        proxyCapableExtensions,
        note: describeLevelOfControl(levelOfControl),
      }
    },
  }
}
