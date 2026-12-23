/**
 * 启用 Network 域时显式配置 CDP 缓冲上限。
 *
 * 显式固定总缓冲/单资源缓冲上限，减少响应体被缓冲淘汰后 `Network.getResponseBody` 失败、
 * 表现为 `network request <rN>` 只有 `requestBody`、`responseBody` 为空的概率；
 * `maxPostDataSize` 显式保留请求体内联采集（64KB 上限内），避免超大请求体占用过多内存。
 */
export const NETWORK_ENABLE_PARAMS = {
  maxTotalBufferSize: 100 * 1024 * 1024,
  maxResourceBufferSize: 10 * 1024 * 1024,
  maxPostDataSize: 64 * 1024,
} as const
