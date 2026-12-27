import { createCodedError } from './errors.js'
import { createStaleTabHandleError, resolveTabInput } from './targeting.js'
import type { CommandRunScope } from './command-router-context.js'
import type { TabGroupsDomain } from './tab-groups.js'
import type { CommandArgs, ExtensionState, TabInput } from './types.js'

interface TabGroupsCommandDependencies {
  tabGroups: TabGroupsDomain
  /** handle → tabId 缓存来源；缺省时按 tN ↔ N 单向派生（映射表本就只是缓存）。 */
  state?: ExtensionState
}

// resolveTabInput 只读取 state.targeting.tabIdsByHandle；缺省 state 时用空的派生缓存。
const EMPTY_HANDLE_STATE = {
  targeting: { tabIdsByHandle: new Map<string, number>() },
} as unknown as ExtensionState

/**
 * 原生标签组域命令：按 wire 命令分发 list/create/update/add/ungroup。
 * handles 只读解析为 tabId，不改变全局/workspace 目标。
 */
export function createTabGroupsCommandHandler({ tabGroups, state }: TabGroupsCommandDependencies) {
  const handleState = state ?? EMPTY_HANDLE_STATE

  function resolveHandles(state: ExtensionState, args: CommandArgs): number[] {
    const raw = args['handles']
    if (!Array.isArray(raw) || raw.length === 0) {
      throw createCodedError(
        'tab-group requires a non-empty handles array',
        'INVALID_COMMAND_ARGS',
        {
          suggestedAction: "Pass one or more tab handles from 'tab list' (for example t1 t2).",
          details: { field: 'handles' },
        },
      )
    }
    const resolved: number[] = []
    const seen = new Set<number>()
    for (const item of raw) {
      const input: TabInput = typeof item === 'string' || typeof item === 'number' ? item : null
      const tabId = resolveTabInput(state, input)
      if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
        throw createStaleTabHandleError(input)
      }
      if (!seen.has(tabId)) {
        seen.add(tabId)
        resolved.push(tabId)
      }
    }
    return resolved
  }

  async function handleTabGroupsCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args } = scope
    const title = typeof args['title'] === 'string' ? { title: args['title'] } : {}
    const color = typeof args['color'] === 'string' ? { color: args['color'] } : {}
    const collapsed = typeof args['collapsed'] === 'boolean' ? { collapsed: args['collapsed'] } : {}

    if (command === 'tab-group.list') {
      return await tabGroups.list()
    }
    if (command === 'tab-group.create') {
      return await tabGroups.create({
        tabIds: resolveHandles(handleState, args),
        ...title,
        ...color,
        ...collapsed,
      })
    }
    if (command === 'tab-group.update') {
      return await tabGroups.update({
        groupId: args['groupId'],
        ...title,
        ...color,
        ...collapsed,
      })
    }
    if (command === 'tab-group.add') {
      return await tabGroups.add({
        groupId: args['groupId'],
        tabIds: resolveHandles(handleState, args),
      })
    }
    if (command === 'tab-group.ungroup') {
      return await tabGroups.ungroup({ tabIds: resolveHandles(handleState, args) })
    }
    throw new Error(`unsupported command: ${command}`)
  }

  return { handleTabGroupsCommand }
}
