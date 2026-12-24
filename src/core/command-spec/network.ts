/**
 * network 命令：路由、请求列表、HAR 录制与 subaction 联动字段。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  validateSortField,
  readNumberField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
  readBooleanField,
  readStringArrayField,
  readObjectOrArrayField,
  touchArgField,
} from './helpers.js'
import { parseNetworkFilterSpec } from '../network-filter.js'

const NETWORK_COMMANDS: ReadonlySet<string> = new Set(['network'])

export function validateNetworkArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!NETWORK_COMMANDS.has(command)) return false
  switch (command) {
    case 'network': {
      const action = readStringField(normalizedArgs, 'action', command)
      // network 预算模型整体读取 timeoutMs（CLI 的 har stop 预检 status 也会带 timeoutMs），统一在入口校验
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      if (action === 'route') {
        readStringField(normalizedArgs, 'subaction', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        if (normalizedArgs.subaction === 'list') {
          return
        }
        readStringField(normalizedArgs, 'url', command)
        readBooleanField(normalizedArgs, 'abort', command)
        // body 允许任意 JSON 值（字符串或对象），只追踪字段名不限制形状
        touchArgField(normalizedArgs, 'body')
        const status = readNumberField(normalizedArgs, 'status', command, { required: false })
        if (status !== undefined && (status < 100 || status > 599 || !Number.isInteger(status))) {
          throw createCommandArgsValidationError(command, 'status must be an integer 100-599', {
            field: 'status',
            value: status,
          })
        }
        readStringField(normalizedArgs, 'contentType', command, { required: false })
        readObjectOrArrayField(normalizedArgs, 'headers', command)
        readStringArrayField(normalizedArgs, 'removeHeaders', command, { required: false })
      } else if (action === 'unroute') {
        // 省略 url 表示移除当前目标 tab 的全部路由（与按 tab 作用域的扩展 unroute 一致）
        readStringField(normalizedArgs, 'url', command, { required: false })
      } else if (action === 'request') {
        readStringField(normalizedArgs, 'requestId', command)
      } else if (action === 'har') {
        const subaction = readStringField(normalizedArgs, 'subaction', command)
        if (subaction === 'start') {
          readNumberField(normalizedArgs, 'maxRequests', command, { required: false })
          readNumberField(normalizedArgs, 'maxBodyBytes', command, { required: false })
          readStringField(normalizedArgs, 'includePattern', command, { required: false })
          readStringField(normalizedArgs, 'excludePattern', command, { required: false })
        } else if (subaction === 'stop' || subaction === 'recover') {
          if (subaction === 'stop') {
            if (normalizedArgs.captureId !== undefined) {
              readStringField(normalizedArgs, 'captureId', command)
            }
            readBooleanField(normalizedArgs, 'includeUrls', command)
          }
        }
      } else if (action === 'requests') {
        const filter = readStringField(normalizedArgs, 'filter', command, { required: false })
        if (filter !== undefined) {
          try {
            parseNetworkFilterSpec(filter)
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            throw createCommandArgsValidationError(
              command,
              `filter must be a valid /pattern/flags regex when using slash form: ${reason}`,
              { field: 'filter', value: filter },
            )
          }
        }
        readStringField(normalizedArgs, 'type', command, { required: false })
        readStringField(normalizedArgs, 'method', command, { required: false })
        readStringField(normalizedArgs, 'status', command, { required: false })
        readStringField(normalizedArgs, 'resourceType', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readBooleanField(normalizedArgs, 'allTabs', command)
        readBooleanField(normalizedArgs, 'allEpochs', command)
        readBooleanField(normalizedArgs, 'includeDetails', command)
        validateSortField(normalizedArgs, command)
      }
      return
    }
  }
  return true
}
