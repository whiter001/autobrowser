import { writeFile } from 'node:fs/promises'
import { MAX_BATCH_DEPTH } from '../../core/command-budget.js'
import { commandSupportsFrameTarget, commandSupportsTabTarget } from '../../core/command-spec.js'
import { isRecord } from '../client.js'
import type { ScreenshotArgs } from '../parse.js'
import { helpRequested, parseOrThrow } from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

interface BatchStepWhen {
  step: string | number
  path?: string
  equals?: unknown
  truthy?: boolean
  exists?: boolean
}

interface BatchStepObject {
  command?: unknown
  args?: unknown
  label?: unknown
  id?: unknown
  when?: unknown
  skipRemainingOnFailure?: unknown
}

interface BatchInputObject {
  steps?: unknown
  continueOnError?: unknown
  retries?: unknown
  retryDelayMs?: unknown
}

interface BatchStep {
  command: string
  args: Record<string, unknown>
  label: string | null
  id?: string
  when?: BatchStepWhen
  skipRemainingOnFailure?: boolean
}

interface BatchOptions {
  continueOnError: boolean
  retries: number
  retryDelayMs: number
}

interface BatchInput {
  steps: BatchStep[]
  options: BatchOptions
}

function normalizeBatchStepForDispatch(
  step: BatchStep,
  context: CommandContext,
  depth = 0,
): BatchStep {
  const args: Record<string, unknown> = { ...step.args }

  // path 是 CLI-only 的落盘参数，扩展侧参数校验不认识它；转发前剥离，成功后由 CLI 按原 path 写文件。
  if (step.command === 'screenshot' && args.path !== undefined) {
    if (typeof args.path !== 'string' || args.path.trim() === '') {
      throw new Error('screenshot args.path must be a non-empty string')
    }
    delete args.path
  }

  // 步骤显式给了 handle 时，全局 --tab 不能覆盖它；否则 handle 与 tabId 会同时发出去。
  if (
    args.handle === undefined &&
    commandSupportsTabTarget(step.command) &&
    args.tabId === undefined &&
    context.flags.tab
  ) {
    args.tabId = context.flags.tab
  }

  if (commandSupportsFrameTarget(step.command) && args.frame === undefined && context.flags.frame) {
    args.frame = context.flags.frame
  }

  // 递归归一化嵌套 batch，让全局目标同样作用到子步骤；深度上限与 command-budget 对齐，
  // 更深的结构不再展开，交给 requestCommand 的参数校验报错。
  if (step.command === 'batch' && Array.isArray(args.steps) && depth < MAX_BATCH_DEPTH) {
    args.steps = args.steps.map((nested) => normalizeNestedBatchStep(nested, context, depth + 1))
  }

  return {
    ...step,
    args,
  }
}

function normalizeNestedBatchStep(
  nested: unknown,
  context: CommandContext,
  depth: number,
): unknown {
  // 嵌套步骤可能仍是字符串简写，展开后同样要注入全局目标
  if (typeof nested === 'string') {
    const command = nested.trim()
    return command
      ? normalizeBatchStepForDispatch({ command, args: {}, label: null }, context, depth)
      : nested
  }

  if (!isRecord(nested) || typeof nested.command !== 'string') {
    return nested
  }

  const command = nested.command.trim()
  if (!command) {
    return nested
  }

  // args 非法时原样透传，避免把校验错误改写成空 args
  const args = nested.args === undefined ? {} : nested.args
  if (args === null || Array.isArray(args) || typeof args !== 'object') {
    return { ...nested, command }
  }

  return normalizeBatchStepForDispatch(
    {
      ...(nested as unknown as BatchStep),
      command,
      args: args as Record<string, unknown>,
    },
    context,
    depth,
  )
}

function normalizeBatchWhen(value: unknown, index: number): BatchStepWhen {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid batch step ${index + 1}: when must be an object`)
  }

  const record = value as BatchStepWhen
  const stepRef = record.step
  const isStringRef = typeof stepRef === 'string' && stepRef.trim().length > 0
  const isIntegerRef = typeof stepRef === 'number' && Number.isInteger(stepRef) && stepRef >= 1
  if (!isStringRef && !isIntegerRef) {
    throw new Error(
      `invalid batch step ${index + 1}: when.step must be a step id string or a positive integer`,
    )
  }

  if (record.path !== undefined && typeof record.path !== 'string') {
    throw new Error(`invalid batch step ${index + 1}: when.path must be a string`)
  }

  const declared = ['equals', 'truthy', 'exists'].filter((key) => key in (value as object))
  if (declared.length !== 1) {
    throw new Error(
      `invalid batch step ${index + 1}: when must declare exactly one of equals, truthy, or exists`,
    )
  }

  if (record.truthy !== undefined && typeof record.truthy !== 'boolean') {
    throw new Error(`invalid batch step ${index + 1}: when.truthy must be a boolean`)
  }

  if (record.exists !== undefined && typeof record.exists !== 'boolean') {
    throw new Error(`invalid batch step ${index + 1}: when.exists must be a boolean`)
  }

  const when: BatchStepWhen = { step: stepRef as string | number }
  if (record.path !== undefined) {
    when.path = record.path
  }
  if (record.equals !== undefined) {
    when.equals = record.equals
  }
  if (record.truthy !== undefined) {
    when.truthy = record.truthy
  }
  if (record.exists !== undefined) {
    when.exists = record.exists
  }
  return when
}

function normalizeBatchStep(value: unknown, index: number): BatchStep {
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

  if (!value || typeof value !== 'object') {
    throw new Error(`invalid batch step ${index + 1}: expected a command string or object`)
  }

  const record = value as BatchStepObject
  const command = typeof record.command === 'string' ? record.command.trim() : ''
  if (!command) {
    throw new Error(`invalid batch step ${index + 1}: missing command`)
  }

  if (
    record.args !== undefined &&
    (Array.isArray(record.args) || typeof record.args !== 'object' || record.args === null)
  ) {
    throw new Error(`invalid batch step ${index + 1}: args must be an object`)
  }

  const step: BatchStep = {
    command,
    args: (record.args as Record<string, unknown>) || {},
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
    step.when = normalizeBatchWhen(record.when, index)
  }

  return step
}

function readBatchOptions(value: BatchInputObject): BatchOptions {
  if (value.continueOnError !== undefined && typeof value.continueOnError !== 'boolean') {
    throw new Error('batch input continueOnError must be a boolean')
  }

  if (value.retries !== undefined) {
    if (
      typeof value.retries !== 'number' ||
      !Number.isFinite(value.retries) ||
      !Number.isInteger(value.retries) ||
      value.retries < 0
    ) {
      throw new Error('batch input retries must be a non-negative integer')
    }
  }

  if (value.retryDelayMs !== undefined) {
    if (
      typeof value.retryDelayMs !== 'number' ||
      !Number.isFinite(value.retryDelayMs) ||
      value.retryDelayMs < 0
    ) {
      throw new Error('batch input retryDelayMs must be a non-negative number')
    }
  }

  return {
    continueOnError: value.continueOnError === true,
    retries: value.retries === undefined ? 0 : Math.floor(value.retries),
    retryDelayMs: value.retryDelayMs === undefined ? 0 : Math.floor(value.retryDelayMs),
  }
}

function parseBatchInput(raw: string): BatchInput {
  const parsed = JSON.parse(raw) as unknown
  if (Array.isArray(parsed)) {
    return {
      steps: parsed.map((value, index) => normalizeBatchStep(value, index)),
      options: {
        continueOnError: false,
        retries: 0,
        retryDelayMs: 0,
      },
    }
  }

  if (!isRecord(parsed)) {
    throw new Error('batch input must be a JSON array or object')
  }

  const stepsValue = parsed.steps
  if (!Array.isArray(stepsValue)) {
    throw new Error('batch input.steps must be a JSON array')
  }

  return {
    steps: stepsValue.map((value, index) => normalizeBatchStep(value, index)),
    options: readBatchOptions(parsed),
  }
}

function buildBatchRequestArgs(input: BatchInput): Record<string, unknown> {
  const args: Record<string, unknown> = {
    steps: input.steps,
  }

  if (input.options.continueOnError) {
    args.continueOnError = true
  }

  if (input.options.retries > 0) {
    args.retries = input.options.retries
  }

  if (input.options.retryDelayMs > 0) {
    args.retryDelayMs = input.options.retryDelayMs
  }

  return args
}

/** 把 batch 步骤里的 screenshot 参数补成落盘 helper 需要的完整形状；只有 path 参与路径解析。 */
function buildBatchScreenshotArgs(
  stepArgs: Record<string, unknown>,
  outputPath: string,
): ScreenshotArgs {
  return {
    path: outputPath,
    full: stepArgs.full === true,
    annotate: stepArgs.annotate === true,
    element: typeof stepArgs.element === 'string' ? stepArgs.element : null,
    screenshotDir: typeof stepArgs.screenshotDir === 'string' ? stepArgs.screenshotDir : null,
    format: stepArgs.format === 'jpeg' ? 'jpeg' : 'png',
    quality: typeof stepArgs.quality === 'number' ? stepArgs.quality : null,
  }
}

function createBatchScreenshotWriteError(outputPath: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  const writeError = new Error(
    `failed to write batch screenshot to ${outputPath}: ${message}`,
  ) as Error & { code: string }
  writeError.code = 'BATCH_SCREENSHOT_WRITE_FAILED'
  return writeError
}

function readInputStepCommand(value: unknown): string | null {
  if (typeof value === 'string') {
    const command = value.trim()
    return command || null
  }

  if (!isRecord(value) || typeof value.command !== 'string') {
    return null
  }

  const command = value.command.trim()
  return command || null
}

function readInputStepArgs(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  return isRecord(value.args) ? value.args : {}
}

type BatchStepRecord = Record<string, unknown>

/** 单次 handleBatch 内复用的步骤转换缓存；key 是逻辑索引路径，命中后同一逻辑步骤只写一次。 */
type BatchOutputCache = Map<string, Promise<BatchStepRecord>>

function readBatchResponseStepIndex(stepResult: BatchStepRecord): number | null {
  const rawIndex = stepResult.index
  return typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 1
    ? rawIndex
    : null
}

function appendBatchLogicalPath(parentPath: string, index: number): string {
  return parentPath ? `${parentPath}.${index}` : String(index)
}

function buildBatchStepCacheKey(
  logicalPath: string,
  stepResult: BatchStepRecord,
  inputStep: unknown,
): string {
  const command =
    readInputStepCommand(inputStep) ??
    (typeof stepResult.command === 'string' ? stepResult.command.trim() : '')
  const id =
    isRecord(inputStep) && typeof inputStep.id === 'string' && inputStep.id.trim()
      ? inputStep.id.trim()
      : ''
  return id ? `${logicalPath}|${command}|${id}` : `${logicalPath}|${command}`
}

/**
 * 响应步骤按 1 起算的 index 对齐输入步骤；命令不一致时不猜测，保持响应原样。
 * 嵌套 batch 的输入步骤仍是原始 JSON（可能是字符串或对象），这里按需读取。
 */
function resolveInputStepForResult(
  result: Record<string, unknown>,
  inputSteps: readonly unknown[],
  position: number,
): unknown {
  const responseIndex = readBatchResponseStepIndex(result)
  const index = responseIndex === null ? position : responseIndex - 1
  const inputStep = inputSteps[index]
  const resultCommand = typeof result.command === 'string' ? result.command.trim() : null
  if (!resultCommand || readInputStepCommand(inputStep) !== resultCommand) {
    return undefined
  }
  return inputStep
}

/** 统一转换容器内的 steps 与 failedStep；成功结果与失败详情共用同一递归遍历。 */
async function persistBatchContainer(
  container: BatchStepRecord,
  inputSteps: readonly unknown[],
  context: CommandContext,
  cache: BatchOutputCache,
  parentPath: string,
): Promise<BatchStepRecord> {
  const next: BatchStepRecord = { ...container }

  if (Array.isArray(container.steps)) {
    next.steps = await persistBatchScreenshotOutputs(
      container.steps,
      inputSteps,
      context,
      cache,
      parentPath,
    )
  }

  // 扩展的失败详情同时回显 failedStep 副本；不转换它会让同一份 base64 从另一字段泄漏。
  if (isRecord(container.failedStep)) {
    const failedStep = container.failedStep
    // failedStep 不在 steps 数组里，缺失响应 index 时按失败步骤在 steps 中的位置回退，
    // 这样它与 steps 里的同一逻辑步骤共享语义路径和缓存 key，不会重复写盘。
    const failedPosition =
      Array.isArray(container.steps) && container.steps.length > 0 ? container.steps.length - 1 : 0
    const failedIndex = readBatchResponseStepIndex(failedStep) ?? failedPosition + 1
    next.failedStep = await persistBatchStepScreenshotOutput(
      failedStep,
      resolveInputStepForResult(failedStep, inputSteps, failedPosition),
      context,
      cache,
      appendBatchLogicalPath(parentPath, failedIndex),
    )
  }

  return next
}

async function persistBatchStepScreenshotOutput(
  stepResult: BatchStepRecord,
  inputStep: unknown,
  context: CommandContext,
  cache: BatchOutputCache,
  logicalPath: string,
): Promise<BatchStepRecord> {
  const cacheKey = buildBatchStepCacheKey(logicalPath, stepResult, inputStep)
  const cached = cache.get(cacheKey)
  if (cached) {
    return cached
  }

  // 先存入 pending Promise，保证未来并发转换同一逻辑步骤时也只写一次。
  const pending = transformBatchStepScreenshotOutput(
    stepResult,
    inputStep,
    context,
    cache,
    logicalPath,
  )
  cache.set(cacheKey, pending)
  try {
    return await pending
  } catch (error) {
    cache.delete(cacheKey)
    throw error
  }
}

async function transformBatchStepScreenshotOutput(
  stepResult: BatchStepRecord,
  inputStep: unknown,
  context: CommandContext,
  cache: BatchOutputCache,
  logicalPath: string,
): Promise<BatchStepRecord> {
  const command = readInputStepCommand(inputStep)
  const stepArgs = readInputStepArgs(inputStep)
  const response = stepResult.response
  if (!command || !stepArgs || !isRecord(response)) {
    return stepResult
  }

  if (command === 'screenshot') {
    const outputPathArg = typeof stepArgs.path === 'string' ? stepArgs.path : ''
    if (!outputPathArg || response.ok !== true) {
      // 没有 path 的 screenshot 保持原行为（内联 base64），不额外替用户决定落盘位置。
      return stepResult
    }

    const result = isRecord(response.result) ? response.result : {}
    const { data: _data, dataUrl: _dataUrl, ...screenshotResult } = result
    const { data } = context.extractScreenshotData(result)
    const outputPath = await context.resolveScreenshotOutputPath(
      buildBatchScreenshotArgs(stepArgs, outputPathArg),
    )
    try {
      await writeFile(outputPath, data)
    } catch (error) {
      throw createBatchScreenshotWriteError(outputPath, error)
    }

    return {
      ...stepResult,
      response: {
        ...response,
        result: {
          ...screenshotResult,
          path: outputPath,
        },
      },
    }
  }

  if (command === 'batch' && Array.isArray(stepArgs.steps)) {
    if (response.ok === true && isRecord(response.result)) {
      const result = await persistBatchContainer(
        response.result,
        stepArgs.steps,
        context,
        cache,
        logicalPath,
      )
      return { ...stepResult, response: { ...response, result } }
    }

    if (response.ok === false && isRecord(response.error)) {
      const details = response.error.details
      if (isRecord(details)) {
        const error = {
          ...response.error,
          details: await persistBatchContainer(
            details,
            stepArgs.steps,
            context,
            cache,
            logicalPath,
          ),
        }
        return { ...stepResult, response: { ...response, error } }
      }
    }
  }

  return stepResult
}

/**
 * 响应步骤里带 path 的 screenshot 由 CLI 落盘：删除内联 data/dataUrl 并写回实际 path。
 * 成功与失败响应共用同一套递归转换，避免同一份 base64 从 result/error.details 泄漏。
 */
async function persistBatchScreenshotOutputs(
  responseSteps: unknown,
  inputSteps: readonly unknown[],
  context: CommandContext,
  cache: BatchOutputCache,
  parentPath: string,
): Promise<unknown> {
  if (!Array.isArray(responseSteps)) {
    return responseSteps
  }

  const transformed: unknown[] = []
  for (const [position, rawStep] of responseSteps.entries()) {
    if (!isRecord(rawStep)) {
      transformed.push(rawStep)
      continue
    }
    const logicalIndex = readBatchResponseStepIndex(rawStep) ?? position + 1
    transformed.push(
      await persistBatchStepScreenshotOutput(
        rawStep,
        resolveInputStepForResult(rawStep, inputSteps, position),
        context,
        cache,
        appendBatchLogicalPath(parentPath, logicalIndex),
      ),
    )
  }
  return transformed
}

interface BatchFailureResponse {
  ok?: boolean
  error?: {
    message?: string
    code?: string
    details?: unknown
  }
}

async function persistBatchFailurePayload(
  payload: BatchFailureResponse,
  inputSteps: readonly unknown[],
  context: CommandContext,
  cache: BatchOutputCache,
): Promise<BatchFailureResponse> {
  const details = isRecord(payload.error?.details) ? payload.error.details : null
  if (!details) {
    return payload
  }

  return {
    ...payload,
    error: {
      ...payload.error,
      details: await persistBatchContainer(details, inputSteps, context, cache, ''),
    },
  }
}

function buildBatchFailurePayload(payload: BatchFailureResponse) {
  const details = isRecord(payload.error?.details) ? payload.error.details : null
  const steps = Array.isArray(details?.steps) ? details.steps.filter(isRecord) : []

  return {
    ok: false,
    result: {
      steps,
    },
    error: {
      code: payload.error?.code || 'BATCH_STEP_FAILED',
      message: payload.error?.message || 'batch step failed',
      ...(typeof payload.error?.details !== 'undefined' ? { details: payload.error.details } : {}),
    },
  }
}

/**
 * batch 输入为 JSON 数组（步骤列表）或 JSON 对象（steps + 选项）。
 * 每个步骤可以是命令字符串，或 { command, args, label, id?, when?, skipRemainingOnFailure? }：
 * - `id`：步骤标识，供后续步骤的 `when` 引用（无 id 时用 1 起的序号引用）。
 * - `when`：声明式条件，形如 { step, path?, equals? | truthy? | exists? }。求值失败则跳过该步，
 *   结果带 skipped:true 与 reason。引用的前置步骤必须已成功执行。
 * - `skipRemainingOnFailure`：仅在 continueOnError:true 下生效——该步失败后不再继续执行
 *   剩余步骤，而是标记 skipped 并返回（summary.terminated:true），与 continueOnError 的"继续"语义区分。
 */
async function handleBatch(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['batch'])) {
    return 0
  }

  const rawInput = await context.resolveEvalScript(rest)
  const input = parseOrThrow(() => parseBatchInput(rawInput))

  const dispatchSteps = parseOrThrow(() =>
    input.steps.map((step) => normalizeBatchStepForDispatch(step, context)),
  )
  const payload = await context.requestCommand(
    context.flags.server,
    'batch',
    buildBatchRequestArgs({
      steps: dispatchSteps,
      options: input.options,
    }),
  )

  const outputCache: BatchOutputCache = new Map()

  if (payload.ok === false) {
    const isInvalidArgs = payload.error?.code === 'INVALID_COMMAND_ARGS'
    const failurePayload = await persistBatchFailurePayload(
      payload,
      input.steps,
      context,
      outputCache,
    )
    if (isInvalidArgs) {
      context.writeResult({ ...failurePayload })
      return 1
    }

    context.writeResult(buildBatchFailurePayload(failurePayload))
    return 1
  }

  const responseResult = isRecord(payload.result) ? payload.result : null
  if (responseResult && Array.isArray(responseResult.steps)) {
    const result = await persistBatchContainer(
      responseResult,
      input.steps,
      context,
      outputCache,
      '',
    )
    context.writeResult({ ...payload, result })
    return 0
  }

  context.writeResult(payload)
  return 0
}

export const batchCommandRegistry: CommandRegistry = {
  batch: handleBatch,
}
