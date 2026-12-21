/**
 * HAR capture 的共享契约类型与默认值；默认值定义统一在 src/core/har.ts。
 *
 * 独立为叶子模块，避免 network-capture.ts 与 network-body.ts 互相 import。
 */
export { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../../src/core/har.js'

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
