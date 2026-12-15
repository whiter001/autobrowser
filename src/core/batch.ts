/** batch 步骤的条件：引用前置步骤的结果，再按 path/谓词匹配 */
import { isRecord } from './record.js'

export interface BatchStepCondition {
  step: string | number
  path?: string
  equals?: unknown
  truthy?: boolean
  exists?: boolean
}

/** 规范化后的 batch 步骤 */
export interface BatchStep {
  command: string
  args: Record<string, unknown>
  label: string | null
  id?: string
  when?: BatchStepCondition
  skipRemainingOnFailure?: boolean
}

export interface NormalizeBatchStepOptions {
  /**
   * 兼容 CLI 旧行为：数组也按对象处理，随后因缺少 command 报 `missing command`；
   * 默认按扩展行为把数组视为非对象，报 `expected a command string or object`。
   */
  allowArray?: boolean
}

interface BatchStepObject {
  command?: unknown
  args?: unknown
  label?: unknown
  id?: unknown
  when?: unknown
  skipRemainingOnFailure?: unknown
}

export function normalizeBatchStepCondition(value: unknown, index: number): BatchStepCondition {
  if (!isRecord(value)) {
    throw new Error(`invalid batch step ${index + 1}: when must be an object`)
  }

  const stepRef = value.step
  const isStringRef = typeof stepRef === 'string' && stepRef.trim().length > 0
  const isIntegerRef = typeof stepRef === 'number' && Number.isInteger(stepRef) && stepRef >= 1
  if (!isStringRef && !isIntegerRef) {
    throw new Error(
      `invalid batch step ${index + 1}: when.step must be a step id string or a positive integer`,
    )
  }

  if (value.path !== undefined && typeof value.path !== 'string') {
    throw new Error(`invalid batch step ${index + 1}: when.path must be a string`)
  }

  const declared = ['equals', 'truthy', 'exists'].filter((key) => key in value)
  if (declared.length !== 1) {
    throw new Error(
      `invalid batch step ${index + 1}: when must declare exactly one of equals, truthy, or exists`,
    )
  }

  if (value.truthy !== undefined && typeof value.truthy !== 'boolean') {
    throw new Error(`invalid batch step ${index + 1}: when.truthy must be a boolean`)
  }

  if (value.exists !== undefined && typeof value.exists !== 'boolean') {
    throw new Error(`invalid batch step ${index + 1}: when.exists must be a boolean`)
  }

  const condition: BatchStepCondition = { step: stepRef as string | number }
  if (value.path !== undefined) {
    condition.path = value.path
  }
  if (value.equals !== undefined) {
    condition.equals = value.equals
  }
  if (value.truthy !== undefined) {
    condition.truthy = value.truthy
  }
  if (value.exists !== undefined) {
    condition.exists = value.exists
  }
  return condition
}

export function normalizeBatchStep(
  value: unknown,
  index: number,
  options: NormalizeBatchStepOptions = {},
): BatchStep {
  if (typeof value === 'string') {
    const command = value.trim()
    if (!command) {
      throw new Error(`invalid batch step ${index + 1}: empty command string`)
    }

    return {
      command,
      args: {},
      label: null,
    }
  }

  const isObjectLike = options.allowArray
    ? Boolean(value) && typeof value === 'object'
    : isRecord(value)
  if (!isObjectLike) {
    throw new Error(`invalid batch step ${index + 1}: expected a command string or object`)
  }

  const record = value as BatchStepObject
  const command = typeof record.command === 'string' ? record.command.trim() : ''
  if (!command) {
    throw new Error(`invalid batch step ${index + 1}: missing command`)
  }

  if (record.args !== undefined && !isRecord(record.args)) {
    throw new Error(`invalid batch step ${index + 1}: args must be an object`)
  }

  const step: BatchStep = {
    command,
    args: isRecord(record.args) ? record.args : {},
    label: typeof record.label === 'string' && record.label.trim() ? record.label.trim() : null,
  }

  if (record.id !== undefined && record.id !== null) {
    if (typeof record.id !== 'string' || !record.id.trim()) {
      throw new Error(`invalid batch step ${index + 1}: id must be a non-empty string`)
    }
    step.id = record.id.trim()
  }

  if (record.skipRemainingOnFailure !== undefined && record.skipRemainingOnFailure !== null) {
    if (typeof record.skipRemainingOnFailure !== 'boolean') {
      throw new Error(`invalid batch step ${index + 1}: skipRemainingOnFailure must be a boolean`)
    }
    step.skipRemainingOnFailure = record.skipRemainingOnFailure
  }

  if (record.when !== undefined && record.when !== null) {
    step.when = normalizeBatchStepCondition(record.when, index)
  }

  return step
}
