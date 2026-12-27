import { describe, expect, test } from 'bun:test'
import {
  COMMAND_CATALOG,
  COMMAND_DESCRIPTORS,
  commandAutoSnapshots,
  commandBlockedByDialog,
  commandReadonlyAllowed,
  commandSkipsTabQueue,
  commandSupportsFrameTarget,
  commandSupportsTabTarget,
  commandSupportsTabTargetAction,
  commandTracksRunLock,
  commandWorkspaceGlobal,
  commandWorkspaceTarget,
  getCommandDescriptor,
} from '../src/core/command-definitions.js'
import { commandSupportsTabTargetForAction } from '../src/core/command-spec.js'
import { MAX_REQUEST_TIMEOUT_MS, getCommandRequestBudgetMs } from '../src/core/command-budget.js'
import { isWorkspaceReadonlyCommand } from '../src/core/workspaces.js'
import { createCommandHandlers } from '../extension/background/command-handlers.js'
import { runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

describe('unified command descriptor single source', () => {
  test('lists every protocol command once and derives COMMAND_CATALOG for extension wire commands', () => {
    const names = COMMAND_DESCRIPTORS.map((d) => d.name)
    expect(new Set(names).size).toBe(names.length)
    expect(COMMAND_DESCRIPTORS).toHaveLength(95)
    expect(getCommandDescriptor('run')).toMatchObject({
      name: 'run',
      origin: 'relay',
      supportsTabTarget: true,
    })
    expect(getCommandDescriptor('set')?.actionField).toBe('type')

    // 扩展 handler 注册表是独立来源：目录名单必须与真实可执行命令一一对应
    const handlerCommands = createCommandHandlers(
      stub<Parameters<typeof createCommandHandlers>[0]>({}),
    ).commands
    expect(COMMAND_CATALOG).toHaveLength(94)
    expect(COMMAND_CATALOG.map((d) => d.name).sort()).toEqual([...handlerCommands].sort())
    for (const entry of COMMAND_CATALOG) {
      expect(entry.origin).toBeUndefined()
      expect(getCommandDescriptor(entry.name)).toBe(entry)
    }
    expect(COMMAND_CATALOG.some((d) => d.name === 'run')).toBe(false)
    expect(getCommandDescriptor('diagnose')?.supportsTabTarget).toBeUndefined()
  })

  test('locks key descriptor capability sets to explicit expected commands', () => {
    // 这里维护的全量名单是回归锁（对能力集合的快照），不是第二个真源：生产代码仍只从
    // COMMAND_DESCRIPTORS 派生；AGENTS.md 里「不要在别处重复维护命令名、action 列表或能力名单」
    // 约束的是 help.ts / commands/index.ts / command-catalog.ts 等生产代码，测试里的显式期望
    // 名单是刻意保留的回归网，用于发现能力被误增或误删。
    const readonly = COMMAND_DESCRIPTORS.filter((d) => d.readonlyAllowed === true)
      .map((d) => d.name)
      .sort()
    expect(readonly).toEqual([
      'actions',
      'console',
      'errors',
      'get',
      'is',
      'media',
      'read_page',
      'search',
      'snapshot',
      'wait',
    ])
    // 关键子集断言保留，额外表达「哪些必须在 / 哪些必须不在」的语义意图
    for (const name of ['actions', 'console', 'errors', 'get', 'search', 'snapshot', 'wait']) {
      expect(readonly).toContain(name)
    }
    for (const name of ['click', 'goto', 'fill', 'eval', 'tab.list']) {
      expect(readonly).not.toContain(name)
    }
    expect(readonly.every((name) => getCommandDescriptor(name)?.supportsTabTarget === true)).toBe(
      true,
    )

    expect(COMMAND_DESCRIPTORS.filter((d) => d.runLockTarget === true).map((d) => d.name)).toEqual([
      'tab.close',
    ])
    expect(COMMAND_DESCRIPTORS.filter((d) => d.actionField === 'type').map((d) => d.name)).toEqual([
      'set',
    ])

    // 全量回归锁：workspaceGlobal 的能力集合快照（见上方关于回归锁与真源的说明）
    const workspaceGlobal = COMMAND_DESCRIPTORS.filter((d) => d.workspaceGlobal === true)
      .map((d) => d.name)
      .sort()
    expect(workspaceGlobal).toEqual([
      'extension',
      'status',
      'tab.attach',
      'tab.detach',
      'tab.list',
      'tab.new',
      'workspace',
    ])
    for (const name of ['extension', 'status', 'tab.list', 'tab.new', 'workspace']) {
      expect(workspaceGlobal).toContain(name)
    }
    for (const name of ['open', 'goto', 'click', 'tab.select']) {
      expect(workspaceGlobal).not.toContain(name)
    }

    // script 是唯一按 action 粒度绑定目标的混合命令
    expect(
      COMMAND_DESCRIPTORS.filter((d) => (d.tabTargetActions?.length ?? 0) > 0).map((d) => [
        d.name,
        [...(d.tabTargetActions ?? [])],
      ]),
    ).toEqual([['script', ['add']]])
  })

  test('all capability and workspace helpers agree with descriptor fields', () => {
    for (const descriptor of COMMAND_DESCRIPTORS) {
      const name = descriptor.name
      expect(commandSupportsTabTarget(name)).toBe(descriptor.supportsTabTarget === true)
      expect(commandSupportsFrameTarget(name)).toBe(descriptor.supportsFrameTarget === true)
      expect(commandBlockedByDialog(name)).toBe(descriptor.blockedByDialog === true)
      expect(commandSkipsTabQueue(name)).toBe(descriptor.skipsTabQueue === true)
      expect(commandAutoSnapshots(name)).toBe(descriptor.autoSnapshot === true)
      expect(commandWorkspaceGlobal(name)).toBe(descriptor.workspaceGlobal === true)
      expect(commandReadonlyAllowed(name)).toBe(descriptor.readonlyAllowed === true)
      expect(commandTracksRunLock(name)).toBe(
        descriptor.supportsTabTarget === true || descriptor.runLockTarget === true,
      )
      for (const action of ['add', 'list', 'new', 'set', 'reset', undefined]) {
        const expectedTargetable =
          descriptor.supportsTabTarget === true ||
          Boolean(action && descriptor.tabTargetActions?.includes(action))
        expect(commandSupportsTabTargetAction(name, action)).toBe(expectedTargetable)
        expect(commandWorkspaceTarget(name, action, expectedTargetable)).toBe(
          !descriptor.workspaceGlobal &&
            !(action && descriptor.workspaceExcludeActions?.includes(action)) &&
            (expectedTargetable ||
              descriptor.workspaceTarget === true ||
              Boolean(action && descriptor.workspaceTargetActions?.includes(action))),
        )
      }
    }

    // action 粒度的独立期望：script 只有 add 绑定目标，控制面与其他命令按声明区分
    expect(commandSupportsTabTargetForAction('script', 'add')).toBe(true)
    expect(commandSupportsTabTargetForAction('script', 'list')).toBe(false)
    expect(commandSupportsTabTargetForAction('script', 'remove')).toBe(false)
    expect(commandSupportsTabTargetForAction('script')).toBe(false)
    expect(commandSupportsTabTargetForAction('run')).toBe(true)
    expect(commandSupportsTabTargetForAction('click')).toBe(true)
    expect(commandSupportsTabTargetForAction('tab.select')).toBe(false)

    expect(commandSupportsTabTarget('run')).toBe(true)
    // open 支持显式 tab 目标：CLI 的 --tab 才能注入 tabId，避免回落到 workspace 当前目标
    expect(commandSupportsTabTarget('open')).toBe(true)
    expect(commandSupportsTabTargetAction('open')).toBe(true)
    expect(commandSupportsTabTargetForAction('open')).toBe(true)
    expect(commandTracksRunLock('open')).toBe(true)
    expect(commandTracksRunLock('tab.close')).toBe(true)
    expect(commandTracksRunLock('status')).toBe(false)
    expect(commandWorkspaceTarget('window', 'new', true)).toBe(false)
    for (const action of ['new', 'list', 'focus', 'close']) {
      expect(commandWorkspaceTarget('window', action, true)).toBe(false)
    }
    expect(commandWorkspaceTarget('window', undefined, true)).toBe(true)
  })

  test('workspace target decisions match an explicit expected table', () => {
    const cases: Array<{
      command: string
      action: string | undefined
      tabTargetable: boolean
      expected: boolean
    }> = [
      { command: 'window', action: 'new', tabTargetable: true, expected: false },
      { command: 'window', action: 'list', tabTargetable: true, expected: false },
      { command: 'window', action: 'focus', tabTargetable: true, expected: false },
      { command: 'window', action: 'close', tabTargetable: true, expected: false },
      { command: 'tab.select', action: undefined, tabTargetable: false, expected: true },
      { command: 'tab.close', action: undefined, tabTargetable: false, expected: true },
      { command: 'command', action: 'reset', tabTargetable: false, expected: true },
      { command: 'command', action: 'status', tabTargetable: false, expected: false },
      { command: 'target', action: 'set', tabTargetable: false, expected: true },
      { command: 'target', action: 'show', tabTargetable: false, expected: false },
      { command: 'target', action: undefined, tabTargetable: false, expected: false },
      { command: 'open', action: undefined, tabTargetable: false, expected: true },
      { command: 'script', action: 'add', tabTargetable: true, expected: true },
      { command: 'script', action: 'list', tabTargetable: false, expected: false },
      { command: 'workspace', action: 'current', tabTargetable: false, expected: false },
      { command: 'status', action: undefined, tabTargetable: false, expected: false },
      { command: 'tab.list', action: undefined, tabTargetable: false, expected: false },
    ]
    for (const { command, action, tabTargetable, expected } of cases) {
      expect(commandWorkspaceTarget(command, action, tabTargetable)).toBe(expected)
    }
  })

  test('readonly command whitelist derives from descriptor and keeps parameter guards', () => {
    for (const descriptor of COMMAND_DESCRIPTORS) {
      expect(isWorkspaceReadonlyCommand(descriptor.name, {})).toBe(
        descriptor.readonlyAllowed === true,
      )
    }
    expect(isWorkspaceReadonlyCommand('wait', { type: 'fn', fn: 'location.reload()' })).toBe(false)
    expect(isWorkspaceReadonlyCommand('actions', { action: 'clear' })).toBe(false)
    expect(isWorkspaceReadonlyCommand('media', { resolve: true })).toBe(false)
  })

  test('budget policy comes from descriptor and short batch steps are not inflated to default floor', () => {
    expect(getCommandDescriptor('goto')?.budget?.kind).toBe('timeout')
    expect(getCommandDescriptor('feed')?.budget?.kind).toBe('feed')
    expect(getCommandDescriptor('snapshot')?.budget).toBeUndefined()

    // 顶层 click 显式短超时仍保留下限 100s 的既有契约
    expect(getCommandRequestBudgetMs('click', { timeoutMs: 500 })).toBe(100_000)

    // batch 子步骤 timeoutMs:500 → 每步 500+5000=5500ms，10 步 retries:1 → 110000ms（不再按 100s 算成 2,000,000ms 拒掉）
    const steps = Array.from({ length: 10 }, () => ({
      command: 'click',
      args: { selector: '#a', timeoutMs: 500 },
    }))
    const budget = getCommandRequestBudgetMs('batch', { steps, retries: 1 })
    expect(budget).toBe(10 * 2 * 5_500)
    expect(budget).toBeLessThan(MAX_REQUEST_TIMEOUT_MS)

    // 19 个 0.5s 步骤也远低于 30 分钟上限
    expect(
      getCommandRequestBudgetMs('batch', {
        steps: Array.from({ length: 19 }, () => ({ command: 'click', args: { timeoutMs: 500 } })),
      }),
    ).toBeLessThan(200_000)

    // 真实超预算的 batch 仍按上限拒绝（19 个 timeoutMs:100_000 → 每步 105s × 19 = 1995s > 1800s）
    expect(() =>
      getCommandRequestBudgetMs('batch', {
        steps: Array.from({ length: 19 }, () => ({
          command: 'click',
          args: { timeoutMs: 100_000 },
        })),
      }),
    ).toThrow('batch request budget must not exceed')
  })
})

describe('action-aware --tab propagation for script add', () => {
  const okPayload = {
    ok: true,
    result: { script: { id: 's1', preview: '1' }, scripts: [], steps: [], summary: {} },
  }

  test('direct script add --tab forwards tabId through generic pipeline', async () => {
    const result = await runCli(['--tab', 't7', 'script', 'add', '1+1'], okPayload)
    const call = result.fetchCalls.find((c) => c.url.endsWith('/command'))
    expect(call?.body?.command).toBe('script')
    expect(call?.body?.args).toMatchObject({ action: 'add', source: '1+1', tabId: 't7' })
  })

  test('batch script add steps inherit root --tab while script list steps do not', async () => {
    const steps = JSON.stringify([
      { command: 'script', args: { action: 'add', source: '1+1' } },
      { command: 'script', args: { action: 'list' } },
    ])
    const result = await runCli(['--tab', 't7', 'batch', steps], okPayload)
    const call = result.fetchCalls.find((c) => c.url.endsWith('/command'))
    expect(call?.body?.command).toBe('batch')
    const sentSteps = (
      call?.body?.args as { steps?: Array<{ command: string; args: Record<string, unknown> }> }
    )?.steps
    expect(sentSteps?.[0]?.args.tabId).toBe('t7')
    expect(sentSteps?.[1]?.args.tabId).toBeUndefined()
  })

  test('batch script add --global steps skip root --tab injection while local steps inherit it', async () => {
    const steps = JSON.stringify([
      { command: 'script', args: { action: 'add', source: 'window.__global = 1', global: true } },
      { command: 'script', args: { action: 'add', source: 'window.__local = 1' } },
    ])
    const result = await runCli(['--tab', 't7', 'batch', steps], okPayload)
    const call = result.fetchCalls.find((c) => c.url.endsWith('/command'))
    expect(call?.body?.command).toBe('batch')
    const sentSteps = (
      call?.body?.args as { steps?: Array<{ command: string; args: Record<string, unknown> }> }
    )?.steps
    expect(sentSteps?.[0]?.args).toMatchObject({
      action: 'add',
      source: 'window.__global = 1',
      global: true,
    })
    expect(sentSteps?.[0]?.args.tabId).toBeUndefined()
    expect(sentSteps?.[1]?.args.tabId).toBe('t7')
  })
})
