/**
 * 按站点清理浏览数据的共享纯逻辑（协议校验器、CLI 与扩展域共用，禁止引入 node/bun/扩展依赖）。
 *
 * 白名单刻意排除 history、formData、downloads、passwords 等类型：
 * chrome.browsingData.RemovalOptions.origins 对这些类型不支持按 origin 过滤，
 * 允许它们会把「按站点清理」变成「清空整台浏览器历史/表单/密码」，因此在共享层物理排除。
 */

export const BROWSING_DATA_TYPES = [
  'cookies',
  'cache',
  'localStorage',
  'indexedDB',
  'cacheStorage',
  'serviceWorkers',
] as const

export type BrowsingDataType = (typeof BROWSING_DATA_TYPES)[number]

/**
 * 规范化 origin：只接受 http(s) URL，解析失败或其它协议返回 null。
 * 成功时返回 URL.origin（去掉路径、query、hash 与末尾斜杠）。
 */
export function normalizeBrowsingDataOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

/**
 * 校验并去重清理类型：必须是非空数组，每项 trim 后都在白名单内。
 * 非法输入返回 null，合法时按原顺序去重返回 string[]。
 */
export function normalizeBrowsingDataTypes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return null
    const trimmed = item.trim()
    if (!trimmed) return null
    if (!(BROWSING_DATA_TYPES as readonly string[]).includes(trimmed)) return null
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}
