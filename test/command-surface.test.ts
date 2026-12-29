import { describe, expect, test } from 'bun:test'
import { COMMAND_LOADERS } from '../src/cli/commands/index.js'
import { COMMAND_ACTIONS, SET_RESETTABLE_VALUE_TYPES } from '../src/cli/commands/actions.js'
import { HELP_ROOT, type HelpNode } from '../src/cli/help.js'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { runCli } from './command-line-test-utils.js'
import { createCommandHandlers } from '../extension/background/command-handlers.js'
import { COMMAND_CATALOG } from '../src/core/command-catalog.js'
import {
  commandAutoSnapshots,
  commandSkipsTabQueue,
  commandSupportsTabTargetAction,
} from '../src/core/command-definitions.js'
import {
  COMMAND_TREE,
  FIND_MAX_WITHIN_LAYERS,
  type CommandTreeNode,
} from '../src/core/commands/schema.js'
import { CLI_FLAG_SPECS } from '../src/core/commands/flag-specs.js'
import {
  CLICK_DEFAULT_TIMEOUT_MS,
  CLICK_READY_MAX_WAIT_MS,
  MAX_REQUEST_TIMEOUT_MS,
} from '../src/core/timeouts.js'
import {
  READ_PAGE_MAX_CHARS_LIMIT,
  READ_PAGE_MAX_SCREENS_LIMIT,
  READ_PAGE_MAX_TIMEOUT_MS,
  READ_PAGE_MIN_CHARS,
  READ_PAGE_MIN_SCREENS,
  READ_PAGE_MIN_TIMEOUT_MS,
} from '../src/core/read-page.js'
import { READ_PAGE_PDF_MAX_BYTES } from '../src/core/pdfjs-assets.js'
import { RECIPE_MAX_TIMEOUT_MS, RECIPE_MIN_TIMEOUT_MS } from '../src/node/recipe.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { classifyCommandControl } from '../extension/background/command-router/queue.js'
import { createCommandResultContext } from '../extension/background/command-router/execution-context.js'
import { lazyValue } from '../extension/background/lazy.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageObserveDomain } from '../extension/background/command-domains.js'
import { stub, stubDomain, stubTab } from './test-doubles.js'
import {
  COMMANDS_REFERENCE_PATH,
  extractCommandListLines,
  extractCommandListPaths,
  extractDocumentedFlags,
  readWorkspaceFile,
  uniqueSorted,
} from './command-surface-utils.js'

/**
 * 命令面一致性契约。
 *
 * COMMAND_CATALOG 提供命令与目标能力，command-handlers.ts 提供真实实现注册表；
 * CLI 帮助树告诉 agent 怎么调用。
 *
 * 这里锁的是「跨文件的交叉关系」，任何一处漏改都会让另外几处说谎，而且失败必须发生在
 * 提交之前——否则 agent 读到的帮助和实际能执行的能力就会悄悄对不上。
 */

const ROUTER_COMMANDS = createCommandHandlers(
  stub<Parameters<typeof createCommandHandlers>[0]>({}),
).commands
const REGISTRY_KEYS = Object.keys(COMMAND_LOADERS)

const COMMANDS_REFERENCE = await readWorkspaceFile(COMMANDS_REFERENCE_PATH)
const COMMAND_LIST_LINES = extractCommandListLines(COMMANDS_REFERENCE)
const COMMAND_LIST_PATHS = extractCommandListPaths(COMMANDS_REFERENCE)

/**
 * action 表在源码里是 as const 的字面量表，测试只需要「路径 → action 列表」的宽类型，
 * 否则 Object.entries 会把各条目的字面量联合起来，读 defaultAction 之类的字段会报错。
 */
interface ActionEntry {
  actions: readonly string[]
  defaultAction?: string
}

const ACTION_TABLE: Record<string, ActionEntry> = COMMAND_ACTIONS

function topLevelNodes(): HelpNode[] {
  return HELP_ROOT.children ?? []
}

function findTopLevelNode(name: string): HelpNode | undefined {
  return topLevelNodes().find((node) => node.name === name)
}

/** 命令路径能否在帮助树里逐级走到（顶层命令 + 可选子命令）。 */
function resolvesToHelpNode(path: string): boolean {
  let node: HelpNode | undefined = HELP_ROOT
  for (const part of path.split(' ')) {
    const children: HelpNode[] = node?.children ?? []
    node =
      children.find((child) => child.name === part) ??
      children.find((child) => child.aliases?.includes(part))
    if (!node) {
      return false
    }
  }
  return true
}

/** 命令路径能否在 schema 的命令结构树里逐级走到（含顶层别名）。 */
function findSchemaNode(pathParts: readonly string[]): CommandTreeNode | undefined {
  let children: readonly CommandTreeNode[] = COMMAND_TREE
  let node: CommandTreeNode | undefined
  for (const part of pathParts) {
    node =
      children.find((child) => child.name === part) ??
      children.find((child) => child.aliases?.includes(part))
    if (!node) return undefined
    children = node.children ?? []
  }
  return node
}

function resolvesToSchemaPath(path: string): boolean {
  return findSchemaNode(path.split(' ')) !== undefined
}

function collectFlagTokens(source: string | undefined, target: Set<string>): void {
  if (!source) return
  for (const match of source.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)) {
    target.add(match[0])
  }
}

/**
 * 命令路径可接受的 CLI 选项：全局 flag 来自 CLI_FLAG_SPECS，命令级选项来自帮助树
 * 的 usage/options（结构与合法命令路径同源，均按 COMMAND_TREE 挂载）。
 */
function allowedOptionsForPath(path: string): Set<string> {
  const flags = new Set(CLI_FLAG_SPECS.map((spec) => spec.name))
  collectFlagTokens(HELP_ROOT.usage, flags)
  for (const option of HELP_ROOT.options ?? []) collectFlagTokens(option, flags)
  let node: HelpNode | undefined = HELP_ROOT
  for (const part of path.split(' ')) {
    const next: HelpNode | undefined =
      (node?.children ?? []).find((child) => child.name === part) ??
      (node?.children ?? []).find((child) => child.aliases?.includes(part))
    if (!next) break
    node = next
    collectFlagTokens(node.usage, flags)
    for (const option of node.options ?? []) collectFlagTokens(option, flags)
  }
  return flags
}

/** 帮助树里声明的全部别名 -> 所属节点。 */
function aliasOwners(): Map<string, string> {
  const owners = new Map<string, string>()
  for (const node of topLevelNodes()) {
    for (const alias of node.aliases ?? []) {
      owners.set(alias, node.name)
    }
  }
  return owners
}

describe('command surface consistency', () => {
  test('every command the extension router implements is documented in the help tree', () => {
    // 扩展实现了但帮助里没有的命令，agent 就永远不会知道它存在。
    const undocumented = ROUTER_COMMANDS.filter((command) => {
      if (!command.includes('.')) {
        return !findTopLevelNode(command)
      }
      // 带命名空间的命令（tab.list）对应帮助树里的命名空间 + 子命令。
      const [namespace, action] = command.split('.')
      return !findTopLevelNode(namespace!)?.children?.some((child) => child.name === action)
    })

    expect(undocumented).toEqual([])
  })

  test('the help tree only documents dispatchable CLI commands', () => {
    // 帮助里写了但 CLI 根本不认识的命令，agent 照着做只会拿到 unknown command。
    const phantom = topLevelNodes()
      .map((node) => node.name)
      .filter((name) => !REGISTRY_KEYS.includes(name))

    expect(phantom).toEqual([])
  })

  test('every CLI command is reachable from the help tree', () => {
    // CLI 注册了但帮助里没写的命令，agent 只能靠猜参数。
    const documented = new Set<string>(topLevelNodes().map((node) => node.name))
    for (const alias of aliasOwners().keys()) {
      documented.add(alias)
    }

    const undocumented = REGISTRY_KEYS.filter((key) => !documented.has(key))

    expect(undocumented).toEqual([])
  })

  test('declared aliases point at commands that actually exist', () => {
    const owners = aliasOwners()

    // 别名必须是 CLI 真实接受的顶层命令，否则帮助里出现了却调不通。
    const dangling = [...owners.keys()].filter((alias) => !REGISTRY_KEYS.includes(alias))
    expect(dangling).toEqual([])

    // 别名不能和真实命令重名，否则顶层分发会有歧义。
    const collisions = [...owners.keys()].filter((alias) => findTopLevelNode(alias))
    expect(collisions).toEqual([])
  })

  test('the catalog matches handlers and every command has a CLI namespace', () => {
    expect(uniqueSorted(ROUTER_COMMANDS)).toEqual(
      uniqueSorted(COMMAND_CATALOG.map((descriptor) => descriptor.name)),
    )
    const unreachable = COMMAND_CATALOG.map((descriptor) => descriptor.name).filter(
      (command) => !REGISTRY_KEYS.includes(command.split('.')[0]!),
    )
    expect(unreachable).toEqual([])
  })
})

describe('cli argument parsing matches the command spec', () => {
  // parse.ts 把 CLI 旗标翻译成命令参数，command-spec.ts 再校验同一批参数。
  // 两处各写一遍字段名，一旦漂移，只有真正发请求时才会报错；这里用真实 CLI 调用把两层钉在一起。
  const PARSER_BACKED_COMMANDS = [
    { argv: ['search', 'hello'], command: 'search' },
    { argv: ['wait', '500'], command: 'wait' },
    { argv: ['find', 'text', 'Sign in'], command: 'find' },
    { argv: ['console'], command: 'console' },
    { argv: ['errors'], command: 'errors' },
    { argv: ['snapshot'], command: 'snapshot' },
    { argv: ['network', 'requests'], command: 'network' },
    { argv: ['bookmark', 'search', 'hello'], command: 'bookmark' },
    { argv: ['bookmark', 'add', 'https://example.com'], command: 'bookmark' },
    { argv: ['reading-list'], command: 'reading-list' },
    { argv: ['reading-list', 'search', 'hello'], command: 'reading-list' },
    { argv: ['reading-list', 'add', 'https://example.com', '--read'], command: 'reading-list' },
    {
      argv: ['reading-list', 'update', 'https://example.com', '--title', 't'],
      command: 'reading-list',
    },
    { argv: ['reading-list', 'remove', 'https://example.com'], command: 'reading-list' },
    { argv: ['history'], command: 'history' },
    { argv: ['history', 'search', 'hello'], command: 'history' },
    { argv: ['history', 'visits', 'https://example.com'], command: 'history' },
    { argv: ['history', 'list', '--start', '2026-01-01T00:00:00Z'], command: 'history' },
    { argv: ['proxy'], command: 'proxy' },
    { argv: ['proxy', 'get'], command: 'proxy' },
    { argv: ['notification'], command: 'notification' },
    {
      argv: ['notification', 'create', '--title', 'T', '--message', 'M'],
      command: 'notification',
    },
    { argv: ['tab', 'pin', 't1'], command: 'tab.pin' },
    { argv: ['tab', 'mute'], command: 'tab.mute' },
    { argv: ['tab', 'closed'], command: 'tab.closed.list' },
    { argv: ['tab', 'closed', 'restore', 'abc'], command: 'tab.closed.restore' },
    { argv: ['tab-group', 'list'], command: 'tab-group.list' },
    {
      argv: ['tab-group', 'create', 't1', 't2', '--title', 'work', '--color', 'blue'],
      command: 'tab-group.create',
    },
    {
      argv: ['tab-group', 'update', '1', '--title', 'work', '--collapsed'],
      command: 'tab-group.update',
    },
    { argv: ['tab-group', 'add', '1', 't1'], command: 'tab-group.add' },
    { argv: ['tab-group', 'ungroup', 't1'], command: 'tab-group.ungroup' },
    { argv: ['window', 'list'], command: 'window' },
    { argv: ['window', 'focus', '12'], command: 'window' },
  ]

  for (const { argv, command } of PARSER_BACKED_COMMANDS) {
    test(`${command} 的解析结果能被命令规格接受`, async () => {
      const result = await runCli(argv)

      // 参数没过本地校验时 CLI 根本不会发请求，这里必须能发出去。
      expect(result.fetchCalls).toHaveLength(1)
      const body = result.fetchCalls[0]!.body
      expect(body?.command).toBe(command)
      expect(() => validateCommandArgs(command, body?.args ?? {})).not.toThrow()
    })
  }
})

describe('command catalog queue and auto-snapshot capabilities', () => {
  // 能力集合从 COMMAND_CATALOG 派生，但这里的全量名单是回归锁（能力集合快照），不是第二个真源：
  // 生产代码只从 descriptor 元数据派生；测试里的显式期望名单刻意保留为回归网，
  // 发现能力被误增或误删时立即失败。关键子集断言额外表达「哪些必须在 / 哪些必须不在」。
  const SKIPS_TAB_QUEUE = [
    'extension',
    'status',
    'workspace',
    'tab.list',
    'tab.attach',
    'tab.detach',
    'tab.mark',
    'tab.unmark',
    'tab.select',
    'tab.new',
    'tab.close',
    'tab.pin',
    'tab.unpin',
    'tab.mute',
    'tab.unmute',
    'tab.duplicate',
    'tab.closed.list',
    'tab.closed.restore',
    'tab-group.list',
    'tab-group.create',
    'tab-group.update',
    'tab-group.add',
    'tab-group.ungroup',
    'target',
    'command',
    'bookmark',
    'browsing-data.remove',
    'browsing-data.settings',
    'reading-list',
    'history',
    'proxy',
    'notification',
    'diagnose',
  ]
  const SKIPS_TAB_QUEUE_KEY_SUBSET = [
    'extension',
    'status',
    'workspace',
    'tab.list',
    'target',
    'command',
    'bookmark',
    'browsing-data.remove',
    'browsing-data.settings',
    'reading-list',
    'history',
    'diagnose',
  ]
  const QUEUED_KEY_SUBSET = ['goto', 'click', 'fill', 'snapshot', 'search', 'eval']
  const AUTO_SNAPSHOT = [
    'goto',
    'open',
    'back',
    'forward',
    'reload',
    'click',
    'dblclick',
    'fill',
    'fillform',
    'type',
    'press',
    'keyboard',
    'check',
    'uncheck',
    'select',
    'drag',
    'drop',
    'mousemove',
    'mousedown',
    'mouseup',
    'mousewheel',
    'upload',
  ]
  // 成功后可按 auto-snapshot 设置自动附加页面快照的关键动作子集。
  const AUTO_SNAPSHOT_KEY_SUBSET = [
    'goto',
    'open',
    'reload',
    'click',
    'fill',
    'fillform',
    'type',
    'press',
    'drag',
    'drop',
    'upload',
  ]

  function catalogNamesWith(flag: 'skipsTabQueue' | 'autoSnapshot'): string[] {
    return uniqueSorted(
      COMMAND_CATALOG.filter((descriptor) => descriptor[flag] === true).map(
        (descriptor) => descriptor.name,
      ),
    )
  }

  test('skipsTabQueue is derived from COMMAND_CATALOG with the exact expected set', () => {
    const skipped = catalogNamesWith('skipsTabQueue')
    expect(skipped).toEqual(uniqueSorted(SKIPS_TAB_QUEUE))
    for (const command of SKIPS_TAB_QUEUE_KEY_SUBSET) {
      expect(skipped).toContain(command)
    }
    for (const command of QUEUED_KEY_SUBSET) {
      expect(skipped).not.toContain(command)
    }
    for (const descriptor of COMMAND_CATALOG) {
      expect(commandSkipsTabQueue(descriptor.name)).toBe(descriptor.skipsTabQueue === true)
    }
    // 同属 CONTROL_COMMANDS 但仍需排队的命令不能被误标
    for (const excluded of ['batch', 'downloads', 'open', 'script']) {
      expect(commandSkipsTabQueue(excluded)).toBe(false)
    }
    expect(commandSkipsTabQueue('not-a-command')).toBe(false)
  })

  test('autoSnapshot is derived from COMMAND_CATALOG with the exact expected set', () => {
    const autoSnapshots = catalogNamesWith('autoSnapshot')
    expect(autoSnapshots).toEqual(uniqueSorted(AUTO_SNAPSHOT))
    for (const command of AUTO_SNAPSHOT_KEY_SUBSET) {
      expect(autoSnapshots).toContain(command)
    }
    for (const descriptor of COMMAND_CATALOG) {
      expect(commandAutoSnapshots(descriptor.name)).toBe(descriptor.autoSnapshot === true)
    }
    // 只读/查询与导航等待类命令不会自动附加快照
    for (const excluded of ['snapshot', 'get', 'wait', 'search', 'eval', 'status']) {
      expect(commandAutoSnapshots(excluded)).toBe(false)
    }
    expect(commandAutoSnapshots('not-a-command')).toBe(false)
  })

  test('extension router derives control and auto-snapshot decisions from the shared catalog', async () => {
    // 不再 grep router 源码字符串：直接断言 router 实际消费的判定出口逐项对齐 COMMAND_CATALOG。
    // 1) 控制面 / network har 控制规则：对每个目录命令 × CLI 动作采样，与 descriptor 元数据一致；
    //    任何本地硬编码名单（绕开 skipsTabQueue / tabTargetActions）都会在这里漂移。
    const actionSamples = new Set<string>([''])
    for (const entry of Object.values(ACTION_TABLE)) {
      for (const action of entry.actions) actionSamples.add(action)
    }
    for (const descriptor of COMMAND_CATALOG) {
      for (const action of actionSamples) {
        const classification = classifyCommandControl(descriptor.name, action, '')
        const tabTargetable = commandSupportsTabTargetAction(descriptor.name, action)
        expect(classification.tabTargetable).toBe(tabTargetable)
        expect(classification.controlCommand).toBe(
          descriptor.skipsTabQueue === true && !tabTargetable,
        )
        expect(classification.networkControl).toBe(false)
        expect(classification.diagnosticRead).toBe(
          descriptor.name === 'console' ||
            descriptor.name === 'errors' ||
            (descriptor.name === 'network' && (action === 'requests' || action === 'request')),
        )
      }
    }
    // network har 的 stop/status/recover 是唯一的 networkControl 组合；start 仍按普通命令排队。
    for (const subaction of ['', 'start', 'stop', 'status', 'recover', 'export']) {
      expect(classifyCommandControl('network', 'har', subaction).networkControl).toBe(
        subaction === 'stop' || subaction === 'status' || subaction === 'recover',
      )
    }
    expect(classifyCommandControl('status', '', '')).toEqual({
      tabTargetable: false,
      controlCommand: true,
      networkControl: false,
      diagnosticRead: false,
    })
    expect(classifyCommandControl('network', 'har', 'stop')).toEqual({
      tabTargetable: true,
      controlCommand: false,
      networkControl: true,
      diagnosticRead: false,
    })
    expect(classifyCommandControl('script', 'add', '')).toEqual({
      tabTargetable: true,
      controlCommand: false,
      networkControl: false,
      diagnosticRead: false,
    })
    expect(classifyCommandControl('script', 'list', '')).toEqual({
      tabTargetable: false,
      controlCommand: false,
      networkControl: false,
      diagnosticRead: false,
    })

    // 2) 自动快照：调用 router 的结果上下文真实执行一次 withAutoSnapshot，逐命令核对行为。
    //    若执行侧维护了本地 AUTO_SNAPSHOT_COMMANDS 清单而与 catalog 不一致，这里会漂移。
    const state = createExtensionState(57978)
    state.session.autoSnapshot = true
    const snapshotCalls: string[] = []
    const resultContext = createCommandResultContext({
      state,
      pageObserve: lazyValue(
        stubDomain<PageObserveDomain>({
          snapshotTab: async () => {
            snapshotCalls.push('snapshotTab')
            return { snapshotId: 'snapshot-1' }
          },
        }),
      ),
      getTargetTab: async () => stubTab(1),
    })
    for (const descriptor of COMMAND_CATALOG) {
      snapshotCalls.length = 0
      const result = await resultContext.withAutoSnapshot({
        command: descriptor.name,
        tabId: 1,
        pinnedTabId: null,
        result: { ok: true },
        executionFrame: null,
      })
      const expected = descriptor.autoSnapshot === true
      expect(snapshotCalls.length).toBe(expected ? 1 : 0)
      expect(Object.prototype.hasOwnProperty.call(result, 'snapshot')).toBe(expected)
      expect(commandAutoSnapshots(descriptor.name)).toBe(expected)
    }
  })

  test('extension router applies catalog queue and auto-snapshot capabilities at runtime', async () => {
    let release!: () => void
    const blocker = new Promise<void>((resolve) => {
      release = resolve
    })
    let markStarted!: () => void
    const runningStarted = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const { router, state, snapshotCalls } = createMinimalRouter({
      evaluateScript: async () => {
        markStarted()
        await blocker
        return 1
      },
    })

    // 队列能力来自共享 catalog：控制面 command 绕过页面 tab FIFO，在 eval 未完成时就返回。
    const runningEval = router.handleCommand({
      command: 'eval',
      args: { script: '1+1', tabId: 1 },
    })
    await runningStarted
    const control = await router.handleCommand({ command: 'command', args: { action: 'list' } })
    expect(control).toBeDefined()
    // 页面命令仍排在 eval 之后
    let snapshotSettled = false
    const queuedSnapshot = router
      .handleCommand({ command: 'snapshot', args: { tabId: 1 } })
      .then((value) => {
        snapshotSettled = true
        return value
      })
    await Promise.resolve()
    expect(snapshotSettled).toBe(false)
    release()
    await runningEval
    await queuedSnapshot
    expect(snapshotCalls).toHaveLength(1)

    // auto-snapshot 开关由 descriptor 能力决定：click 附加，eval 不附加。
    state.session.autoSnapshot = true
    const clicked = await router.handleCommand({
      command: 'click',
      args: { selector: '#ok', tabId: 1 },
    })
    expect(clicked).toMatchObject({ snapshot: { snapshotId: 'snapshot-2' } })
    expect(snapshotCalls).toHaveLength(2)
    expect(await router.handleCommand({ command: 'eval', args: { script: '1+1', tabId: 1 } })).toBe(
      1,
    )
    expect(snapshotCalls).toHaveLength(2)
  })
})

describe('agent command reference list only names real commands', () => {
  /**
   * references/commands.md 是 agent 按需读取的命令参考，它的「常用命令」清单比 help 树更容易过期：
   * help 树改了没人会主动同步参考文档，而 agent 读到的是后者。
   *
   * 单向锁：清单里写到的命令必须真实存在（CLI 能分发、schema 命令树里有条目、帮助树里有层级）；
   * 但不要求清单覆盖全部命令——它本来就是策展子集，漏写不算漂移，写错才算。
   */
  const COMMAND_ENTRIES = COMMAND_LIST_LINES.flatMap((line) => line.entries)

  test('commands.md 常用命令清单里的每条命令都真实存在', () => {
    // 段落被改名或解析失灵时这里会掉到 0，防止整组断言变成空转。
    expect(COMMAND_LIST_PATHS.length).toBeGreaterThanOrEqual(50)

    // 命令必须真的能分发，而不是只在文档里出现过。
    const unknownCommands = COMMAND_ENTRIES.filter(
      (entry) => !REGISTRY_KEYS.includes(entry.path.split(' ')[0]!),
    ).map((entry) => `commands.md:${entry.line} 写命令 "${entry.path}"，实现 CLI 注册表里没有它`)
    expect(unknownCommands).toEqual([])

    // 带子命令的条目（tab list、network har start）必须在 schema 命令树和帮助树里都有对应层级。
    const outsideSchema = COMMAND_ENTRIES.filter((entry) => !resolvesToSchemaPath(entry.path)).map(
      (entry) =>
        `commands.md:${entry.line} 写命令 "${entry.path}"，实现 COMMAND_TREE（commands/schema.ts）里没有这条路径`,
    )
    expect(outsideSchema).toEqual([])

    const undocumented = COMMAND_ENTRIES.filter((entry) => !resolvesToHelpNode(entry.path)).map(
      (entry) =>
        `commands.md:${entry.line} 写命令 "${entry.path}"，实现帮助树（commands/help-tree.ts）里没有这条路径`,
    )
    expect(undocumented).toEqual([])
  })

  test('commands.md 写到的选项都能在对应命令的实现元数据里找到', () => {
    const failures: string[] = []
    for (const line of COMMAND_LIST_LINES) {
      const documentedFlags = extractDocumentedFlags(line.text)
      const accepted = new Set<string>()
      for (const entry of line.entries) {
        for (const flag of allowedOptionsForPath(entry.path)) accepted.add(flag)
      }
      for (const flag of documentedFlags) {
        if (accepted.has(flag)) continue
        const commands = uniqueSorted(line.entries.map((entry) => entry.path)).join(', ')
        failures.push(
          `commands.md:${line.line} 文档写 ${flag}，实现里该行命令（${commands}）均不接受它；` +
            `实现支持的选项是：${uniqueSorted(accepted).join(', ')}`,
        )
      }
    }
    expect(failures).toEqual([])
  })

  /**
   * 关键默认值与上限直接取自命令规格/超时与范围常量（schema、command-spec 及它们引用的
   * core 常量），不在测试里再抄第二份期望数字。只校验 commands.md 明确写出的数字。
   */
  test('commands.md 写出的关键默认值与取值范围和实现元数据一致', () => {
    const failures: string[] = []
    const findLine = COMMAND_LIST_LINES.find((line) =>
      line.entries.some((entry) => entry.path === 'find' && entry.span.includes('--within')),
    )
    const clickLine = COMMAND_LIST_LINES.find((line) =>
      line.entries.some((entry) => entry.path === 'click' && entry.span.includes('--timeout-ms')),
    )
    const readPageLine = COMMAND_LIST_LINES.find((line) =>
      line.entries.some((entry) => entry.path === 'read_page'),
    )
    const recipeLine = COMMAND_LIST_LINES.find((line) =>
      line.entries.some(
        (entry) =>
          (entry.path === 'recipe run' || entry.path === 'recipe verify') &&
          entry.span.includes('--timeout-ms'),
      ),
    )

    function checkNumber(
      line: { line: number; text: string } | undefined,
      label: string,
      pattern: RegExp,
      actual: number,
      source: string,
    ): void {
      if (!line) {
        failures.push(`commands.md 缺少 ${label} 的文档行（实现是 ${actual}，来自 ${source}）`)
        return
      }
      const match = line.text.match(pattern)
      if (!match) {
        failures.push(
          `commands.md:${line.line} 没有写出 ${label}（实现是 ${actual}，来自 ${source}）`,
        )
        return
      }
      if (match[1] !== String(actual)) {
        failures.push(
          `commands.md:${line.line} ${label}：文档写 ${match[1]}，实现是 ${actual}（${source}）`,
        )
      }
    }

    function checkRange(
      line: { line: number; text: string } | undefined,
      label: string,
      pattern: RegExp,
      min: number,
      max: number,
      source: string,
      expectedOccurrences: number,
    ): void {
      const matches = line ? [...line.text.matchAll(pattern)] : []
      if (!line || matches.length < expectedOccurrences) {
        failures.push(
          `commands.md:${line ? line.line : '?'} 缺少 ${label} 的 [min..max] 写法（实现是 ${min}..${max}，来自 ${source}）`,
        )
        return
      }
      for (const match of matches) {
        if (match[1] !== String(min) || match[2] !== String(max)) {
          failures.push(
            `commands.md:${line.line} ${label}：文档写 ${match[1]}..${match[2]}，实现是 ${min}..${max}（${source}）`,
          )
        }
      }
    }

    checkNumber(
      findLine,
      'find --within 最多嵌套层数',
      /最多\s*(\d+)\s*层/,
      FIND_MAX_WITHIN_LAYERS,
      'commands/schema.ts FIND_MAX_WITHIN_LAYERS',
    )
    checkNumber(
      clickLine,
      'click --timeout-ms 默认预算',
      /默认\s*(\d+)/,
      CLICK_DEFAULT_TIMEOUT_MS,
      'core/timeouts.ts CLICK_DEFAULT_TIMEOUT_MS',
    )
    checkNumber(
      clickLine,
      'click --timeout-ms 上限',
      /上限\s*(\d+)/,
      MAX_REQUEST_TIMEOUT_MS,
      'core/timeouts.ts MAX_REQUEST_TIMEOUT_MS',
    )
    checkNumber(
      clickLine,
      'click --verify-delivery ready 等待上限',
      /它与\s*(\d+)\s*ms/,
      CLICK_READY_MAX_WAIT_MS,
      'core/timeouts.ts CLICK_READY_MAX_WAIT_MS',
    )
    checkRange(
      readPageLine,
      'read_page --max-chars 范围',
      /--max-chars <(\d+)\.\.(\d+)>/g,
      READ_PAGE_MIN_CHARS,
      READ_PAGE_MAX_CHARS_LIMIT,
      'command-spec/observe.ts → core/read-page.ts',
      1,
    )
    checkRange(
      readPageLine,
      'read_page --max-screens 范围',
      /--max-screens <(\d+)\.\.(\d+)>/g,
      READ_PAGE_MIN_SCREENS,
      READ_PAGE_MAX_SCREENS_LIMIT,
      'command-spec/observe.ts → core/read-page.ts',
      1,
    )
    checkRange(
      readPageLine,
      'read_page --timeout-ms 范围',
      /--timeout-ms <(\d+)\.\.(\d+)>/g,
      READ_PAGE_MIN_TIMEOUT_MS,
      READ_PAGE_MAX_TIMEOUT_MS,
      'command-spec/observe.ts → core/read-page.ts',
      1,
    )
    checkNumber(
      readPageLine,
      'read_page PDF 原始字节上限（MiB）',
      /上限\s*(\d+)MiB/,
      READ_PAGE_PDF_MAX_BYTES / (1024 * 1024),
      'core/pdfjs-assets.ts READ_PAGE_PDF_MAX_BYTES',
    )
    checkRange(
      recipeLine,
      'recipe --timeout-ms 范围',
      /--timeout-ms <(\d+)\.\.(\d+)>/g,
      RECIPE_MIN_TIMEOUT_MS,
      RECIPE_MAX_TIMEOUT_MS,
      'node/recipe.ts RECIPE_MIN_TIMEOUT_MS / RECIPE_MAX_TIMEOUT_MS',
      1,
    )

    expect(failures).toEqual([])
  })

  test('commands.md 提到有默认 action 的命令组时会记录默认 action', () => {
    const failures: string[] = []
    const documented = new Set(COMMAND_LIST_PATHS)
    for (const [path, spec] of Object.entries(ACTION_TABLE)) {
      if (!spec.defaultAction) continue
      if (!COMMAND_LIST_PATHS.some((entry) => entry === path || entry.startsWith(`${path} `))) {
        continue
      }
      const defaultPath = `${path} ${spec.defaultAction}`
      if (!documented.has(defaultPath)) {
        failures.push(
          `commands.md 提到了 ${path} 命令组，但没有写出默认 action "${defaultPath}"` +
            `（实现 COMMAND_ACTIONS["${path}"].defaultAction = ${spec.defaultAction}）`,
        )
      }
    }
    expect(failures).toEqual([])
  })
})

describe('help tree and command action table agree', () => {
  /**
   * 命令的 action 白名单现在集中在 src/cli/commands/actions.ts 一处，帮助树是另一处独立描述。
   * 两者必须逐命名空间一致：
   * - 帮助树写了 CLI 不接受的 action，agent 照着做只会拿到 unsupported action；
   * - CLI 接受了但帮助树没写的 action，agent 根本不知道它存在。
   */

  /**
   * action 表在源码里是 as const 的字面量表，测试只需要「路径 → action 列表」的宽类型，
   * 否则 Object.entries 会把各条目的字面量联合起来，读 defaultAction 之类的字段会报错。
   */

  /**
   * 帮助树每个节点的子命令，键用点号分隔的命令路径，与 action 表的键同一套写法
   * （'network.har' 对应 network → har）。
   */
  function helpChildrenByPath(): Map<string, string[]> {
    const children = new Map<string, string[]>()
    const walk = (node: HelpNode, prefix: string[]): void => {
      for (const child of node.children ?? []) {
        const path = [...prefix, child.name]
        children.set(
          path.join('.'),
          (child.children ?? []).map((entry) => entry.name),
        )
        walk(child, path)
      }
    }
    walk(HELP_ROOT, [])
    return children
  }

  const HELP_CHILDREN = helpChildrenByPath()

  test('every action the CLI accepts is documented in the help tree', () => {
    const undocumented: string[] = []
    for (const [path, spec] of Object.entries(ACTION_TABLE)) {
      const documented = HELP_CHILDREN.get(path) ?? []
      for (const action of spec.actions) {
        if (!documented.includes(action)) {
          undocumented.push(`${path} ${action}`)
        }
      }
    }

    expect(undocumented).toEqual([])
  })

  test('the help tree does not document actions the CLI would reject', () => {
    const phantom: string[] = []
    for (const [path, children] of HELP_CHILDREN) {
      const spec = ACTION_TABLE[path]
      // 表里没有这个路径，说明该节点不接子命令；帮助树却写了子命令，就是假的。
      const accepted = spec ? [...spec.actions] : []
      for (const child of children) {
        if (!accepted.includes(child)) {
          phantom.push(`${path} ${child}`)
        }
      }
    }

    expect(phantom).toEqual([])
  })

  test('every action path in the table is a real CLI command', () => {
    const unknown: string[] = []
    for (const path of Object.keys(ACTION_TABLE)) {
      const head = path.split('.')[0]!
      if (!REGISTRY_KEYS.includes(head)) {
        unknown.push(path)
      }
    }

    expect(unknown).toEqual([])
  })

  test('the action table is internally consistent', () => {
    const duplicates: string[] = []
    const badDefaults: string[] = []
    for (const [path, spec] of Object.entries(ACTION_TABLE)) {
      if (new Set(spec.actions).size !== spec.actions.length) {
        duplicates.push(path)
      }
      if (spec.defaultAction !== undefined && !spec.actions.includes(spec.defaultAction)) {
        badDefaults.push(path)
      }
    }

    expect(duplicates).toEqual([])
    expect(badDefaults).toEqual([])
  })

  test('the default action is always documented in the help tree', () => {
    const undocumented: string[] = []
    for (const [path, spec] of Object.entries(ACTION_TABLE)) {
      if (spec.defaultAction === undefined) {
        continue
      }
      const documented = HELP_CHILDREN.get(path) ?? []
      if (!documented.includes(spec.defaultAction)) {
        undocumented.push(`${path} ${spec.defaultAction}`)
      }
    }

    expect(undocumented).toEqual([])
  })

  test('behaviour groupings only reference actions the CLI accepts', () => {
    const accepted = ACTION_TABLE.set?.actions ?? []
    const unknown = SET_RESETTABLE_VALUE_TYPES.filter((type) => !accepted.includes(type))

    expect(unknown).toEqual([])
  })
})
