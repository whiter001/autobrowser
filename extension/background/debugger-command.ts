import { isDeadlineExceeded, withHardDeadline } from './operation-context.js'
import {
  DEBUGGER_ATTACH_TIMEOUT_MS,
  DEBUGGER_COMMAND_DEFAULT_TIMEOUT_MS,
  DEBUGGER_INPUT_TIMEOUT_MS,
  DEBUGGER_RECOVERY_TIMEOUT_MS,
} from '../../src/core/timeouts.js'
import type { CommandExecutionContext, DebuggerCommandCallOptions } from './operation-types.js'

export type { DebuggerCommandCallOptions } from './operation-types.js'

interface DebuggerCommandDependencies {
  ensureDebuggerAttached: (tabId: number) => Promise<void>
  sendRawDebuggerCommand: <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<TResult>
  /** 测试可缩短硬截止；Runtime.evaluate 由页面评估器按脚本预算单独控制 */
  timeoutMs?: number
  /** 超时后丢弃卡死的调试会话；不重放原命令，下次使用时再 attach */
  recoverDebugger?: (tabId: number) => Promise<void>
}

/** attach 阶段的独立上限；首次 enableDomain/replay 脚本可能很慢，但不能吃掉整条命令。 */
/** 给结果组装和回执预留时间，所有硬截止都提前这么多返回。 */
const DEADLINE_RESERVE_MS = 1500

function remainingBudgetMs(context?: CommandExecutionContext): number {
  const deadlineMs = context?.deadlineAt ? Date.parse(context.deadlineAt) : Number.NaN
  return Number.isFinite(deadlineMs)
    ? deadlineMs - Date.now() - DEADLINE_RESERVE_MS
    : Number.POSITIVE_INFINITY
}

function tagDeadlinePhase(error: unknown, phase: 'attach' | 'command'): unknown {
  if (typeof error !== 'object' || error === null) return error
  const target = error as { code?: unknown; details?: unknown }
  if (target.code !== 'CDP_DEADLINE_EXCEEDED') return error
  const details =
    target.details && typeof target.details === 'object' && !Array.isArray(target.details)
      ? (target.details as Record<string, unknown>)
      : {}
  target.details = { ...details, phase }
  return error
}

/** 在发送业务 CDP 前后检查取消；已在途的 CDP 调用由具体命令决定如何恢复。 */
export function createDebuggerCommandSender({
  ensureDebuggerAttached,
  sendRawDebuggerCommand,
  timeoutMs = DEBUGGER_COMMAND_DEFAULT_TIMEOUT_MS,
  recoverDebugger,
}: DebuggerCommandDependencies) {
  async function sendDebuggerCommand<TResult = unknown>(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
    context?: CommandExecutionContext,
    timeoutOverrideMs?: number,
    callOptions: DebuggerCommandCallOptions = {},
  ): Promise<TResult> {
    const operation = async () => {
      context?.throwIfCancelled()
      await ensureDebuggerAttached(tabId)
      context?.throwIfCancelled()
      return await sendRawDebuggerCommand<TResult>(tabId, method, params)
    }
    // eval 的预算由页面评估器（含下一批的看门狗）接管，这里保持原有豁免。
    if (method === 'Runtime.evaluate') return await operation()

    // 输入事件通常应立即返回；单独收紧到 5s，给释放/诊断和 relay 回执留下预算。
    const configuredMs = method.startsWith('Input.')
      ? Math.min(timeoutOverrideMs ?? timeoutMs, DEBUGGER_INPUT_TIMEOUT_MS)
      : (timeoutOverrideMs ?? timeoutMs)
    const remainingMs = remainingBudgetMs(context)
    const totalBudgetMs = Math.max(1, Math.min(configuredMs, remainingMs))
    // attach 与真正 CDP 调用分开计时：首次 attach 的 enableDomain/replay 不能把
    // Page.captureScreenshot 这类单次调用挤到自己的 60s 截止里。给 attach 留 60%，
    // 剩余时间仍按原 configured 上限给命令本身。
    const attachBudgetMs = Math.max(
      1,
      Math.min(DEBUGGER_ATTACH_TIMEOUT_MS, Math.floor(totalBudgetMs * 0.6)),
    )
    const startedAt = Date.now()
    try {
      context?.throwIfCancelled()
      await withHardDeadline(
        ensureDebuggerAttached(tabId),
        attachBudgetMs,
        `${method} debugger attach`,
      )
      context?.throwIfCancelled()
    } catch (error) {
      const tagged = tagDeadlinePhase(error, 'attach')
      if (
        isDeadlineExceeded(tagged) &&
        recoverDebugger &&
        callOptions.recoverOnDeadline !== false
      ) {
        await withHardDeadline(
          recoverDebugger(tabId),
          DEBUGGER_RECOVERY_TIMEOUT_MS,
          `detach debugger for tab ${tabId}`,
        ).catch(() => {})
      }
      throw tagged
    }

    const elapsedMs = Date.now() - startedAt
    const commandBudgetMs = Math.max(1, Math.min(configuredMs, totalBudgetMs - elapsedMs))
    try {
      return await withHardDeadline(
        sendRawDebuggerCommand<TResult>(tabId, method, params),
        commandBudgetMs,
        `${method} CDP command`,
      )
    } catch (error) {
      const tagged = tagDeadlinePhase(error, 'command')
      if (
        isDeadlineExceeded(tagged) &&
        recoverDebugger &&
        callOptions.recoverOnDeadline !== false
      ) {
        // 旧 attach 可能让后续所有 CDP 都无回执；只清理会话，是否重试由调用方核实页面后决定。
        await withHardDeadline(
          recoverDebugger(tabId),
          DEBUGGER_RECOVERY_TIMEOUT_MS,
          `detach debugger for tab ${tabId}`,
        ).catch(() => {})
      }
      throw tagged
    }
  }

  return { sendDebuggerCommand }
}
