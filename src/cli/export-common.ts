import { isRecord } from './client.js'

/** 页代次：非正数或非有限数按缺失处理。 */
export function normalizePageEpoch(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null
}

/**
 * 记录对象：只做普通对象判定。
 * 这里刻意用 CLI 侧的 isRecord（不排除数组），与既有导出语义保持一致。
 */
export function toRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? (value as Record<string, unknown>) : null
}

/** JSONL 导出内容：每行一条记录，末尾补一个换行。 */
export function buildJsonlContent(records: Array<Record<string, unknown>>): {
  content: string
  recordCount: number
} {
  return {
    content: `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    recordCount: records.length,
  }
}
