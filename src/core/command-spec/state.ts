/**
 * 浏览器状态命令：cookies、storage、set、clipboard、script 与 state 存取。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readNumberField,
  readBooleanField,
  readObjectOrArrayField,
} from './helpers.js'

const STATE_COMMANDS: ReadonlySet<string> = new Set([
  'cookies',
  'storage',
  'set',
  'clipboard',
  'script',
  'state',
])

export function validateStateArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!STATE_COMMANDS.has(command)) return false
  switch (command) {
    case 'cookies': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: action === 'set' })
      readStringField(normalizedArgs, 'value', command, {
        required: action === 'set',
        allowEmpty: true,
      })
      readStringField(normalizedArgs, 'domain', command, { required: false })
      readStringField(normalizedArgs, 'path', command, { required: false })
      return
    }
    case 'storage': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'key', command, { required: action === 'set' })
      readStringField(normalizedArgs, 'value', command, {
        required: action === 'set',
        allowEmpty: true,
      })
      readBooleanField(normalizedArgs, 'session', command)
      readObjectOrArrayField(normalizedArgs, 'data', command)
      return
    }
    case 'set': {
      const type = readStringField(normalizedArgs, 'type', command)
      if (type === 'viewport') {
        readNumberField(normalizedArgs, 'width', command)
        readNumberField(normalizedArgs, 'height', command)
        readNumberField(normalizedArgs, 'deviceScaleFactor', command, { required: false })
        readBooleanField(normalizedArgs, 'mobile', command)
      } else if (type === 'offline' || type === 'auto-snapshot' || type === 'focus') {
        readBooleanField(normalizedArgs, 'enabled', command)
      } else if (type === 'headers') {
        readObjectOrArrayField(normalizedArgs, 'headers', command)
      } else if (type === 'geo') {
        readNumberField(normalizedArgs, 'latitude', command)
        readNumberField(normalizedArgs, 'longitude', command)
        readNumberField(normalizedArgs, 'accuracy', command, { required: false })
      } else if (type === 'media') {
        readStringField(normalizedArgs, 'media', command, { required: false })
      } else if (type === 'media-type') {
        const value = readStringField(normalizedArgs, 'value', command, {
          required: false,
          allowEmpty: true,
        })
        if (value && !['print', 'screen'].includes(value))
          throw createCommandArgsValidationError(command, 'media type must be print or screen')
      } else if (type === 'reduced-motion' || type === 'forced-colors' || type === 'contrast') {
        const value = readStringField(normalizedArgs, 'value', command, {
          required: false,
          allowEmpty: true,
        })
        const allowed =
          type === 'reduced-motion'
            ? ['reduce', 'no-preference']
            : type === 'forced-colors'
              ? ['active', 'none']
              : ['more', 'less', 'custom', 'no-preference']
        if (value && !allowed.includes(value))
          throw createCommandArgsValidationError(command, `unsupported ${type} value`, { value })
      } else if (type === 'device') {
        readStringField(normalizedArgs, 'value', command, { required: false, allowEmpty: true })
      } else if (type === 'permission') {
        readStringField(normalizedArgs, 'name', command)
        readBooleanField(normalizedArgs, 'reset', command)
      } else if (type === 'ua' || type === 'timezone' || type === 'locale') {
        // 空字符串表示恢复默认值，因此允许空串
        readStringField(normalizedArgs, 'value', command, { required: false, allowEmpty: true })
      }
      return
    }
    case 'clipboard': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'text', command, {
        required: action === 'write',
        allowEmpty: true,
      })
      return
    }
    case 'script': {
      const action = readStringField(normalizedArgs, 'action', command)
      if (action === 'add') {
        readStringField(normalizedArgs, 'source', command)
        readBooleanField(normalizedArgs, 'global', command)
      } else if (action === 'remove') {
        readStringField(normalizedArgs, 'id', command, { required: false })
        readBooleanField(normalizedArgs, 'all', command)
      }
      return
    }
    case 'state':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: false })
      readObjectOrArrayField(normalizedArgs, 'data', command)
      return
  }
  return true
}
