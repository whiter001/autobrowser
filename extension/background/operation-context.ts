import {
  createCommandDeadlineError,
  type CommandDeadlineSource,
} from '../../src/core/command-deadline.js'
import { createCodedError } from './errors.js'
import type { OperationContext } from './operation-types.js'

export type { OperationContext } from './operation-types.js'

export function createCancellationError(id: string, reason: string): Error & { code?: string } {
  return createCodedError(`command ${id} cancelled: ${reason}`, 'COMMAND_CANCELLED')
}

export interface OperationContextOptions {
  /** deadline 来源标记；默认 relay（调用方显式给出绝对 deadlineAt 时） */
  deadlineSource?: CommandDeadlineSource | undefined
  /**
   * deadline 到期时的统一结算回调（由命令队列注入）。
   *
   * operation-context 只负责按 deadlineAt 触发；真正把队列项从 running 结算为终态
   * 必须走队列注入的同一条 settle 路径，避免"只 abort signal、队列项永远 running"。
   */
  onDeadline?: (() => void) | undefined
}

/**
 * 队列项的运行上下文。
 *
 * deadline 的数值来自 relay 下发（缺失时由队列回落到本地默认并标记来源），
 * 这里不再独立决定"什么时候算超时"：到点只触发 abort，并通过 onDeadline
 * 交给队列统一结算队列项与回传错误。没有注入 onDeadline 的独立使用（测试/诊断）
 * 退化为只 abort signal。
 */
export function createOperationContext(
  id: string,
  deadlineAt: string | null,
  options: OperationContextOptions = {},
) {
  const controller = new AbortController()
  const deadlineMs = deadlineAt ? Date.parse(deadlineAt) : Number.NaN
  const deadlineSource = options.deadlineSource ?? 'relay'
  const abortWith = (error: Error): void => {
    if (!controller.signal.aborted) controller.abort(error)
  }
  const buildDeadlineError = () =>
    createCommandDeadlineError({
      commandId: id,
      deadlineAt,
      deadlineSource,
      phase: 'running',
    })
  // 绝对 deadline 是唯一权威：即使定时器回调因事件循环拥塞晚到，
  // 只要 Date.now() 已过 deadlineAt，上下文也必须立即按 deadline 结算（同一条 onDeadline 路径）。
  const deadlineElapsed = (): boolean => Number.isFinite(deadlineMs) && Date.now() >= deadlineMs
  const triggerDeadline = (): void => {
    if (controller.signal.aborted) return
    if (options.onDeadline) {
      options.onDeadline()
      return
    }
    abortWith(buildDeadlineError())
  }

  const timer = Number.isFinite(deadlineMs)
    ? setTimeout(
        () => {
          // 已被显式取消时 deadline 不再重复触发（同一项只能有一个终态）
          if (controller.signal.aborted) return
          triggerDeadline()
        },
        Math.max(0, deadlineMs - Date.now()),
      )
    : null

  const context: OperationContext = {
    get cancelled() {
      return controller.signal.aborted || deadlineElapsed()
    },
    signal: controller.signal,
    deadlineAt,
    deadlineSource,
    throwIfCancelled() {
      if (!controller.signal.aborted && deadlineElapsed()) {
        triggerDeadline()
      }
      if (!controller.signal.aborted) return
      const reason = controller.signal.reason
      throw reason instanceof Error ? reason : createCancellationError(id, String(reason))
    },
  }

  function cancel(reason: string): void {
    abortWith(createCancellationError(id, reason))
  }

  function cancelWithError(error: Error): void {
    abortWith(error)
  }

  function dispose(): void {
    if (timer) clearTimeout(timer)
  }

  return { context, cancel, cancelWithError, dispose }
}

const CDP_DEADLINE_EXCEEDED = 'CDP_DEADLINE_EXCEEDED'

/** 给无法统一中止的 Promise 加逻辑上界；调用方仍需保留底层恢复动作。 */
export function withHardDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const boundedMs = Math.max(1, Math.floor(ms))
  let timer: ReturnType<typeof setTimeout> | null = null
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = createCodedError(
        `${label} got no CDP response within ${boundedMs}ms`,
        CDP_DEADLINE_EXCEEDED,
      )
      error.suggestedAction =
        'Inspect command status and the current page before retrying. The browser operation may still complete late; do not blindly replay clicks, navigation, or other side-effecting commands.'
      reject(error)
    }, boundedMs)
  })
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

export function isDeadlineExceeded(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === CDP_DEADLINE_EXCEEDED
  )
}
