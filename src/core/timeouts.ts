/**
 * 超时与预算默认值的单一来源（CLI / relay / 扩展共享）。
 *
 * 只允许本文件出现裸超时字面量：其它模块一律从这里 import 具名常量，
 * 避免同一语义在多处各写一份后发生漂移。本文件不得引入 node:/bun。
 */

/** 单条命令请求的总超时默认值与硬上限。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 100_000
export const MAX_REQUEST_TIMEOUT_MS = 30 * 60_000
/** 命令传输本身预留的时间；单阶段命令可填 timeoutMs 上限需扣除它。 */
export const COMMAND_TRANSPORT_ALLOWANCE_MS = 5_000
/** 单阶段命令可填的 timeoutMs 上限；多阶段命令还需按执行倍率折算。 */
export const MAX_SINGLE_STAGE_TIMEOUT_MS = MAX_REQUEST_TIMEOUT_MS - COMMAND_TRANSPORT_ALLOWANCE_MS

/** wait 命令默认等待时长。 */
export const DEFAULT_WAIT_TIMEOUT_MS = 100_000

/** find 未命中/尚未可见时默认自动重查总窗口、上限与轮询间隔。 */
export const FIND_DEFAULT_TIMEOUT_MS = 2_000
export const FIND_MAX_TIMEOUT_MS = 30_000
export const FIND_POLL_INTERVAL_MS = 100

/** click 命令默认总预算（未传 timeoutMs 时）。 */
export const CLICK_DEFAULT_TIMEOUT_MS = 30_000

/** 导航默认等待预算（goto/open 的 timeoutMs 缺省与 commit 阶段默认）。 */
export const NAVIGATION_DEFAULT_TIMEOUT_MS = 30_000
/** settle 阶段单独的默认预算。 */
export const NAVIGATION_SETTLE_DEFAULT_TIMEOUT_MS = 30_000
/** 导航指令单程 CDP 回执上限。 */
export const NAVIGATION_DISPATCH_TIMEOUT_MS = 5_000

/** 页面 evaluate 默认超时：早于 relay 100s 请求超时掐断挂起脚本。 */
export const PAGE_EVALUATE_DEFAULT_TIMEOUT_MS = 60_000

/** read_page 页内扫描默认/最大超时。 */
export const READ_PAGE_MAX_TIMEOUT_MS = 120_000
export const READ_PAGE_DEFAULT_TIMEOUT_MS = 60_000

/** feed 滚动之外给页内解析与 evaluate 收尾预留的余量。 */
export const FEED_EXECUTION_ALLOWANCE_MS = 60_000

/** 页面等待条件 evaluate 相对剩余预算的额外余量。 */
export const WAIT_CONDITION_EVALUATE_ALLOWANCE_MS = 5_000

/** webmcp 调用默认 evaluate 超时。 */
export const WEBMCP_EVALUATE_TIMEOUT_MS = 100_000

/** 响应传输 / 文件上传登记的默认 deadline 兜底。 */
export const RESPONSE_SEND_TIMEOUT_MS = 100_000
export const FILE_UPLOAD_REGISTRATION_TIMEOUT_MS = 100_000
export const RESPONSE_UPLOAD_DEFAULT_TIMEOUT_MS = 100_000
export const RESPONSE_UPLOAD_IDLE_TIMEOUT_MS = 30_000
export const FILE_UPLOAD_IDLE_TIMEOUT_MS = 30_000
export const MAX_DOWNLOAD_RETRY_DELAY_MS = 60_000

/** relay / 扩展连接与心跳相关。 */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000
export const EXTENSION_HEARTBEAT_INTERVAL_MS = 15_000
/**
 * 扩展发出心跳后等待 relay 回执的上限。必须大于心跳间隔（15s）才能容忍 SW 事件循环
 * 一次卡顿，又要小于 relay 的 45s 静默超时，让扩展在 relay 判定前先自行重连；
 * 取 30s（约两个心跳周期），避免旧值 15s 与间隔相等时一次调度延迟就误断健康连接。
 */
export const EXTENSION_HEARTBEAT_TIMEOUT_MS = 30_000
export const RECONNECT_MAX_DELAY_MS = 60_000
export const CONNECTION_WAIT_TIMEOUT_MS = 30_000

/** click ready 等待与页面输入 / 新标签相关。 */
export const CLICK_READY_MAX_WAIT_MS = 15_000
export const NEW_TAB_WINDOW_MS = 30_000

/** 调试器命令的分段超时。 */
export const DEBUGGER_ATTACH_TIMEOUT_MS = 30_000
export const DEBUGGER_COMMAND_DEFAULT_TIMEOUT_MS = 60_000
export const DEBUGGER_INPUT_TIMEOUT_MS = 5_000
export const DEBUGGER_RECOVERY_TIMEOUT_MS = 5_000

/** 扩展内其它后台操作的超时。 */
export const NETWORK_BODY_FETCH_TIMEOUT_MS = 30_000
export const PLAYWRIGHT_CDP_START_IDLE_WAIT_TIMEOUT_MS = 30_000
export const DIALOG_HANDLE_TIMEOUT_MS = 10_000
export const INDEXEDDB_SNAPSHOT_OPEN_TIMEOUT_MS = 10_000
export const TRACING_COMPLETION_TIMEOUT_MS = 30_000
export const VIDEO_DEFAULT_MAX_DURATION_MS = 10 * 60_000
/** 视频录制 offscreen 侧的安全兜底：后台计时器随 SW 失效时，maxDurationMs 之后再等多久自动停录。 */
export const VIDEO_OFFSCREEN_SAFETY_GRACE_MS = 1_000
/** 视频录制 offscreen 侧已完成但无人认领会话的最长保留时间。 */
export const VIDEO_OFFSCREEN_COMPLETED_TTL_MS = 60_000

/** 进程 / 本地工具等待。 */
export const IDENTITY_POSIX_TIMEOUT_MS = 5_000
export const IDENTITY_WINDOWS_TIMEOUT_MS = 30_000
export const HLS_DEFAULT_TIMEOUT_MS = 120_000
export const HLS_TOOL_PROBE_TIMEOUT_MS = 15_000
export const SERVER_SHUTDOWN_WATCHDOG_MS = 5_000
export const SERVER_CONTROL_DEFAULT_TIMEOUT_MS = 5_000
export const STALE_TEMP_FILE_MAX_AGE_MS = 5_000

/** recipe 最大超时。 */
export const RECIPE_MAX_TIMEOUT_MS = 1_800_000

/** 单次 Page.captureScreenshot 的 CDP 硬超时，避免超大区域截图挂到 60s 再重试到 120s。 */
export const SCREENSHOT_CDP_TIMEOUT_MS = 20_000
/** PDF 截图回退中单次 PDF 下载 + 解析 + 渲染的总预算，超时后回退普通截图。 */
export const PDF_SCREENSHOT_RENDER_TIMEOUT_MS = 15_000

/** click 多文件自动下载拦截提示：历史滑动窗口、最近成功窗口与高密度导出相邻间隔上限。 */
export const CLICK_DOWNLOAD_TRACKING_WINDOW_MS = 10 * 60_000
export const CLICK_DOWNLOAD_RECENT_WINDOW_MS = 60_000
export const CLICK_DOWNLOAD_BURST_GAP_MS = 30_000
