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
import { COOKIE_SAME_SITE_VALUES, matchCookieSameSite } from '../cookie-options.js'

function isHttpUrlString(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null'
  } catch {
    return false
  }
}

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
      if (action === 'list' || action === 'get') {
        readBooleanField(normalizedArgs, 'all', command)
        return
      }
      if (action === 'set') {
        const url = readStringField(normalizedArgs, 'url', command, { required: false })
        if (url !== undefined && !isHttpUrlString(url)) {
          throw createCommandArgsValidationError(command, 'cookie url must be an http(s) URL', {
            field: 'url',
            value: url,
          })
        }
        const expires = readNumberField(normalizedArgs, 'expires', command, { required: false })
        if (expires !== undefined && expires <= 0) {
          throw createCommandArgsValidationError(
            command,
            'expires must be a positive Unix timestamp in seconds',
            { field: 'expires', value: expires },
          )
        }
        readBooleanField(normalizedArgs, 'httpOnly', command)
        const secure = readBooleanField(normalizedArgs, 'secure', command)
        const sameSiteRaw = readStringField(normalizedArgs, 'sameSite', command, {
          required: false,
        })
        const sameSite = sameSiteRaw !== undefined ? matchCookieSameSite(sameSiteRaw) : undefined
        if (sameSiteRaw !== undefined && sameSite === undefined) {
          throw createCommandArgsValidationError(command, 'unsupported cookie sameSite', {
            field: 'sameSite',
            value: sameSiteRaw,
            allowedValues: [...COOKIE_SAME_SITE_VALUES],
          })
        }
        if (sameSite === 'None' && secure !== true) {
          throw createCommandArgsValidationError(command, 'sameSite=None requires secure=true', {
            field: 'secure',
            sameSite: 'None',
          })
        }
        const partitionKey: unknown = normalizedArgs.partitionKey
        if (partitionKey !== undefined && partitionKey !== null) {
          if (!isRecord(partitionKey)) {
            throw createCommandArgsValidationError(command, 'partitionKey must be an object', {
              field: 'partitionKey',
            })
          }
          const topLevelSite = partitionKey.topLevelSite
          if (typeof topLevelSite !== 'string' || !topLevelSite.trim()) {
            throw createCommandArgsValidationError(
              command,
              'partitionKey.topLevelSite must be a non-empty string',
              { field: 'partitionKey' },
            )
          }
          const crossSite = partitionKey.hasCrossSiteAncestor
          if (crossSite !== undefined && typeof crossSite !== 'boolean') {
            throw createCommandArgsValidationError(
              command,
              'partitionKey.hasCrossSiteAncestor must be a boolean',
              { field: 'partitionKey.hasCrossSiteAncestor' },
            )
          }
        }
      }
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
        const reset = readBooleanField(normalizedArgs, 'reset', command)
        const deny = readBooleanField(normalizedArgs, 'deny', command)
        const query = readBooleanField(normalizedArgs, 'query', command)
        const origin = readStringField(normalizedArgs, 'origin', command, { required: false })
        if (origin !== undefined && !isHttpUrlString(origin)) {
          throw createCommandArgsValidationError(command, 'origin must be an http(s) URL', {
            field: 'origin',
            value: origin,
          })
        }
        if (deny === true && reset === true) {
          throw createCommandArgsValidationError(command, 'deny and reset cannot be combined', {
            field: 'deny',
          })
        }
        if (query === true && (deny === true || reset === true)) {
          throw createCommandArgsValidationError(
            command,
            'query cannot be combined with deny or reset',
            { field: 'query' },
          )
        }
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
    case 'state': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: false })
      readObjectOrArrayField(normalizedArgs, 'data', command)
      if (action === 'save') {
        readBooleanField(normalizedArgs, 'allCookies', command)
        readBooleanField(normalizedArgs, 'indexedDB', command)
      }
      return
    }
  }
  return true
}
