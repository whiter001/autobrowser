import {
  evaluateBatchStepCondition,
  normalizeBatchStep as normalizeSharedBatchStep,
  validateBatchWhenReferenceOrder,
  type BatchStep as SharedBatchStep,
} from '../../src/core/batch.js'
import { createCodedError, serializeCommandFailure, type SerializedCommandError } from './errors.js'
import { sleep } from './timers.js'
import type { CommandExecutionContext } from './command-queue.js'
import { readBooleanArg, readNumberArg } from './command-router-context.js'
import type { CommandArgs } from './types.js'

type BatchCommandStep = SharedBatchStep

interface BatchCommandStepResult {
  index: number
  command: string
  args: CommandArgs
  label: string | null
  id?: string
  skipped?: true
  reason?: string
  response?: { ok: true; result: unknown } | { ok: false; error: SerializedCommandError }
}

interface BatchCommandOptions {
  continueOnError: boolean
  retries: number
  retryDelayMs: number
}

interface BatchCommandSummary {
  total: number
  completed: number
  succeeded: number
  failed: number
  skippedCount: number
  retried: number
  continueOnError: boolean
  retries: number
  retryDelayMs: number
  terminated?: true
}

/** batch 步骤复用的命令执行入口；由路由器注入同一个 executeCommand，保持单一入口 */
type BatchCommandExecutor = (
  command: string,
  args?: CommandArgs,
  options?: {
    skipQueue?: boolean
    /** 步骤避让外层 batch 已持有的队列槽，避免同键重入自死锁 */
    avoidQueueKey?: string
    /** 外层 batch 已持有的队列槽 key，嵌套 batch 继续向下传递给其步骤 */
    batchHeldQueueKey?: string
    request?: { id?: string; deadlineAt?: string }
    context?: CommandExecutionContext
  },
) => Promise<unknown>

/**
 * batch 命令处理器：步骤的规范化、条件求值、重试与汇总都收敛在这里，
 * 命令执行入口由调用方注入，避免反向依赖路由器。
 */
export function createBatchCommandHandler(executeCommand: BatchCommandExecutor) {
  function readBatchCommandSteps(args: CommandArgs): BatchCommandStep[] {
    const rawSteps = args.steps
    if (!Array.isArray(rawSteps)) {
      throw new Error('batch steps must be a JSON array')
    }

    return rawSteps.map((value, index) => normalizeSharedBatchStep(value, index))
  }

  function readBatchCommandOptions(args: CommandArgs): BatchCommandOptions {
    return {
      continueOnError: readBooleanArg(args, 'continueOnError', false),
      retries: Math.max(0, Math.floor(readNumberArg(args, 'retries', 0))),
      retryDelayMs: Math.max(0, Math.floor(readNumberArg(args, 'retryDelayMs', 0))),
    }
  }

  async function waitForRetryDelay(ms: number): Promise<void> {
    if (ms <= 0) {
      return
    }

    await sleep(ms)
  }

  function createBatchStepResponse(result: unknown): { ok: true; result: unknown } {
    return {
      ok: true,
      result,
    }
  }

  function createBatchStepFailureResponse(error: unknown): {
    ok: false
    error: SerializedCommandError
  } {
    return serializeCommandFailure(error)
  }

  function createBatchSummary(
    total: number,
    completed: number,
    succeeded: number,
    failed: number,
    skippedCount: number,
    retried: number,
    options: BatchCommandOptions,
    terminated = false,
  ): BatchCommandSummary {
    return {
      total,
      completed,
      succeeded,
      failed,
      skippedCount,
      retried,
      continueOnError: options.continueOnError,
      retries: options.retries,
      retryDelayMs: options.retryDelayMs,
      ...(terminated ? { terminated: true as const } : {}),
    }
  }

  async function executeBatchStep(
    step: BatchCommandStep,
    index: number,
    options: BatchCommandOptions,
    context?: CommandExecutionContext,
    heldQueueKey?: string,
  ): Promise<{
    result: BatchCommandStepResult
    failed: boolean
    retryCount: number
  }> {
    let attempt = 0
    let lastError: unknown = null
    let retryCount = 0
    // 防御性截断：确保 retries 是有限非负整数，避免 Infinity/NaN 导致无限循环
    const maxRetries = Number.isFinite(options.retries)
      ? Math.max(0, Math.floor(options.retries))
      : 0

    while (attempt <= maxRetries) {
      context?.throwIfCancelled()
      try {
        // 嵌套 batch 容器不占新队列槽；叶子步骤交给路由决定：与外层 batch 同键时原地执行
        // （单目标 batch 保持原子块），不同键时进入目标 tab 的 FIFO 与外部命令互斥。
        const result = await executeCommand(step.command, step.args, {
          skipQueue: step.command === 'batch',
          ...(heldQueueKey !== undefined
            ? { avoidQueueKey: heldQueueKey, batchHeldQueueKey: heldQueueKey }
            : {}),
          ...(context !== undefined ? { context } : {}),
        })
        context?.throwIfCancelled()
        return {
          result: {
            index: index + 1,
            command: step.command,
            args: step.args,
            label: step.label,
            ...(step.id ? { id: step.id } : {}),
            response: createBatchStepResponse(result),
          },
          failed: false,
          retryCount,
        }
      } catch (error) {
        context?.throwIfCancelled()
        lastError = error
        if (attempt >= maxRetries) {
          break
        }

        retryCount += 1
        await waitForRetryDelay(options.retryDelayMs)
        context?.throwIfCancelled()
      }

      attempt += 1
    }

    return {
      result: {
        index: index + 1,
        command: step.command,
        args: step.args,
        label: step.label,
        ...(step.id ? { id: step.id } : {}),
        response: createBatchStepFailureResponse(lastError),
      },
      failed: true,
      retryCount,
    }
  }

  function createSkippedBatchStepResult(
    step: BatchCommandStep,
    index: number,
    reason: string,
  ): BatchCommandStepResult {
    return {
      index: index + 1,
      command: step.command,
      args: step.args,
      label: step.label,
      ...(step.id ? { id: step.id } : {}),
      skipped: true,
      reason,
    }
  }

  function validateBatchWhenReferences(steps: BatchCommandStep[]): void {
    const violated = validateBatchWhenReferenceOrder(steps)
    if (violated !== null) {
      throw new Error(
        `invalid batch step ${violated.index + 1}: when.step must reference an earlier step (got ${JSON.stringify(violated.ref)})`,
      )
    }
  }

  async function handleBatchCommand(
    args: CommandArgs,
    context?: CommandExecutionContext,
    heldQueueKey?: string,
  ): Promise<{ steps: BatchCommandStepResult[]; summary: BatchCommandSummary }> {
    const steps = readBatchCommandSteps(args)
    const options = readBatchCommandOptions(args)
    validateBatchWhenReferences(steps)
    const results: BatchCommandStepResult[] = []
    let succeeded = 0
    let failed = 0
    let retried = 0
    let skippedCount = 0
    let terminated = false
    let terminatedAtIndex: number | null = null

    for (const [index, step] of steps.entries()) {
      context?.throwIfCancelled()
      if (terminated) {
        skippedCount += 1
        results.push(
          createSkippedBatchStepResult(
            step,
            index,
            `terminated: step ${terminatedAtIndex} failed with skipRemainingOnFailure`,
          ),
        )
        continue
      }

      if (step.when) {
        const conditionMet = evaluateBatchStepCondition(step.when, steps, results, index)
        if (!conditionMet) {
          skippedCount += 1
          results.push(
            createSkippedBatchStepResult(
              step,
              index,
              `skipped: when condition not met (references step ${String(step.when.step)})`,
            ),
          )
          continue
        }
      }

      const stepExecution = await executeBatchStep(step, index, options, context, heldQueueKey)
      results.push(stepExecution.result)

      if (stepExecution.failed) {
        failed += 1
        retried += stepExecution.retryCount

        // skipRemainingOnFailure 只在 continueOnError 下生效：失败时不继续执行后续步骤，而是显式终止。
        if (step.skipRemainingOnFailure === true && options.continueOnError) {
          terminated = true
          terminatedAtIndex = index + 1
          continue
        }

        if (!options.continueOnError) {
          const summary = createBatchSummary(
            steps.length,
            results.length - skippedCount,
            succeeded,
            failed,
            skippedCount,
            retried,
            options,
          )
          const batchError = createCodedError(
            `batch step ${index + 1} failed: ${step.command}`,
            'BATCH_STEP_FAILED',
            {
              details: {
                steps: results,
                failedStep: stepExecution.result,
                summary,
              },
            },
          )
          throw batchError
        }

        continue
      }

      succeeded += 1
      retried += stepExecution.retryCount
    }

    return {
      steps: results,
      summary: createBatchSummary(
        steps.length,
        results.length - skippedCount,
        succeeded,
        failed,
        skippedCount,
        retried,
        options,
        terminated,
      ),
    }
  }

  return { handleBatchCommand }
}
