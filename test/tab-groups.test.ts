import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec/index.js'
import { TAB_GROUP_COLORS, normalizeGroupColor } from '../src/core/tab-group.js'
import { createTabGroupsCommandHandler } from '../extension/background/command-router-tab-groups.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { createExtensionState } from '../extension/background/state.js'
import {
  createTabGroupsDomain,
  type TabGroupSummary,
  type TabGroupsApi,
  type TabGroupsDomain,
} from '../extension/background/tab-groups.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

function makeGroup(
  overrides: Partial<chrome.tabGroups.TabGroup> & { id: number },
): chrome.tabGroups.TabGroup {
  return stub<chrome.tabGroups.TabGroup>({
    title: '',
    color: 'grey',
    collapsed: false,
    windowId: 1,
    ...overrides,
  })
}

function makeTab(overrides: Partial<chrome.tabs.Tab> & { id: number }): chrome.tabs.Tab {
  return stub<chrome.tabs.Tab>({
    index: 0,
    url: 'https://example.com',
    title: 'Example',
    active: false,
    windowId: 1,
    groupId: -1,
    ...overrides,
  })
}

function createFakeApi(
  initial: {
    groups?: chrome.tabGroups.TabGroup[]
    tabs?: chrome.tabs.Tab[]
  } = {},
) {
  const groups = new Map<number, chrome.tabGroups.TabGroup>()
  for (const group of initial.groups ?? []) groups.set(group.id, group)
  const tabs = new Map<number, chrome.tabs.Tab>()
  for (const tab of initial.tabs ?? []) {
    if (typeof tab.id === 'number') tabs.set(tab.id, tab)
  }
  const events: string[] = []
  const calls = {
    queryGroups: [] as chrome.tabGroups.QueryInfo[],
    getGroup: [] as number[],
    updateGroup: [] as Array<{ groupId: number; props: chrome.tabGroups.UpdateProperties }>,
    queryTabs: [] as chrome.tabs.QueryInfo[],
    getTab: [] as number[],
    groupTabs: [] as Array<{ tabIds: number[]; groupId: number | undefined }>,
    ungroupTabs: [] as number[][],
  }
  let nextGroupId = 100

  const api: TabGroupsApi = {
    queryGroups: async (queryInfo) => {
      events.push('queryGroups')
      calls.queryGroups.push(queryInfo)
      return [...groups.values()]
    },
    getGroup: async (groupId) => {
      events.push('getGroup')
      calls.getGroup.push(groupId)
      const group = groups.get(groupId)
      if (!group) throw new Error(`no tab group with id ${groupId}`)
      return group
    },
    updateGroup: async (groupId, props) => {
      events.push('updateGroup')
      calls.updateGroup.push({ groupId, props })
      const group = groups.get(groupId)
      if (!group) throw new Error(`no tab group with id ${groupId}`)
      const updated = stub<chrome.tabGroups.TabGroup>({
        ...group,
        ...(props.title !== undefined ? { title: props.title } : {}),
        ...(props.color !== undefined ? { color: props.color } : {}),
        ...(props.collapsed !== undefined ? { collapsed: props.collapsed } : {}),
      })
      groups.set(groupId, updated)
      return updated
    },
    queryTabs: async (queryInfo) => {
      events.push('queryTabs')
      calls.queryTabs.push(queryInfo)
      return [...tabs.values()].filter(
        (tab) => queryInfo.groupId === undefined || tab.groupId === queryInfo.groupId,
      )
    },
    getTab: async (tabId) => {
      events.push('getTab')
      calls.getTab.push(tabId)
      const tab = tabs.get(tabId)
      if (!tab) throw new Error(`No tab with id: ${tabId}`)
      return tab
    },
    groupTabs: async (tabIds, groupId) => {
      events.push('groupTabs')
      calls.groupTabs.push({ tabIds: [...tabIds], groupId })
      let targetId = groupId
      if (targetId === undefined) {
        targetId = nextGroupId
        nextGroupId += 1
        groups.set(
          targetId,
          makeGroup({ id: targetId, windowId: tabs.get(tabIds[0])?.windowId ?? 1 }),
        )
      }
      for (const id of tabIds) {
        const tab = tabs.get(id)
        if (tab) tabs.set(id, stub<chrome.tabs.Tab>({ ...tab, groupId: targetId }))
      }
      return targetId
    },
    ungroupTabs: async (tabIds) => {
      events.push('ungroupTabs')
      calls.ungroupTabs.push([...tabIds])
      for (const id of tabIds) {
        const tab = tabs.get(id)
        if (tab) tabs.set(id, stub<chrome.tabs.Tab>({ ...tab, groupId: -1 }))
      }
    },
  }

  return { api, calls, events, groups, tabs }
}

function captureValidationError(command: string, args: unknown) {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as { code?: string; message?: string; details?: Record<string, unknown> }
  }
  throw new Error(`expected validateCommandArgs(${command}) to throw`)
}

const EMPTY_SUMMARY: TabGroupSummary = {
  groupId: 1,
  title: '',
  color: 'grey',
  collapsed: false,
  windowId: 1,
  tabCount: 0,
  tabs: [],
}

describe('shared tab-group helpers', () => {
  test('normalizeGroupColor accepts all 9 colors case-insensitively and rejects others', () => {
    expect([...TAB_GROUP_COLORS]).toEqual([
      'grey',
      'blue',
      'red',
      'yellow',
      'green',
      'pink',
      'purple',
      'cyan',
      'orange',
    ])
    for (const color of TAB_GROUP_COLORS) {
      expect(normalizeGroupColor(color)).toBe(color)
      expect(normalizeGroupColor(`  ${color.toUpperCase()}  `)).toBe(color)
    }
    for (const value of [undefined, null, 1, '', '  ', 'magenta', 'light-blue']) {
      expect(normalizeGroupColor(value)).toBeNull()
    }
  })
})

describe('tab-groups domain', () => {
  test('list summarizes groups, excludes ungrouped tabs, sorts tabs by index and groups by window/index/groupId', async () => {
    const fake = createFakeApi({
      groups: [
        makeGroup({ id: 9, title: 'Second', color: 'red', windowId: 1 }),
        makeGroup({ id: 2, color: 'green', windowId: 2, collapsed: true }),
        makeGroup({
          id: 5,
          title: 'Work',
          color: 'blue',
          windowId: 1,
          collapsed: false,
        }),
      ],
      tabs: [
        makeTab({
          id: 20,
          index: 4,
          groupId: 5,
          url: 'https://b.example',
          title: 'B',
          active: true,
        }),
        makeTab({ id: 10, index: 1, groupId: 5, url: 'https://a.example', title: 'A' }),
        makeTab({ id: 30, index: 2, groupId: 9 }),
        makeTab({ id: 40, index: 0, groupId: -1 }),
        makeTab({ id: 50, index: 3, groupId: 2, windowId: 2 }),
      ],
    })
    const result = await createTabGroupsDomain(fake.api).list()

    expect(fake.calls.queryGroups).toEqual([{}])
    expect(fake.calls.queryTabs).toEqual([{}])
    expect(result.total).toBe(3)
    expect(result.groups.map((group) => group.groupId)).toEqual([5, 9, 2])
    expect(result.groups[0]).toEqual({
      groupId: 5,
      title: 'Work',
      color: 'blue',
      collapsed: false,
      windowId: 1,
      tabCount: 2,
      tabs: [
        {
          tabId: 10,
          handle: 't10',
          url: 'https://a.example',
          title: 'A',
          active: false,
        },
        {
          tabId: 20,
          handle: 't20',
          url: 'https://b.example',
          title: 'B',
          active: true,
        },
      ],
    })
    expect(result.groups[1]).toMatchObject({ groupId: 9, tabCount: 1, tabs: [{ tabId: 30 }] })
    expect(result.groups[2]).toMatchObject({ groupId: 2, collapsed: true, windowId: 2 })
  })

  test('create validates all params before touching the API and dedupes tab ids', async () => {
    const fake = createFakeApi({
      tabs: [makeTab({ id: 20, index: 2 }), makeTab({ id: 10, index: 1 })],
    })
    const domain = createTabGroupsDomain(fake.api)

    await expect(domain.create({ tabIds: [10], color: 'magenta' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    await expect(domain.create({ tabIds: [10], title: 42 })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    await expect(domain.create({ tabIds: [10], collapsed: 'yes' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    await expect(domain.create({ tabIds: [] })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(fake.calls.groupTabs).toHaveLength(0)
    expect(fake.calls.getTab).toHaveLength(0)

    const created = await domain.create({
      tabIds: [20, 10, 20],
      title: '工作',
      color: 'BLUE',
      collapsed: true,
    })
    expect(created.created).toBe(true)
    expect(fake.calls.groupTabs).toEqual([{ tabIds: [20, 10], groupId: undefined }])
    expect(fake.calls.updateGroup).toEqual([
      { groupId: 100, props: { title: '工作', color: 'blue', collapsed: true } },
    ])
    expect(created.group).toMatchObject({
      groupId: 100,
      title: '工作',
      color: 'blue',
      collapsed: true,
      tabCount: 2,
    })
    expect(created.group.tabs.map((tab) => tab.tabId)).toEqual([10, 20])
  })

  test('create does not call groupTabs when any tab is missing', async () => {
    const fake = createFakeApi({ tabs: [makeTab({ id: 10 })] })
    const domain = createTabGroupsDomain(fake.api)

    await expect(domain.create({ tabIds: [10, 99] })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: 'tab not found',
      details: { field: 'handles' },
    })
    expect(fake.calls.getTab).toEqual([10, 99])
    expect(fake.calls.groupTabs).toHaveLength(0)
  })

  test('update rejects empty modifications and missing groups before updating', async () => {
    const fake = createFakeApi({
      groups: [makeGroup({ id: 5, title: 'Work', color: 'blue' })],
      tabs: [makeTab({ id: 10, groupId: 5 })],
    })
    const domain = createTabGroupsDomain(fake.api)

    await expect(domain.update({ groupId: 5 })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
    expect(fake.calls.updateGroup).toHaveLength(0)
    expect(fake.calls.getGroup).toHaveLength(0)

    await expect(domain.update({ groupId: 999, title: 'x' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'groupId', groupId: 999 },
    })
    expect(fake.calls.updateGroup).toHaveLength(0)

    const updated = await domain.update({ groupId: 5, title: '', color: 'RED', collapsed: false })
    expect(updated.updated).toBe(true)
    expect(fake.calls.updateGroup).toEqual([
      { groupId: 5, props: { title: '', color: 'red', collapsed: false } },
    ])
    expect(updated.group).toMatchObject({ groupId: 5, title: '', color: 'red' })
  })

  test('add verifies group and all tabs before grouping into the existing group', async () => {
    const fake = createFakeApi({
      groups: [makeGroup({ id: 5 })],
      tabs: [makeTab({ id: 10, index: 2 }), makeTab({ id: 20, index: 1 })],
    })
    const domain = createTabGroupsDomain(fake.api)

    const result = await domain.add({ groupId: 5, tabIds: [10, 20, 10] })
    expect(result.added).toBe(true)
    expect(fake.calls.groupTabs).toEqual([{ tabIds: [10, 20], groupId: 5 }])
    const groupCheckIndex = fake.events.indexOf('getGroup')
    const firstTabCheckIndex = fake.events.indexOf('getTab')
    const groupCallIndex = fake.events.indexOf('groupTabs')
    expect(groupCheckIndex).toBeGreaterThanOrEqual(0)
    expect(groupCheckIndex).toBeLessThan(firstTabCheckIndex)
    expect(firstTabCheckIndex).toBeLessThan(groupCallIndex)
    expect(fake.calls.getTab).toEqual([10, 20])

    const missingGroup = createFakeApi({
      tabs: [makeTab({ id: 10 })],
    })
    await expect(
      createTabGroupsDomain(missingGroup.api).add({ groupId: 404, tabIds: [10] }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS', details: { groupId: 404 } })
    expect(missingGroup.calls.getTab).toHaveLength(0)
    expect(missingGroup.calls.groupTabs).toHaveLength(0)

    const missingTab = createFakeApi({
      groups: [makeGroup({ id: 5 })],
      tabs: [makeTab({ id: 10 })],
    })
    await expect(
      createTabGroupsDomain(missingTab.api).add({ groupId: 5, tabIds: [10, 99] }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(missingTab.calls.groupTabs).toHaveLength(0)
  })

  test('ungroup only passes tabs that are actually grouped and skips the API when none are', async () => {
    const fake = createFakeApi({
      tabs: [
        makeTab({ id: 10, groupId: 5 }),
        makeTab({ id: 11, groupId: -1 }),
        makeTab({ id: 12, groupId: 2 }),
      ],
    })
    const domain = createTabGroupsDomain(fake.api)

    const result = await domain.ungroup({ tabIds: [10, 11, 12] })
    expect(fake.calls.ungroupTabs).toEqual([[10, 12]])
    expect(result).toEqual({ ungrouped: true, tabIds: [10, 12], count: 2 })

    const allUngrouped = createFakeApi({ tabs: [makeTab({ id: 21, groupId: -1 })] })
    const skipped = await createTabGroupsDomain(allUngrouped.api).ungroup({ tabIds: [21] })
    expect(allUngrouped.calls.ungroupTabs).toHaveLength(0)
    expect(skipped).toEqual({ ungrouped: true, tabIds: [], count: 0 })
  })

  test('throws TAB_GROUPS_UNAVAILABLE when the injected root lacks the tabGroups APIs', async () => {
    const domain = createTabGroupsDomain(undefined, {})
    await expect(domain.list()).rejects.toMatchObject({
      code: 'TAB_GROUPS_UNAVAILABLE',
      details: { permission: 'tabGroups' },
    })
  })

  test('uses root injection for the default API factory', async () => {
    const fake = createFakeApi({
      groups: [makeGroup({ id: 1, title: 'Injected' })],
      tabs: [makeTab({ id: 7, groupId: 1 })],
    })
    const root = {
      tabGroups: {
        query: async () => [...fake.groups.values()],
        get: async (groupId: number) => {
          const group = fake.groups.get(groupId)
          if (!group) throw new Error('missing group')
          return group
        },
        update: async () => undefined,
      },
      tabs: {
        query: async () => [...fake.tabs.values()],
        get: async (tabId: number) => {
          const tab = fake.tabs.get(tabId)
          if (!tab) throw new Error('missing tab')
          return tab
        },
        group: async () => 1,
        ungroup: async () => undefined,
      },
    }
    const result = await createTabGroupsDomain(undefined, root).list()
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]!.title).toBe('Injected')
  })
})

describe('tab-group command router handler', () => {
  test('resolves and dedupes handles (tN and numeric) without touching global target', async () => {
    const fake = createFakeApi({
      tabs: [makeTab({ id: 20, index: 2 }), makeTab({ id: 10, index: 1 })],
    })
    const state = createExtensionState(57978)
    const handler = createTabGroupsCommandHandler({
      tabGroups: createTabGroupsDomain(fake.api),
      state,
    })

    const result = await handler.handleTabGroupsCommand(
      stub<CommandRunScope>({
        command: 'tab-group.create',
        args: {
          handles: ['t20', '20', 't10', 't20'],
          title: 'Work',
          color: 'blue',
          collapsed: true,
        },
      }),
    )

    expect(result).toMatchObject({ created: true })
    expect(fake.calls.groupTabs).toEqual([{ tabIds: [20, 10], groupId: undefined }])
    expect(fake.calls.updateGroup).toEqual([
      { groupId: 100, props: { title: 'Work', color: 'blue', collapsed: true } },
    ])
    expect(state.targeting.targetTabId).toBeNull()
  })

  test('throws STALE_TAB_HANDLE for invalid handles without calling the domain', async () => {
    let createCalls = 0
    const domain = stub<TabGroupsDomain>({
      create: async () => {
        createCalls += 1
        return { created: true, group: EMPTY_SUMMARY }
      },
    })
    const handler = createTabGroupsCommandHandler({
      tabGroups: domain,
      state: createExtensionState(57978),
    })

    for (const handles of [['not-a-tab'], ['t0'], ['']]) {
      await expect(
        handler.handleTabGroupsCommand(
          stub<CommandRunScope>({ command: 'tab-group.create', args: { handles } }),
        ),
      ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    }
    expect(createCalls).toBe(0)
  })

  test('dispatches list/update/add/ungroup with conditional fields', async () => {
    const seen: Array<{ method: string; input: unknown }> = []
    const domain = stub<TabGroupsDomain>({
      list: async () => ({ groups: [EMPTY_SUMMARY], total: 1 }),
      update: async (input) => {
        seen.push({ method: 'update', input })
        return { updated: true, group: EMPTY_SUMMARY }
      },
      add: async (input) => {
        seen.push({ method: 'add', input })
        return { added: true, group: EMPTY_SUMMARY }
      },
      ungroup: async (input) => {
        seen.push({ method: 'ungroup', input })
        return { ungrouped: true, tabIds: [10], count: 1 }
      },
    })
    const handler = createTabGroupsCommandHandler({
      tabGroups: domain,
      state: createExtensionState(57978),
    })

    await expect(
      handler.handleTabGroupsCommand(
        stub<CommandRunScope>({ command: 'tab-group.list', args: {} }),
      ),
    ).resolves.toEqual({ groups: [EMPTY_SUMMARY], total: 1 })

    await handler.handleTabGroupsCommand(
      stub<CommandRunScope>({
        command: 'tab-group.update',
        args: { groupId: 3, title: '', color: 'blue', collapsed: false },
      }),
    )
    await handler.handleTabGroupsCommand(
      stub<CommandRunScope>({
        command: 'tab-group.add',
        args: { groupId: 3, handles: ['t10'] },
      }),
    )
    await handler.handleTabGroupsCommand(
      stub<CommandRunScope>({
        command: 'tab-group.ungroup',
        args: { handles: ['t10'] },
      }),
    )

    expect(seen).toEqual([
      { method: 'update', input: { groupId: 3, title: '', color: 'blue', collapsed: false } },
      { method: 'add', input: { groupId: 3, tabIds: [10] } },
      { method: 'ungroup', input: { tabIds: [10] } },
    ])
  })
})

describe('tab-group protocol validation', () => {
  test('accepts valid args for all five commands', () => {
    expect(() => validateCommandArgs('tab-group.list', {})).not.toThrow()
    expect(() =>
      validateCommandArgs('tab-group.create', {
        handles: ['t1', 5],
        title: '',
        color: 'BLUE',
        collapsed: true,
      }),
    ).not.toThrow()
    expect(() => validateCommandArgs('tab-group.update', { groupId: 1, title: '' })).not.toThrow()
    expect(() =>
      validateCommandArgs('tab-group.update', { groupId: 2, color: 'blue' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('tab-group.update', { groupId: 3, collapsed: false }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('tab-group.add', { groupId: 1, handles: ['t1', 5] }),
    ).not.toThrow()
    expect(() => validateCommandArgs('tab-group.ungroup', { handles: ['t1'] })).not.toThrow()
  })

  test('rejects unexpected fields and invalid shapes', () => {
    const listExtra = captureValidationError('tab-group.list', { groupId: 1 })
    expect(listExtra.code).toBe('INVALID_COMMAND_ARGS')
    expect(listExtra.details).toMatchObject({ field: 'groupId' })

    const addTitle = captureValidationError('tab-group.add', {
      groupId: 1,
      handles: ['t1'],
      title: 'x',
    })
    expect(addTitle.code).toBe('INVALID_COMMAND_ARGS')
    expect(addTitle.details).toMatchObject({ field: 'title' })

    const updateEmpty = captureValidationError('tab-group.update', { groupId: 1 })
    expect(updateEmpty.code).toBe('INVALID_COMMAND_ARGS')
    expect(updateEmpty.message).toContain('at least one of title, color or collapsed')

    const createEmptyHandles = captureValidationError('tab-group.create', { handles: [] })
    expect(createEmptyHandles.code).toBe('INVALID_COMMAND_ARGS')
    expect(createEmptyHandles.details).toMatchObject({ field: 'handles' })

    const addEmptyHandles = captureValidationError('tab-group.add', { groupId: 1, handles: [] })
    expect(addEmptyHandles.code).toBe('INVALID_COMMAND_ARGS')

    const ungroupEmpty = captureValidationError('tab-group.ungroup', { handles: [] })
    expect(ungroupEmpty.code).toBe('INVALID_COMMAND_ARGS')

    const negativeGroupId = captureValidationError('tab-group.update', {
      groupId: -1,
      title: 'x',
    })
    expect(negativeGroupId.code).toBe('INVALID_COMMAND_ARGS')
    expect(negativeGroupId.details).toMatchObject({ field: 'groupId' })

    const addNegativeGroupId = captureValidationError('tab-group.add', {
      groupId: 0,
      handles: ['t1'],
    })
    expect(addNegativeGroupId.code).toBe('INVALID_COMMAND_ARGS')

    const invalidColor = captureValidationError('tab-group.create', {
      handles: ['t1'],
      color: 'magenta',
    })
    expect(invalidColor.code).toBe('INVALID_COMMAND_ARGS')
    expect(invalidColor.details).toMatchObject({ field: 'color' })

    const invalidHandle = captureValidationError('tab-group.create', { handles: [''] })
    expect(invalidHandle.code).toBe('INVALID_COMMAND_ARGS')
    expect(invalidHandle.details).toMatchObject({ field: 'handles' })
  })
})

describe('cli tab-group command', () => {
  test('list/create/update/add/ungroup send the expected wire requests', async () => {
    const list = await runCli(['tab-group', 'list'])
    expect(list.exitCode).toBe(0)
    expect(list.fetchCalls).toHaveLength(1)
    expect(list.fetchCalls[0]!.body).toEqual({ command: 'tab-group.list', args: {} })

    const create = await runCli([
      'tab-group',
      'create',
      't1',
      't2',
      '--title',
      '工作',
      '--color',
      'BLUE',
      '--collapsed',
    ])
    expect(create.exitCode).toBe(0)
    expect(create.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.create',
      args: {
        handles: ['t1', 't2'],
        title: '工作',
        color: 'blue',
        collapsed: true,
      },
    })

    const createEmptyTitle = await runCli(['tab-group', 'create', 't1', '--title=', '--color=cyan'])
    expect(createEmptyTitle.exitCode).toBe(0)
    expect(createEmptyTitle.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.create',
      args: { handles: ['t1'], title: '', color: 'cyan' },
    })

    const update = await runCli(['tab-group', 'update', '7', '--title=', '--color', 'BLUE'])
    expect(update.exitCode).toBe(0)
    expect(update.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.update',
      args: { groupId: 7, title: '', color: 'blue' },
    })

    const expanded = await runCli(['tab-group', 'update', '7', '--expanded'])
    expect(expanded.exitCode).toBe(0)
    expect(expanded.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.update',
      args: { groupId: 7, collapsed: false },
    })

    const collapsed = await runCli(['tab-group', 'update', '7', '--collapsed'])
    expect(collapsed.exitCode).toBe(0)
    expect(collapsed.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.update',
      args: { groupId: 7, collapsed: true },
    })

    const add = await runCli(['tab-group', 'add', '5', 't1', 't2'])
    expect(add.exitCode).toBe(0)
    expect(add.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.add',
      args: { groupId: 5, handles: ['t1', 't2'] },
    })

    const ungroup = await runCli(['tab-group', 'ungroup', 't1', 't2'])
    expect(ungroup.exitCode).toBe(0)
    expect(ungroup.fetchCalls[0]!.body).toEqual({
      command: 'tab-group.ungroup',
      args: { handles: ['t1', 't2'] },
    })
  })

  test('local validation failures exit non-zero without requesting', async () => {
    const cases: Array<{ argv: string[]; message: string }> = [
      { argv: ['tab-group', 'create'], message: 'requires at least one tab handle' },
      {
        argv: ['tab-group', 'create', 't1', '--color', 'magenta'],
        message: `invalid --color magenta (allowed: ${TAB_GROUP_COLORS.join('|')})`,
      },
      {
        argv: ['tab-group', 'create', 't1', '--bogus'],
        message: 'unsupported tab-group create option: --bogus',
      },
      {
        argv: ['tab-group', 'update', '7'],
        message: 'requires at least one of --title, --color, --collapsed or --expanded',
      },
      {
        argv: ['tab-group', 'update', '7', '--collapsed', '--expanded'],
        message: 'accepts only one of --collapsed or --expanded',
      },
      {
        argv: ['tab-group', 'update', '7', '--color', 'magenta'],
        message: 'invalid --color magenta',
      },
      { argv: ['tab-group', 'update', '0', '--title', 'x'], message: 'invalid group-id: 0' },
      {
        argv: ['tab-group', 'update', '7', '--help-me'],
        message: 'unsupported tab-group update option: --help-me',
      },
      {
        argv: ['tab-group', 'list', 'extra'],
        message: 'unexpected argument for tab-group list: extra',
      },
      {
        argv: ['tab-group', 'add', '5'],
        message: 'requires <group-id> and at least one tab handle',
      },
      { argv: ['tab-group', 'add', 'x', 't1'], message: 'invalid group-id: x' },
      { argv: ['tab-group', 'ungroup'], message: 'requires at least one tab handle' },
      { argv: ['tab-group', 'remove'], message: 'expected list|create|update|add|ungroup' },
    ]

    for (const { argv, message } of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(message)
    }
  })

  test('duplicate options are rejected locally without requesting', async () => {
    const cases: Array<{ argv: string[]; message: string }> = [
      {
        argv: ['tab-group', 'update', '7', '--title', 'first', '--title', 'second'],
        message: 'duplicate tab-group option: --title',
      },
      {
        argv: ['tab-group', 'update', '7', '--title=a', '--title', 'b'],
        message: 'duplicate tab-group option: --title',
      },
      {
        argv: ['tab-group', 'update', '7', '--color', 'blue', '--color', 'red'],
        message: 'duplicate tab-group option: --color',
      },
      {
        argv: ['tab-group', 'update', '7', '--collapsed', '--collapsed'],
        message: 'duplicate tab-group option: --collapsed',
      },
      {
        argv: ['tab-group', 'update', '7', '--expanded', '--expanded'],
        message: 'duplicate tab-group option: --expanded',
      },
    ]

    for (const { argv, message } of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(message)
    }
  })

  test('bare tab-group and per-action help print help without requesting', async () => {
    const bare = await runCli(['tab-group'])
    expect(bare.exitCode).toBe(0)
    expect(bare.fetchCalls).toHaveLength(0)
    expect(bare.stdout).toContain('autobrowser tab-group')

    const updateHelp = await runCli(['tab-group', 'update', '--help'])
    expect(updateHelp.exitCode).toBe(0)
    expect(updateHelp.fetchCalls).toHaveLength(0)
    expect(updateHelp.stdout).toContain('autobrowser tab-group update')

    const topHelp = await runCli(['tab-group', '--help'])
    expect(topHelp.exitCode).toBe(0)
    expect(topHelp.fetchCalls).toHaveLength(0)
    expect(topHelp.stdout).toContain('autobrowser tab-group')

    for (const argv of [
      ['tab-group', 'create', 't1', '--title', '-h'],
      ['tab-group', 'create', 't1', '--color', '--help'],
      ['tab-group', 'update', '7', '--title', '-h'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain('autobrowser tab-group')
    }
  })
})
