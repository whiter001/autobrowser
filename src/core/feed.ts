/**
 * feed 采集的共享常量与预算公式。
 *
 * CLI、relay 请求预算与扩展页面脚本共用同一来源：最大条目数、滚动轮数、停顿阈值与
 * evaluate 余量任何一处调整都直接作用于三端，避免靠注释对齐的双写发生漂移。
 */

import { FEED_EXECUTION_ALLOWANCE_MS } from './timeouts.js'

export { FEED_EXECUTION_ALLOWANCE_MS }

/** 未指定 selector 时使用的默认列表容器选择器。 */
export const FEED_DEFAULT_SELECTOR = 'article'
/** 未指定 dedupe 时使用的默认去重策略。 */
export const FEED_DEDUPE_OPTIONS = ['url', 'text', 'none'] as const
export type FeedDedupeStrategy = (typeof FEED_DEDUPE_OPTIONS)[number]
export const FEED_DEFAULT_DEDUPE: FeedDedupeStrategy = 'url'
/** 单次 feed 采集最多返回的条目数；扩展在页面脚本收集前把 limit 收敛到这个上限。 */
export const FEED_MAX_ITEMS = 200
/** 未指定 limit 时的默认抓取条目数。 */
export const FEED_DEFAULT_LIMIT = 30
/** 滚动轮数硬上限；更大的输入不会真的多滚，预算与执行都按有效值折算。 */
export const FEED_MAX_SCROLLS = 40
/** 未指定 maxScrolls 时的默认滚动轮数。 */
export const FEED_DEFAULT_MAX_SCROLLS = 20
/** 每轮滚动后等待新条目渲染的默认毫秒数。 */
export const FEED_DEFAULT_PAUSE_MS = 900
/** 连续多少轮没有新增条目就判定为 stalled 的默认阈值。 */
export const FEED_DEFAULT_STALL_ROUNDS = 3
/** feed evaluate 的超时预算：最坏滚动等待总和再加执行余量（与扩展 withFrameSelectorOptions 对齐）。 */
export function getFeedScrollExecutionMs(maxScrolls: number, pauseMs: number): number {
  return maxScrolls * pauseMs + FEED_EXECUTION_ALLOWANCE_MS
}
