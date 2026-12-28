/**
 * Cookie 读写扩展参数与枚举常量：CLI、协议校验与扩展域共享，避免同一白名单多处漂移。
 * 纯同构模块，不依赖 DOM / Node / chrome API。
 */

export const COOKIE_SAME_SITE_VALUES = ['Strict', 'Lax', 'None'] as const
export type CookieSameSite = (typeof COOKIE_SAME_SITE_VALUES)[number]

export function matchCookieSameSite(value: string): CookieSameSite | undefined {
  const normalized = value.trim().toLowerCase()
  return COOKIE_SAME_SITE_VALUES.find((item) => item.toLowerCase() === normalized)
}

export interface CookieSetOptions {
  domain?: string
  path?: string
  url?: string
  /** Unix 秒（浮点或整数均可，CDP 接受秒级时间戳）。 */
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: CookieSameSite
  partitionKey?: {
    topLevelSite: string
    hasCrossSiteAncestor?: boolean
  }
}
