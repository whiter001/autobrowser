/**
 * 带扩展错误码的 Error 结构。
 *
 * 独立为叶子模块，避免 errors.ts 与 types.ts 互相 import 形成循环依赖。
 */
export interface ErrorWithCode extends Error {
  code?: string
  retryable?: boolean
  details?: unknown
  suggestedAction?: string
  ref?: string
  expectedPageEpoch?: number
  currentPageEpoch?: number
  /** 页面求值异常是否带运行期调用栈；false 表示脚本在编译期就被拒绝，尚未执行 */
  hasRuntimeStack?: boolean
}
