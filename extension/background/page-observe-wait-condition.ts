import { createToolError } from '../../src/core/tool-error.js'
import { WAIT_CONDITION_EVALUATE_ALLOWANCE_MS } from '../../src/core/timeouts.js'
import type { CommandExecutionContext } from './command-queue.js'
import { evaluateWithPageCancellation } from './page-observe-cancellation.js'
import { waitForDelay } from './page-input-navigation-helpers.js'
import {
  getPageContextHelpersSource,
  getPageWaitConditionHelperSource,
} from './page-script-sources.js'
import type { PageWaitConditionOutcome } from './page-wait-condition-helper.js'
import { sleep } from './timers.js'
import type { EvaluateInTabContext, FrameSelector, TabInput } from './types.js'

const WAIT_FALLBACK_MS = 100
const WAIT_DEADLINE_GRACE_MS = 100

/**
 * WAIT_NOT_CONFIRMED 的统一诊断提示：只读诊断命令已绕过 tab FIFO，
 * 等待卡住时仍可直接运行查看页面脚本/加载失败原因。
 */
export const WAIT_NOT_CONFIRMED_DIAGNOSTIC_HINT =
  "If the target text/selector never appeared, page scripts may not have run or the page failed to load: run 'errors --all-epochs', 'console --all-epochs' and 'network requests --all-epochs' to inspect why (these read-only diagnostics bypass the tab queue and run immediately even while a wait is stuck); you can also shorten the wait with --timeout-ms or check 'command status' / 'diagnose'."

type PageConditionState = Record<string, unknown>

export interface PageConditionWaitDefinition {
  checkSource: string
  setupSource?: string
  observeMutations: boolean
  /** URL 等待：监听页内 URL 变化事件，变化后立即补查而不是等下一个节拍。 */
  observeUrl?: boolean
  state?: {
    initial: Record<string, unknown>
    readSource: string
  }
}

interface WaitForPageConditionOptions {
  evaluateInTabContext: EvaluateInTabContext
  tabId: TabInput
  frameSelector: FrameSelector
  timeout: number
  timeoutMessage: string
  context?: CommandExecutionContext
  definition: PageConditionWaitDefinition
}

interface PageWaitAttemptResult<TResult> {
  outcome: PageWaitConditionOutcome<TResult>
  state?: PageConditionState
}

interface PageWaitShortResult<TResult> {
  hidden: boolean
  value: TResult | null
  state?: PageConditionState
}

function createWaitTimeoutError(timeout: number, timeoutMessage: string) {
  return createToolError('WAIT_NOT_CONFIRMED', timeoutMessage, {
    details: { timeoutMs: timeout },
    suggestedAction: WAIT_NOT_CONFIRMED_DIAGNOSTIC_HINT,
  })
}

function isContextDestroyedError(error: unknown): boolean {
  if ((error as { code?: unknown })?.code === 'EVAL_CONTEXT_DESTROYED') return true
  const message = error instanceof Error ? error.message : ''
  return /inspected target navigated or closed|cannot find context with specified id|execution context (?:was )?destroyed/i.test(
    message,
  )
}

function buildStateDeclarations(
  definition: PageConditionWaitDefinition,
  state: PageConditionState | undefined,
): string {
  if (!definition.state) return ''
  return Object.entries(definition.state.initial)
    .map(([key, initialValue]) => {
      const value =
        state && Object.prototype.hasOwnProperty.call(state, key) ? state[key] : initialValue
      return `let ${key} = ${JSON.stringify(value) ?? 'undefined'};`
    })
    .join('\n')
}

function buildStateRead(definition: PageConditionWaitDefinition): string {
  return definition.state ? `, state: (${definition.state.readSource})` : ''
}

function buildWaitAttemptExpression(
  definition: PageConditionWaitDefinition,
  operationId: string,
  remainingMs: number,
  state: PageConditionState | undefined,
): string {
  return `(async () => {
${getPageContextHelpersSource()}
${getPageWaitConditionHelperSource()}
${buildStateDeclarations(definition, state)}
${definition.setupSource ?? ''}
    const __pageWaitCancellation = createPageCancellationWaiter(${JSON.stringify(operationId)});
    try {
      const __outcome = await waitForPageCondition({
        document,
        createMutationObserver: (callback) => {
          if (typeof MutationObserver !== 'function') return null;
          return new MutationObserver(callback);
        },
        now: () => Date.now(),
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: (timer) => clearTimeout(timer),
        isHidden: () => document.hidden === true,
        addVisibilityListener: (callback) => {
          if (typeof document.addEventListener !== 'function') return () => {};
          document.addEventListener('visibilitychange', callback);
          return () => document.removeEventListener('visibilitychange', callback);
        },
        observeUrlChanges: (callback) => watchPageUrlChanges({
          global: globalThis,
          history: typeof history === 'object' && history ? history : null,
          eventTarget: typeof window === 'object' && window ? window : null,
          createEvent: (type) => {
            if (typeof Event !== 'function') return null;
            try {
              return new Event(type);
            } catch (error) {
              return null;
            }
          }
        }, callback)
      }, {
        timeoutMs: ${Math.max(0, remainingMs)},
        fallbackMs: ${WAIT_FALLBACK_MS},
        observeMutations: ${definition.observeMutations},
        observeUrl: ${definition.observeUrl === true},
        cancellation: __pageWaitCancellation.promise,
        check: async () => {
${definition.checkSource}
        }
      });
      return { outcome: __outcome${buildStateRead(definition)} };
    } finally {
      __pageWaitCancellation.dispose();
    }
  })()`
}

function buildShortCheckExpression(
  definition: PageConditionWaitDefinition,
  operationId: string,
  state: PageConditionState | undefined,
): string {
  return `(async () => {
${getPageContextHelpersSource()}
${getPageWaitConditionHelperSource()}
${buildStateDeclarations(definition, state)}
${definition.setupSource ?? ''}
    const __autobrowserWaitCheck = async () => {
${definition.checkSource}
    };
    const __pageWaitCancellation = createPageCancellationWaiter(${JSON.stringify(operationId)});
    try {
      const __value = await Promise.race([
        __autobrowserWaitCheck(),
        __pageWaitCancellation.promise
      ]);
      return { hidden: document.hidden === true, value: __value${buildStateRead(definition)} };
    } finally {
      __pageWaitCancellation.dispose();
    }
  })()`
}

/** 页内长 evaluate + 非节流调度；仅无可调度通道的隐藏页交回扩展侧短 evaluate 兜底。 */
export async function waitForPageCondition<TResult>({
  evaluateInTabContext,
  tabId,
  frameSelector,
  timeout,
  timeoutMessage,
  context,
  definition,
}: WaitForPageConditionOptions): Promise<TResult> {
  context?.throwIfCancelled()
  const domainDeadlineAt = Date.now() + timeout
  const commandDeadlineMs = context?.deadlineAt ? Date.parse(context.deadlineAt) : Number.NaN
  // 命令级 deadline 由队列统一计时并 abort context（唯一负责方）：这里只消费它，
  // 域内等待预算不越过命令 deadline；到点时等队列 abort 的原因（COMMAND_DEADLINE_EXCEEDED），
  // 不自行抢先抛域错误 WAIT_NOT_CONFIRMED，保证命令级超时只有一个稳定错误码。
  const deadlineBoundByCommand =
    Number.isFinite(commandDeadlineMs) && commandDeadlineMs <= domainDeadlineAt
  const deadlineAt = deadlineBoundByCommand ? commandDeadlineMs : domainDeadlineAt
  const timeoutController = new AbortController()
  const cancellationContext: CommandExecutionContext = {
    get cancelled() {
      return context?.cancelled === true || timeoutController.signal.aborted
    },
    signal: timeoutController.signal,
    deadlineAt: context?.deadlineAt ?? null,
    throwIfCancelled: () => {
      context?.throwIfCancelled()
      if (timeoutController.signal.aborted) throw timeoutController.signal.reason
    },
  }
  const forwardAbort = () => {
    if (!timeoutController.signal.aborted) timeoutController.abort(context?.signal.reason)
  }
  context?.signal.addEventListener('abort', forwardAbort, { once: true })
  if (context?.signal.aborted) forwardAbort()
  // 域超时定时器只是兜底（正常路径下命令 deadline 到达时 context 先 abort）；
  // 命令 deadline 更早时给同样宽限，确保不会抢在队列 abort 之前返回域错误。
  const timeoutTimer = setTimeout(
    () => {
      if (!timeoutController.signal.aborted) {
        timeoutController.abort(createWaitTimeoutError(timeout, timeoutMessage))
      }
    },
    Math.max(0, deadlineAt - Date.now() + WAIT_DEADLINE_GRACE_MS),
  )
  /** 到达 deadline：命令级 deadline 先等队列 abort，否则才落回域超时错误。 */
  const deadlineError = async (): Promise<never> => {
    if (deadlineBoundByCommand) {
      if (!cancellationContext.cancelled) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, WAIT_DEADLINE_GRACE_MS)
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          cancellationContext.signal.addEventListener('abort', onAbort, { once: true })
          if (cancellationContext.signal.aborted) onAbort()
        })
      }
      cancellationContext.throwIfCancelled()
    }
    throw createWaitTimeoutError(timeout, timeoutMessage)
  }
  let attempts = 0
  let conditionState: PageConditionState | undefined
  let shortPolling = false
  let finalShortCheck = false

  try {
    while (true) {
      // 即便取消恰好落在预算边界，也必须优先保留用户的 COMMAND_CANCELLED 原因。
      cancellationContext.throwIfCancelled()
      const remainingMs = Math.max(0, deadlineAt - Date.now())
      if (attempts > 0 && remainingMs <= 0 && !finalShortCheck) {
        return await deadlineError()
      }
      attempts += 1
      try {
        if (shortPolling) {
          const { value: outcome } = await evaluateWithPageCancellation<
            PageWaitShortResult<TResult>
          >({
            evaluateInTabContext,
            tabId,
            frameSelector,
            context: cancellationContext,
            cancellationContext,
            buildExpression: (operationId) =>
              buildShortCheckExpression(definition, operationId, conditionState),
            options: { timeoutMs: remainingMs + WAIT_CONDITION_EVALUATE_ALLOWANCE_MS },
          })
          conditionState = outcome?.state
          context?.throwIfCancelled()
          if (outcome?.value != null) return outcome.value
          if (outcome?.hidden === false) {
            shortPolling = false
            if (finalShortCheck || Date.now() >= deadlineAt) {
              return await deadlineError()
            }
            finalShortCheck = false
            continue
          }
          if (finalShortCheck || Date.now() >= deadlineAt) {
            return await deadlineError()
          }
          const delayRemainingMs = Math.max(0, deadlineAt - Date.now())
          finalShortCheck = delayRemainingMs <= WAIT_FALLBACK_MS
          await waitForDelay(
            Math.min(WAIT_FALLBACK_MS, delayRemainingMs),
            sleep,
            cancellationContext,
          )
          continue
        }

        const { value: attempt } = await evaluateWithPageCancellation<
          PageWaitAttemptResult<TResult>
        >({
          evaluateInTabContext,
          tabId,
          frameSelector,
          context: cancellationContext,
          cancellationContext,
          buildExpression: (operationId) =>
            buildWaitAttemptExpression(definition, operationId, remainingMs, conditionState),
          options: { timeoutMs: remainingMs + WAIT_CONDITION_EVALUATE_ALLOWANCE_MS },
        })
        conditionState = attempt?.state
        context?.throwIfCancelled()
        if (attempt?.outcome.status === 'matched') return attempt.outcome.value
        if (attempt?.outcome.status === 'hidden') {
          shortPolling = true
          finalShortCheck = false
          continue
        }
        return await deadlineError()
      } catch (error) {
        context?.throwIfCancelled()
        if ((error as { code?: unknown })?.code === 'WAIT_NOT_CONFIRMED') throw error
        if (!isContextDestroyedError(error)) throw error
        conditionState = undefined
        shortPolling = false
        finalShortCheck = false
        const retryRemainingMs = deadlineAt - Date.now()
        if (retryRemainingMs <= 0) return await deadlineError()
        // 等执行上下文重建，但不开启新预算，也不把旧文档结果当成成功。
        await waitForDelay(Math.min(25, retryRemainingMs), sleep, cancellationContext)
      }
    }
  } finally {
    clearTimeout(timeoutTimer)
    context?.signal.removeEventListener('abort', forwardAbort)
  }
}
