/**
 * notification 命令：发送、列出与清除本扩展自己的系统通知。
 * 字段按 action 校验；未读取的多余字段由 validateCommandArgsShape 的 Proxy 统一拒绝。
 */

import { COMMAND_ACTIONS } from '../commands/schema.js'
import { createCommandArgsValidationError, readStringField } from './helpers.js'

const NOTIFICATION_MAX_ID_LENGTH = 500

function assertNotificationIdLength(command: string, notificationId: string | undefined): void {
  if (notificationId === undefined || notificationId.length <= NOTIFICATION_MAX_ID_LENGTH) return
  throw createCommandArgsValidationError(
    command,
    `notificationId must be at most ${NOTIFICATION_MAX_ID_LENGTH} characters`,
    {
      field: 'notificationId',
      value: notificationId,
      maxLength: NOTIFICATION_MAX_ID_LENGTH,
    },
  )
}

/**
 * 严格读取可选字符串字段：显式 null / 非字符串一律拒绝，不能按「省略」放过。
 * 直接索引 normalizedArgs 以触发 Proxy 记录已读键，保持 unread-field 检查口径。
 */
function readStrictOptionalStringField(
  normalizedArgs: Record<string, unknown>,
  key: 'iconUrl' | 'notificationId',
  command: string,
): string | undefined {
  const rawValue = normalizedArgs[key]
  if (rawValue === undefined) return undefined
  if (typeof rawValue !== 'string') {
    throw createCommandArgsValidationError(command, `${key} must be a string`, {
      field: key,
      value: rawValue,
    })
  }
  if (!rawValue.trim()) {
    throw createCommandArgsValidationError(command, `${key} must be a non-empty string`, {
      field: key,
      value: rawValue,
    })
  }
  return rawValue
}

/** 严格读取可选布尔字段：显式 null / 字符串 / 数字 / 对象一律拒绝。 */
function readStrictOptionalBooleanField(
  normalizedArgs: Record<string, unknown>,
  key: 'all',
  command: string,
): boolean | undefined {
  const rawValue = normalizedArgs[key]
  if (rawValue === undefined) return undefined
  if (typeof rawValue !== 'boolean') {
    throw createCommandArgsValidationError(command, `${key} must be a boolean`, {
      field: key,
      value: rawValue,
    })
  }
  return rawValue
}

export function validateNotificationArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (command !== 'notification') return false

  // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
  const action = readStringField(normalizedArgs, 'action', command) ?? ''
  const notificationActions = COMMAND_ACTIONS.notification?.actions ?? []
  if (!notificationActions.includes(action)) {
    throw createCommandArgsValidationError(command, 'unsupported action', {
      field: 'action',
      value: action,
      expected: notificationActions.join('|'),
    })
  }

  if (action === 'create') {
    readStringField(normalizedArgs, 'title', command)
    readStringField(normalizedArgs, 'message', command)
    readStrictOptionalStringField(normalizedArgs, 'iconUrl', command)
    const notificationId = readStrictOptionalStringField(normalizedArgs, 'notificationId', command)
    assertNotificationIdLength(command, notificationId)
    return
  }

  if (action === 'list') {
    return
  }

  const notificationId = readStrictOptionalStringField(normalizedArgs, 'notificationId', command)
  assertNotificationIdLength(command, notificationId)
  const all = readStrictOptionalBooleanField(normalizedArgs, 'all', command)
  const hasId = notificationId !== undefined
  const wantsAll = all === true
  if (all === false || hasId === wantsAll) {
    throw createCommandArgsValidationError(
      command,
      'notification clear requires notificationId or all: true, not both',
      { field: 'notificationId' },
    )
  }
}
