/**
 * wait 命令的共享契约：协议等待类型、等待条件键与默认值。
 *
 * CLI 解析、协议校验与扩展 wait 实现共用，避免枚举与默认值各自维护发生漂移。
 */

import { DEFAULT_WAIT_TIMEOUT_MS } from './timeouts.js'

export { DEFAULT_WAIT_TIMEOUT_MS }

/** wait 支持的等待类型；协议字段 type 的合法取值。 */
export const WAIT_TYPES = ['time', 'selector', 'url', 'text', 'load', 'networkidle', 'fn'] as const

export type WaitType = (typeof WAIT_TYPES)[number]

/** 判断字符串是否是合法的 wait 等待类型。 */
export function isWaitType(value: string): value is WaitType {
  return (WAIT_TYPES as readonly string[]).includes(value)
}

/** wait 的等待条件字段：出现任意一个即认为给出了等待目标。 */
export const WAIT_CONDITION_KEYS = ['ms', 'type', 'selector', 'url', 'text', 'fn'] as const

/** 未显式指定 state 时的默认等待状态。 */
export const DEFAULT_WAIT_STATE = 'visible'
/** 未给出任何等待条件时的默认等待类型。 */
export const DEFAULT_WAIT_TYPE: WaitType = 'networkidle'
