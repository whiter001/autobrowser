import type { ExtensionState, GetTargetTab, SendDebuggerCommand } from './types.js'
import type { createBookmarksDomain } from './bookmarks.js'
import type { createDownloadsDomain } from './downloads.js'
import type { createFileTransferDomain } from './file-transfer.js'
import type { createInitScriptDomain } from './init-scripts.js'
import type { createMediaDomain } from './media.js'
import type { createNetworkDomain } from './network.js'
import type { createPageInputDomain } from './page-input.js'
import type { createPageObserveDomain } from './page-observe.js'
import type { createReadingListDomain } from './reading-list.js'
import type { createSessionDomain } from './session.js'
import type { createTracingDomain } from './tracing.js'
import type { createVideoDomain } from './video.js'
import type { createWebMcpDomain } from './webmcp.js'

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
export type ReadingListDomain = ReturnType<typeof createReadingListDomain>

/** 命令路由与命令处理器共用的领域依赖；两边只在此基础上追加各自独有的字段。 */
export interface CommandDomainDependencies {
  state: ExtensionState
  pageInput: PageInputDomain
  pageObserve: PageObserveDomain
  webmcp: WebMcpDomain
  downloads: DownloadsDomain
  fileTransfer: FileTransferDomain
  mediaDomain: MediaDomain
  initScripts: InitScriptDomain
  bookmarks: BookmarksDomain
  readingList: ReadingListDomain
  getTargetTab: GetTargetTab
  sendDebuggerCommand: SendDebuggerCommand
}
