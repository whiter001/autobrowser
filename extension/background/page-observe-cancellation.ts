import type { CommandExecutionContext } from './command-queue.js'
import { abortAware } from './page-input-navigation-helpers.js'
import { getPageCancellationHelperSource } from './page-script-sources.js'
import { withFrameSelectorOptions } from './targeting.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  FrameSelector,
  TabInput,
  TabWithId,
} from './types.js'

const PAGE_CANCELLATION_PROBE_TIMEOUT_MS = 2_000

interface EvaluateWithPageCancellationOptions {
  evaluateInTabContext: EvaluateInTabContext
  tabId: TabInput
  frameSelector: FrameSelector
  context?: CommandExecutionContext
  /** wait 总预算等额外取消源；原 evaluate 的 commandContext 仍使用 context。 */
  cancellationContext?: CommandExecutionContext
  buildExpression: (operationId: string) => string
  options?: EvaluateInTabContextOptions
}

interface PageEvaluationResult<TValue> {
  tab: TabWithId
  response: { result: unknown }
  value: TValue | null
}

function buildCancellationProbeExpression(operationId: string): string {
  return `(() => {
${getPageCancellationHelperSource()}
    cancelPageCancellation(${JSON.stringify(operationId)});
    return true;
  })()`
}

/**
 * 给已经发出的长 evaluate 增加协作式取消。
 *
 * abortAware 只决定扩展何时停止等待；同 frame/isolated world 的无 commandContext 探针
 * 负责唤醒页内 sleep。原 evaluate 仍带 commandContext，因而启动途中取消也不会漏发。
 */
export async function evaluateWithPageCancellation<TValue>({
  evaluateInTabContext,
  tabId,
  frameSelector,
  context,
  cancellationContext,
  buildExpression,
  options = {},
}: EvaluateWithPageCancellationOptions): Promise<PageEvaluationResult<TValue>> {
  const abortContext = cancellationContext ?? context
  abortContext?.throwIfCancelled()
  const operationId = crypto.randomUUID()
  const expression = `(async () => {
${getPageCancellationHelperSource()}
    installPageCancellation(${JSON.stringify(operationId)});
    try {
      return await (${buildExpression(operationId)});
    } finally {
      cleanupPageCancellation(${JSON.stringify(operationId)});
    }
  })()`

  let evaluationStarted = false
  const onAbort = () => {
    // 预取消或启动前取消不应产生任何页面调用；只有原 evaluate 已启动才需要探针。
    if (!evaluationStarted) return
    try {
      const probe = evaluateInTabContext<boolean>(
        tabId,
        buildCancellationProbeExpression(operationId),
        withFrameSelectorOptions(frameSelector, {
          timeoutMs: PAGE_CANCELLATION_PROBE_TIMEOUT_MS,
        }),
      )
      // 探针只是 best-effort：无论如何，调用方都必须收到原 commandContext 的取消错误。
      void probe.catch(() => {})
    } catch {
      // 测试替身或非标准实现可能同步抛错，同样不能覆盖 COMMAND_CANCELLED。
    }
  }

  abortContext?.signal.addEventListener('abort', onAbort)
  try {
    // 覆盖 addEventListener 前后信号已变化的边界；此时尚未启动原 evaluate，也不发探针。
    abortContext?.throwIfCancelled()
    evaluationStarted = true
    let evaluation: Promise<PageEvaluationResult<TValue>>
    try {
      evaluation = evaluateInTabContext<TValue>(
        tabId,
        expression,
        withFrameSelectorOptions(frameSelector, {
          ...options,
          ...(context ? { commandContext: context } : {}),
        }),
      )
    } catch (error) {
      abortContext?.throwIfCancelled()
      throw error
    }
    // abort 可能发生在 evaluate 启动期间，使 abortAware 的发送前检查直接抛出；
    // 此时原 Promise 没有 race 观察者，仍需兜底处理它之后的迟到拒绝。
    void evaluation.catch(() => {})
    const result = await abortAware(evaluation, abortContext)
    abortContext?.throwIfCancelled()
    return result
  } finally {
    abortContext?.signal.removeEventListener('abort', onAbort)
  }
}
