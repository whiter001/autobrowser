import type { CommandQueue } from '../command-queue.js'
import type { VideoDomain } from '../command-domains.js'
import type { Lazy } from '../lazy.js'
import type { ExtensionState } from '../types.js'

export interface ActionRecordInput {
  state: ExtensionState
  video: Lazy<VideoDomain>
  command: string
  request: { id?: string } | undefined
  tabId: number | null
  frame: string | null
  selector: string
  startedAt: number
  ok: boolean
  error: unknown
}

/**
 * 记录一次命令执行：video callout（按 tab 有界 fire-and-forget）与 actionLog（有界历史）。
 * 成功与失败路径都必须调用，且失败路径在抛错之前调用，保证诊断能看到最后一条失败记录。
 */
export function recordAction(input: ActionRecordInput): void {
  const { state, video, command, request, tabId, frame, selector, startedAt, ok, error } = input
  if (tabId !== null)
    void video()
      .handleAction(command, tabId, frame, selector, ok)
      .catch(() => {})
  state.session.actionLog.push({
    id: request?.id || null,
    command,
    tabId,
    frame,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    ok,
    error: ok
      ? null
      : typeof (error as { code?: unknown })?.code === 'string'
        ? (error as { code: string }).code
        : 'Command failed',
  })
  if (state.session.actionLog.length > 500) {
    state.session.actionLog.splice(0, state.session.actionLog.length - 500)
  }
}

export interface CommandFailureRecordInput {
  commandQueue: CommandQueue
  command: string
  workspace: string | null
  request:
    | { id?: string; requestedAt?: string; receivedAt?: string; connectionId?: string | null }
    | undefined
  error: unknown
  key: string
}

/**
 * 记录没有进入 FIFO 的失败。
 *
 * 入队前失败（参数校验、workspace/目标解析、对话框阻塞）与控制面 skipQueue 失败
 * 都不会出现在命令历史里，但 agent 仍然拿着它们的 id 来 diagnose；
 * 已入队的失败由命令队列自己记录，这里不重复保存，也不覆盖原时间线。
 */
export function recordCommandFailure(input: CommandFailureRecordInput): void {
  const { commandQueue, command, workspace, request, error, key } = input
  // diagnose 自己失败时不需要被诊断。
  if (command === 'diagnose') return
  const id = request?.id
  if (!id) return
  if (commandQueue.list().some((entry) => entry.id === id)) return
  const failure = error as { code?: unknown; message?: unknown }
  commandQueue.recordFailure({
    id,
    key,
    command,
    workspace,
    ...(request?.requestedAt ? { requestedAt: request.requestedAt } : {}),
    ...(request?.receivedAt ? { receivedAt: request.receivedAt } : {}),
    ...(request?.connectionId ? { connectionId: request.connectionId } : {}),
    error: typeof failure?.message === 'string' ? failure.message : String(error),
    errorCode: typeof failure?.code === 'string' ? failure.code : null,
  })
}
