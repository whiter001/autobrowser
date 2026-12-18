/**
 * feed 可选站点适配层。
 *
 * 通用采集逻辑继续生效；站点专属定义与 host 匹配放在 feed-adapter-definitions.ts，
 * 由构建期编译成页面可执行 bundle。这里只保留候选筛选与序列化入口。
 */

import {
  FEED_ADAPTERS,
  extractFeedAdapterHostname,
  feedAdapterMatchesHostname,
} from './feed-adapter-definitions.js'
import { buildFeedAdapterExpression, buildFeedAdaptersExpression } from './page-script-sources.js'
import type { FeedSiteAdapter } from './feed-types.js'

export type { FeedSiteAdapter } from './feed-types.js'
export {
  bilibiliFeedAdapter,
  isYouTubeAvatarImage,
  readBilibiliAuthor,
  readBilibiliAuthorUrl,
  readBilibiliPromoted,
  readBilibiliTime,
  readBilibiliTrackingUrl,
  readBilibiliUrl,
  readYouTubeAuthor,
  readYouTubeHandle,
  readYouTubeTime,
  xFeedAdapter,
  youtubeFeedAdapter,
} from './feed-adapter-definitions.js'

/**
 * 按 host 过滤适配器候选。
 *
 * 这里只做 host 层面的粗筛；真正的启用条件是页面里再跑一次 matches(document)，
 * host 与 DOM 都命中才算启用，否则保持通用采集行为。
 */
export function getFeedAdapterCandidates(pageUrl: string | null | undefined): FeedSiteAdapter[] {
  const hostname = extractFeedAdapterHostname(pageUrl)
  if (!hostname) return []
  return FEED_ADAPTERS.filter((adapter) => feedAdapterMatchesHostname(adapter, hostname))
}

/**
 * 把适配器序列化成可注入页面的对象表达式。
 *
 * 表达式内嵌构建期编译的纯适配器 bundle，页面里不依赖扩展模块作用域。
 */
export function serializeFeedAdapter(adapter: FeedSiteAdapter): string {
  return buildFeedAdapterExpression(adapter.id)
}

export function serializeFeedAdapters(adapters: FeedSiteAdapter[]): string {
  if (adapters.length === 0) return '[]'
  return buildFeedAdaptersExpression(adapters.map((adapter) => adapter.id))
}
