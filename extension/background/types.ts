import type { CommandExecutionContext, DebuggerCommandCallOptions } from './operation-types.js'
import type { PersistenceTracker } from './state-persistence.js'
import type { WorkspaceState } from '../../src/core/workspaces.js'
import type { NetworkConditionValues } from '../../src/core/network-options.js'
import type { IndexedDbSnapshotData } from '../../src/core/indexeddb-snapshot.js'
import type {
  CommandErrorInfo,
  ConnectionErrorInfo,
  ConnectionStatus,
  SocketCloseInfo,
} from '../shared.js'

export type { ErrorWithCode } from './error-types.js'

export interface ScreenshotCaptureOptions {
  full?: boolean
  annotate?: boolean
  /** 元素级截图目标（selector 或 @eN ref），与 full 互斥 */
  element?: string
  format?: string
  quality?: number
  /** PDF 截图要渲染的页码（1-based）；非 PDF 页面会被忽略 */
  pdfPage?: number
}

export interface DialogState {
  open: boolean
  type: string
  message: string
  defaultPrompt: string
  url: string | null
  openedAt: string
}

/** 对话框被处理/关闭后留档的记录，让 agent 感知发生过但已自动处理的对话框 */
interface LastDialogRecord {
  tabId: number
  type: string
  message: string
  handledBy: 'auto-accept' | 'dialog-command' | 'page-closed'
  accepted: boolean
  openedAt: string
  handledAt: string
}

export interface NetworkRoute {
  id: string
  /** 规则作用的目标 tab；缺省（历史/直接注入的规则）兼容按全局规则处理 */
  tabId?: number
  pattern: string
  abort: boolean
  body?: unknown
  /** mock 响应的状态码，默认 200 */
  status?: number
  /** mock 响应的 content-type，默认 application/json */
  contentType?: string
  /** mock 响应额外附加的响应头 */
  headers?: Record<string, string>
  /** 放行请求前要从请求头删除的字段名 */
  removeHeaders?: string[]
  /** 只匹配这些 CDP 资源类型（canonical 大小写，如 Image/Font）；缺省或空数组匹配全部 */
  resourceTypes?: string[]
  createdAt?: string
}

export interface NetworkRequestRecord {
  id?: string
  /** 面向调用方的会话内稳定短引用；与 CDP requestId 解耦。 */
  ref?: string
  /** 捕获身份独立于毫秒时间及可复用的 CDP requestId。 */
  harCaptureId?: string
  redirectArchived?: boolean
  requestId?: string
  tabId?: number | null
  pageEpoch?: number | null
  /** 跨文档页面加载代次：SPA 路由切换不推进，仅主框架跨文档导航/刷新推进 */
  networkEpoch?: number | null
  url?: string
  method?: string
  resourceType?: string
  status?: number | null
  statusText?: string | null
  routeId?: string | null
  routeAction?: string | null
  finishedAt?: string | null
  startedAt?: string | null
  durationMs?: number | null
  errorText?: string | null
  canceled?: boolean
  requestHeaders?: Record<string, unknown>
  responseHeaders?: Record<string, unknown>
  responseBody?: string
  responseBodyBase64?: boolean
  responseBodyTruncated?: boolean
  responseBodyBytes?: number
  responseBodyError?: string
  responseMimeType?: string
  /** Network.responseReceived 的 protocol 字段（如 h2 / http/1.1），HAR httpVersion 用 */
  protocol?: string
  /** Network.responseReceived 的 response.timing（ResourceTiming），HAR timings 映射用 */
  timing?: Record<string, number>
  postData?: string | null
  postDataTruncated?: boolean
  postDataBytes?: number
  [key: string]: unknown
}

/** 每次导航后、页面自身脚本执行前注入的脚本（CDP Page.addScriptToEvaluateOnNewDocument） */
export interface InitScriptRecord {
  id: string
  source: string
  createdAt: string
  /**
   * 脚本绑定的 tab。缺省表示 global：注册到全部已附着 tab 以及之后 attach 的 tab。
   * tab 作用域跨扩展 reload / SW 重启保留，但依赖只在单次浏览器会话内有效的 tabId，
   * 因此浏览器 onStartup 时会清掉这类记录。
   */
  targetTabId?: number | null
  /** addScriptToEvaluateOnNewDocument 按 CDP 会话注册，identifier 必须按 tab 记录，remove 时逐一移除 */
  identifiersByTab: Map<number, string>
}

interface NetworkState {
  routes: NetworkRoute[]
  requests: NetworkRequestRecord[]
  requestMap: Map<string, NetworkRequestRecord>
  /** requests 数组下标索引，避免每个网络事件对上万条记录做 findIndex 全表扫描 */
  requestIndex: Map<string, number>
  nextRequestRef: number
  /** body 的有界逻辑等待（含 detail）；仅供观测，stopHar 使用各 capture 自己的 pending 快照。 */
  pendingBodyFetches: Set<Promise<unknown>>
  inFlightByTab: Map<number, Set<string>>
  lastActivityByTab: Map<number, number>
  harRecording: boolean
  harStartedAt: string | null
  harMaxRequests: number | null
  harMaxBodyBytes: number | null
}

export interface ConsoleMessageRecord {
  type: string
  text: string
  timestamp: number
  /** 消息来源 tab；source 里没带 tabId 时（罕见）为 null */
  tabId: number | null
  pageEpoch?: number | null
}

interface PageErrorRecord {
  error: string
  url: string | null
  line?: number
  column?: number
  timestamp: number
  /** 消息来源 tab；source 里没带 tabId 时（罕见）为 null */
  tabId: number | null
  pageEpoch?: number | null
}

/** WebSocket 连接生命周期与诊断信息 */
interface ConnectionState {
  socket: WebSocket | null
  // 用 ReturnType 而不是写死 number：扩展工程走 DOM 定时器（number），
  // 测试工程走 Node 定时器（Timeout），显式 union 里的 number 在 DOM 上下文属于重复成员
  reconnectTimer: ReturnType<typeof setTimeout> | null
  /** 当前已重试次数，用于计算指数退避延迟 */
  reconnectAttempts: number
  heartbeatTimer: ReturnType<typeof setInterval> | null
  heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null
  connecting: boolean
  suppressCloseError: boolean
  shouldReconnect: boolean
  /** 被另一个扩展实例顶替后置位：停止自动重连，避免两边互相踢；只有显式重连才清除 */
  displaced?: boolean
  token: string
  relayPort: number
  status: ConnectionStatus
  error: ConnectionErrorInfo | null
  lastSocketClose: SocketCloseInfo | null
  lastCommandError: CommandErrorInfo | null
  lastHeartbeatAt: string | null
  lastHeartbeatSentAt: string | null
  /** keepalive alarm 的运行统计：用于确认 worker 被回收后仍能自行唤醒重连 */
  keepalive: { alarmFires: number; lastAlarmAt: string | null }
  /** 当前（或最近一次）WebSocket 连接的关联 id；用于把命令历史与诊断缓冲关联起来 */
  connectionId: string | null
  /** relay 是否支持文件直传通道（hello capabilities.fileUpload） */
  fileUploadSupported: boolean
}

/** 最近创建的标签页记录：用于识别 target=_blank / window.open 产生的新标签 */
export interface NewTabRecord {
  id: number
  /** 打开者标签页 id；Chrome 未提供 openerTabId 时为 null */
  openerTabId: number | null
  createdAt: number
}

/** Tab/Frame 路由与调试器附加状态 */
interface TargetingState {
  attachedTabs: Set<number>
  selectedFrames: Map<number, string>
  targetTabId: number | null
  tabHandles: Map<number, string>
  tabIdsByHandle: Map<string, number>
  pageEpochs: Map<number, number>
  /**
   * 跨文档页面加载代次：SPA 路由（Page.navigatedWithinDocument）不推进，只有主框架跨文档导航/刷新推进。
   * 测试里手工构造的 targeting 可能没有该字段，helper 会懒初始化。
   */
  networkEpochs?: Map<number, number>
  /** 主框架最近一次已见的 loaderId：区分 Page.enable 补发的初始 frameNavigated 与真实跨文档加载 */
  networkLoaderIds?: Map<number, string>
  /**
   * 有界的元素引用来源 frame：key 为 `${tabId}|@eN#pM`，值为 null（主框架）或子 frame selector。
   * 用于在 selectedFrames 已切换到别的文档后，仍把同号 ref 路由回它实际被观察到的文档。
   * 测试里手工构造的 state 可能没有该字段，helper 会懒初始化。
   */
  elementRefFrames?: Map<string, string | null>
  /** 有界的新标签记录（FIFO + 时间窗），供点击后判断是否开了新标签页 */
  recentlyCreatedTabs: NewTabRecord[]
}

/** 单 tab 生效中的仿真覆盖摘要：只记"设置了哪些"，不存完整值（headers 记键名列表） */
export interface EmulationOverrides {
  viewport?: true
  offline?: true
  /** 已开启焦点仿真（Emulation.setFocusEmulationEnabled） */
  focus?: true
  geo?: true
  ua?: true
  locale?: true
  timezone?: true
  media?: true
  device?: string
  headers?: string[]
  /** 非默认的网络限速细节；offline 单独由 offline 键表示，便于 set offline 与 set network 共享 */
  network?: NetworkConditionValues
  /** 已通过 Network.setCacheDisabled 禁用浏览器缓存 */
  cacheDisabled?: true
  /** 已通过 Network.setBlockedURLs 生效的 URL glob 列表 */
  blockedUrls?: string[]
  /** 已通过 Network.setBypassServiceWorker 绕过 Service Worker */
  bypassServiceWorker?: true
}

export interface MediaEmulationState {
  media?: string
  features: Record<string, string>
}

/** chrome.downloads 跟踪记录，字段对齐 DownloadItem，仅保留 agent 排障需要的子集 */
export interface DownloadRecord {
  id: number
  url: string
  filename: string
  /** in_progress / complete / interrupted，与 DownloadItem.state 一致 */
  state: string
  /** 暂停中的下载 state 仍为 in_progress，必须同时看 paused 才能区分 */
  paused: boolean
  /** 与 DownloadItem.canResume 一致：interrupted 时是否能续传；未知时省略，不能当 false */
  canResume?: boolean
  /** 与 DownloadItem.exists 一致：文件是否仍在磁盘；remove-file 成功后本地置 false */
  exists?: boolean
  bytesReceived: number
  totalBytes: number
  danger: string
  startTime: string
  endTime?: string | null
  /** interrupted 时的失败原因（DownloadItem.error），正常为 null */
  error?: string | null
}

interface ActionRecord {
  id: string | null
  command: string
  tabId: number | null
  frame: string | null
  startedAt: string
  finishedAt: string
  durationMs: number
  ok: boolean
  error: string | null
}

/** 页面会话级别的可观测状态 */
interface SessionState {
  /** 当前打开的 JS 对话框，按 tab 记录 */
  dialogs: Map<number, DialogState>
  /** 最近一次对话框处理/关闭记录（含自动 accept），null 表示从未发生过 */
  lastDialog: LastDialogRecord | null
  consoleMessages: ConsoleMessageRecord[]
  pageErrors: PageErrorRecord[]
  /** 各 tab 生效中的仿真覆盖记录，meta 回显用；reset 命令会把对应键删除 */
  emulation: Map<number, EmulationOverrides>
  /** 各 tab 当前媒体仿真值，用于单项更新时保留其他特性 */
  mediaEmulation: Map<number, MediaEmulationState>
  /** 是否自动 accept alert/beforeunload（confirm/prompt 始终走 MODAL_OPEN 阻塞）；
   *  仅运行期内存状态，扩展重启后回到默认 true */
  dialogAutoAccept: boolean
  /** 有界 downloads 缓冲（200 条 FIFO），onCreated/onChanged 合并写入 */
  downloads: DownloadRecord[]
  /** 最近动作时间线，仅保存元数据，不保存可能含秘密的命令参数 */
  actionLog: ActionRecord[]
  /** 动作成功后自动附加 snapshot，默认关闭以避免额外输出 */
  autoSnapshot: boolean
}

export interface ExtensionState {
  connection: ConnectionState
  targeting: TargetingState
  session: SessionState
  network: NetworkState
  initScripts: InitScriptRecord[]
  workspaces: WorkspaceState
  /** 所有持久化点共用的错误记录与启动标识；测试手工构造局部 state 时可缺省 */
  persistence?: PersistenceTracker | undefined
}

export type TabInput = number | string | null | undefined
export type FrameSelector = string | null | undefined
export type TabWithId = chrome.tabs.Tab & { id: number }

export type EvaluateInTabContext = <TValue = unknown>(
  tabId: TabInput,
  expression: string,
  options?: EvaluateInTabContextOptions,
) => Promise<{
  tab: TabWithId
  response: { result: unknown }
  value: TValue | null
}>

export type SendDebuggerCommand = <TResult = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  context?: CommandExecutionContext,
  timeoutOverrideMs?: number,
  callOptions?: DebuggerCommandCallOptions,
) => Promise<TResult>

export type GetTargetTab = (tabId: TabInput) => Promise<TabWithId>

export type ResolveElementSelectorForTab = (
  tabId: TabInput,
  selector: string,
) => Promise<ResolvedSelectorTarget>

export type ResolveFrameTarget = (tabId: TabInput, selector: string) => Promise<ResolvedFrameTarget>

export type GetFrameExecutionContext = (
  tabId: TabInput,
  frameSelector: FrameSelector,
) => Promise<FrameExecutionContext>

interface SavedStateCookie {
  name: string
  value: string
  domain?: string
  url?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  expires?: number
  session?: boolean
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean }
  partitionKeyOpaque?: boolean
  priority?: 'Low' | 'Medium' | 'High'
  sameParty?: boolean
  sourceScheme?: 'Unset' | 'NonSecure' | 'Secure'
  sourcePort?: number
}

export interface SavedStateData {
  name: string
  cookies: SavedStateCookie[]
  storage: Record<string, string | null>
  /** 可选附加快照字段：旧版 JSON 不含这些字段时 load 行为保持原样。 */
  sessionStorage?: Record<string, string | null>
  /** 标记 cookies 来自单 tab 上下文还是整个浏览器 profile。 */
  cookiesScope?: 'tab' | 'profile'
  indexedDB?: IndexedDbSnapshotData
}

export type SavedStatesMap = Record<string, SavedStateData>

export interface CommandArgs {
  [key: string]: unknown
}

export interface CommandMessage {
  command?: string
  args?: CommandArgs
  id?: unknown
  type?: string
  deadlineAt?: string
  /** 扩展内部附加的关联 id（来自 connection runtime，不是 wire 协议字段） */
  connectionId?: string | null
}

export interface TabSummary {
  id: number | null
  handle: string | null
  title: string
  url: string
  /** 正在提交的导航目标；内部页在导航完成前也不能被认领 */
  pendingUrl?: string
  active: boolean
  pinned: boolean
  status: string
  windowId: number | null
  workspace?: string | null
  attachment?: 'owned' | 'readonly' | null
  /** 页面来源：created 由 workspace 创建，attached 为借用/自动认领/跟随新标签 */
  origin?: 'created' | 'attached' | null
  /** 交付/交接标记；finish 只关闭 origin=created 且没有标记的普通临时页 */
  keep?: 'deliverable' | 'handoff' | null
  attachable?: boolean
  /** 仅 tab.list 传入调用方 workspace 且该 tab 已属于该 workspace 时输出 true */
  ownedByYou?: boolean
  /** attachable:false 时的人类可读原因；attachable:true 的 tab 不输出该字段。自有标签也会带，说明可直接使用的方式 */
  attachNote?: string
  lastActiveAt?: string
  leaseExpiresAt?: string
}

/** 命令成功响应中回显的目标 tab 上下文元数据，取不到的字段为 null */
export interface CommandMeta {
  tabHandle: string | null
  tabId: number | null
  frame: string | null
  pageEpoch: number | null
  url: string | null
  title: string | null
  workspace?: string | null
  /** 目标 tab 当前有未处理 dialog 时的描述；没有则缺省不附 */
  dialog?: { type: string; message: string; openedAt: string }
  /** 目标 tab 生效中的仿真覆盖摘要（只含设置过的键）；无覆盖则缺省不附 */
  emulation?: Record<string, unknown>
  /** 目标 tab 解析结果；未显式指定且发生了兜底选择时附 note 说明 */
  target?: { tabId: number; handle: string | null; explicit: boolean; note?: string }
}

export interface EvaluateInTabContextOptions extends Record<string, unknown> {
  /** 仅供扩展侧发送前检查，不得混入 Runtime.evaluate 参数。 */
  commandContext?: CommandExecutionContext
  frameSelector?: string
  /** Runtime.evaluate 的执行超时（毫秒），缺省 60000（小于 server 的命令超时 100s） */
  timeoutMs?: number
  /**
   * 超时后是否发送 Runtime.terminateExecution。默认 false：该 CDP 是 tab 级 JS 终止，
   * 内部探测外层可能已经放弃等待，补发会误伤同 tab 后来开始的求值。
   * 只有用户显式 eval 这类“脚本就是用户意图”的路径才显式开启。
   */
  terminateOnTimeout?: boolean
  /**
   * Runtime.evaluate 的 replMode：按 REPL 条目求值，原生支持顶层 await，
   * 且顶层 const/let 不会泄漏到页面全局（重复执行不会 "already declared"）。
   */
  replMode?: boolean
}

export interface FrameExecutionContext {
  tab: TabWithId
  executionContextId: number | null
  /** isolated world 缓存键，无 frame 场景为 null */
  worldCacheKey?: string | null
  /** executionContextId 是否来自缓存（用于失效重试判断） */
  worldFromCache?: boolean
}

export interface ResolvedSelectorTarget {
  tab: TabWithId
  pageEpoch: number
  resolvedSelector: string
}

export interface ResolvedFrameTarget {
  tab: TabWithId
  frameId: string
  selector: string
  ref: string | null
  src: string | null
  pageEpoch: number
  left: number
  top: number
  width: number
  height: number
}
