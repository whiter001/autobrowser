/**
 * HAR capture 的共享契约类型与默认值。
 *
 * 独立为叶子模块，避免 network-capture.ts 与 network-body.ts 互相 import。
 */
export const DEFAULT_HAR_MAX_BODY_BYTES = 256 * 1024

export interface HarCapture {
  id: string
  tabId: number | null
  startedAt: string | null
  maxRequests: number | null
  maxBodyBytes: number | null
  includePattern: string | null
  excludePattern: string | null
  pending: Set<Promise<void>>
}
