/**
 * 分页列表命令：tab.list、status、console、errors 共用的分页/时间字段校验。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readBooleanField,
} from './helpers.js'

const LISTING_COMMANDS: ReadonlySet<string> = new Set(['tab.list', 'status', 'console', 'errors'])

export function validateListingArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!LISTING_COMMANDS.has(command)) return false
  switch (command) {
    case 'tab.list':
    case 'status':
    case 'console':
    case 'errors':
      // tab.list 与 status/console/errors 共用分页字段校验
      if (command === 'tab.list') {
        readStringField(normalizedArgs, 'filter', command, { required: false })
        readBooleanField(normalizedArgs, 'active', command)
        readBooleanField(normalizedArgs, 'currentWindow', command)
      }
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'since', command)
      readBooleanField(normalizedArgs, 'allEpochs', command)
      readStringField(normalizedArgs, 'action', command, { required: false })
      if (command === 'console') {
        const level = readStringField(normalizedArgs, 'level', command, { required: false })
        if (level !== undefined && !['error', 'warning', 'info', 'debug'].includes(level)) {
          throw createCommandArgsValidationError(
            command,
            'level must be error, warning, info, or debug',
            { field: 'level', value: level },
          )
        }
      }
      return
  }
  return true
}
