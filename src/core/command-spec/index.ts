import { resolveCommandExecutionPlan, type CommandExecutionPlan } from '../command-budget.js'
import { validateProtocolActionArgs } from './protocol-actions.js'
import { validateExtensionArgs } from './extension.js'
import { validateBatchArgs } from './batch.js'
import { validateNavigationArgs } from './navigation.js'
import { validatePageActionArgs } from './page-actions.js'
import { validateEvaluationArgs } from './evaluation.js'
import { validateFeedArgs } from './feed.js'
import { validateObserveArgs } from './observe.js'
import { validateWaitArgs } from './wait.js'
import { validateDiagnosticsArgs } from './diagnostics.js'
import { validateDownloadsArgs } from './downloads.js'
import { validateStateArgs } from './state.js'
import { validateNetworkArgs } from './network.js'
import { validateBookmarksArgs } from './bookmarks.js'
import { validateProxyArgs } from './proxy.js'
import { validateReadingListArgs } from './reading-list.js'
import { validateHistoryArgs } from './history.js'
import { validateNotificationArgs } from './notification.js'
import { validateBrowsingDataArgs } from './browsing-data.js'
import { validateTabGroupArgs } from './tab-group.js'
import { validateSessionArgs } from './session.js'
import { validateListingArgs } from './listing.js'
import {
  createCommandArgsValidationError,
  readBooleanField,
  readOptionalNonNegativeIntegerField,
  readStringField,
  readTabInputField,
  requireRecordArgs,
  unexpectedArgHint,
} from './helpers.js'

export interface ValidateCommandArgsOptions {
  /** 调用方已解析的执行计划：传入后跳过预算重复遍历，仅做形状校验。 */
  plan?: CommandExecutionPlan | undefined
  /** 自定义请求预算下限；缺省沿用默认 100s。 */
  requestTimeoutMs?: number | undefined
}

/**
 * 命令下发前的统一校验入口：先解析执行计划（含预算），再按各命令的 action 枚举与字段约束做严格校验，
 * 把未知命令、拼错的 action 与未声明的多余字段挡在本地（错误 details.allowed 列出合法字段），避免无意义的往返。
 * 返回解析出的执行计划，供同一调用链复用预算而不必重新遍历嵌套 batch。
 */
export function validateCommandArgs(
  command: string,
  args: unknown,
  options: ValidateCommandArgsOptions = {},
): CommandExecutionPlan {
  const normalizedArgs = requireRecordArgs(command, args)
  const plan =
    options.plan ?? resolveCommandExecutionPlan(command, normalizedArgs, options.requestTimeoutMs)
  validateCommandArgsShape(command, normalizedArgs)
  return plan
}

/**
 * 严格参数预校验入口：先按声明校验 action/subaction 枚举，再追踪字段校验过程实际读取的 args 键。
 * 校验正常完成后仍存在于 args 中但未被校验器读取的键视为该命令未声明的多余/拼错字段拒绝
 * （允许字段按命令级声明集合判定；同一命令内部按 action 细分字段的拒绝沿用 rejectActionScopedField 显式规则；
 * diagnose 有自身更严的白名单）。允许字段集合的唯一来源就是各域字段校验代码本身，不另维护平行字段表。
 */
function validateCommandArgsShape(command: string, args: unknown): void {
  const rawArgs = requireRecordArgs(command, args)
  validateProtocolActionArgs(command, rawArgs)

  const readKeys = new Set<string>()
  const normalizedArgs: Record<string, unknown> = new Proxy(rawArgs, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') readKeys.add(prop)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      if (typeof prop === 'string') readKeys.add(prop)
      return Reflect.has(target, prop)
    },
  })

  validateCommandArgsShapeFields(command, normalizedArgs)

  if (command === 'diagnose') return
  const unexpected = Object.keys(rawArgs).filter((key) => !readKeys.has(key))
  const firstKey = unexpected[0]
  if (firstKey === undefined) return
  throw createCommandArgsValidationError(
    command,
    `unexpected argument: ${unexpected.slice(0, 5).join(', ')}`,
    { field: firstKey, unexpected, allowed: [...readKeys].sort() },
    unexpectedArgHint(command, firstKey),
  )
}

/**
 * 公共控制字段校验后，按命令域把形状校验分发到各自模块；
 * 每域只认自己的命令名，全都不认时与原先 switch default 同口径报 unsupported command。
 */
function validateCommandArgsShapeFields(
  command: string,
  normalizedArgs: Record<string, unknown>,
): void {
  // 这些字段在多个命令之间共享，先做统一的浅层类型约束，避免把明显错误的值传到扩展侧。
  readTabInputField(normalizedArgs, 'tabId', command)
  readTabInputField(normalizedArgs, 'handle', command)
  readStringField(normalizedArgs, 'frame', command, { required: false })
  const responseFormat = readStringField(normalizedArgs, 'responseFormat', command, {
    required: false,
  })
  if (
    responseFormat !== undefined &&
    responseFormat !== 'concise' &&
    responseFormat !== 'detailed'
  ) {
    throw createCommandArgsValidationError(command, 'responseFormat must be concise or detailed')
  }
  readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
  readStringField(normalizedArgs, 'cursor', command, { required: false })
  readStringField(normalizedArgs, 'workspace', command, { required: false })
  // workspace 自动认领开关由 CLI --no-auto-attach 下发，batch 外层值会传播到每个 step.args
  readBooleanField(normalizedArgs, 'autoAttach', command)

  if (validateBatchArgs(command, normalizedArgs, validateCommandArgsShape)) return
  if (validateExtensionArgs(command, normalizedArgs) !== false) return
  if (validateNavigationArgs(command, normalizedArgs) !== false) return
  if (validatePageActionArgs(command, normalizedArgs) !== false) return
  if (validateEvaluationArgs(command, normalizedArgs) !== false) return
  if (validateFeedArgs(command, normalizedArgs) !== false) return
  if (validateObserveArgs(command, normalizedArgs) !== false) return
  if (validateWaitArgs(command, normalizedArgs) !== false) return
  if (validateDiagnosticsArgs(command, normalizedArgs) !== false) return
  if (validateDownloadsArgs(command, normalizedArgs) !== false) return
  if (validateStateArgs(command, normalizedArgs) !== false) return
  if (validateNetworkArgs(command, normalizedArgs) !== false) return
  if (validateBookmarksArgs(command, normalizedArgs) !== false) return
  if (validateProxyArgs(command, normalizedArgs) !== false) return
  if (validateReadingListArgs(command, normalizedArgs) !== false) return
  if (validateHistoryArgs(command, normalizedArgs) !== false) return
  if (validateNotificationArgs(command, normalizedArgs) !== false) return
  if (validateBrowsingDataArgs(command, normalizedArgs) !== false) return
  if (validateTabGroupArgs(command, normalizedArgs) !== false) return
  if (validateSessionArgs(command, normalizedArgs) !== false) return
  if (validateListingArgs(command, normalizedArgs) !== false) return

  throw createCommandArgsValidationError(command, 'unsupported command', {
    field: 'command',
    command,
  })
}
