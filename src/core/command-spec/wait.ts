/**
 * wait 命令：等待类型、条件字段与超时上限。
 */

import { isWaitType, WAIT_CONDITION_KEYS, WAIT_TYPES } from '../wait.js'
import {
  createCommandArgsValidationError,
  readStringField,
  readNumberField,
  readBooleanField,
} from './helpers.js'

const WAIT_COMMANDS: ReadonlySet<string> = new Set(['wait'])

export function validateWaitArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!WAIT_COMMANDS.has(command)) return false
  switch (command) {
    case 'wait': {
      const waitType = readStringField(normalizedArgs, 'type', command, { required: false })
      const waitSelector = readStringField(normalizedArgs, 'selector', command, {
        required: false,
      })
      readStringField(normalizedArgs, 'state', command, { required: false })
      const waitUrl = readStringField(normalizedArgs, 'url', command, { required: false })
      const waitText = readStringField(normalizedArgs, 'text', command, { required: false })
      const waitFn = readStringField(normalizedArgs, 'fn', command, { required: false })
      readNumberField(normalizedArgs, 'timeout', command, { required: false })
      const waitMs = readNumberField(normalizedArgs, 'ms', command, { required: false })
      readBooleanField(normalizedArgs, 'gone', command)
      // type 写错（如把 ms 写成 time）时直接列出合法取值，避免只看到空串错误
      if (waitType !== undefined && !isWaitType(waitType)) {
        throw createCommandArgsValidationError(
          command,
          `type must be one of ${WAIT_TYPES.join(', ')}`,
          { field: 'type', value: waitType },
        )
      }
      // timeout/state/gone 单独出现不构成等待条件，报错时列出可用的键名
      if (
        waitMs === undefined &&
        waitType === undefined &&
        waitSelector === undefined &&
        waitUrl === undefined &&
        waitText === undefined &&
        waitFn === undefined
      ) {
        throw createCommandArgsValidationError(
          command,
          `one of ${WAIT_CONDITION_KEYS.join(', ')} is required`,
        )
      }
      return
    }
  }
  return true
}
