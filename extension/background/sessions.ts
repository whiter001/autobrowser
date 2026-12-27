import { createCodedError } from './errors.js'
import { paginateList } from './pagination.js'

/**
 * 最近关闭会话域：读取并恢复 Chrome 最近关闭的标签页/窗口（chrome.sessions）。
 *
 * API 抽成接口后单测可以注入内存假实现；Chrome 对最近关闭记录有原生上限（最多 25 条），
 * restore 能带回原窗口与浏览历史栈，区别于用 history 重新打开 URL。
 */
export interface SessionsApi {
  getRecentlyClosed: (filter?: chrome.sessions.Filter) => Promise<chrome.sessions.Session[]>
  restore: (sessionId?: string) => Promise<chrome.sessions.Session>
}

export interface SessionsPagination {
  pageIdx?: number | undefined
  pageSize?: number | undefined
  limit?: number | undefined
  cursor?: string | undefined
}

export interface SessionTabEntry {
  sessionId: string | null
  kind: 'tab'
  lastModified: number
  lastModifiedIso: string | null
  url: string
  title: string
}

export interface SessionWindowTabSummary {
  url: string
  title: string
  sessionId: string | null
}

export interface SessionWindowEntry {
  sessionId: string | null
  kind: 'window'
  lastModified: number
  lastModifiedIso: string | null
  windowId: number | null
  tabCount: number
  tabs: SessionWindowTabSummary[]
}

export type SessionEntry = SessionTabEntry | SessionWindowEntry

export interface SessionsListResult {
  sessions: SessionEntry[]
  total: number
  pagination: ReturnType<typeof paginateList>['pagination']
  /** Chrome 原生最多返回最近 25 条关闭记录，列表本身不可能超过这个上限 */
  chromeMaxResults: number
}

export interface SessionRestoreResult {
  restored: true
  sessionId: string | null
  kind: 'tab' | 'window'
  tab: { id: number | null; url: string; title: string; windowId: number | null } | null
  window: { id: number | null; tabCount: number } | null
}

export interface SessionsDomain {
  list: (pagination: SessionsPagination) => Promise<SessionsListResult>
  restore: (sessionId?: string) => Promise<SessionRestoreResult>
}

/** chrome.sessions.MAX_SESSION_RESULTS：Chrome 原生列表上限，不是超时值。 */
const CHROME_MAX_SESSION_RESULTS = 25

/** 从对象（Session 顶层或 tab/window）读取 sessionId；类型声明里 Session 顶层不含此字段，运行时可能有。 */
function readSessionIdField(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('sessionId' in value)) return null
  const candidate = (value as { sessionId?: unknown }).sessionId
  return typeof candidate === 'string' && candidate.trim() ? candidate : null
}

/** sessionId 优先顶层，再回退 tab.sessionId / window.sessionId。 */
function sessionIdOf(session: chrome.sessions.Session): string | null {
  return (
    readSessionIdField(session) ??
    readSessionIdField(session.tab) ??
    readSessionIdField(session.window)
  )
}

/** Chrome 的 lastModified 单位是 epoch 秒，转 ISO 前要乘 1000。 */
function toIsoFromSeconds(seconds: number): string | null {
  const date = new Date(seconds * 1000)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function readLastModified(session: chrome.sessions.Session): {
  lastModified: number
  lastModifiedIso: string | null
} {
  if (typeof session.lastModified !== 'number' || !Number.isFinite(session.lastModified)) {
    return { lastModified: 0, lastModifiedIso: null }
  }
  return {
    lastModified: session.lastModified,
    lastModifiedIso: toIsoFromSeconds(session.lastModified),
  }
}

function toSessionEntry(session: chrome.sessions.Session): SessionEntry {
  const sessionId = sessionIdOf(session)
  const { lastModified, lastModifiedIso } = readLastModified(session)
  if (session.tab !== undefined) {
    return {
      sessionId,
      kind: 'tab',
      lastModified,
      lastModifiedIso,
      url: session.tab.url ?? '',
      title: session.tab.title ?? '',
    }
  }
  const tabs = session.window?.tabs ?? []
  return {
    sessionId,
    kind: 'window',
    lastModified,
    lastModifiedIso,
    windowId: session.window?.id ?? null,
    tabCount: tabs.length,
    // 只保留摘要字段，避免把 window.tabs 的原始大对象整块回传
    tabs: tabs.map((tab) => ({
      url: tab.url ?? '',
      title: tab.title ?? '',
      sessionId: readSessionIdField(tab),
    })),
  }
}

/** 列表稳定键：优先 sessionId，缺失时用 kind:lastModified:url/windowId 组合。 */
function sessionEntryKey(entry: SessionEntry): string {
  if (entry.sessionId) return entry.sessionId
  if (entry.kind === 'tab') return `tab:${entry.lastModified}:${entry.url}`
  return `window:${entry.lastModified}:${entry.windowId ?? 'unknown'}`
}

/** 按 lastModified 降序（同值按稳定键字典序），避免浏览器返回顺序不稳定。 */
function sortSessions(entries: SessionEntry[]): SessionEntry[] {
  return [...entries].sort((left, right) => {
    if (left.lastModified !== right.lastModified) return right.lastModified - left.lastModified
    const leftKey = sessionEntryKey(left)
    const rightKey = sessionEntryKey(right)
    if (leftKey === rightKey) return 0
    return leftKey < rightKey ? -1 : 1
  })
}

interface RawSessionsApi {
  getRecentlyClosed: SessionsApi['getRecentlyClosed']
  restore: SessionsApi['restore']
}

/**
 * 默认 chrome.sessions API 工厂。
 *
 * root 可注入测试对象（不动 globalThis.chrome）；缺少 sessions 或方法时抛
 * SESSIONS_UNAVAILABLE，让 agent 知道是扩展还没拿到权限而不是没有关闭记录。
 */
export function requireSessionsApi(root?: unknown): SessionsApi {
  const source = root !== undefined ? root : typeof chrome === 'undefined' ? undefined : chrome
  const sessions =
    typeof source === 'object' && source !== null && 'sessions' in source
      ? (source as { sessions?: unknown }).sessions
      : undefined
  if (
    typeof sessions !== 'object' ||
    sessions === null ||
    typeof (sessions as Partial<RawSessionsApi>).getRecentlyClosed !== 'function' ||
    typeof (sessions as Partial<RawSessionsApi>).restore !== 'function'
  ) {
    throw createCodedError(
      'the sessions API is unavailable: the extension does not hold the "sessions" permission',
      'SESSIONS_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "sessions" permission, then retry tab closed.',
        details: { permission: 'sessions' },
      },
    )
  }

  const raw = sessions as RawSessionsApi
  return {
    getRecentlyClosed: async (filter?: chrome.sessions.Filter) =>
      filter === undefined ? await raw.getRecentlyClosed() : await raw.getRecentlyClosed(filter),
    restore: async (sessionId?: string) =>
      sessionId === undefined ? await raw.restore() : await raw.restore(sessionId),
  }
}

/**
 * 创建最近关闭会话域。
 *
 * api 省略时惰性走 requireSessionsApi(root)，未调用命令前不会因权限缺失抛错。
 */
export function createSessionsDomain(api?: SessionsApi, root?: unknown): SessionsDomain {
  const resolveApi = (): SessionsApi => api ?? requireSessionsApi(root)

  return {
    list: async (pagination) => {
      if (pagination.cursor !== undefined && pagination.pageIdx !== undefined) {
        throw createCodedError('cursor cannot be combined with pageIdx', 'INVALID_COMMAND_ARGS', {
          suggestedAction: 'Pass either cursor or pageIdx, not both.',
          details: { field: 'pageIdx', pageIdx: pagination.pageIdx },
        })
      }
      // 不传 filter：Chrome 原生只返回最近最多 25 条（MAX_SESSION_RESULTS）关闭记录。
      const raw = await resolveApi().getRecentlyClosed()
      const sorted = sortSessions(raw.map(toSessionEntry))
      const { items, pagination: pageInfo } = paginateList(
        sorted,
        pagination.pageIdx,
        pagination.pageSize,
        {
          ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
          ...(pagination.cursor !== undefined ? { cursor: pagination.cursor } : {}),
          queryKey: { kind: 'recently-closed-sessions' },
          getKey: (entry: SessionEntry) => sessionEntryKey(entry),
        },
      )
      return {
        sessions: items,
        total: sorted.length,
        pagination: pageInfo,
        chromeMaxResults: CHROME_MAX_SESSION_RESULTS,
      }
    },

    restore: async (sessionId) => {
      const trimmed = sessionId !== undefined ? sessionId.trim() : undefined
      if (sessionId !== undefined && !trimmed) {
        throw createCodedError(
          'tab closed restore sessionId must be a non-empty string',
          'INVALID_COMMAND_ARGS',
          {
            suggestedAction:
              "Run 'tab closed list' to get a current sessionId, or omit sessionId to restore the most recently closed session.",
            details: { field: 'sessionId' },
          },
        )
      }

      const sessionsApi = resolveApi()
      let restored: chrome.sessions.Session
      try {
        // 无参语义是恢复最近一个关闭会话；分支调用避免显式传 undefined 让 spy/兼容层误判。
        restored =
          trimmed !== undefined ? await sessionsApi.restore(trimmed) : await sessionsApi.restore()
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof (error as { code?: unknown }).code === 'string'
        ) {
          throw error
        }
        const reason = error instanceof Error ? error.message : String(error)
        throw createCodedError(
          `failed to restore closed session: ${reason}`,
          'SESSION_RESTORE_FAILED',
          {
            suggestedAction:
              "Run 'tab closed list' to fetch the latest sessionId, then decide whether to retry; do not blindly repeat restore.",
            details: { sessionId: trimmed ?? null, reason },
          },
        )
      }

      const entry = toSessionEntry(restored)
      if (entry.kind === 'tab') {
        return {
          restored: true as const,
          sessionId: entry.sessionId,
          kind: entry.kind,
          tab: {
            id: restored.tab?.id ?? null,
            url: restored.tab?.url ?? '',
            title: restored.tab?.title ?? '',
            windowId: restored.tab?.windowId ?? null,
          },
          window: null,
        }
      }
      const windowTabs = restored.window?.tabs ?? []
      return {
        restored: true as const,
        sessionId: entry.sessionId,
        kind: entry.kind,
        tab: null,
        window: {
          id: restored.window?.id ?? null,
          tabCount: windowTabs.length,
        },
      }
    },
  }
}
