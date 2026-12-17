import { isRecord } from './record.js'

/** CDP 协议的参数/结果都是 JSON 对象（对齐 chrome.debugger 的 params/result 形状）。 */
export type CDPParams = Record<string, unknown>

/** CDP 命令结果：Chrome 返回 JSON 对象；没有返回值的命令为 undefined。 */
export type CDPResult = Record<string, unknown> | undefined

/** relay ↔ extension 之间 CDP 命令/事件的按位置实参列表。 */
export type CDPArgs = unknown[]

/** chrome.debugger 的调试目标（对齐 Chrome 的 Debuggee）。 */
export interface CDPDebuggee {
  tabId?: number
  extensionId?: string
  targetId?: string
}

/** chrome.debugger 的会话目标（对齐 Chrome 的 DebuggerSession）。 */
export interface CDPDebuggerSession extends CDPDebuggee {
  sessionId?: string
}

/** Target.getTargetInfo 的返回结构；未知字段由调用方按原样透传。 */
export type CDPTargetInfo = { targetId: string; [key: string]: unknown }

/** 从 wire 上的 JSON 读出 debug 目标；缺失或类型不对的字段按缺失处理。 */
export function readDebuggerSession(value: unknown): CDPDebuggerSession | undefined {
  if (!isRecord(value)) return undefined
  const session: CDPDebuggerSession = {}
  if (typeof value.tabId === 'number') session.tabId = value.tabId
  if (typeof value.extensionId === 'string') session.extensionId = value.extensionId
  if (typeof value.targetId === 'string') session.targetId = value.targetId
  if (typeof value.sessionId === 'string') session.sessionId = value.sessionId
  return session
}

/** 读出 Target.getTargetInfo 的结果；未知字段原样保留。 */
export function readDebuggerTargetInfo(value: unknown): CDPTargetInfo | undefined {
  if (!isRecord(value)) return undefined
  const targetId = value.targetId
  if (typeof targetId !== 'string') return undefined
  // 展开保留其余未知字段：_emit 会把 targetInfo 整体透传给 Playwright。
  return { ...value, targetId }
}
