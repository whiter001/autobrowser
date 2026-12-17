/** mock 响应的状态与响应头配置：CLI 解析层与扩展路由层共用同一组字段。 */
export interface MockResponseOptions {
  status?: number
  contentType?: string
  headers?: Record<string, string>
  removeHeaders?: string[]
}
