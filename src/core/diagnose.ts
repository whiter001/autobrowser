/**
 * diagnose 控制面的共享契约。
 *
 * CLI、relay 与扩展三方都要用同一套错误码、原因映射、长度上限和脱敏规则：
 * relay 说 page_changed、扩展说 unknown，agent 就无法判断下一步该做什么。
 * 这里只放确定性的纯函数与常量，不碰浏览器状态。
 */

/** 扩展找不到被诊断的命令时使用的错误码（拼写统一，避免 DIAgNOSE 之类的变体）。 */
export const DIAGNOSE_COMMAND_NOT_FOUND = 'DIAGNOSE_COMMAND_NOT_FOUND'

/** 找不到命令时的下一步：先查命令状态，再决定是否重试。 */
export const DIAGNOSE_COMMAND_NOT_FOUND_ACTION =
  "Run 'command status <id>' first: the command may still be queued, or its history entry may have been evicted from the bounded list. Then read 'command list' and 'status' before deciding whether to retry."

/** atFailure 四类数组的单次上限；超出部分只记 truncated，不进 JSON。 */
export const DIAGNOSE_LIMITS = {
  actions: 5,
  consoleErrors: 5,
  pageErrors: 5,
  networkErrors: 10,
} as const

/**
 * 长度上限。
 *
 * 报告里的每个字段都来自浏览器或网络：数组有界还不够，字段本身也必须有界，
 * 否则一条超长 console 文本就能把报告撑成几百 MB。
 */
export const DIAGNOSE_MAX_TEXT_LENGTH = 500
export const DIAGNOSE_MAX_SHORT_TEXT_LENGTH = 200
export const DIAGNOSE_MAX_URL_LENGTH = 500
export const DIAGNOSE_MAX_WORKSPACE_LENGTH = 64
export const DIAGNOSE_MAX_REPORT_BYTES = 64 * 1024

/**
 * 失败原因的受控取值。
 *
 * 只从确定的错误码映射，宁可给 unknown 也不猜：auth_required 之类的结论
 * 需要真实证据支撑，猜错的代价（agent 放弃当前路径）远大于信息缺失。
 */
export type DiagnoseCause =
  | 'page_changed'
  | 'dialog_open'
  | 'obstructed'
  | 'not_rendered'
  | 'ambiguous_target'
  | 'unknown'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** UTF-8 字节数；浏览器与 Node 都有 TextEncoder。 */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * 去掉 URL 的 query 与 hash，再按上限截断。
 *
 * 诊断文件会落到磁盘上，URL 里的 token / 会话串不应该跟着进去；
 * 超长 URL（数据 URL、埋点参数）也不能无限进报告。
 */
export function sanitizeDiagnoseUrl(
  url: string | null | undefined,
  max: number = DIAGNOSE_MAX_URL_LENGTH,
): string | null {
  if (typeof url !== 'string' || !url) {
    return null
  }

  const withoutHash = url.split('#')[0] ?? ''
  const queryIndex = withoutHash.indexOf('?')
  const sanitized = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)
  return sanitized.length > max ? sanitized.slice(0, max) : sanitized
}

/**
 * 截断文本到固定长度；返回的字符串长度不会超过 max。
 */
export function truncateDiagnoseText(
  text: string | null | undefined,
  max: number = DIAGNOSE_MAX_TEXT_LENGTH,
): string {
  if (typeof text !== 'string') {
    return ''
  }

  return text.length > max ? text.slice(0, max) : text
}

/**
 * 证据判定：CLICK_NOT_DELIVERED 只有在确实记录了遮挡元素时才算 obstructed。
 * 没有 blocker 证据时宁可给 unknown，也不替 agent 编一个原因。
 */
function hasBlockerEvidence(details: unknown): boolean {
  if (!isRecord(details)) {
    return false
  }

  const delivery = isRecord(details.delivery) ? details.delivery : null
  const blocker = delivery && delivery.blocker !== undefined ? delivery.blocker : details.blocker
  if (!blocker) {
    return false
  }

  if (isRecord(blocker)) {
    return Object.keys(blocker).length > 0
  }

  return true
}

/**
 * 错误码 → 失败原因。只映射确定的错误码，其余一律 unknown。
 */
export function mapDiagnoseCause(
  code: string | null | undefined,
  details?: unknown,
): DiagnoseCause {
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : ''
  if (!normalized) {
    return 'unknown'
  }

  if (normalized === 'EVAL_CONTEXT_DESTROYED') {
    return 'page_changed'
  }
  // STALE_* 一律说明页面/标签状态已经变了，页面变化是最贴近的解释。
  if (normalized.startsWith('STALE')) {
    return 'page_changed'
  }
  if (normalized === 'MODAL_OPEN') {
    return 'dialog_open'
  }
  if (normalized === 'CLICK_NOT_DELIVERED') {
    return hasBlockerEvidence(details) ? 'obstructed' : 'unknown'
  }
  if (normalized === 'ELEMENT_NOT_FOUND') {
    return 'not_rendered'
  }
  if (normalized === 'AMBIGUOUS_TARGET') {
    return 'ambiguous_target'
  }

  return 'unknown'
}

/** 诊断指针：拿到失败 id 后下一步该跑什么。 */
export function buildDiagnoseCommandPointer(commandId: string): string {
  return `autobrowser diagnose ${commandId}`
}

export interface DiagnosePointerContext {
  /** 出错命令在 relay 侧的请求 id，也就是 diagnose 接受的 commandId。 */
  commandId: string
  /** 失败错误码，用于映射 cause。 */
  code?: string | null
  /** 失败命令名；diagnose 自身不再附指针。 */
  command?: string | null
}

/**
 * 给失败错误补上诊断指针。
 *
 * - 保留 details 原有字段，只追加 commandId / diagnoseCommand / cause。
 * - diagnose 自己的错误不再附指针：它就是诊断入口，指向自己没有意义。
 */
export function withDiagnosePointer(details: unknown, context: DiagnosePointerContext): unknown {
  if (context.command === 'diagnose') {
    return details
  }

  const base = isRecord(details) ? { ...details } : {}
  return {
    ...base,
    commandId: context.commandId,
    diagnoseCommand: buildDiagnoseCommandPointer(context.commandId),
    cause: mapDiagnoseCause(context.code, base),
  }
}
