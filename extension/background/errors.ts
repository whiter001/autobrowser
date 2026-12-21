import {
  normalizeErrorEnvelope,
  readErrorSuggestedAction,
  type ErrorEnvelope,
} from '../../src/core/error-envelope.js'
import type { ErrorWithCode } from './error-types.js'

export interface SerializedCommandError {
  message: string
  code?: string
  retryable?: boolean
  details?: unknown
  suggestedAction?: string
  ref?: string
  expectedPageEpoch?: number
  currentPageEpoch?: number
}

// Failed commands can retain completed work (for example navigation before a wait).
// Keep details intact for compatibility, and expose its result in both response paths.

/**
 * 创建带 code 的 Error，保持 instanceof Error 与可读写的 code 属性。
 * extras 用于补 suggestedAction/details 等附加字段，键顺序在 code 之后。
 */
export function createCodedError(
  message: string,
  code: string,
  extras?: Partial<ErrorWithCode>,
): ErrorWithCode {
  return Object.assign(new Error(message), { code }, extras)
}

/** 路由到未知命令时的统一错误：命令名原样透出，便于用户排查。 */
export function unsupportedCommandError(command: string): Error {
  return new Error(`unsupported command: ${command}`)
}

/** 扩展侧错误封套：与 CLI / relay 共用 core 的字段推导规则。 */
export function buildCommandErrorEnvelope(error: unknown): ErrorEnvelope {
  return normalizeErrorEnvelope(error, {
    fallbackCode: 'EXTENSION_COMMAND_ERROR',
    fallbackMessage: 'extension command failed',
    fallbackOnEmptyMessage: true,
    includeExtensionFields: true,
  })
}

/**
 * 把异常转成 {ok:false, error} 形式的命令响应；若错误 details 里带 result
 *（部分成功时留下的结果），一并透出给调用方。
 */
export function serializeCommandFailure(error: unknown): {
  ok: false
  error: SerializedCommandError
  result?: unknown
} {
  const serialized = serializeCommandError(error)
  const details = serialized.details
  return {
    ok: false,
    error: serialized,
    ...(details && typeof details === 'object' && 'result' in details
      ? { result: details.result }
      : {}),
  }
}

// 单命令响应和 batch 步骤共用的错误序列化：
// suggestedAction/ref/pageEpoch 等引导字段对 AI 自愈很关键，两条路径都不能丢

/**
 * 把任意异常收敛成结构化错误（message/code/suggestion/details），
 * 保证扩展侧的机器可读信息在 CLI 端不丢失。
 * 封套字段来自 core 的统一构造；这里只按扩展既有协议形状投影：
 * suggestedAction 仅在错误显式给出时输出，保持旧响应字节不变。
 */
export function serializeCommandError(error: unknown): SerializedCommandError {
  const envelope = buildCommandErrorEnvelope(error)
  const explicitSuggestedAction = readErrorSuggestedAction(error)
  return {
    message: envelope.message,
    code: envelope.code,
    retryable: envelope.retryable,
    ...(typeof envelope.details !== 'undefined' ? { details: envelope.details } : {}),
    ...(explicitSuggestedAction ? { suggestedAction: explicitSuggestedAction } : {}),
    ...(envelope.ref ? { ref: envelope.ref } : {}),
    ...(typeof envelope.expectedPageEpoch === 'number'
      ? { expectedPageEpoch: envelope.expectedPageEpoch }
      : {}),
    ...(typeof envelope.currentPageEpoch === 'number'
      ? { currentPageEpoch: envelope.currentPageEpoch }
      : {}),
  }
}
