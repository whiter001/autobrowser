import {
  canRetryCommandAfterDisconnect,
  COMMAND_EXECUTION_UNKNOWN,
  isCommandExecutionUnknownCode,
} from '../core/command-outcome.js'
import { normalizeErrorEnvelope } from '../core/error-envelope.js'
import { commandTracksRunLock } from '../core/command-definitions.js'
import { resolveCommandExecutionPlan, type CommandExecutionPlan } from '../core/command-budget.js'
import { CONNECTION_WAIT_TIMEOUT_MS } from '../core/timeouts.js'
import { isRecord } from '../core/record.js'
import type { ErrorWithCode, PendingRequest, Snapshot } from './runtime-types.js'
import type { ExtensionConnection } from './runtime-connection.js'
import type { TabRunLock } from './tab-run-lock.js'
import { resolveCommandTabId, type ExtensionCommandDispatcher } from './runtime-commands.js'

/**
 * 迟到结果恢复与断连重试，以及断连时把在途命令统一结算为「结果未知」。
 *
 * 判定规则（哪些错误码属于未送达、哪些命令可以安全重试）来自 core/command-outcome，
 * relay 这里不再保留第二份 if/else 分类表。
 */

/**
 * 断连/被替换时拒绝所有挂起命令：已交给 socket 的命令可能产生副作用，
 * 必须标记为 COMMAND_EXECUTION_UNKNOWN，不能让 CLI 把断线当作安全重放信号。
 */
export function rejectPendingRequests(
  pendingRequests: Map<string, PendingRequest>,
  message: string,
  connectionDetails: { connectionGeneration: number; lastDisconnect: Snapshot['lastDisconnect'] },
): void {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer)
    const envelope = normalizeErrorEnvelope(
      {
        message: `${message}; command execution result is unknown`,
        code: COMMAND_EXECUTION_UNKNOWN,
        details: { commandId: id, ...connectionDetails },
        suggestedAction: `Reconnect, then run 'command status ${id}', 'status', and 'extension info'; inspect the target page before deciding whether to retry. Do not blindly replay side-effecting commands.`,
      },
      { fallbackCode: COMMAND_EXECUTION_UNKNOWN, fillSuggestedAction: false },
    )
    const error = new Error(envelope.message) as ErrorWithCode
    error.code = envelope.code
    error.retryable = envelope.retryable
    error.details = envelope.details
    if (envelope.suggestedAction !== undefined) error.suggestedAction = envelope.suggestedAction
    pending.reject(error)
    pendingRequests.delete(id)
  }
}

interface LateCommandRecovery {
  result: unknown
}

/** 把扩展返回的 details 视为 record，便于读取 commandId / lastDisconnect。 */
function readDisconnectDetails(error: unknown): {
  disconnectDetails: Record<string, unknown> | null
  lastDisconnect: Record<string, unknown> | null
} {
  const disconnect = error as { details?: unknown }
  const disconnectDetails = isRecord(disconnect?.details) ? disconnect.details : null
  const lastDisconnect =
    disconnectDetails && isRecord(disconnectDetails.lastDisconnect)
      ? disconnectDetails.lastDisconnect
      : null
  return { disconnectDetails, lastDisconnect }
}

export interface RuntimeRecoveryDeps {
  snapshot: Snapshot
  requestTimeoutMs: number
  connection: ExtensionConnection
  tabRunLock: TabRunLock
  dispatchExtensionCommand: ExtensionCommandDispatcher['dispatchExtensionCommand']
  dispatchPlaywrightRun: (args: Record<string, unknown>) => Promise<unknown>
  recordSuccess: () => void
}

export interface CommandDispatcher {
  dispatchCommand: (command: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function createCommandDispatcher(deps: RuntimeRecoveryDeps): CommandDispatcher {
  const { snapshot, connection, tabRunLock, dispatchExtensionCommand } = deps

  /**
   * 用原命令 id 查询扩展历史，恢复断连前已经完成的迟到结果。
   *
   * 查询本身是只读的，所以即使旧连接被新扩展实例替换也可以发送；但绝不重发原命令。
   * 任何查询失败、id 未命中、结果已淘汰或状态不是 completed_late 都返回 null，
   * 由调用方决定是否还能按只读白名单重试。
   */
  async function recoverLateCommandResult(
    commandId: string,
    budgetMs: number,
  ): Promise<LateCommandRecovery | null> {
    if (!commandId || budgetMs <= 0) return null
    // 恢复必须留在原命令预算内；等待重连的时长也按同一预算封顶。
    const recoveryBudgetMs = Math.min(budgetMs, CONNECTION_WAIT_TIMEOUT_MS)
    const deadline = Date.now() + recoveryBudgetMs
    try {
      await connection.waitForConnection(recoveryBudgetMs)
    } catch {
      return null
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) return null

    try {
      const status = await dispatchExtensionCommand(
        'command',
        { action: 'status', commandId },
        { trackCommand: false, budgetMs: remainingMs, updateSuccessState: false },
      )
      if (!isRecord(status) || !Array.isArray(status.commands)) return null
      const entry = status.commands.find(
        (candidate) => isRecord(candidate) && candidate.id === commandId,
      )
      if (!isRecord(entry) || entry.state !== 'completed_late') return null
      // result 允许为 null/undefined，只能用字段是否存在判断结果是否仍被保留。
      if (!Object.prototype.hasOwnProperty.call(entry, 'result')) return null
      return { result: entry.result }
    } catch {
      return null
    }
  }

  async function dispatchCommand(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (command === 'run') return await deps.dispatchPlaywrightRun(args)
    const tracksTab = commandTracksRunLock(command)
    // workspace 隐式目标由扩展 resolveCommandTab 决定，relay 只能用全局 targetTabId 猜：
    // 猜错会误挡或漏挡；交给扩展在 pin 到真实 tab 后按 PAGE_SCRIPT_ACTIVE 拦截。
    const workspaceImplicitTarget =
      typeof args.workspace === 'string' &&
      args.workspace.trim() !== '' &&
      args.tabId === undefined &&
      args.handle === undefined
    const release = tabRunLock.beginCommand(
      tracksTab && !workspaceImplicitTarget ? resolveCommandTabId(snapshot, args) : null,
    )
    const startedAt = Date.now()
    let plan: CommandExecutionPlan | null = null
    try {
      try {
        plan = resolveCommandExecutionPlan(command, args, deps.requestTimeoutMs)
        return await dispatchExtensionCommand(command, args, { plan })
      } catch (error) {
        const disconnect = error as ErrorWithCode
        const { disconnectDetails, lastDisconnect } = readDisconnectDetails(disconnect)
        if (!isCommandExecutionUnknownCode(disconnect?.code)) throw error
        if (plan === null) throw error

        const totalBudgetMs = plan.budgetMs
        const commandId =
          typeof disconnectDetails?.commandId === 'string' ? disconnectDetails.commandId : null
        // 断连不代表命令没执行：先用原 id 查一次迟到结果。恢复查询只读，
        // 即使连接是被新扩展实例替换的也可以发，但原命令本身不会被重发。
        const recovered = commandId
          ? await recoverLateCommandResult(commandId, totalBudgetMs - (Date.now() - startedAt))
          : null
        if (recovered) {
          deps.recordSuccess()
          return recovered.result
        }

        if (
          lastDisconnect?.reason === 'replaced' ||
          !canRetryCommandAfterDisconnect(command, args)
        ) {
          throw error
        }
        const remainingMs = totalBudgetMs - (Date.now() - startedAt)
        if (remainingMs <= 0) throw error
        try {
          await connection.waitForConnection(Math.min(remainingMs, CONNECTION_WAIT_TIMEOUT_MS))
        } catch {
          throw error
        }
        // 仅白名单只读命令在重连后重试一次；点击、填写和导航仍保持结果未知。
        return await dispatchExtensionCommand(command, args, {
          trackCommand: false,
          budgetMs: remainingMs,
          plan,
        })
      }
    } finally {
      release()
    }
  }

  return { dispatchCommand }
}
