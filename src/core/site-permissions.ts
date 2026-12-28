/**
 * 站点权限名到 chrome.contentSettings 内容类型的映射。
 *
 * 背景：Chrome 出于扩展安全限制在扩展 chrome.debugger 通道上屏蔽 Browser.setPermission /
 * Browser.grantPermissions（返回 wasn't found），而 chrome.contentSettings 是扩展管理按 origin 站点权限的正式 API。
 * 注意 contentSettings.clear() 会清空本扩展设置的所有规则（无按 pattern 清除参数），因此单 origin --reset
 * 改为把该类型的 setting 设回默认值（ask 或 allow），避免误删其它站点规则。
 * 纯同构模块，只放常量与纯函数。
 */

export type ContentSettingApiKey =
  | 'location'
  | 'camera'
  | 'microphone'
  | 'notifications'
  | 'clipboard'
  | 'popups'
  | 'javascript'
  | 'images'
  | 'automaticDownloads'
  | 'cookies'

export interface SitePermissionContentSettingSpec {
  apiKey: ContentSettingApiKey
  /** 单 origin --reset 写回的默认 setting（不用 clear 以免清空扩展其它规则）。 */
  resetSetting: 'ask' | 'allow'
  /** Web 权限侧（navigator.permissions.query）的典型状态，供 help 与说明参考。 */
  defaultState: 'prompt' | 'default'
}

interface SpecEntry extends SitePermissionContentSettingSpec {
  /** 用户可传入的规范名（推荐写在错误提示与文档里）。 */
  canonicalName: string
  aliases: readonly string[]
}

const SPEC_ENTRIES: readonly SpecEntry[] = [
  {
    apiKey: 'location',
    canonicalName: 'geolocation',
    aliases: ['geolocation', 'location'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'camera',
    canonicalName: 'camera',
    aliases: ['camera'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'microphone',
    canonicalName: 'microphone',
    aliases: ['microphone'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'notifications',
    canonicalName: 'notifications',
    aliases: ['notifications', 'notification'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'clipboard',
    canonicalName: 'clipboard',
    aliases: ['clipboard', 'clipboard-read', 'clipboardReadWrite'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'popups',
    canonicalName: 'popups',
    aliases: ['popups', 'popup'],
    resetSetting: 'allow',
    defaultState: 'default',
  },
  {
    apiKey: 'javascript',
    canonicalName: 'javascript',
    aliases: ['javascript'],
    resetSetting: 'allow',
    defaultState: 'default',
  },
  {
    apiKey: 'images',
    canonicalName: 'images',
    aliases: ['images', 'image'],
    resetSetting: 'allow',
    defaultState: 'default',
  },
  {
    apiKey: 'automaticDownloads',
    canonicalName: 'automaticDownloads',
    aliases: ['automaticdownloads', 'automatic-downloads'],
    resetSetting: 'ask',
    defaultState: 'prompt',
  },
  {
    apiKey: 'cookies',
    canonicalName: 'cookies',
    aliases: ['cookies', 'cookie'],
    resetSetting: 'allow',
    defaultState: 'default',
  },
]

const SPEC_BY_ALIAS: ReadonlyMap<string, SitePermissionContentSettingSpec> = new Map(
  SPEC_ENTRIES.flatMap((entry) =>
    entry.aliases.map((alias): [string, SitePermissionContentSettingSpec] => [
      alias.toLowerCase(),
      {
        apiKey: entry.apiKey,
        resetSetting: entry.resetSetting,
        defaultState: entry.defaultState,
      },
    ]),
  ),
)

/** 支持的规范权限名列表（用于参数错误提示，不含别名以免冗长）。 */
export const SUPPORTED_SITE_PERMISSION_NAMES: readonly string[] = SPEC_ENTRIES.map(
  (entry) => entry.canonicalName,
)

export function resolveContentSettingSpec(
  name: string,
): SitePermissionContentSettingSpec | undefined {
  return SPEC_BY_ALIAS.get(name.trim().toLowerCase())
}

/** 把 contentSettings 原始值（allow/block/ask/...）映射为权限语义与状态。 */
export function mapContentSettingState(contentSettingValue: string): {
  contentSetting: string
  state: string
  setting: string
} {
  if (contentSettingValue === 'allow') {
    return { contentSetting: contentSettingValue, state: 'granted', setting: 'granted' }
  }
  if (contentSettingValue === 'block') {
    return { contentSetting: contentSettingValue, state: 'denied', setting: 'denied' }
  }
  if (contentSettingValue === 'ask') {
    return { contentSetting: contentSettingValue, state: 'prompt', setting: 'default' }
  }
  return {
    contentSetting: contentSettingValue,
    state: contentSettingValue,
    setting: contentSettingValue,
  }
}
