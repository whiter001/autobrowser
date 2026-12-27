import type { ExtensionState, GetTargetTab, SendDebuggerCommand } from './types.js'
import type { createBookmarksDomain } from './bookmarks.js'
import type { createBrowsingDataDomain } from './browsing-data.js'
import type { createDownloadsDomain } from './downloads.js'
import type { createFileTransferDomain } from './file-transfer.js'
import type { createHistoryDomain } from './history.js'
import type { createInitScriptDomain } from './init-scripts.js'
import type { createMediaDomain } from './media.js'
import type { createNetworkDomain } from './network.js'
import type { createNotificationsDomain } from './notifications.js'
import type { createPageInputDomain } from './page-input.js'
import type { createPageObserveDomain } from './page-observe.js'
import type { createProxyDomain } from './proxy.js'
import type { createReadingListDomain } from './reading-list.js'
import type { createSessionDomain } from './session.js'
import type { createSessionsDomain } from './sessions.js'
import type { createTabGroupsDomain } from './tab-groups.js'
import type { createTracingDomain } from './tracing.js'
import type { createVideoDomain } from './video.js'
import type { createWebMcpDomain } from './webmcp.js'
import type { Lazy } from './lazy.js'

export type PageInputDomain = ReturnType<typeof createPageInputDomain>
export type PageObserveDomain = ReturnType<typeof createPageObserveDomain>
export type SessionDomain = ReturnType<typeof createSessionDomain>
export type NetworkDomain = ReturnType<typeof createNetworkDomain>
export type DownloadsDomain = ReturnType<typeof createDownloadsDomain>
export type FileTransferDomain = ReturnType<typeof createFileTransferDomain>
export type MediaDomain = ReturnType<typeof createMediaDomain>
export type InitScriptDomain = ReturnType<typeof createInitScriptDomain>
export type TracingDomain = ReturnType<typeof createTracingDomain>
export type VideoDomain = ReturnType<typeof createVideoDomain>
export type WebMcpDomain = ReturnType<typeof createWebMcpDomain>
export type BookmarksDomain = ReturnType<typeof createBookmarksDomain>
export type ProxyDomain = ReturnType<typeof createProxyDomain>
export type ReadingListDomain = ReturnType<typeof createReadingListDomain>
export type HistoryDomain = ReturnType<typeof createHistoryDomain>
export type NotificationsDomain = ReturnType<typeof createNotificationsDomain>
export type BrowsingDataDomain = ReturnType<typeof createBrowsingDataDomain>
export type SessionsDomain = ReturnType<typeof createSessionsDomain>
export type TabGroupsDomain = ReturnType<typeof createTabGroupsDomain>

/**
 * 命令路由与命令处理器共用的领域依赖；两边只在此基础上追加各自独有的字段。
 *
 * 领域统一由 Lazy 访问器注入：建立路由/注册表只捕获访问器，不触发任何域的构造；
 * 只有真正执行到某个命令、走到需要该域的分支时才调用访问器构造实例。
 */
export interface CommandDomainDependencies {
  state: ExtensionState
  pageInput: Lazy<PageInputDomain>
  pageObserve: Lazy<PageObserveDomain>
  webmcp: Lazy<WebMcpDomain>
  downloads: Lazy<DownloadsDomain>
  fileTransfer: Lazy<FileTransferDomain>
  mediaDomain: Lazy<MediaDomain>
  initScripts: Lazy<InitScriptDomain>
  bookmarks: Lazy<BookmarksDomain>
  proxy: Lazy<ProxyDomain>
  readingList: Lazy<ReadingListDomain>
  history: Lazy<HistoryDomain>
  notifications: Lazy<NotificationsDomain>
  browsingData: Lazy<BrowsingDataDomain>
  sessions: Lazy<SessionsDomain>
  tabGroups: Lazy<TabGroupsDomain>
  getTargetTab: GetTargetTab
  sendDebuggerCommand: SendDebuggerCommand
}
