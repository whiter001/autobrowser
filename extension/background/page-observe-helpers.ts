import { computeStableRefIndexes, truncateSnapshotToByteLimit } from './page-observe-ref-helpers.js'

export { computeStableRefIndexes, truncateSnapshotToByteLimit }

// command-spec 路径下这些字段是可选的，undefined 时 Math.floor 会得到 NaN，
// 导致 limit 变成 NaN 而静默返回 0 条；这里统一兜底到与 CLI 一致的默认值

/**
 * 把 feed 数量参数归一到非负整数，非法值回落到默认值。
 */
export function normalizeFeedCount(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }

  return Math.max(0, Math.floor(value))
}

/**
 * 与 snapshot 共用同一套语义：Ant Design Vue TreeSelect 节点没有显式 role，按 treeitem 处理。
 *
 * Ant Design Vue TreeSelect 的节点文本容器只有 title、没有显式 role，
 * 但它在组件语义上是树选项：加入候选并按 treeitem 推断后，snapshot/find 才能用 role/name 定位。
 * 这是组件语义适配，不做站点 URL 特判；显式 role 仍然优先。
 */
export const ANT_TREE_NODE_SELECTOR = '.ant-select-tree-node-content-wrapper[title]'
