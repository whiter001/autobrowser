/**
 * batch 命令参数校验：步骤字段/条件引用顺序与递归步骤形状校验。
 * batch 步骤会递归校验内层命令；validateShape 由入口注入，避免 batch 与入口模块循环依赖。
 */

import {
  validateBatchConditionShape,
  validateBatchWhenReferenceOrder,
  type BatchStepCondition,
} from '../batch.js'
import { isRecord } from '../record.js'
import { COMMAND_CATALOG } from '../commands/schema.js'
import {
  createCommandArgsValidationError,
  readBooleanField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
} from './helpers.js'

/** 扩展可执行的 wire 命令名集合；run 在 relay 本地执行，不在扩展 handler 表中，不能作为 batch 步骤。 */
const EXTENSION_WIRE_COMMANDS = new Set<string>(COMMAND_CATALOG.map((entry) => entry.name))

const BATCH_STEP_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'command',
  'args',
  'label',
  'id',
  'skipRemainingOnFailure',
  'when',
])

function validateBatchWhen(value: unknown): void {
  const reason = validateBatchConditionShape(value)
  if (reason !== null) {
    throw new Error(reason)
  }
}

/**
 * 拒绝不能作为 batch 步骤的命令。
 * browsing-data.remove 有不可自动重放的删除副作用，batch 重试可能重复删除，只能单独执行。
 */
function assertBatchStepCommandAllowed(command: string): void {
  if (command === 'download' || command === 'run') {
    throw new Error(`${command} cannot run as a batch step; run it as a separate command`)
  }
  if (command === 'browsing-data.remove') {
    throw new Error(
      'browsing-data.remove cannot run as a batch step; it has deletion side effects that must not be replayed by batch retries, so run it as a separate command outside batch',
    )
  }
}

function validateBatchStep(
  value: unknown,
  index: number,
  validateShape: (command: string, args: unknown) => void,
): void {
  const stepLabel = `step ${index + 1}`

  try {
    if (typeof value === 'string') {
      const stepCommand = value.trim()
      if (!stepCommand) {
        throw new Error('command must be a string')
      }
      if (
        stepCommand === 'download' ||
        stepCommand === 'run' ||
        stepCommand === 'browsing-data.remove'
      ) {
        assertBatchStepCommandAllowed(stepCommand)
      }
      if (!EXTENSION_WIRE_COMMANDS.has(stepCommand)) {
        throw new Error(`unknown command for batch step: ${stepCommand}`)
      }
      // 与对象步骤同一口径：用空 args 跑严格字段校验，提前拒绝缺少必填参数或纯拼错的步骤
      validateShape(stepCommand, {})
      return
    }

    if (!isRecord(value)) {
      throw new Error('expected a command string or object')
    }

    for (const key of Object.keys(value)) {
      if (!BATCH_STEP_ALLOWED_KEYS.has(key)) {
        throw createCommandArgsValidationError(
          'batch',
          `unexpected batch step field: ${key} (allowed: command, args, label, id, skipRemainingOnFailure, when)`,
          { field: key, allowed: [...BATCH_STEP_ALLOWED_KEYS] },
        )
      }
    }

    const command = typeof value.command === 'string' ? value.command.trim() : ''
    if (!command) {
      throw new Error('command must be a non-empty string')
    }

    // 文件直传要占用 relay 的 pending 请求来登记落盘路径，batch 步骤没有独立请求
    // browsing-data.remove 的删除副作用在 batch 重试下会被重复执行，同样禁止作为步骤
    if (command === 'download' || command === 'run' || command === 'browsing-data.remove') {
      assertBatchStepCommandAllowed(command)
    }

    if (value.args !== undefined && !isRecord(value.args)) {
      throw new Error('args must be an object')
    }

    if (value.label !== undefined && value.label !== null && typeof value.label !== 'string') {
      throw new Error('label must be a string')
    }

    if (value.id !== undefined && value.id !== null) {
      if (typeof value.id !== 'string' || !value.id.trim()) {
        throw new Error('id must be a non-empty string')
      }
    }

    if (
      value.skipRemainingOnFailure !== undefined &&
      typeof value.skipRemainingOnFailure !== 'boolean'
    ) {
      throw new Error('skipRemainingOnFailure must be a boolean')
    }

    if (value.when !== undefined) {
      validateBatchWhen(value.when)
    }

    validateShape(command, value.args ?? {})
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const innerDetails = isRecord((error as { details?: unknown } | null)?.details)
      ? (error as { details: Record<string, unknown> }).details
      : {}
    // 透传可自纠的字段级诊断键，不带整包 value（避免脚本/大 base64 把错误详情撑爆）
    throw createCommandArgsValidationError('batch', `${stepLabel}: ${reason}`, {
      stepIndex: index + 1,
      ...(isRecord(value) && typeof value.command === 'string'
        ? { command: value.command.trim() }
        : typeof value === 'string'
          ? { command: value.trim() }
          : {}),
      ...(typeof innerDetails.field === 'string' ? { field: innerDetails.field } : {}),
      ...(Array.isArray(innerDetails.unexpected) ? { unexpected: innerDetails.unexpected } : {}),
      ...(Array.isArray(innerDetails.allowed) ? { allowed: innerDetails.allowed } : {}),
      ...(Array.isArray(innerDetails.allowedValues)
        ? { allowedValues: innerDetails.allowedValues }
        : {}),
      ...(typeof innerDetails.reason === 'string' ? { stepReason: innerDetails.reason } : {}),
    })
  }
}

export function validateBatchArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
  validateShape: (command: string, args: unknown) => void,
): boolean {
  if (command !== 'batch') return false
  validateBatchShape(command, normalizedArgs, validateShape)
  return true
}

function validateBatchShape(
  command: string,
  normalizedArgs: Record<string, unknown>,
  validateShape: (command: string, args: unknown) => void,
): void {
  switch (command) {
    case 'batch': {
      const steps = normalizedArgs.steps
      if (!Array.isArray(steps)) {
        throw createCommandArgsValidationError(command, 'steps must be an array', {
          field: 'steps',
          value: steps,
        })
      }

      steps.forEach((step, index) => validateBatchStep(step, index, validateShape))

      const stepIds = new Map<string, number>()
      steps.forEach((step, index) => {
        if (isRecord(step) && typeof step.id === 'string' && step.id.trim()) {
          const id = step.id.trim()
          if (stepIds.has(id)) {
            throw createCommandArgsValidationError(
              command,
              `step ${index + 1}: duplicate step id: ${id}`,
              { stepIndex: index + 1, stepId: id },
            )
          }
          stepIds.set(id, index)
        }
      })

      // 与归一化后的 batch 步骤同一口径：id 按 trim 后比较，引用也 trim，再统一检查是否指向更早步骤。
      const whenSteps = steps.map((step) => {
        if (!isRecord(step)) return {}
        const id = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : undefined
        const when = isRecord(step.when) ? (step.when as unknown as BatchStepCondition) : undefined
        return {
          ...(id !== undefined ? { id } : {}),
          ...(when !== undefined ? { when } : {}),
        }
      })
      const violated = validateBatchWhenReferenceOrder(whenSteps, { trimStringRef: true })
      if (violated !== null) {
        throw createCommandArgsValidationError(
          command,
          `step ${violated.index + 1}: when.step must reference an earlier step: ${String(violated.ref)}`,
          { stepIndex: violated.index + 1, whenStep: violated.ref },
        )
      }

      readBooleanField(normalizedArgs, 'continueOnError', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'retries', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'retryDelayMs', command)
      return
    }
    default:
      return
  }
}
