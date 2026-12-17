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
