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
const HISTORY_URL_ACTIONS: readonly string[] = ['visits']
const HISTORY_TIME_ACTIONS: readonly string[] = ['list', 'search']

const HISTORY_COMMANDS: ReadonlySet<string> = new Set(['history'])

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
      // 业务字段按 action 限定：不允许的字段显式传入时报错，避免 batch 里被 handler 静默忽略。
      if (HISTORY_QUERY_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'query', command)
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'query', HISTORY_QUERY_ACTIONS)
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
        rejectActionScopedField(normalizedArgs, command, action, 'startTime', HISTORY_TIME_ACTIONS)
        rejectActionScopedField(normalizedArgs, command, action, 'endTime', HISTORY_TIME_ACTIONS)
      }
      // 分页字段三个 action 全部允许；显式读取以同步 Proxy 的已读键集合与正数约束。
      const pageIdx = readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalPositiveIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalPositiveIntegerField(normalizedArgs, 'limit', command)
      const cursor = readStringField(normalizedArgs, 'cursor', command, { required: false })
      // paginateList 只拒绝 pageIdx !== 0 的 cursor 组合；显式 pageIdx:0 也要按文档承诺拒绝。
      if (cursor !== undefined && pageIdx !== undefined) {
        throw createCommandArgsValidationError(command, 'cursor cannot be combined with pageIdx', {
          field: 'pageIdx',
          pageIdx,
          cursor,
        })
      }
      return
    }
  }
  return true
}
