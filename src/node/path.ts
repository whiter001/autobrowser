import { isRecord } from '../core/record.js'

export interface DotPathOptions {
  /** 路径分段策略：preserve 原样保留每段；trim-and-drop-empty 先 trim 再丢弃空段。 */
  segmentMode: 'preserve' | 'trim-and-drop-empty'
  /** 是否只接受对象自有属性（不穿透原型链）。 */
  ownOnly: boolean
}

/**
 * 按点路径逐段读取值，取不到时返回 undefined。
 *
 * quality 与 collect 的路径语义不同（是否 trim/过滤空段、是否只看自有属性），
 * 这里用参数保留各自原有行为，遍历与数组下标规则共用同一实现。
 * 字符串参数按点拆分；数组参数跳过拆分，单段里的点不会被二次拆开。
 * 两种形式都按 segmentMode 处理分段：trim-and-drop-empty 对已拆分后的段统一清洗。
 */
export function readDotPath(
  value: unknown,
  path: string | readonly string[],
  options: DotPathOptions,
): unknown {
  const rawSegments = typeof path === 'string' ? path.split('.') : path
  const segments =
    options.segmentMode === 'trim-and-drop-empty'
      ? rawSegments.map((segment) => segment.trim()).filter(Boolean)
      : rawSegments

  let current = value
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0) return undefined
      current = current[index]
      continue
    }
    if (!isRecord(current)) return undefined
    if (options.ownOnly && !Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = current[segment]
  }
  return current
}
