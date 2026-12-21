/**
 * reading-list 命令：业务字段按 action 分区拒绝越界字段。
 */

import {
  createCommandArgsValidationError,
  rejectActionScopedField,
  readOptionalPositiveIntegerField,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readBooleanField,
} from './helpers.js'

import { COMMAND_ACTIONS } from '../commands/schema.js'

// reading-list 的业务字段按 action 分区；workspace/autoAttach/responseFormat 等通用字段不在此列。
const READING_LIST_URL_ACTIONS: readonly string[] = ['get', 'add', 'update', 'remove']
const READING_LIST_QUERY_ACTIONS: readonly string[] = ['search']
const READING_LIST_TITLE_ACTIONS: readonly string[] = ['add', 'update']
const READING_LIST_HAS_BEEN_READ_ACTIONS: readonly string[] = ['list', 'search', 'add', 'update']
const READING_LIST_PAGINATION_ACTIONS: readonly string[] = ['list', 'search']
const READING_LIST_PAGINATION_FIELDS = ['pageIdx', 'pageSize', 'limit', 'cursor'] as const

const READING_LIST_COMMANDS: ReadonlySet<string> = new Set(['reading-list'])

export function validateReadingListArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!READING_LIST_COMMANDS.has(command)) return false
  switch (command) {
    case 'reading-list': {
      // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      // 白名单从命令定义派生，不在这里另抄一份 action 列表。
      const readingListActions = COMMAND_ACTIONS['reading-list']?.actions ?? []
      if (!readingListActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: readingListActions.join('|'),
        })
      }
      // 业务字段按 action 限定：不允许的字段显式传入时报错，避免 batch 里被 handler 静默忽略。
      if (READING_LIST_URL_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'url', command)
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'url', READING_LIST_URL_ACTIONS)
      }
      if (READING_LIST_QUERY_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'query', command)
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'query',
          READING_LIST_QUERY_ACTIONS,
        )
      }
      if (READING_LIST_TITLE_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'title', command, { required: false, allowEmpty: true })
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'title',
          READING_LIST_TITLE_ACTIONS,
        )
      }
      if (READING_LIST_HAS_BEEN_READ_ACTIONS.includes(action)) {
        readBooleanField(normalizedArgs, 'hasBeenRead', command)
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'hasBeenRead',
          READING_LIST_HAS_BEEN_READ_ACTIONS,
        )
      }
      if (READING_LIST_PAGINATION_ACTIONS.includes(action)) {
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'pageSize', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'limit', command)
        readStringField(normalizedArgs, 'cursor', command, { required: false })
      } else {
        for (const key of READING_LIST_PAGINATION_FIELDS) {
          rejectActionScopedField(
            normalizedArgs,
            command,
            action,
            key,
            READING_LIST_PAGINATION_ACTIONS,
          )
        }
      }
      return
    }
  }
  return true
}
