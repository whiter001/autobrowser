/**
 * bookmark 命令：按 action 联动的业务字段与分页字段。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readBooleanField,
} from './helpers.js'

import { COMMAND_ACTIONS } from '../commands/schema.js'

const BOOKMARKS_COMMANDS: ReadonlySet<string> = new Set(['bookmark'])

export function validateBookmarksArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!BOOKMARKS_COMMANDS.has(command)) return false
  switch (command) {
    case 'bookmark': {
      // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      // 白名单从命令定义派生，不在这里另抄一份 action 列表。
      const bookmarkActions = COMMAND_ACTIONS.bookmark?.actions ?? []
      if (!bookmarkActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: bookmarkActions.join('|'),
        })
      }
      readStringField(normalizedArgs, 'id', command, {
        required: action === 'get' || action === 'update' || action === 'delete',
      })
      readStringField(normalizedArgs, 'query', command, { required: action === 'search' })
      readStringField(normalizedArgs, 'url', command, { required: action === 'add' })
      readStringField(normalizedArgs, 'title', command, { required: false, allowEmpty: true })
      readStringField(normalizedArgs, 'folderId', command, { required: false })
      readBooleanField(normalizedArgs, 'recursive', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readStringField(normalizedArgs, 'cursor', command, { required: false })
      return
    }
  }
  return true
}
