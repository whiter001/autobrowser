import { isRecord } from '../../src/core/record.js'
import { formatAgentTabHandle } from '../../src/core/agent-handles.js'
import { normalizeGroupColor } from '../../src/core/tab-group.js'
import { createCodedError } from './errors.js'
import type { ErrorWithCode } from './error-types.js'

/**
 * Chrome 原生标签组管理域：基于 chrome.tabGroups / chrome.tabs.group 列出、新建、修改、加入与移出标签组。
 *
 * API 抽成接口后单测可以注入内存假实现（不改全局 chrome）；Chrome 的 tabGroups API
 * 没有创建空组或删除空组 API，组由至少 1 个标签产生、标签清空后自动解散。
 */
export interface TabGroupsApi {
  queryGroups: (queryInfo: chrome.tabGroups.QueryInfo) => Promise<chrome.tabGroups.TabGroup[]>
  getGroup: (groupId: number) => Promise<chrome.tabGroups.TabGroup>
  updateGroup: (
    groupId: number,
    updateProperties: chrome.tabGroups.UpdateProperties,
  ) => Promise<chrome.tabGroups.TabGroup | undefined>
  queryTabs: (queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>
  getTab: (tabId: number) => Promise<chrome.tabs.Tab>
  groupTabs: (tabIds: [number, ...number[]], groupId?: number) => Promise<number>
  ungroupTabs: (tabIds: [number, ...number[]]) => Promise<void>
}

export interface TabGroupTabSummary {
  tabId: number
  handle: string
  url: string
  title: string
  active: boolean
}

export interface TabGroupSummary {
  groupId: number
  title: string
  color: string
  collapsed: boolean
  windowId: number
  tabCount: number
  tabs: TabGroupTabSummary[]
}

export interface TabGroupsListResult {
  groups: TabGroupSummary[]
  total: number
}

export interface TabGroupsCreateInput {
  tabIds: unknown
  title?: unknown
  color?: unknown
  collapsed?: unknown
}

export interface TabGroupsUpdateInput {
  groupId: unknown
  title?: unknown
  color?: unknown
  collapsed?: unknown
}

export interface TabGroupsAddInput {
  groupId: unknown
  tabIds: unknown
}

export interface TabGroupsUngroupInput {
  tabIds: unknown
}

export interface TabGroupsDomain {
  list: () => Promise<TabGroupsListResult>
  create: (input: TabGroupsCreateInput) => Promise<{ created: true; group: TabGroupSummary }>
  update: (input: TabGroupsUpdateInput) => Promise<{ updated: true; group: TabGroupSummary }>
  add: (input: TabGroupsAddInput) => Promise<{ added: true; group: TabGroupSummary }>
  ungroup: (input: TabGroupsUngroupInput) => Promise<{
    ungrouped: true
    tabIds: number[]
    count: number
  }>
}

interface RawTabGroupsApi {
  query: (queryInfo: chrome.tabGroups.QueryInfo) => Promise<chrome.tabGroups.TabGroup[]>
  get: (groupId: number) => Promise<chrome.tabGroups.TabGroup>
  update: (
    groupId: number,
    updateProperties: chrome.tabGroups.UpdateProperties,
  ) => Promise<chrome.tabGroups.TabGroup | undefined>
}

interface RawTabsApi {
  query: (queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>
  get: (tabId: number) => Promise<chrome.tabs.Tab>
  group: (options: chrome.tabs.GroupOptions) => Promise<number>
  ungroup: (tabIds: [number, ...number[]]) => Promise<void>
}

/**
 * 默认 chrome.tabGroups / chrome.tabs 分组 API 工厂。
 *
 * root 可注入测试对象（不动 globalThis.chrome）；缺少 tabGroups 或任一所需方法时抛
 * TAB_GROUPS_UNAVAILABLE，让 agent 知道是扩展还没拿到 tabGroups 权限。
 */
export function requireTabGroupsApi(root?: unknown): TabGroupsApi {
  const source = root !== undefined ? root : typeof chrome === 'undefined' ? undefined : chrome
  const tabGroups =
    typeof source === 'object' && source !== null && 'tabGroups' in source
      ? (source as { tabGroups?: unknown }).tabGroups
      : undefined
  const tabs =
    typeof source === 'object' && source !== null && 'tabs' in source
      ? (source as { tabs?: unknown }).tabs
      : undefined
  const rawGroups = tabGroups as Partial<RawTabGroupsApi> | undefined
  const rawTabs = tabs as Partial<RawTabsApi> | undefined
  if (
    typeof tabGroups !== 'object' ||
    tabGroups === null ||
    typeof rawGroups?.query !== 'function' ||
    typeof rawGroups.get !== 'function' ||
    typeof rawGroups.update !== 'function' ||
    typeof tabs !== 'object' ||
    tabs === null ||
    typeof rawTabs?.query !== 'function' ||
    typeof rawTabs.get !== 'function' ||
    typeof rawTabs.group !== 'function' ||
    typeof rawTabs.ungroup !== 'function'
  ) {
    throw createCodedError(
      'the tabGroups API is unavailable: the extension does not hold the "tabGroups" permission',
      'TAB_GROUPS_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions to ensure the "tabGroups" permission is granted, then retry tab-group.',
        details: { permission: 'tabGroups' },
      },
    )
  }

  const groups = tabGroups as RawTabGroupsApi
  const tabsApi = tabs as RawTabsApi
  return {
    queryGroups: async (queryInfo) => await groups.query(queryInfo),
    getGroup: async (groupId) => await groups.get(groupId),
    updateGroup: async (groupId, updateProperties) =>
      await groups.update(groupId, updateProperties),
    queryTabs: async (queryInfo) => await tabsApi.query(queryInfo),
    getTab: async (tabId) => await tabsApi.get(tabId),
    groupTabs: async (tabIds, groupId) =>
      await tabsApi.group(groupId === undefined ? { tabIds } : { tabIds, groupId }),
    ungroupTabs: async (tabIds) => await tabsApi.ungroup(tabIds),
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function invalidArgsError(message: string, details: Record<string, unknown> = {}): ErrorWithCode {
  return createCodedError(message, 'INVALID_COMMAND_ARGS', {
    suggestedAction: "See 'autobrowser help tab-group' for supported arguments and colors.",
    details,
  })
}

function parsePositiveIntegerField(value: unknown, field: string): number {
  if (!isPositiveInteger(value)) {
    throw invalidArgsError(`${field} must be a positive integer`, { field })
  }
  return value
}

/** 校验并去重 tabIds（保持首次出现顺序）；非数组、空数组或含非法元素返回 null。 */
function parseTabIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const ids: number[] = []
  const seen = new Set<number>()
  for (const item of value) {
    if (!isPositiveInteger(item)) return null
    if (!seen.has(item)) {
      seen.add(item)
      ids.push(item)
    }
  }
  return ids
}

function toNonEmptyTuple(tabIds: number[]): [number, ...number[]] {
  const first = tabIds[0]
  if (first === undefined) {
    throw invalidArgsError('at least one tab id is required', { field: 'handles' })
  }
  return [first, ...tabIds.slice(1)]
}

function parseGroupAttributes(input: { title?: unknown; color?: unknown; collapsed?: unknown }): {
  props: chrome.tabGroups.UpdateProperties
  hasAny: boolean
} {
  let title: string | undefined
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') {
      throw invalidArgsError('title must be a string', { field: 'title' })
    }
    title = input.title
  }

  let color: string | undefined
  if (input.color !== undefined) {
    const normalized = normalizeGroupColor(input.color)
    if (normalized === null) {
      throw invalidArgsError('color must be one of the supported tab group colors', {
        field: 'color',
      })
    }
    color = normalized
  }

  let collapsed: boolean | undefined
  if (input.collapsed !== undefined) {
    if (typeof input.collapsed !== 'boolean') {
      throw invalidArgsError('collapsed must be a boolean', { field: 'collapsed' })
    }
    collapsed = input.collapsed
  }

  const props: chrome.tabGroups.UpdateProperties = {
    ...(title !== undefined ? { title } : {}),
    ...(color !== undefined ? { color: color as chrome.tabGroups.UpdateProperties['color'] } : {}),
    ...(collapsed !== undefined ? { collapsed } : {}),
  }
  return {
    props,
    hasAny: title !== undefined || color !== undefined || collapsed !== undefined,
  }
}

interface SummarySource {
  id: number
  title?: string | undefined
  color: string
  collapsed?: boolean | undefined
  windowId: number
}

function toGroupSummary(group: SummarySource, tabs: chrome.tabs.Tab[]): TabGroupSummary {
  const summaryTabs = tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === 'number')
    .sort((left, right) => {
      const leftIndex = typeof left.index === 'number' ? left.index : Number.MAX_SAFE_INTEGER
      const rightIndex = typeof right.index === 'number' ? right.index : Number.MAX_SAFE_INTEGER
      return leftIndex - rightIndex
    })
    .map((tab) => ({
      tabId: tab.id,
      handle: formatAgentTabHandle(tab.id),
      url: tab.url ?? '',
      title: tab.title ?? '',
      active: Boolean(tab.active),
    }))
  return {
    groupId: group.id,
    title: group.title ?? '',
    color: group.color,
    collapsed: Boolean(group.collapsed),
    windowId: group.windowId,
    tabCount: summaryTabs.length,
    tabs: summaryTabs,
  }
}

function tabIndexOf(tab: chrome.tabs.Tab): number {
  return typeof tab.index === 'number' ? tab.index : Number.MAX_SAFE_INTEGER
}

/**
 * 创建原生标签组域。
 *
 * api 省略时惰性走 requireTabGroupsApi(root)，未调用命令前不会因权限缺失抛错。
 */
export function createTabGroupsDomain(api?: TabGroupsApi, root?: unknown): TabGroupsDomain {
  const resolveApi = (): TabGroupsApi => api ?? requireTabGroupsApi(root)

  function missingGroupError(groupId: number): ErrorWithCode {
    return createCodedError(`tab group not found: ${groupId}`, 'INVALID_COMMAND_ARGS', {
      suggestedAction: "Run 'autobrowser tab-group list' to see current group ids.",
      details: { field: 'groupId', groupId },
    })
  }

  async function requireGroup(groupId: number): Promise<chrome.tabGroups.TabGroup> {
    let group: unknown
    try {
      group = await resolveApi().getGroup(groupId)
    } catch (error) {
      if (isRecord(error) && error.code === 'TAB_GROUPS_UNAVAILABLE') {
        throw error
      }
      throw missingGroupError(groupId)
    }
    if (!isRecord(group) || typeof group.id !== 'number') {
      throw missingGroupError(groupId)
    }
    return group as unknown as chrome.tabGroups.TabGroup
  }

  async function verifyTabsExist(tabIds: unknown): Promise<chrome.tabs.Tab[]> {
    if (!Array.isArray(tabIds) || tabIds.length === 0 || !tabIds.every(isPositiveInteger)) {
      throw invalidArgsError('handles must be a non-empty array of positive tab ids', {
        field: 'handles',
      })
    }
    const ids = tabIds as number[]
    const activeApi = resolveApi()
    try {
      return await Promise.all(ids.map(async (id) => await activeApi.getTab(id)))
    } catch (error) {
      if (isRecord(error) && typeof error.code === 'string') {
        throw error
      }
      throw createCodedError('tab not found', 'INVALID_COMMAND_ARGS', {
        suggestedAction: "Run 'autobrowser tab list' to see open tab handles and ids.",
        details: { field: 'handles' },
      })
    }
  }

  async function buildGroupSummary(groupId: number): Promise<TabGroupSummary> {
    const activeApi = resolveApi()
    const group = await requireGroup(groupId)
    const tabs = await activeApi.queryTabs({ groupId })
    return toGroupSummary(group, tabs)
  }

  return {
    list: async () => {
      const activeApi = resolveApi()
      const [groups, allTabs] = await Promise.all([
        activeApi.queryGroups({}),
        activeApi.queryTabs({}),
      ])
      const tabsByGroup = new Map<number, chrome.tabs.Tab[]>()
      for (const tab of allTabs) {
        if (typeof tab.groupId === 'number' && tab.groupId >= 0) {
          const bucket = tabsByGroup.get(tab.groupId)
          if (bucket) bucket.push(tab)
          else tabsByGroup.set(tab.groupId, [tab])
        }
      }
      const entries = groups.map((group) => {
        const groupTabs = tabsByGroup.get(group.id) ?? []
        const minIndex = groupTabs.reduce(
          (min, tab) => Math.min(min, tabIndexOf(tab)),
          Number.MAX_SAFE_INTEGER,
        )
        return { summary: toGroupSummary(group, groupTabs), minIndex }
      })
      entries.sort((left, right) => {
        if (left.summary.windowId !== right.summary.windowId) {
          return left.summary.windowId - right.summary.windowId
        }
        if (left.minIndex !== right.minIndex) return left.minIndex - right.minIndex
        return left.summary.groupId - right.summary.groupId
      })
      const summaries = entries.map((entry) => entry.summary)
      return { groups: summaries, total: summaries.length }
    },

    create: async (input) => {
      // 先完成全部参数格式校验，任何非法项都在触碰 chrome API 前抛错，避免建组后才发现参数问题。
      const tabIdList = parseTabIds(input.tabIds)
      if (tabIdList === null) {
        throw invalidArgsError('handles must be a non-empty array of positive tab ids', {
          field: 'handles',
        })
      }
      const { props, hasAny } = parseGroupAttributes(input)
      const activeApi = resolveApi()
      await verifyTabsExist(tabIdList)
      const groupId = await activeApi.groupTabs(toNonEmptyTuple(tabIdList))
      if (hasAny) {
        await activeApi.updateGroup(groupId, props)
      }
      return { created: true, group: await buildGroupSummary(groupId) }
    },

    update: async (input) => {
      const groupId = parsePositiveIntegerField(input.groupId, 'groupId')
      const { props, hasAny } = parseGroupAttributes(input)
      if (!hasAny) {
        throw invalidArgsError(
          'tab-group update requires at least one of title, color or collapsed',
          {
            allowed: ['title', 'color', 'collapsed'],
          },
        )
      }
      const activeApi = resolveApi()
      await requireGroup(groupId)
      await activeApi.updateGroup(groupId, props)
      return { updated: true, group: await buildGroupSummary(groupId) }
    },

    add: async (input) => {
      const groupId = parsePositiveIntegerField(input.groupId, 'groupId')
      const tabIdList = parseTabIds(input.tabIds)
      if (tabIdList === null) {
        throw invalidArgsError('handles must be a non-empty array of positive tab ids', {
          field: 'handles',
        })
      }
      const activeApi = resolveApi()
      await requireGroup(groupId)
      await verifyTabsExist(tabIdList)
      await activeApi.groupTabs(toNonEmptyTuple(tabIdList), groupId)
      return { added: true, group: await buildGroupSummary(groupId) }
    },

    ungroup: async (input) => {
      const tabIdList = parseTabIds(input.tabIds)
      if (tabIdList === null) {
        throw invalidArgsError('handles must be a non-empty array of positive tab ids', {
          field: 'handles',
        })
      }
      const activeApi = resolveApi()
      const tabs = await verifyTabsExist(tabIdList)
      const toUngroup: number[] = []
      for (const tab of tabs) {
        if (typeof tab.id === 'number' && typeof tab.groupId === 'number' && tab.groupId >= 0) {
          toUngroup.push(tab.id)
        }
      }
      if (toUngroup.length > 0) {
        await activeApi.ungroupTabs(toNonEmptyTuple(toUngroup))
      }
      return { ungrouped: true, tabIds: toUngroup, count: toUngroup.length }
    },
  }
}
