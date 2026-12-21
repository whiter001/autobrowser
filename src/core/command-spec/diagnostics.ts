/**
 * 诊断与录制类命令：dialog、actions、tracing、video、webmcp。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readBooleanField,
} from './helpers.js'

import { isRecord } from '../record.js'

const DIAGNOSTICS_COMMANDS: ReadonlySet<string> = new Set([
  'dialog',
  'actions',
  'tracing',
  'video',
  'webmcp',
])

export function validateDiagnosticsArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!DIAGNOSTICS_COMMANDS.has(command)) return false
  switch (command) {
    case 'dialog':
      {
        // action 省略时兼容 CLI 的 { accept, promptText } 形式；枚举由 validateProtocolActionArgs 校验
        readStringField(normalizedArgs, 'action', command, { required: false })
      }
      readBooleanField(normalizedArgs, 'accept', command)
      readBooleanField(normalizedArgs, 'enabled', command)
      readStringField(normalizedArgs, 'promptText', command, { required: false, allowEmpty: true })
      return
    case 'actions':
      readStringField(normalizedArgs, 'action', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readStringField(normalizedArgs, 'cursor', command, { required: false })
      return
    case 'tracing':
      readStringField(normalizedArgs, 'action', command)
      return
    case 'video': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'title', command, { required: action === 'chapter' })
      readStringField(normalizedArgs, 'description', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'durationMs', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'maxDurationMs', command)
      readStringField(normalizedArgs, 'position', command, { required: false })
      readStringField(normalizedArgs, 'highlightStyle', command, { required: false })
      return
    }
    case 'webmcp': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: action === 'call' })
      if (normalizedArgs.args !== undefined && !isRecord(normalizedArgs.args))
        throw createCommandArgsValidationError(command, 'args must be an object', {
          field: 'args',
          value: normalizedArgs.args,
        })
      return
    }
  }
  return true
}
