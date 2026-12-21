import path from 'node:path'
import { createId } from './protocol.js'
import { validateCommandArgs } from '../core/command-spec.js'
import { withDiagnosePointer } from '../core/diagnose.js'
import { COMMAND_DEADLINE_EXCEEDED, createCommandDeadlineError } from '../core/command-deadline.js'
import {
  getExtensionDeadlineOffsetMs,
  resolveCommandDeadlineAtMs,
  resolveCommandExecutionPlan,
  type CommandExecutionPlan,
} from '../core/command-budget.js'
import { CONNECTION_WAIT_TIMEOUT_MS } from '../core/timeouts.js'
import { createExtensionDisconnectedError } from './runtime-connection.js'
import type { ExtensionConnection } from './runtime-connection.js'
import type { RuntimeTransfer } from './runtime-transfer.js'
import type { PendingRequest, Snapshot } from './runtime-types.js'

/**
 * 命令下发与预算：参数校验、下载路径解析、relay 权威 deadline 计算、
 * 超时取消与挂起请求释放。
 */

/** 统一释放一条挂起命令；传入 timer 时先清定时器（超时回调自身无需再清）。 */
export function createPendingRequestReleaser(options: {
  pendingRequests: Map<string, PendingRequest>
  responseAssembler: { release: (id: string) => void }
  transfer: RuntimeTransfer
}): (id: string, timer?: ReturnType<typeof setTimeout>) => void {
  return (id, timer) => {
    if (timer) clearTimeout(timer)
    options.pendingRequests.delete(id)
    options.responseAssembler.release(id)
    options.transfer.releaseRequest(id)
  }
}

// 导航类命令的超时几乎都不是"指令没执行"，而是导航已发出、等待阶段没拿到回执。
// 这类命令有副作用（页面已经变了、表单上下文已经失效），不能建议无条件重发。
const NAVIGATION_COMMANDS = new Set(['reload', 'goto', 'open', 'back', 'forward'])

/** 超时后的下一步：按命令类别给出"先核对再决定"的路径，而不是统一的 status 提示。 */
function describeTimeoutAction(command: string, args: Record<string, unknown>, id: string): string {
  if (command === 'network' && args.action === 'har' && args.subaction === 'stop') {
    return "The extension may still be finalizing the HAR. Run 'network har status', then use 'network har recover [output.har]' when checkpoint.recoverable is true; do not restart capture before checking."
  }
  if (
    command === 'tab.attach' ||
    command === 'tab.select' ||
    (command === 'target' && args.action === 'set')
  ) {
    return (
      'The control operation may already be applied even though no result came back. ' +
      "Run 'tab list' and 'status' first to confirm the active/target tab and attachment; do not repeat attach/select — repeating attach renews the lease and may re-occupy the tab."
    )
  }
  if (NAVIGATION_COMMANDS.has(command)) {
    return (
      `The ${command} was already dispatched to the extension, so the page may have navigated even though no result came back. ` +
      "Check the current state first ('get url', then 'eval document.readyState'), inspect 'command list' to see whether the relay cancelled it before it ran, " +
      'and only re-issue the navigation if the page clearly did not move.'
    )
  }
  return `Run 'command status ${id}' to check for a late result, then 'status' and 'command list'. Tab control remains available; use 'tab list', 'target clear', or 'tab close <tN>' to recover before retrying.`
}

export interface CommandPayload {
  type: 'command'
  id: string
  command: string
  args: Record<string, unknown>
  requestedAt: string
  /** relay 权威的绝对截止时间（ISO 字符串，从 epoch ms 换算） */
  deadlineAt: string
  /** 标记 deadline 由 relay 计算下发，扩展只消费不重算 */
  deadlineSource: 'relay'
}

/** download 的落盘路径由 relay 自己解析并保存，扩展只能看到命令参数，不能改写路径 */
function resolveDownloadOutputPath(args: Record<string, unknown>): string {
  const outputPath = args.outputPath
  if (typeof outputPath !== 'string' || !outputPath.trim()) {
    throw new Error('download requires an outputPath')
  }
  return path.resolve(outputPath)
}

/** 命令目标 tab：显式 tabId/handle 优先，否则依次回落到 targetTabId / activeTabId。 */
export function resolveCommandTabId(
  snapshot: Snapshot,
  args: Record<string, unknown>,
): number | null {
  const requested = args.tabId ?? args.handle
  if (typeof requested === 'number' && Number.isInteger(requested)) return requested
  if (typeof requested === 'string' && requested.trim()) {
    const byHandle = snapshot.tabs.find((tab) => tab.handle === requested)
    if (byHandle) return byHandle.id
    const numeric = Number(requested)
    if (Number.isInteger(numeric) && numeric > 0) return numeric
    return null
  }
  return (
    snapshot.targetTabId ??
    snapshot.activeTabId ??
    snapshot.tabs.find((tab) => Number.isInteger(tab.id))?.id ??
    null
  )
}

export interface ExtensionCommandDispatchOptions {
  trackCommand?: boolean
  budgetMs?: number
  plan?: CommandExecutionPlan | undefined
  updateSuccessState?: boolean
}

export interface RuntimeCommandDeps {
  snapshot: Snapshot
  pendingRequests: Map<string, PendingRequest>
  connection: ExtensionConnection
  releasePendingRequest: (id: string, timer?: ReturnType<typeof setTimeout>) => void
  requestTimeoutMs: number
  setLastCommand: (command: string, args: unknown) => void
  recordSuccess: () => void
}

export interface ExtensionCommandDispatcher {
  dispatchExtensionCommand: (
    command: string,
    args?: Record<string, unknown>,
    options?: ExtensionCommandDispatchOptions,
  ) => Promise<unknown>
}

/**
 * 扩展命令下发：校验参数、计算并下发 relay 权威 deadline、登记 pending 请求与超时取消。
 * 超时错误同样带 diagnose 指针与按命令类别给出的下一步动作。
 */
export function createExtensionCommandDispatcher(
  deps: RuntimeCommandDeps,
): ExtensionCommandDispatcher {
  async function dispatchExtensionCommand(
    command: string,
    args: Record<string, unknown> = {},
    options: ExtensionCommandDispatchOptions = {},
  ): Promise<unknown> {
    const plan = options.plan ?? resolveCommandExecutionPlan(command, args, deps.requestTimeoutMs)
    validateCommandArgs(command, args, { plan })
    const budgetMs = options.budgetMs ?? plan.budgetMs
    const downloadOutputPath = command === 'download' ? resolveDownloadOutputPath(args) : null
    if (options.trackCommand !== false) deps.setLastCommand(command, args)

    const connectionTimeoutMs = Math.min(deps.requestTimeoutMs, CONNECTION_WAIT_TIMEOUT_MS)
    const socket = await deps.connection.waitForConnection(connectionTimeoutMs)

    const id = createId('cmd')
    // relay 是 deadline 的唯一权威：resolveCommandExecutionPlan 给出预算，这里统一换算成
    // 绝对截止时间（epoch ms）并随命令消息下发；download 仍提前 deadlineOffsetMs 给阶段诊断。
    // 重试/恢复路径的 budgetMs 覆盖同样经由同一计划与换算，不在别处另算一份 deadline。
    const effectivePlan: CommandExecutionPlan =
      options.budgetMs === undefined
        ? plan
        : {
            ...plan,
            budgetMs: options.budgetMs,
            deadlineOffsetMs: getExtensionDeadlineOffsetMs(command, options.budgetMs),
          }
    const startedAtMs = Date.now()
    const deadlineAtMs = resolveCommandDeadlineAtMs(effectivePlan, startedAtMs)
    const deadlineAt = new Date(deadlineAtMs).toISOString()
    const payload: CommandPayload = {
      type: 'command',
      id,
      command,
      args,
      requestedAt: new Date(startedAtMs).toISOString(),
      deadlineAt,
      deadlineSource: 'relay',
    }
    // relay 自己的兜底计时器与下发 deadline 同源（命令总预算，而不是扩展侧的 offset 提前量）
    const relayDeadlineAtMs = startedAtMs + budgetMs

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          deps.releasePendingRequest(id)
          try {
            socket.send(JSON.stringify({ type: 'cancel', id, reason: 'relay timeout' }))
          } catch {
            // socket 断开时 detachExtension 会负责清理 pending；取消消息属于尽力而为。
          }
          const timeoutError = createCommandDeadlineError({
            commandId: id,
            command,
            deadlineAt,
            deadlineSource: 'relay',
            phase: 'relay',
            message:
              `command timed out after ${budgetMs}ms: ${command}. ` +
              'The relay cancelled the queued command; a running browser operation may still be finishing.',
          })
          // 超时同样给出 diagnose 指针：命令可能还在跑，先查现场再决定要不要重来。
          timeoutError.details = withDiagnosePointer(
            { commandId: id, command, deadlineAt, deadlineSource: 'relay' },
            {
              commandId: id,
              code: COMMAND_DEADLINE_EXCEEDED,
              command,
            },
          )
          timeoutError.suggestedAction = describeTimeoutAction(command, args, id)
          reject(timeoutError)
        },
        Math.max(0, relayDeadlineAtMs - Date.now()),
      )

      deps.pendingRequests.set(id, {
        resolve,
        reject,
        timer,
        command,
        ...(downloadOutputPath ? { outputPath: downloadOutputPath } : {}),
      })

      try {
        // Bun 的 -1 表示已接收但背压排队，只有 0 表示未发送。
        const sent = socket.send(JSON.stringify(payload))
        if (sent === 0) {
          deps.releasePendingRequest(id, timer)
          reject(
            createExtensionDisconnectedError(
              `extension disconnected while sending command: ${command}`,
            ),
          )
        }
      } catch (error) {
        deps.releasePendingRequest(id, timer)
        reject(
          error instanceof Error
            ? error
            : createExtensionDisconnectedError('failed to send command to extension'),
        )
      }
    })

    // 只有真正拿到扩展结果才算成功。参数校验失败、等待连接失败、超时、
    // 传输失败都在上面的 reject 分支里，不会走到这里。
    // 内部恢复查询只是探测历史，不能把失败的原命令标记为成功，由调用方决定是否记录。
    if (options.updateSuccessState !== false) {
      deps.recordSuccess()
    }

    return result
  }

  return { dispatchExtensionCommand }
}
