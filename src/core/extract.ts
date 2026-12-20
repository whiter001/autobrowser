/**
 * extract 页面脚本与 CLI 共享的数据契约。
 *
 * 放在 src/core 是因为页面脚本 helper（extension/background/extract-page-helper.ts）
 * 与 Node 侧结果解析（src/node/extract.ts）都要引用同一组类型与错误上限。
 */

/** 质量报告里 errors 的上限；超出部分只累加 totalErrorCount。 */
export const EXTRACT_MAX_ERRORS = 20

export type ExtractFieldType = 'text' | 'string' | 'number' | 'boolean' | 'url' | 'html'

export interface ExtractPageFieldSpec {
  /** 省略时直接在 item 根元素上取值。 */
  selector?: string
  /** 存在时读取该属性，而不是 innerText/textContent。 */
  attr?: string
  type: ExtractFieldType
  required: boolean
}

export interface ExtractPageInput {
  itemSelector: string
  fields: Record<string, ExtractPageFieldSpec>
  limit: number
}

export interface ExtractFieldError {
  /** 0 起始的行号，对应 item 在匹配结果中的位置。 */
  rowIndex: number
  field: string
  code: 'FIELD_REQUIRED_MISSING' | 'FIELD_TYPE_INVALID'
  message: string
}

export interface ExtractPageResult {
  matchedCount: number
  scannedCount: number
  invalidCount: number
  items: Record<string, unknown>[]
  missingFields: Record<string, number>
  errors: ExtractFieldError[]
  totalErrorCount: number
}
