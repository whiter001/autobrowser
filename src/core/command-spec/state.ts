/**
 * 浏览器状态命令：cookies、storage、set、clipboard、script 与 state 存取。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readNumberField,
  readBooleanField,
  readObjectOrArrayField,
  readStringArrayField,
} from './helpers.js'
import { isRecord } from '../record.js'
import { NETWORK_CONNECTION_TYPES, matchNetworkConnectionType } from '../network-options.js'

function readOptionalNumberAtLeast(
  args: Record<string, unknown>,
  key: string,
  command: string,
  min: number,
): number | undefined {
  const value = readNumberField(args, key, command, { required: false })
  if (value !== undefined && value < min) {
    throw createCommandArgsValidationError(command, `${key} must be >= ${min}`, {
      field: key,
      value,
    })
  }
  return value
}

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
      } else if (type === 'network') {
        const latency = readOptionalNumberAtLeast(normalizedArgs, 'latency', command, 0)
        const downloadThroughput = readOptionalNumberAtLeast(
          normalizedArgs,
          'downloadThroughput',
          command,
          -1,
        )
        const uploadThroughput = readOptionalNumberAtLeast(
          normalizedArgs,
          'uploadThroughput',
          command,
          -1,
        )
        const offline = readBooleanField(normalizedArgs, 'offline', command)
        const bypassServiceWorker = readBooleanField(normalizedArgs, 'bypassServiceWorker', command)
        const reset = readBooleanField(normalizedArgs, 'reset', command)
        const rawConnectionType = readStringField(normalizedArgs, 'connectionType', command, {
          required: false,
        })
        const connectionType =
          rawConnectionType !== undefined
            ? matchNetworkConnectionType(rawConnectionType)
            : undefined
        if (rawConnectionType !== undefined && connectionType === undefined) {
          throw createCommandArgsValidationError(command, 'unsupported connectionType', {
            field: 'connectionType',
            value: rawConnectionType,
            allowedValues: [...NETWORK_CONNECTION_TYPES],
          })
        }
        if (
          reset === true &&
          (latency !== undefined ||
            downloadThroughput !== undefined ||
            uploadThroughput !== undefined ||
            offline !== undefined ||
            bypassServiceWorker !== undefined ||
            rawConnectionType !== undefined)
        ) {
          throw createCommandArgsValidationError(
            command,
            'reset cannot be combined with other network condition fields',
            { field: 'reset' },
          )
        }
      } else if (type === 'cache') {
        readBooleanField(normalizedArgs, 'enabled', command)
      } else if (type === 'block-urls') {
        const urls = readStringArrayField(normalizedArgs, 'urls', command, { required: false })
        const reset = readBooleanField(normalizedArgs, 'reset', command)
        if (reset === true && urls !== undefined && urls.length > 0) {
          throw createCommandArgsValidationError(
            command,
            'reset cannot be combined with non-empty urls',
            { field: 'reset' },
          )
        }
      } else if (type === 'permission') {
        readStringField(normalizedArgs, 'name', command)
        readBooleanField(normalizedArgs, 'reset', command)
      } else if (type === 'ua') {
        // 空字符串表示恢复默认值，因此允许空串
        readStringField(normalizedArgs, 'value', command, { required: false, allowEmpty: true })
        readStringField(normalizedArgs, 'platform', command, { required: false })
        readStringField(normalizedArgs, 'acceptLanguage', command, { required: false })
        const metadata = normalizedArgs.userAgentMetadata
        if (metadata !== undefined && metadata !== null && !isRecord(metadata)) {
          throw createCommandArgsValidationError(command, 'userAgentMetadata must be an object', {
            field: 'userAgentMetadata',
            value: metadata,
          })
        }
      } else if (type === 'timezone' || type === 'locale') {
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
