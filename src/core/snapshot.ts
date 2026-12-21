/**
 * snapshot 命令的共享元素上限：CLI 解析、协议校验与扩展侧快照实现共用同一份。
 */

/** 单次 snapshot 返回元素数量的硬上限（detailed 默认值也是它）。 */
export const AGENT_SNAPSHOT_MAX_ELEMENTS = 200
/** concise 模式未显式指定 limit 时的默认元素数量。 */
export const CONCISE_SNAPSHOT_MAX_ELEMENTS = 50
