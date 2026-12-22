/**
 * 错误封套的唯一构造入口（同构模块：CLI / relay / 扩展共用，不依赖 Node 或 Bun）。
 *
 * 各端原本各自把异常拼成 { message, code, retryable, details, suggestedAction, ... }：
 * 一旦某一端漏了 suggestedAction 或 retryable 的推导，agent 就会在最需要自愈提示的时候
 * 只看到一句报错。这里集中做字段归一，字段名与语义与现有产出保持一致；
 * 各端只按自己既有的协议形状投影，不再各自推导字段。
 */
import { describeErrorCode } from './error-actions.js'
import { isRecord } from './record.js'
import { errorRetryable } from './tool-error.js'

/** 统一错误封套：覆盖现有各端真实产出的字段集合（可选字段仅在存在时出现）。 */
export interface ErrorEnvelope {
  message: string
  code: string
  retryable: boolean
  details?: unknown
  suggestedAction?: string
  /** 部分失败仍保留已完成的工作结果（来自 details.result） */
  result?: unknown
  /** 底层原因：Error.cause 或 details.cause（例如 diagnose 的失败原因分类） */
  cause?: unknown
  /** diagnose 指针字段（来自 details.commandId / details.diagnoseCommand） */
  commandId?: string
  diagnoseCommand?: string
  /** 扩展侧兼容字段：引用与页面代次 */
  ref?: string
  expectedPageEpoch?: number
  currentPageEpoch?: number
}

export interface NormalizeErrorEnvelopeOptions {
  /** 错误对象缺少 code 时使用的兜底错误码（各端既有兜底不同，由调用方显式给出） */
  fallbackCode: string
  /** 错误对象缺少 message（或为空且允许回落）时使用的兜底文案 */
  fallbackMessage?: string | undefined
  /** 空字符串 message 是否回落到 fallbackMessage（扩展/relay 的 `||` 行为） */
  fallbackOnEmptyMessage?: boolean | undefined
  /** 非 Error 值是否用 String(value) 作为文案（CLI 解析期/参数校验错误的行为） */
  stringifyNonError?: boolean | undefined
  /** 缺少 suggestedAction 时是否用中央错误表补齐（默认 true） */
  fillSuggestedAction?: boolean | undefined
  /** 自定义 suggestedAction 解析（CLI 解析期错误按 help 路径生成建议时使用） */
  resolveSuggestedAction?:
    | ((context: { code: string; details: unknown; error: unknown }) => string | undefined)
    | undefined
  /** 是否保留扩展侧特有的 ref / expectedPageEpoch / currentPageEpoch 字段 */
  includeExtensionFields?: boolean | undefined
}

/** 对外错误对象的五字段投影（details 仅在存在时出现）。 */
export interface ErrorResponseFields {
  message: string
  code: string
  retryable: boolean
  details?: unknown
  suggestedAction?: string
}

/** 读取错误对象显式给出的非空 suggestedAction（扩展投影需要区分「显式」与「表补齐」）。 */
export function readErrorSuggestedAction(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  const value = error.suggestedAction
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 把统一封套投影成对外 error 对象：message/code/retryable/details/suggestedAction。
 * 各端响应都走这里，避免某条路径漏掉 retryable 或 suggestedAction。
 */
export function projectErrorEnvelope(envelope: ErrorEnvelope): ErrorResponseFields {
  return {
    message: envelope.message,
    code: envelope.code,
    retryable: envelope.retryable,
    ...(envelope.details !== undefined ? { details: envelope.details } : {}),
    ...(envelope.suggestedAction !== undefined
      ? { suggestedAction: envelope.suggestedAction }
      : {}),
  }
}

function readErrorMessage(error: unknown, options: NormalizeErrorEnvelopeOptions): string {
  if (options.stringifyNonError === true) {
    const raw = error instanceof Error ? error.message : String(error)
    if (raw.length > 0 || options.fallbackOnEmptyMessage !== true) return raw
    return options.fallbackMessage ?? raw
  }

  const raw =
    error instanceof Error
      ? error.message
      : isRecord(error) && typeof error.message === 'string'
        ? error.message
        : undefined
  if (raw !== undefined && (raw.length > 0 || options.fallbackOnEmptyMessage !== true)) {
    return raw
  }
  if (options.fallbackMessage !== undefined) return options.fallbackMessage
  return raw ?? ''
}

/**
 * 把任意错误对象归一成统一封套。
 * 所有端对同一个错误的字段推导都必须经过这里，避免错误码/retryable/建议文案出现漂移。
 */
export function normalizeErrorEnvelope(
  error: unknown,
  options: NormalizeErrorEnvelopeOptions,
): ErrorEnvelope {
  const record = isRecord(error) ? error : undefined
  const rawCode = record && typeof record.code === 'string' && record.code ? record.code : undefined
  const code = rawCode ?? options.fallbackCode

  const rawRetryable =
    record && typeof record.retryable === 'boolean' ? record.retryable : undefined
  const retryable = rawRetryable ?? errorRetryable(code)

  const details = record && 'details' in record ? record.details : undefined

  const explicitSuggestedAction = readErrorSuggestedAction(error)
  const suggestedAction = options.resolveSuggestedAction
    ? options.resolveSuggestedAction({ code, details, error })
    : (explicitSuggestedAction ??
      (options.fillSuggestedAction === false ? undefined : describeErrorCode(code)?.action))

  const hasResult = details !== null && typeof details === 'object' && 'result' in details
  const detailsRecord = isRecord(details) ? details : undefined
  const cause =
    record && 'cause' in record && record.cause !== undefined
      ? record.cause
      : detailsRecord && 'cause' in detailsRecord
        ? detailsRecord.cause
        : undefined
  const commandId =
    detailsRecord && typeof detailsRecord.commandId === 'string' && detailsRecord.commandId
      ? detailsRecord.commandId
      : undefined
  const diagnoseCommand =
    detailsRecord &&
    typeof detailsRecord.diagnoseCommand === 'string' &&
    detailsRecord.diagnoseCommand
      ? detailsRecord.diagnoseCommand
      : undefined

  const includeExtensionFields = options.includeExtensionFields === true
  const ref =
    includeExtensionFields && record && typeof record.ref === 'string' && record.ref
      ? record.ref
      : undefined
  const expectedPageEpoch =
    includeExtensionFields && record && typeof record.expectedPageEpoch === 'number'
      ? record.expectedPageEpoch
      : undefined
  const currentPageEpoch =
    includeExtensionFields && record && typeof record.currentPageEpoch === 'number'
      ? record.currentPageEpoch
      : undefined

  return {
    message: readErrorMessage(error, options),
    code,
    retryable,
    ...(details !== undefined ? { details } : {}),
    ...(suggestedAction !== undefined ? { suggestedAction } : {}),
    ...(hasResult ? { result: (details as { result?: unknown }).result } : {}),
    ...(cause !== undefined ? { cause } : {}),
    ...(commandId !== undefined ? { commandId } : {}),
    ...(diagnoseCommand !== undefined ? { diagnoseCommand } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(expectedPageEpoch !== undefined ? { expectedPageEpoch } : {}),
    ...(currentPageEpoch !== undefined ? { currentPageEpoch } : {}),
  }
}
