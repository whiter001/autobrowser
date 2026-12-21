/**
 * 命令执行上下文与调试器命令选项的共享契约。
 *
 * 独立为叶子模块，避免 types.ts 反向依赖 command-queue.ts / debugger-command.ts。
 */
import type { CommandDeadlineSource } from '../../src/core/command-deadline.js'

export interface OperationContext {
  readonly cancelled: boolean
  readonly signal: AbortSignal
  readonly deadlineAt: string | null
  /** deadline 来源：relay 下发或本地默认兜底；供诊断与子步骤继承 */
  readonly deadlineSource?: CommandDeadlineSource | undefined
  throwIfCancelled: () => void
}

export type CommandExecutionContext = OperationContext

export interface DebuggerCommandCallOptions {
  /** 截图重试路径希望保留健康会话时设为 false；默认仍按旧行为在 deadline 后恢复。 */
  recoverOnDeadline?: boolean
}
