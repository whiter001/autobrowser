/**
 * history 命令：业务字段按 action 分区拒绝越界字段。
 */

import {
  createCommandArgsValidationError,
  rejectActionScopedField,
  readOptionalPositiveIntegerField,
  readOptionalNonNegativeIntegerField,
  readStringField,
} from './helpers.js'

import { COMMAND_ACTIONS } from '../commands/schema.js'
import { parseHistoryTimeMs } from '../history-time.js'

// history 的业务字段按 action 分区；workspace/autoAttach/responseFormat 等通用字段不在此列。
const HISTORY_QUERY_ACTIONS: readonly string[] = ['search']
const HISTORY_URL_ACTIONS: readonly string[] = ['visits', 'delete']
const HISTORY_TIME_ACTIONS: readonly string[] = ['list', 'search']
const HISTORY_PAGINATION_ACTIONS: readonly string[] = ['list', 'search', 'visits']
const PAGINATION_FIELDS = ['pageIdx', 'pageSize', 'limit', 'cursor'] as const

const HISTORY_COMMANDS: ReadonlySet<string> = new Set(['history'])

/**
 * history delete 的严格禁用字段检查：显式传 null 也算「给了键」直接拒绝。
 * 共享 rejectActionScopedField 允许 null（其它命令依赖该省略语义），这里只在 delete 上收紧。
 */
function rejectPresentField(
  args: Record<string, unknown>,
  command: string,
  action: string,
  key: string,
  allowedActions: readonly string[],
): void {
  if (allowedActions.includes(action)) return
  if (!Object.prototype.hasOwnProperty.call(args, key)) return
  const value = args[key]
  if (value === undefined) return
  throw createCommandArgsValidationError(
    command,
    `${key} is not allowed for history action ${action}`,
    {
      field: key,
      action,
      value,
    },
  )
}

function invalidTimeField(
  command: string,
  field: 'startTime' | 'endTime',
  value: unknown,
  reason: string,
): never {
  throw createCommandArgsValidationError(command, reason, { field, value })
}

/**
 * 校验并解析可选时间过滤字段：解析规则统一委托 core/history-time，与扩展域同口径；
 * null、非法日期（如 2026-02-30）或其它格式都按协议错误拒绝。
 */
function readOptionalTimeField(
  args: Record<string, unknown>,
  key: 'startTime' | 'endTime',
  command: string,
): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  const result = parseHistoryTimeMs(value)
  if (!result.ok) invalidTimeField(command, key, value, result.reason)
  return result.ms
}

export function validateHistoryArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!HISTORY_COMMANDS.has(command)) return false
  switch (command) {
    case 'history': {
      // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      // 白名单从命令定义派生，不在这里另抄一份 action 列表。
      const historyActions = COMMAND_ACTIONS.history?.actions ?? []
      if (!historyActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: historyActions.join('|'),
        })
      }
      // delete 不走共享的 null 视为省略语义，显式 null 也按越界字段拒绝。
      const rejectField = action === 'delete' ? rejectPresentField : rejectActionScopedField
      // 业务字段按 action 限定：不允许的字段显式传入时报错，避免 batch 里被 handler 静默忽略。
      if (HISTORY_QUERY_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'query', command)
      } else {
        rejectField(normalizedArgs, command, action, 'query', HISTORY_QUERY_ACTIONS)
      }
      if (HISTORY_URL_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'url', command)
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'url', HISTORY_URL_ACTIONS)
      }
      if (HISTORY_TIME_ACTIONS.includes(action)) {
        const startTime = readOptionalTimeField(normalizedArgs, 'startTime', command)
        const endTime = readOptionalTimeField(normalizedArgs, 'endTime', command)
        if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
          throw createCommandArgsValidationError(command, 'startTime must not be after endTime', {
            field: 'startTime',
            value: normalizedArgs['startTime'],
            startTime,
            endTime,
          })
        }
      } else {
        rejectField(normalizedArgs, command, action, 'startTime', HISTORY_TIME_ACTIONS)
        rejectField(normalizedArgs, command, action, 'endTime', HISTORY_TIME_ACTIONS)
      }
      // 分页字段只在分页类 action 允许；显式读取以同步 Proxy 的已读键集合与正数约束。
      if (HISTORY_PAGINATION_ACTIONS.includes(action)) {
        const pageIdx = readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'pageSize', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'limit', command)
        const cursor = readStringField(normalizedArgs, 'cursor', command, { required: false })
        // paginateList 只拒绝 pageIdx !== 0 的 cursor 组合；显式 pageIdx:0 也要按文档承诺拒绝。
        if (cursor !== undefined && pageIdx !== undefined) {
          throw createCommandArgsValidationError(
            command,
            'cursor cannot be combined with pageIdx',
            {
              field: 'pageIdx',
              pageIdx,
              cursor,
            },
          )
        }
      } else {
        // limit/cursor 已在公共段被 Proxy 读取过，必须靠显式拒绝分支抛错拦截。
        for (const key of PAGINATION_FIELDS) {
          rejectField(normalizedArgs, command, action, key, HISTORY_PAGINATION_ACTIONS)
        }
      }
      return
    }
  }
  return true
}
