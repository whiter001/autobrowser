import { COMMAND_DEADLINE_EXCEEDED } from './error-actions.js'
import { createToolError } from './tool-error.js'

export { COMMAND_DEADLINE_EXCEEDED }

/**
 * deadline 的来源：
 * - relay：relay 下发 deadlineAt，扩展只消费（正常路径）；
 * - local-fallback：没有收到 deadlineAt 时扩展回落到本地默认值，用于观测何时走了兜底。
 */
export type CommandDeadlineSource = 'relay' | 'local-fallback'

/** 命令级 deadline 超时的统一错误形状：code + message + retryable=false + details.deadlineAt。 */
export interface CommandDeadlineErrorDetails {
  commandId: string
  command?: string
  deadlineAt: string | null
  deadlineSource: CommandDeadlineSource
}

export type CommandDeadlinePhase = 'running' | 'before-execution' | 'relay'

const PHASE_SUFFIX: Record<CommandDeadlinePhase, string> = {
  running: ' while running',
  'before-execution': ' before execution',
  relay: '',
}

/**
 * 创建命令级 deadline 超时错误（relay 与扩展共用同一错误码与形状）。
 *
 * 结果未知的命令绝不能自动重放，所以 retryable 由中央错误表固定为 false；
 * details 固定带上 deadlineAt 与 deadlineSource，方便诊断何时走了本地回落。
 */
export function createCommandDeadlineError(options: {
  commandId: string
  command?: string | undefined
  deadlineAt: string | null
  deadlineSource: CommandDeadlineSource
  phase?: CommandDeadlinePhase | undefined
  message?: string | undefined
}): ReturnType<typeof createToolError> {
  const phase = options.phase ?? 'running'
  const commandLabel = options.command
    ? `${options.commandId} (${options.command})`
    : options.commandId
  const message =
    options.message ??
    `command ${commandLabel} exceeded its command deadline` +
      `${options.deadlineAt ? ` at ${options.deadlineAt}` : ''}${PHASE_SUFFIX[phase]}`
  const details: CommandDeadlineErrorDetails = {
    commandId: options.commandId,
    ...(options.command ? { command: options.command } : {}),
    deadlineAt: options.deadlineAt,
    deadlineSource: options.deadlineSource,
  }
  return createToolError(COMMAND_DEADLINE_EXCEEDED, message, { details })
}
