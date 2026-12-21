/**
 * 下载与媒体命令：downloads 控制面、download 文件下载、media 媒体发现。
 */

import {
  createCommandArgsValidationError,
  rejectActionScopedField,
  readStringField,
  readNumberField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
  readBooleanField,
} from './helpers.js'

import { MAX_DOWNLOAD_RETRIES, MAX_DOWNLOAD_RETRY_DELAY_MS } from '../file-transfer.js'
import {
  COMMAND_ACTIONS,
  DOWNLOAD_CONTROL_ACTIONS,
  isDownloadControlAction,
} from '../commands/schema.js'

// downloads 的控制类 action 只接受单个下载数字 id；分页字段仅 list 可用。
const DOWNLOAD_PAGINATION_ACTIONS: readonly string[] = ['list']
const DOWNLOAD_PAGINATION_FIELDS = ['pageIdx', 'pageSize', 'limit', 'cursor'] as const

const DOWNLOADS_COMMANDS: ReadonlySet<string> = new Set(['downloads', 'download', 'media'])

export function validateDownloadsArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!DOWNLOADS_COMMANDS.has(command)) return false
  switch (command) {
    case 'downloads': {
      // action 白名单从命令定义派生，省略/空串沿用默认 action（list）以兼容旧 agent 调用。
      const downloadsActions = COMMAND_ACTIONS.downloads?.actions ?? []
      const rawAction = readStringField(normalizedArgs, 'action', command, {
        required: false,
        allowEmpty: true,
      })
      const action = rawAction || COMMAND_ACTIONS.downloads?.defaultAction || 'list'
      if (!downloadsActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: downloadsActions.join('|'),
        })
      }
      if (isDownloadControlAction(action)) {
        const id = readNumberField(normalizedArgs, 'id', command, { required: false })
        if (id === undefined || !Number.isInteger(id) || id < 1) {
          throw createCommandArgsValidationError(command, 'id must be a positive integer', {
            field: 'id',
            value: normalizedArgs.id,
          })
        }
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'id', DOWNLOAD_CONTROL_ACTIONS)
      }
      if (DOWNLOAD_PAGINATION_ACTIONS.includes(action)) {
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
        readStringField(normalizedArgs, 'cursor', command, { required: false })
      } else {
        for (const key of DOWNLOAD_PAGINATION_FIELDS) {
          rejectActionScopedField(normalizedArgs, command, action, key, DOWNLOAD_PAGINATION_ACTIONS)
        }
      }
      return
    }
    case 'download': {
      const url = readStringField(normalizedArgs, 'url', command)
      // 只允许 http/https，避免把 file:// 之类的本地协议当成远程资源去取
      if (!/^https?:\/\//i.test(url as string))
        throw createCommandArgsValidationError(command, 'url must be an http or https URL', {
          field: 'url',
          value: url,
        })
      readStringField(normalizedArgs, 'outputPath', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      for (const [key, max] of [
        ['retries', MAX_DOWNLOAD_RETRIES],
        ['retryDelayMs', MAX_DOWNLOAD_RETRY_DELAY_MS],
      ] as const) {
        const value = readOptionalNonNegativeIntegerField(normalizedArgs, key, command)
        if (value !== undefined && value > max) {
          throw createCommandArgsValidationError(command, `${key} must be <= ${max}`, {
            field: key,
            value,
          })
        }
      }
      return
    }
    case 'media': {
      readStringField(normalizedArgs, 'action', command)
      readBooleanField(normalizedArgs, 'resolve', command)
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readBooleanField(normalizedArgs, 'includeBackground', command)
      const mediaEpoch = readOptionalNonNegativeIntegerField(normalizedArgs, 'mediaEpoch', command)
      if (mediaEpoch === 0)
        throw createCommandArgsValidationError(command, 'mediaEpoch must be positive')
      const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
      const timeoutMs = readOptionalNonNegativeIntegerField(normalizedArgs, 'timeoutMs', command)
      if (timeoutMs === 0)
        throw createCommandArgsValidationError(command, 'timeoutMs must be positive')
      if (timeoutMs !== undefined && !waitFor) {
        throw createCommandArgsValidationError(command, 'timeoutMs requires waitFor')
      }
      return
    }
  }
  return true
}
