interface HarSortableRecord {
  id?: string | null
  requestId?: string | null
  startedAt?: string | null
}

interface HarPayload extends Record<string, unknown> {
  log: {
    version: string
    creator: {
      name: string
      version: string
    }
    entries: Array<Record<string, unknown>>
  }
}

export const HAR_LOG_VERSION = '1.2'
export const HAR_CREATOR = {
  name: 'autobrowser',
  version: '0.1.0',
} as const

/** HAR 抓取未显式限制时的最多请求条数；CLI 解析、relay 与扩展共享。 */
export const DEFAULT_HAR_MAX_REQUESTS = 1000
/** 单条响应体进入 HAR 的默认字节上限（256KiB）；CLI 解析、relay 与扩展共享。 */
export const DEFAULT_HAR_MAX_BODY_BYTES = 256 * 1024

function toStartedAtTimestamp(value: string | null | undefined): number {
  const parsed = Date.parse(String(value || ''))
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY
}

/**
 * HAR 条目排序：先按 startedAt 升序，时间相同时用 id 兜底，
 * 保证同一批请求的导出顺序在多进程下也稳定。
 */
export function compareHarRecords(left: HarSortableRecord, right: HarSortableRecord): number {
  const leftStartedAt = toStartedAtTimestamp(left.startedAt)
  const rightStartedAt = toStartedAtTimestamp(right.startedAt)

  if (leftStartedAt !== rightStartedAt) {
    return leftStartedAt - rightStartedAt
  }

  const leftId = String(left.id || left.requestId || '')
  const rightId = String(right.id || right.requestId || '')
  return leftId.localeCompare(rightId)
}

/**
 * 把已收集的条目包装成标准 HAR 1.2 载荷。
 */
export function buildHarPayload(entries: Iterable<Record<string, unknown>>): HarPayload {
  return {
    log: {
      version: HAR_LOG_VERSION,
      creator: HAR_CREATOR,
      entries: Array.from(entries),
    },
  }
}
