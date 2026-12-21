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

interface NormalizeBatchStepOptions {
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

function normalizeBatchStepCondition(value: unknown, index: number): BatchStepCondition {
  const reason = validateBatchConditionShape(value)
  if (reason !== null) {
    throw new Error(`invalid batch step ${index + 1}: ${reason}`)
  }
  // 形状校验已确认是对象且字段类型合法；这里只按原规则收拢显式声明的字段。
  if (!isRecord(value)) {
    // validateBatchConditionShape 对非对象已返回原因，这里仅用于类型收窄
    throw new Error(`invalid batch step ${index + 1}: when must be an object`)
  }
  const condition: BatchStepCondition = { step: value.step as string | number }
  if (value.path !== undefined) {
    condition.path = value.path as string
  }
  if (value.equals !== undefined) {
    condition.equals = value.equals
  }
  if (value.truthy !== undefined) {
    condition.truthy = value.truthy as boolean
  }
  if (value.exists !== undefined) {
    condition.exists = value.exists as boolean
  }
  return condition
}

/**
 * 校验 batch when 条件的形状，返回不含 "invalid batch step N: " 前缀的精确原因；
 * 形状合法时返回 null。CLI 协议校验与扩展归一化共用同一校验顺序与文案。
 */
export function validateBatchConditionShape(value: unknown): string | null {
  if (!isRecord(value)) {
    return 'when must be an object'
  }

  const stepRef = value.step
  const isStringRef = typeof stepRef === 'string' && stepRef.trim().length > 0
  const isIntegerRef = typeof stepRef === 'number' && Number.isInteger(stepRef) && stepRef >= 1
  if (!isStringRef && !isIntegerRef) {
    return 'when.step must be a step id string or a positive integer'
  }

  if (value.path !== undefined && typeof value.path !== 'string') {
    return 'when.path must be a string'
  }

  const declared = ['equals', 'truthy', 'exists'].filter((key) => key in value)
  if (declared.length !== 1) {
    return 'when must declare exactly one of equals, truthy, or exists'
  }

  if (value.truthy !== undefined && typeof value.truthy !== 'boolean') {
    return 'when.truthy must be a boolean'
  }

  if (value.exists !== undefined && typeof value.exists !== 'boolean') {
    return 'when.exists must be a boolean'
  }

  return null
}

/**
 * 把 when.step 引用（1 起始的下标或步骤 id）解析成步骤数组里的 0 起始下标，解析不到返回 null。
 * trimStringRef 仅对引用调用 trim；调用方需保证传入的步骤 id 已按同口径归一（CLI 协议校验会先 trim id）。
 */
export function resolveBatchStepReferenceIndex(
  steps: ReadonlyArray<{ id?: string }>,
  ref: string | number,
  options: { trimStringRef?: boolean } = {},
): number | null {
  if (typeof ref === 'number') {
    return ref >= 1 && ref <= steps.length ? ref - 1 : null
  }
  // 运行时非法类型（绕过形状校验的非字符串/数字）按引用不到处理，与旧实现保持一致
  const rawRef: unknown = ref
  if (typeof rawRef !== 'string') return null
  const target = options.trimStringRef === true ? rawRef.trim() : rawRef
  const matchedIndex = steps.findIndex((step) => step.id === target)
  return matchedIndex === -1 ? null : matchedIndex
}

/**
 * 顺序检查所有带 when 的步骤，返回首个引用缺失或引用自身/后续步骤的违规项；
 * index 为 0 起始下标，全部指向更早步骤时返回 null。
 */
export function validateBatchWhenReferenceOrder(
  steps: ReadonlyArray<{ id?: string; when?: BatchStepCondition }>,
  options: { trimStringRef?: boolean } = {},
): { index: number; ref: string | number } | null {
  for (const [index, step] of steps.entries()) {
    const when = step.when
    if (!when) continue
    const referencedIndex = resolveBatchStepReferenceIndex(steps, when.step, options)
    if (referencedIndex === null || referencedIndex >= index) {
      return { index, ref: when.step }
    }
  }
  return null
}

/** batch when 的 equals 值比较：先 Object.is，再按数组/普通对象深比较，其余类型不同即不等。 */
export function batchValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true
  }
  if (typeof a !== typeof b) {
    return false
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => batchValuesEqual(item, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) => Object.prototype.hasOwnProperty.call(b, key) && batchValuesEqual(a[key], b[key]),
      )
    )
  }
  return false
}

/** 按点路径读取前置步骤结果；路径段为规范数组下标时才能穿过数组，缺失即返回 exists:false。 */
export function getBatchStepResultValue(
  container: unknown,
  path: string | undefined,
): { exists: boolean; value: unknown } {
  if (!path) {
    return { exists: true, value: container }
  }

  let current: unknown = container
  for (const part of path.split('.')) {
    if (current === null || current === undefined) {
      return { exists: false, value: undefined }
    }
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(part)) {
        return { exists: false, value: undefined }
      }
      const arrayIndex = Number(part)
      if (arrayIndex >= current.length) {
        return { exists: false, value: undefined }
      }
      current = current[arrayIndex]
      continue
    }
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(record, part)) {
        return { exists: false, value: undefined }
      }
      current = record[part]
      continue
    }
    return { exists: false, value: undefined }
  }

  return { exists: true, value: current }
}

/** 求值 when 条件：被引用的前置 step 必须已成功执行且未跳过，再按 path/谓词匹配其结果 */
export function evaluateBatchStepCondition(
  condition: BatchStepCondition,
  steps: ReadonlyArray<{ id?: string }>,
  results: ReadonlyArray<{
    skipped?: boolean
    response?: { ok: boolean; result?: unknown }
  }>,
  currentIndex: number,
): boolean {
  const referencedIndex = resolveBatchStepReferenceIndex(steps, condition.step)
  if (
    referencedIndex === null ||
    referencedIndex >= currentIndex ||
    referencedIndex >= results.length
  ) {
    return false
  }

  const referencedResult = results[referencedIndex]
  if (!referencedResult) return false
  if (referencedResult.skipped || referencedResult.response?.ok !== true) {
    return false
  }

  const { exists, value } = getBatchStepResultValue(
    referencedResult.response.result,
    condition.path,
  )

  if (condition.exists !== undefined) {
    return condition.exists === exists
  }
  if (condition.truthy !== undefined) {
    return condition.truthy ? Boolean(value) : !value
  }
  if (condition.equals !== undefined) {
    return exists && batchValuesEqual(condition.equals, value)
  }
  return false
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
