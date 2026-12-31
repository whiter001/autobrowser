/**
 * 命令投递结果判定：区分「未送达，可以安全重发」与「已送达、结果未知，绝不能自动重放」。
 *
 * CLI 侧（HTTP 请求失败）与 relay 侧（扩展 WebSocket 断连）原本各写了一套判定；
 * 只要两侧对同一个错误的理解出现漂移，就可能把有副作用的命令重放两次。
 * 这里集中维护错误码分类表、只读重试白名单与传输层分类，两侧只消费同一份结论。
 */
import { isWorkspaceReadonlyCommand } from './workspaces.js'

export type CommandOutcome = 'not-sent' | 'unknown'

/** 唯一需要 relay 走「迟到结果恢复 + 白名单重试」的错误码。 */
export const COMMAND_EXECUTION_UNKNOWN = 'COMMAND_EXECUTION_UNKNOWN'

/** 明确未送达、可以安全重发的错误码（命令从未交给扩展执行）。 */
export const NOT_SENT_ERROR_CODES: ReadonlySet<string> = new Set([
  // relay 等待连接/发送时发现扩展不在线：命令没有交给扩展
  'EXTENSION_DISCONNECTED',
])

/** 已送达但结果未知的错误码：可能已产生副作用，绝不能自动重放。 */
export const RESULT_UNKNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  COMMAND_EXECUTION_UNKNOWN,
  'COMMAND_DEADLINE_EXCEEDED',
  // legacy alias：与 COMMAND_DEADLINE_EXCEEDED 同语义，仅为兼容旧 agent 保留
  'COMMAND_TIMEOUT',
  'COMMAND_CANCELLED',
  'PLAYWRIGHT_SCRIPT_TIMEOUT',
])

/** 按错误码查投递结果；表外错误码返回 null（不是断连/结果未知类错误，调用方按原样处理）。 */
export function classifyCommandOutcomeByCode(
  code: string | null | undefined,
): CommandOutcome | null {
  if (typeof code !== 'string' || !code) return null
  if (NOT_SENT_ERROR_CODES.has(code)) return 'not-sent'
  if (RESULT_UNKNOWN_ERROR_CODES.has(code)) return 'unknown'
  return null
}

/** relay 只在「扩展执行结果未知」时进入迟到结果恢复流程；其他错误原样抛出。 */
export function isCommandExecutionUnknownCode(code: string | null | undefined): boolean {
  return code === COMMAND_EXECUTION_UNKNOWN
}

/** 断连后可以自动重试的纯读命令：重试不会产生新的副作用。 */
export const READ_ONLY_RETRY_COMMANDS: ReadonlySet<string> = new Set([
  'snapshot',
  'get',
  'tab.list',
  'status',
])

/**
 * readonlyAllowed 命令里仍有写 action 的命令：这些 action 即使命令名可读也不能自动重试。
 * - actions/console/errors 的 clear 会清空扩展侧诊断缓冲，重试会吞掉另一条命令期间的日志；
 *   actions.clear 已由 isWorkspaceReadonlyCommand 拦截，console/errors.clear 那里没覆盖，这里补上。
 */
const READ_ONLY_RETRY_WRITE_ACTIONS: Record<string, ReadonlySet<string>> = {
  actions: new Set(['clear']),
  console: new Set(['clear']),
  errors: new Set(['clear']),
}

/**
 * 判定单个命令名（可能已带 action，如 tab.list）是否可安全重试：
 * 1. 显式基础白名单（snapshot/get/tab.list/status）——tab.list/status 在 descriptor 里未标
 *    readonlyAllowed，必须保留在集合里；
 * 2. command status/list 控制面只读查询；
 * 3. descriptor 标了 readonlyAllowed 的命令，再按 action 粒度复核：
 *    复用 isWorkspaceReadonlyCommand 的既有参数级例外（actions.clear / media.resolve / wait fn），
 *    并额外拦 console/errors 的 clear。
 * 注意 find 不在 readonlyAllowed 内（它的 action 含 click/fill/type 等写操作），因此不会重试。
 */
function isReadonlyRetryableCommand(command: string, args: Record<string, unknown>): boolean {
  if (READ_ONLY_RETRY_COMMANDS.has(command)) return true
  if (command === 'command') return args.action === 'status' || args.action === 'list'
  const action = typeof args.action === 'string' ? args.action : undefined
  if (action && READ_ONLY_RETRY_WRITE_ACTIONS[command]?.has(action)) return false
  return isWorkspaceReadonlyCommand(command, args)
}

/**
 * 断连重连后是否允许重试该命令。
 * 只有纯读命令（显式白名单、command status/list、descriptor 声明的只读命令及其只读 action）才允许；
 * 点击、填写、导航、eval 等一律保持结果未知。
 */
export function canRetryCommandAfterDisconnect(
  command: string,
  args: Record<string, unknown>,
): boolean {
  if (isReadonlyRetryableCommand(command, args)) return true
  // 兼容未拼接 action 的命令形态（如 tab + {action:'list'}）：归一化成 tab.list 再判定。
  // 只对不带点号的命令名拼接，避免 tab.closed + {action:'list'} 之类被误判成 tab.closed.list。
  const action = typeof args.action === 'string' ? args.action.trim() : ''
  if (action && !command.includes('.')) {
    return isReadonlyRetryableCommand(`${command}.${action}`, args)
  }
  return false
}

/** CLI 向 relay 发命令时抛出：phase 区分「发送请求阶段」与「读取响应阶段」。 */
export class CommandRequestError extends Error {
  readonly phase: 'fetch' | 'response'

  constructor(phase: 'fetch' | 'response', cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.phase = phase
    this.name = 'CommandRequestError'
  }
}

const RESET_CONNECTION_PATTERNS = [
  'econnreset',
  'epipe',
  'socket hang up',
  'socket closed',
  'connection closed',
  'connection terminated',
  'server closed',
]

/**
 * 把 CLI 命令请求的传输异常分类成「未送达」或「结果未知」。
 * 返回 null 表示不是命令传输错误，调用方按原样抛出。
 */
export function classifyCommandConnectionError(error: unknown): CommandOutcome | null {
  if (!(error instanceof CommandRequestError)) return null
  if (error.phase === 'response') return 'unknown'

  const messages: string[] = []
  const codes: string[] = []
  const seen = new Set<unknown>()
  let cause: unknown = error.cause
  while (cause !== undefined && !seen.has(cause)) {
    seen.add(cause)
    // 与 CLI 既有实现一致：数组等非 null 对象也参与 cause 链遍历（不排除数组）
    const causeRecord =
      Boolean(cause) && typeof cause === 'object' ? (cause as Record<string, unknown>) : undefined
    const causeText = causeRecord
      ? typeof causeRecord.message === 'string'
        ? causeRecord.message
        : ''
      : cause instanceof Error
        ? cause.message
        : typeof cause === 'string'
          ? cause
          : ''
    messages.push(causeText.toLowerCase())
    if (!causeRecord) break
    if (typeof causeRecord.code === 'string') codes.push(causeRecord.code.toUpperCase())
    cause = causeRecord.cause
  }

  // reset 证据优先；仅无其他 code 冲突的结构化拒绝连接能证明未送达。
  // 纯文本及 DNS/路由错误均不能排除请求已写入，不能据此自动重放。
  if (messages.some((message) => RESET_CONNECTION_PATTERNS.some((p) => message.includes(p)))) {
    return 'unknown'
  }
  return codes.length > 0 && codes.every((code) => code === 'ECONNREFUSED') ? 'not-sent' : 'unknown'
}
