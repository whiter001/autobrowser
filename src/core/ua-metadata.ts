/**
 * 从 user-agent 字符串推导 UA Client Hints 与 navigator.platform 覆盖参数。
 * 纯同构逻辑：CLI、relay 与扩展均可复用，不依赖浏览器或 Node API。
 */

export interface UserAgentBrand {
  brand: string
  version: string
}

export interface UserAgentMetadata {
  brands: UserAgentBrand[]
  fullVersionList?: UserAgentBrand[]
  platform: string
  platformVersion: string
  architecture: string
  model: string
  mobile: boolean
}

export interface UserAgentOverrideHints {
  platform?: string
  acceptLanguage?: string
  userAgentMetadata?: UserAgentMetadata
}

/** 把点分版本串补到指定段数；已经是或超过目标段数时保持原样。 */
function padVersion(version: string, targetParts: number): string {
  const segments = version.split('.').filter((segment) => segment.length > 0)
  while (segments.length < targetParts) {
    segments.push('0')
  }
  return segments.join('.')
}

function firstVersionMatch(userAgent: string, pattern: RegExp): string | undefined {
  return userAgent.match(pattern)?.[1]
}

function derivePlatformHints(userAgent: string): {
  metadataPlatform: string
  platformVersion: string
  navigatorPlatform: string
  model: string
  architecture: string
  mobile: boolean
} {
  const iosMatch = userAgent.match(/(?:iPhone )?OS (\d+(?:_\d+)*) like Mac OS X/)
  if (userAgent.includes('iPhone') || userAgent.includes('iPad') || iosMatch !== null) {
    const isIPad = userAgent.includes('iPad') && !userAgent.includes('iPhone')
    const navigatorPlatform = isIPad ? 'iPad' : 'iPhone'
    const iosVersion = iosMatch?.[1]?.replaceAll('_', '.')
    return {
      metadataPlatform: 'iOS',
      platformVersion: iosVersion ? padVersion(iosVersion, 3) : '',
      navigatorPlatform,
      model: navigatorPlatform,
      architecture: 'arm',
      mobile: true,
    }
  }

  const androidVersion = firstVersionMatch(userAgent, /Android\s+(\d+(?:\.\d+)*)/)
  if (androidVersion !== undefined) {
    return {
      metadataPlatform: 'Android',
      platformVersion: padVersion(androidVersion, 3),
      navigatorPlatform: 'Linux armv81',
      model: extractAndroidModel(userAgent),
      architecture: 'arm',
      mobile: userAgent.includes('Mobile'),
    }
  }

  const windowsVersion = firstVersionMatch(userAgent, /Windows NT (\d+(?:\.\d+)*)/)
  if (windowsVersion !== undefined) {
    return {
      metadataPlatform: 'Windows',
      platformVersion: padVersion(windowsVersion, 3),
      navigatorPlatform: 'Win32',
      model: '',
      architecture: 'x86',
      mobile: false,
    }
  }

  const macVersion = firstVersionMatch(userAgent, /Mac OS X (\d+(?:_\d+)*)/)
  if (macVersion !== undefined) {
    return {
      metadataPlatform: 'macOS',
      platformVersion: padVersion(macVersion.replaceAll('_', '.'), 3),
      navigatorPlatform: 'MacIntel',
      model: '',
      architecture: 'x86',
      mobile: false,
    }
  }

  return {
    metadataPlatform: 'Linux',
    platformVersion: '',
    navigatorPlatform: 'Linux x86_64',
    model: '',
    architecture: 'x86',
    mobile: userAgent.includes('Mobile'),
  }
}

/** Android UA 里 `Android <ver>;` 之后、`Build/` 或 `)` 之前的一段是机型名。 */
function extractAndroidModel(userAgent: string): string {
  const match = userAgent.match(/Android\s+[^;)]+;\s*([^)]*)/)
  const segment = match?.[1]
  if (segment === undefined) {
    return ''
  }
  const buildIndex = segment.indexOf(' Build/')
  const beforeBuild = buildIndex >= 0 ? segment.slice(0, buildIndex) : segment
  return beforeBuild.trim()
}

const CHROMIUM_TOKEN_PATTERN = /(HeadlessChrome|Chrome|Chromium)\/(\d+(?:\.\d+)*)/
const EDGE_TOKEN_PATTERN = /Edg\/(\d+(?:\.\d+)*)/

/**
 * 推导与给定 UA 一致的 UA Client Hints 与 navigator.platform。
 * 不像浏览器 UA 的字符串（如自定义 `My Agent 1.0`）返回空对象，保持只覆盖 userAgent 的旧行为。
 */
export function deriveUserAgentOverrideHints(userAgent: string): {
  platform?: string
  userAgentMetadata?: UserAgentMetadata
} {
  if (!userAgent || !/Mozilla\/|Chrome\/|Safari\/|Firefox\/|Edg\//.test(userAgent)) {
    return {}
  }

  const chromium = userAgent.match(CHROMIUM_TOKEN_PATTERN)
  const edge = userAgent.match(EDGE_TOKEN_PATTERN)
  const brands: UserAgentBrand[] = []
  const fullVersionList: UserAgentBrand[] = []

  if (chromium !== null) {
    const token = chromium[1]!
    const version = chromium[2]!
    const major = version.split('.')[0]!
    const fullVersion = padVersion(version, 4)
    brands.push({ brand: 'Chromium', version: major })
    fullVersionList.push({ brand: 'Chromium', version: fullVersion })
    // 纯 Chromium 不额外声明 Google Chrome；Chrome/HeadlessChrome 才补 Google Chrome brand
    if (token !== 'Chromium') {
      brands.push({ brand: 'Google Chrome', version: major })
      fullVersionList.push({ brand: 'Google Chrome', version: fullVersion })
    }
    if (edge !== null) {
      const edgeVersion = edge[1]!
      const edgeMajor = edgeVersion.split('.')[0]!
      brands.push({ brand: 'Microsoft Edge', version: edgeMajor })
      fullVersionList.push({ brand: 'Microsoft Edge', version: padVersion(edgeVersion, 4) })
    }
  }

  const platformHints = derivePlatformHints(userAgent)
  const userAgentMetadata: UserAgentMetadata = {
    brands,
    fullVersionList,
    platform: platformHints.metadataPlatform,
    platformVersion: platformHints.platformVersion,
    architecture: platformHints.architecture,
    model: platformHints.model,
    mobile: platformHints.mobile,
  }

  return {
    platform: platformHints.navigatorPlatform,
    userAgentMetadata,
  }
}
