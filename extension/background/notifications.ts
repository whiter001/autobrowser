import { isRecord } from '../../src/core/record.js'
import { createCodedError } from './errors.js'

/**
 * 系统通知域：基于 chrome.notifications 创建、列出与清除本扩展自己的系统通知。
 *
 * API 抽成接口后单测可以注入内存假实现；Chrome 的 getAll 只返回 { 通知id: true } 的键集合，
 * 不返回 title/message，因此列表结果绝不伪造标题或正文。
 */
export interface NotificationsApi {
  create: (
    options: chrome.notifications.NotificationCreateOptions,
    notificationId?: string,
  ) => Promise<string>
  clear: (notificationId: string) => Promise<boolean>
  getAll: () => Promise<{ [key: string]: true }>
  getPermissionLevel: () => Promise<string>
}

export interface NotificationCreateInput {
  title: unknown
  message: unknown
  iconUrl?: unknown
  notificationId?: unknown
}

export interface NotificationCreateResult {
  created: true
  notificationId: string
  note: string
}

export interface NotificationListResult {
  notificationIds: string[]
  total: number
  permissionLevel: string | null
  note: string
}

export interface NotificationClearInput {
  notificationId?: unknown
  all?: unknown
}

export interface NotificationClearSingleResult {
  cleared: boolean
  notificationId: string
}

export interface NotificationClearAllResult {
  scope: 'all'
  total: number
  clearedIds: string[]
  failedIds: string[]
  note: string
}

export type NotificationClearResult = NotificationClearSingleResult | NotificationClearAllResult

export interface NotificationsDomain {
  create: (input: NotificationCreateInput) => Promise<NotificationCreateResult>
  list: () => Promise<NotificationListResult>
  clear: (input: NotificationClearInput) => Promise<NotificationClearResult>
}

const MAX_NOTIFICATION_ID_LENGTH = 500
const DEFAULT_ICON_URL = 'icons/icon128.png'

const CREATE_NOTE =
  'Chrome accepted the notification. On macOS, if system notification banners are disabled for Chrome in System Settings, no banner may appear even when permissionLevel is granted.'
const LIST_NOTE =
  'notificationIds are active notifications owned by this extension. permissionLevel is Chrome extension notification permission; OS-level notification settings may still suppress banners.'
const CLEAR_ALL_NOTE =
  'Only active notifications owned by this extension are listed or cleared. failedIds being empty means all were cleared.'

type RawMethod = (...args: unknown[]) => unknown

function hasStringCode(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
  )
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function notificationsUnavailable() {
  return createCodedError(
    'the notifications API is unavailable: the extension does not hold the "notifications" permission',
    'NOTIFICATIONS_UNAVAILABLE',
    {
      suggestedAction:
        'Reload the extension from chrome://extensions, accept the new "notifications" permission in the prompt, then retry the notification command.',
      details: { permission: 'notifications' },
    },
  )
}

/**
 * 默认 chrome.notifications API 工厂。
 *
 * root 可注入测试对象（不动 globalThis.chrome）；缺少 notifications 必要方法或
 * runtime.getURL 时抛 NOTIFICATIONS_UNAVAILABLE，让 agent 知道是扩展还没拿到 notifications 权限。
 */
export function requireNotificationsApi(root?: unknown): {
  api: NotificationsApi
  defaultIconUrl: string
} {
  const source = root !== undefined ? root : typeof chrome === 'undefined' ? undefined : chrome
  const notifications = isRecord(source) ? source['notifications'] : undefined
  const createFn = isRecord(notifications) ? notifications['create'] : undefined
  const clearFn = isRecord(notifications) ? notifications['clear'] : undefined
  const getAllFn = isRecord(notifications) ? notifications['getAll'] : undefined
  const runtime = isRecord(source) ? source['runtime'] : undefined
  const getURLFn = isRecord(runtime) ? runtime['getURL'] : undefined
  if (
    typeof createFn !== 'function' ||
    typeof clearFn !== 'function' ||
    typeof getAllFn !== 'function' ||
    typeof getURLFn !== 'function'
  ) {
    throw notificationsUnavailable()
  }

  const rawIconUrl: unknown = (getURLFn as RawMethod).call(runtime, DEFAULT_ICON_URL)
  const defaultIconUrl = typeof rawIconUrl === 'string' ? rawIconUrl : ''

  const api: NotificationsApi = {
    // 无 notificationId 时必须走单参 overload：传 (options, undefined) 不是 chrome.notifications.create 的合法形态。
    create: async (options, notificationId) => {
      const result: unknown =
        notificationId !== undefined
          ? await (createFn as RawMethod).call(notifications, notificationId, options)
          : await (createFn as RawMethod).call(notifications, options)
      return result as string
    },
    clear: async (notificationId) => {
      const result: unknown = await (clearFn as RawMethod).call(notifications, notificationId)
      return result as boolean
    },
    getAll: async () => {
      const result: unknown = await (getAllFn as RawMethod).call(notifications)
      return result as { [key: string]: true }
    },
    getPermissionLevel: async () => {
      const getPermissionLevelFn = isRecord(notifications)
        ? notifications['getPermissionLevel']
        : undefined
      if (typeof getPermissionLevelFn !== 'function') {
        throw new Error('notifications.getPermissionLevel is unavailable')
      }
      const result: unknown = await (getPermissionLevelFn as RawMethod).call(notifications)
      return result as string
    },
  }

  return { api, defaultIconUrl }
}

function readNotificationIds(raw: unknown): string[] {
  const map = isRecord(raw) ? raw : {}
  return Object.keys(map)
    .filter((key) => Boolean(map[key]))
    .sort()
}

/**
 * 创建系统通知域。
 *
 * api 省略时惰性走 requireNotificationsApi(root)，未调用方法前不会因权限缺失抛错。
 * 外部注入 api 时 defaultIconUrl 使用传入值或缺省 'icons/icon128.png'，纯 fake 测试不依赖 root。
 */
export function createNotificationsDomain(
  api?: NotificationsApi,
  defaultIconUrl?: string,
  root?: unknown,
): NotificationsDomain {
  let resolved: { api: NotificationsApi; defaultIconUrl: string } | undefined
  const resolve = (): { api: NotificationsApi; defaultIconUrl: string } => {
    if (resolved) return resolved
    if (api !== undefined) {
      resolved = {
        api,
        defaultIconUrl: defaultIconUrl !== undefined ? defaultIconUrl : DEFAULT_ICON_URL,
      }
      return resolved
    }
    const factory = requireNotificationsApi(root)
    resolved = {
      api: factory.api,
      defaultIconUrl: defaultIconUrl !== undefined ? defaultIconUrl : factory.defaultIconUrl,
    }
    return resolved
  }

  function invalidCreateField(
    field: 'title' | 'message' | 'iconUrl' | 'notificationId',
    reason: string,
    suggestedAction: string,
  ) {
    return createCodedError(`notification create ${field} ${reason}`, 'INVALID_COMMAND_ARGS', {
      suggestedAction,
      details: { field },
    })
  }

  const CREATE_ARG_ACTION = 'Pass non-empty --title and --message for notification create.'

  return {
    create: async (input) => {
      const { title, message, iconUrl, notificationId } = input
      if (typeof title !== 'string' || !title.trim()) {
        throw invalidCreateField('title', 'must be a non-empty string', CREATE_ARG_ACTION)
      }
      if (typeof message !== 'string' || !message.trim()) {
        throw invalidCreateField('message', 'must be a non-empty string', CREATE_ARG_ACTION)
      }
      if (iconUrl !== undefined && (typeof iconUrl !== 'string' || !iconUrl.trim())) {
        throw invalidCreateField(
          'iconUrl',
          'must be a non-empty string',
          'Pass a non-empty --icon-url or omit it to use the extension default icon.',
        )
      }
      if (notificationId !== undefined) {
        if (typeof notificationId !== 'string' || !notificationId.trim()) {
          throw invalidCreateField(
            'notificationId',
            'must be a non-empty string',
            'Pass a non-empty --id value or omit it to let Chrome generate a notification id.',
          )
        }
        if (notificationId.length > MAX_NOTIFICATION_ID_LENGTH) {
          throw createCodedError(
            `notification create notificationId must be at most ${MAX_NOTIFICATION_ID_LENGTH} characters`,
            'INVALID_COMMAND_ARGS',
            {
              suggestedAction: `Pass a notificationId of at most ${MAX_NOTIFICATION_ID_LENGTH} characters, or omit --id to let Chrome generate one.`,
              details: { field: 'notificationId', maxLength: MAX_NOTIFICATION_ID_LENGTH },
            },
          )
        }
      }

      const resolvedNow = resolve()
      const effectiveIcon = iconUrl !== undefined ? (iconUrl as string) : resolvedNow.defaultIconUrl
      if (!effectiveIcon || !effectiveIcon.trim()) {
        throw notificationsUnavailable()
      }

      // 固定 type: 'basic'：macOS 上 image/list/progress 模板已被 Chrome 弃用或只显示首项，basic 跨平台最稳定。
      const options: chrome.notifications.NotificationCreateOptions = {
        type: 'basic',
        title,
        message,
        iconUrl: effectiveIcon,
      }

      let returnedId: unknown
      try {
        returnedId =
          notificationId !== undefined
            ? await resolvedNow.api.create(options, notificationId as string)
            : await resolvedNow.api.create(options)
      } catch (error) {
        if (hasStringCode(error)) throw error
        // create 可能已经展示了通知：重放会重复打扰用户，绝不自动重放。
        throw createCodedError('failed to create notification', 'NOTIFICATION_CREATE_FAILED', {
          suggestedAction:
            "Run 'autobrowser notification list' to check whether the notification was already created, then decide whether to retry manually; never replay notification create automatically.",
          details: { reason: errorReason(error) },
        })
      }
      if (typeof returnedId !== 'string' || !returnedId.trim()) {
        throw createCodedError(
          'notification create returned an unconfirmed notification id',
          'NOTIFICATION_CREATE_FAILED',
          {
            suggestedAction:
              "Run 'autobrowser notification list' to check whether the notification was already created, then decide whether to retry manually; never replay notification create automatically.",
            details: { reason: 'missing or invalid notification id' },
          },
        )
      }

      return { created: true, notificationId: returnedId, note: CREATE_NOTE }
    },

    list: async () => {
      const resolvedNow = resolve()
      let raw: unknown
      try {
        raw = await resolvedNow.api.getAll()
      } catch (error) {
        throw createCodedError('failed to list active notifications', 'NOTIFICATION_LIST_FAILED', {
          suggestedAction:
            'Check that the "notifications" permission is granted, then retry the notification list command manually.',
          details: { reason: errorReason(error) },
        })
      }

      // getAll 只回 { 通知id: true } 的键集合，Chrome 不提供标题/正文。
      const notificationIds = readNotificationIds(raw)

      // 权限级别读取失败不阻断 id 列表返回：OS 通知设置问题不该让已读到的活动通知消失。
      let permissionLevel: string | null = null
      try {
        const rawLevel = await resolvedNow.api.getPermissionLevel()
        if (typeof rawLevel === 'string') permissionLevel = rawLevel
      } catch {
        permissionLevel = null
      }

      return { notificationIds, total: notificationIds.length, permissionLevel, note: LIST_NOTE }
    },

    clear: async (input) => {
      const { notificationId, all } = input
      if (all !== undefined && typeof all !== 'boolean') {
        throw createCodedError('notification clear all must be a boolean', 'INVALID_COMMAND_ARGS', {
          suggestedAction: 'Pass --all as a flag (or omit it) for notification clear.',
          details: { field: 'all' },
        })
      }
      if (notificationId !== undefined) {
        if (typeof notificationId !== 'string' || !notificationId.trim()) {
          throw createCodedError(
            'notification clear notificationId must be a non-empty string',
            'INVALID_COMMAND_ARGS',
            {
              suggestedAction:
                'Pass a non-empty notificationId (from notification list) or --all for notification clear.',
              details: { field: 'notificationId' },
            },
          )
        }
        if (notificationId.length > MAX_NOTIFICATION_ID_LENGTH) {
          throw createCodedError(
            `notification clear notificationId must be at most ${MAX_NOTIFICATION_ID_LENGTH} characters`,
            'INVALID_COMMAND_ARGS',
            {
              suggestedAction: `Pass a notificationId of at most ${MAX_NOTIFICATION_ID_LENGTH} characters, taken from notification list.`,
              details: { field: 'notificationId', maxLength: MAX_NOTIFICATION_ID_LENGTH },
            },
          )
        }
      }
      if (all === false) {
        throw createCodedError(
          'notification clear requires notificationId or all: true, not both',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              'Pass exactly one of notificationId or all: true for notification clear.',
            details: { field: 'notificationId' },
          },
        )
      }
      const hasId = notificationId !== undefined
      const wantsAll = all === true
      if (hasId === wantsAll) {
        throw createCodedError(
          'notification clear requires notificationId or all: true, not both',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              'Pass exactly one of notificationId or all: true for notification clear.',
            details: { field: 'notificationId' },
          },
        )
      }

      const resolvedNow = resolve()
      if (hasId) {
        const id = notificationId as string
        let wasCleared: unknown
        try {
          wasCleared = await resolvedNow.api.clear(id)
        } catch (error) {
          if (hasStringCode(error)) throw error
          throw createCodedError('failed to clear notification', 'NOTIFICATION_CLEAR_FAILED', {
            suggestedAction:
              "Run 'autobrowser notification list' to check whether the notification is still active, then decide the next step manually; do not replay notification clear automatically.",
            details: { notificationId: id, reason: errorReason(error) },
          })
        }
        // clear 返回 wasCleared：false 表示该 id 当前不在活动列表，属于如实回执而非异常。
        return { cleared: Boolean(wasCleared), notificationId: id }
      }

      // getAll 与 clear 在 Chrome 里天然只作用于调用方扩展自身的通知，不会清掉别的扩展通知。
      let raw: unknown
      try {
        raw = await resolvedNow.api.getAll()
      } catch (error) {
        throw createCodedError(
          'failed to list active notifications before clearing',
          'NOTIFICATION_CLEAR_FAILED',
          {
            suggestedAction:
              "Run 'autobrowser notification list' to check the active notification ids, then decide the next step manually; do not replay notification clear automatically.",
            details: { scope: 'all', reason: errorReason(error) },
          },
        )
      }
      const ids = readNotificationIds(raw)
      const clearedIds: string[] = []
      const failedIds: string[] = []
      for (const id of ids) {
        // 单个 id 失败不中断整轮，也不谎报全部清除成功，交给 failedIds 如实回执。
        try {
          const wasCleared = await resolvedNow.api.clear(id)
          if (wasCleared === true) clearedIds.push(id)
          else failedIds.push(id)
        } catch {
          failedIds.push(id)
        }
      }
      return {
        scope: 'all',
        total: ids.length,
        clearedIds: clearedIds.sort(),
        failedIds: failedIds.sort(),
        note: CLEAR_ALL_NOTE,
      }
    },
  }
}
