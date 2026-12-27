/**
 * Chrome 原生标签组（chrome.tabGroups.Color）的共享纯常量与归一化工具。
 * CLI、协议校验与扩展域共用同一份颜色白名单，避免各处重复列举。
 */

export const TAB_GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
] as const

/** 大小写不敏感地归一化标签组颜色；不在白名单内（或非字符串）返回 null。 */
export function normalizeGroupColor(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (TAB_GROUP_COLORS as readonly string[]).includes(normalized) ? normalized : null
}
