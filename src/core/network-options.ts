/**
 * 网络仿真与路由资源类型常量：CLI、协议校验与扩展共享的合法取值与规范化辅助。
 * 值域严格对齐 CDP：connectionType 为全小写枚举，Payload.resourceType 为 PascalCase/缩写。
 */

/** 当前生效的网络限速条件（不含默认项时上层不写入覆盖摘要）。 */
export interface NetworkConditionValues {
  latency: number
  downloadThroughput: number
  uploadThroughput: number
  connectionType?: string
}

/** set network 的部分更新补丁：只合并显式给出的字段，避免布尔 false 被真值判断丢掉。 */
export interface NetworkConditionsPatch {
  offline?: boolean
  latency?: number
  downloadThroughput?: number
  uploadThroughput?: number
  connectionType?: string
  bypassServiceWorker?: boolean
  reset?: boolean
}

export const NETWORK_CONNECTION_TYPES = [
  'none',
  'cellular2g',
  'cellular3g',
  'cellular4g',
  'bluetooth',
  'ethernet',
  'wifi',
  'wimax',
  'other',
] as const

const CONNECTION_TYPE_SET: ReadonlySet<string> = new Set(NETWORK_CONNECTION_TYPES)

/** 大小写不敏感匹配 CDP Network.ConnectionType；未命中返回 undefined。 */
export function matchNetworkConnectionType(value: string): string | undefined {
  const normalized = value.trim().toLowerCase()
  return CONNECTION_TYPE_SET.has(normalized) ? normalized : undefined
}

export const NETWORK_RESOURCE_TYPES = [
  'Document',
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'TextTrack',
  'XHR',
  'Fetch',
  'EventSource',
  'WebSocket',
  'Manifest',
  'SignedExchange',
  'Ping',
  'CSPViolationReport',
  'Preflight',
  'Other',
] as const

const RESOURCE_TYPE_BY_LOWER: ReadonlyMap<string, string> = new Map(
  NETWORK_RESOURCE_TYPES.map((type) => [type.toLowerCase(), type]),
)

/** 大小写不敏感匹配 CDP payload.resourceType，返回 CANONICAL 大小写值。 */
export function matchNetworkResourceType(value: string): string | undefined {
  const normalized = value.trim().toLowerCase()
  return RESOURCE_TYPE_BY_LOWER.get(normalized)
}
