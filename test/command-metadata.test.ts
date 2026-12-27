import { describe, expect, test } from 'bun:test'
import { parseCli } from '../src/cli/flags.js'
import { HELP_ROOT, printHelp } from '../src/cli/help.js'
import { parseNetworkHarStartArgs, parseSnapshotArgs, parseWaitArgs } from '../src/cli/parse.js'
import {
  CLI_FLAG_SPECS,
  HELP_ROOT_OPTIONS,
  ROOT_HELP_FLAGS,
  SUPPORTED_GLOBAL_FLAGS,
} from '../src/core/cli-flags.js'
import {
  COMMAND_ACTIONS,
  DOWNLOAD_CONTROL_ACTIONS,
  FIND_ACTIONS,
  isDownloadControlAction,
} from '../src/core/command-definitions.js'
import { getProtocolActionValues, validateCommandArgs } from '../src/core/command-spec.js'
import {
  FEED_DEFAULT_DEDUPE,
  FEED_DEFAULT_LIMIT,
  FEED_DEFAULT_MAX_SCROLLS,
  FEED_DEFAULT_PAUSE_MS,
  FEED_DEFAULT_SELECTOR,
  FEED_DEFAULT_STALL_ROUNDS,
  FEED_DEDUPE_OPTIONS,
} from '../src/core/feed.js'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../src/core/har.js'
import { AGENT_SNAPSHOT_MAX_ELEMENTS, CONCISE_SNAPSHOT_MAX_ELEMENTS } from '../src/core/snapshot.js'
import {
  DEFAULT_WAIT_STATE,
  DEFAULT_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TYPE,
  WAIT_CONDITION_KEYS,
  WAIT_TYPES,
} from '../src/core/wait.js'
import { createCommandHandlers } from '../extension/background/command-handlers.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { createTabsCommandHandler } from '../extension/background/command-router-tabs.js'
import { stub } from './test-doubles.js'
import { runCli } from './command-line-test-utils.js'

/**
 * 命令面元数据回归：锁住 I-03 收敛后的全局 flag 清单、三处历史展示差异与共享默认值，
 * 以及扩展侧 action 白名单与命令定义的派生关系。任何"顺手统一"或本地复制都会在这里失败。
 */

const EXPECTED_FLAG_SPECS = [
  { name: '--json', takesValue: false, onlyBeforeCommand: false },
  { name: '--raw', takesValue: false, onlyBeforeCommand: false },
  { name: '--brief', takesValue: false, onlyBeforeCommand: false },
  { name: '--response-format', takesValue: true, onlyBeforeCommand: false },
  { name: '--stdin', takesValue: false, onlyBeforeCommand: false },
  { name: '--base64', takesValue: false, onlyBeforeCommand: false },
  { name: '--print-token', takesValue: false, onlyBeforeCommand: false },
  { name: '--tab', takesValue: true, onlyBeforeCommand: false },
  { name: '--frame', takesValue: true, onlyBeforeCommand: false },
  { name: '--file', takesValue: true, onlyBeforeCommand: false },
  { name: '--server', takesValue: true, onlyBeforeCommand: false },
  { name: '--session', takesValue: true, onlyBeforeCommand: true },
  { name: '--workspace', takesValue: true, onlyBeforeCommand: true },
  { name: '--caller-id', takesValue: true, onlyBeforeCommand: true },
  { name: '--no-workspace', takesValue: false, onlyBeforeCommand: false },
  { name: '--no-auto-attach', takesValue: false, onlyBeforeCommand: false },
  { name: '--engine', takesValue: true, onlyBeforeCommand: true },
  { name: '--webdriver-url', takesValue: true, onlyBeforeCommand: true },
  { name: '--relay-port', takesValue: true, onlyBeforeCommand: false },
  { name: '--ipc-port', takesValue: true, onlyBeforeCommand: false },
  { name: '--extension-id', takesValue: true, onlyBeforeCommand: false },
  { name: '--auto-connect', takesValue: false, onlyBeforeCommand: false },
  { name: '--browser-command', takesValue: true, onlyBeforeCommand: false },
  { name: '--browser-arg', takesValue: true, onlyBeforeCommand: false },
]

const EXPECTED_SUPPORTED_GLOBAL_FLAGS = [
  '--json',
  '--raw',
  '--brief',
  '--response-format',
  '--stdin',
  '--base64',
  '--print-token',
  '--tab',
  '--frame',
  '--file',
  '--server',
  '--session',
  '--workspace',
  '--caller-id',
  '--no-workspace',
  '--no-auto-attach',
  '--engine',
  '--webdriver-url',
  '--relay-port',
  '--ipc-port',
  '--extension-id',
  '--auto-connect',
  '--browser-command',
  '--browser-arg',
]

// 根帮助的 22 行文案与顺序；刻意不含 --print-token 与 --workspace（后者在命令说明里出现）。
const EXPECTED_ROOT_HELP_FLAGS = [
  '--json        输出 JSON（默认）',
  '--raw         输出原始文本',
  '--brief       输出简洁文本',
  '--response-format <concise|detailed>  响应详细级别（默认 concise）',
  '--server URL  目标服务的基础地址，默认 http://127.0.0.1:57979',
  '--session <name>  选择命名会话（放在命令之前）',
  '--caller-id <id>  按固定调用方 ID 派生 workspace（放在命令之前）',
  '--engine <chromium|firefox|webkit>  使用 Chromium 扩展或 Firefox/WebKit WebDriver（放在命令之前）',
  '--webdriver-url <url>  覆盖 geckodriver/safaridriver 地址（放在命令之前）',
  '--relay-port <port> relay 服务端口',
  '--ipc-port <port> 控制服务端口',
  '--tab <tN|id>  指定目标标签页',
  '--frame <@fN|selector> 指定目标 frame',
  '--stdin       从 stdin 读取命令内容',
  '--file PATH   从文件读取命令内容',
  '--base64      解码 base64 形式的命令内容',
  '--extension-id <id> 浏览器扩展 id',
  '--browser-command <command> 浏览器启动命令',
  '--browser-arg <arg> 浏览器启动参数',
  '--auto-connect 断连时主动打开扩展连接页面',
  '--no-workspace 关闭工作区隔离，使用共享浏览器目标',
  '--no-auto-attach 禁用工作区自动占用标签页',
]

// HELP_ROOT.options 的 20 行文案与顺序；刻意不含 --raw/--brief/--print-token/--auto-connect。
const EXPECTED_HELP_ROOT_OPTIONS = [
  '--json',
  '--response-format <concise|detailed>  响应详细级别（默认 concise）',
  '--server <url>',
  '--session <name>  选择命名会话（放在命令之前）',
  '--workspace <id|auto>  在共享浏览器中隔离调用方目标（默认 auto，放在命令之前）',
  '--caller-id <id>  按固定调用方 ID 派生 workspace（放在命令之前）',
  '--no-workspace  关闭工作区隔离，使用共享浏览器目标',
  '--no-auto-attach  必须显式指定标签页目标，不自动占用空闲标签页',
  '--engine <chromium|firefox|webkit>  使用扩展或 WebDriver（放在命令之前）',
  '--webdriver-url <url>  覆盖 geckodriver/safaridriver 地址',
  '--relay-port <port>',
  '--ipc-port <port>',
  '--tab <tN|id>',
  '--frame <@fN|selector>',
  '--stdin',
  '--file <path>',
  '--base64',
  '--extension-id <id>',
  '--browser-command <command>',
  '--browser-arg <arg>',
]

const FLAG_SAMPLE_VALUES: Record<string, string> = {
  '--response-format': 'concise',
  '--tab': 't1',
  '--frame': '@f1',
  '--file': 'command.json',
  '--server': 'http://127.0.0.1:57979',
  '--session': 'named',
  '--workspace': 'ws1',
  '--caller-id': 'my-caller-1',
  '--engine': 'chromium',
  '--webdriver-url': 'http://127.0.0.1:4444',
  '--relay-port': '58000',
  '--ipc-port': '58001',
  '--extension-id': 'extension-id',
  '--browser-command': 'chrome',
  '--browser-arg': '--headless',
}

describe('CLI global flag declaration', () => {
  test('CLI_FLAG_SPECS 的名称、是否带值与只能前置属性逐项固定', () => {
    const actual = CLI_FLAG_SPECS.map(({ name, takesValue, onlyBeforeCommand }) => ({
      name,
      takesValue,
      onlyBeforeCommand,
    }))

    expect(actual).toEqual(EXPECTED_FLAG_SPECS)
  })

  test('SUPPORTED_GLOBAL_FLAGS 保持解析器既有顺序', () => {
    expect([...SUPPORTED_GLOBAL_FLAGS]).toEqual(EXPECTED_SUPPORTED_GLOBAL_FLAGS)
    expect(SUPPORTED_GLOBAL_FLAGS).toEqual(CLI_FLAG_SPECS.map((spec) => spec.name))
  })

  // 每条 spec 都通过真实 parseCli 验证 takesValue / onlyBeforeCommand 的解析行为。
  for (const spec of CLI_FLAG_SPECS) {
    test(`parseCli 行为与 ${spec.name} 的声明一致`, () => {
      const sampleValue = FLAG_SAMPLE_VALUES[spec.name]
      expect(sampleValue !== undefined).toBe(spec.takesValue)

      if (spec.takesValue) {
        expect(() => parseCli([spec.name])).toThrow(`missing value for ${spec.name}`)
      } else {
        expect(() => parseCli([spec.name])).not.toThrow()
      }

      const valueArgs = spec.takesValue ? [sampleValue!] : []
      // 命令名之前：全局 flag 一定被解析器消费，不留在位置参数里。
      expect(parseCli([spec.name, ...valueArgs, 'status']).args).toEqual(['status'])

      const afterCommand = parseCli(['status', spec.name, ...valueArgs]).args
      if (spec.onlyBeforeCommand) {
        // 命令名之后不再识别为全局 flag，会原样留在位置参数中交给命令。
        expect(afterCommand).toEqual(['status', spec.name, ...valueArgs])
      } else {
        expect(afterCommand).toEqual(['status'])
      }
    })
  }
})

describe('global flag surfaces keep intentional differences', () => {
  test('根帮助全局选项的 22 行文案与顺序保持逐字一致', () => {
    expect([...ROOT_HELP_FLAGS]).toEqual(EXPECTED_ROOT_HELP_FLAGS)

    const rendered = EXPECTED_ROOT_HELP_FLAGS.map((line) => `  ${line}`).join('\n')
    expect(printHelp([])).toContain(`全局选项：\n${rendered}\n`)

    // 根帮助刻意不展示 --print-token（只在解析器白名单）与 --workspace（只在 HELP_ROOT.options）。
    expect(
      ROOT_HELP_FLAGS.some((line) => line === '--print-token' || line.startsWith('--print-token ')),
    ).toBe(false)
    expect(
      ROOT_HELP_FLAGS.some((line) => line === '--workspace' || line.startsWith('--workspace ')),
    ).toBe(false)
  })

  test('HELP_ROOT.options 的 20 行文案与顺序保持逐字一致，且保持与根帮助的刻意差异', () => {
    expect([...(HELP_ROOT.options ?? [])]).toEqual(EXPECTED_HELP_ROOT_OPTIONS)
    expect([...HELP_ROOT_OPTIONS]).toEqual(EXPECTED_HELP_ROOT_OPTIONS)

    const optionFlags = EXPECTED_HELP_ROOT_OPTIONS.map((line) => line.split(' ')[0])
    expect(optionFlags).toContain('--workspace')
    for (const omitted of ['--raw', '--brief', '--print-token', '--auto-connect']) {
      expect(optionFlags).not.toContain(omitted)
    }

    // 三处清单不是同一份文本；这些历史差异是当前 help 输出的一部分。
    expect(SUPPORTED_GLOBAL_FLAGS).not.toEqual(ROOT_HELP_FLAGS)
    expect(ROOT_HELP_FLAGS).not.toEqual(HELP_ROOT_OPTIONS)
  })
})

describe('converged CLI defaults', () => {
  test('feed 默认值来自 core/feed 并原样下发给协议', async () => {
    expect(FEED_DEFAULT_SELECTOR).toBe('article')
    expect(FEED_DEFAULT_DEDUPE).toBe('url')
    expect([...FEED_DEDUPE_OPTIONS]).toEqual(['url', 'text', 'none'])
    expect(FEED_DEFAULT_LIMIT).toBe(30)
    expect(FEED_DEFAULT_MAX_SCROLLS).toBe(20)
    expect(FEED_DEFAULT_PAUSE_MS).toBe(900)
    expect(FEED_DEFAULT_STALL_ROUNDS).toBe(3)

    const result = await runCli(['feed'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.args).toEqual({
      selector: FEED_DEFAULT_SELECTOR,
      limit: FEED_DEFAULT_LIMIT,
      dedupe: FEED_DEFAULT_DEDUPE,
      maxScrolls: FEED_DEFAULT_MAX_SCROLLS,
      pauseMs: FEED_DEFAULT_PAUSE_MS,
      stallRounds: FEED_DEFAULT_STALL_ROUNDS,
    })
  })

  test('HAR 默认值来自 core/har 并原样下发给协议', async () => {
    expect(DEFAULT_HAR_MAX_REQUESTS).toBe(1000)
    expect(DEFAULT_HAR_MAX_BODY_BYTES).toBe(256 * 1024)
    expect(parseNetworkHarStartArgs([])).toEqual({
      maxRequests: DEFAULT_HAR_MAX_REQUESTS,
      maxBodyBytes: DEFAULT_HAR_MAX_BODY_BYTES,
    })

    const result = await runCli(['network', 'har', 'start'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).toEqual({
      action: 'har',
      subaction: 'start',
      maxRequests: DEFAULT_HAR_MAX_REQUESTS,
      maxBodyBytes: DEFAULT_HAR_MAX_BODY_BYTES,
    })
  })

  test('snapshot 元素上限来自 core/snapshot 并同时约束 CLI 与协议校验', async () => {
    expect(AGENT_SNAPSHOT_MAX_ELEMENTS).toBe(200)
    expect(CONCISE_SNAPSHOT_MAX_ELEMENTS).toBe(50)
    expect(parseSnapshotArgs(['--limit', '200'])).toMatchObject({ limit: 200 })
    expect(() => parseSnapshotArgs(['--limit', '201'])).toThrow('expected <= 200')
    expect(() => validateCommandArgs('snapshot', { limit: 200 })).not.toThrow()
    expect(() => validateCommandArgs('snapshot', { limit: 201 })).toThrow(
      `limit must be between 1 and ${AGENT_SNAPSHOT_MAX_ELEMENTS}`,
    )

    const accepted = await runCli(['snapshot', '--limit', '200'])
    expect(accepted.exitCode).toBe(0)
    expect(accepted.fetchCalls[0]!.body?.args).toEqual({
      limit: 200,
      responseFormat: 'concise',
    })

    const rejected = await runCli(['snapshot', '--limit', '201'])
    expect(rejected.exitCode).toBe(1)
    expect(rejected.fetchCalls).toHaveLength(0)
  })

  test('wait 类型、条件键与默认值来自 core/wait 并约束 CLI 与协议校验', async () => {
    expect([...WAIT_TYPES]).toEqual([
      'time',
      'selector',
      'url',
      'text',
      'load',
      'networkidle',
      'fn',
    ])
    expect([...WAIT_CONDITION_KEYS]).toEqual(['ms', 'type', 'selector', 'url', 'text', 'fn'])
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(100000)
    expect(DEFAULT_WAIT_STATE).toBe('visible')
    expect(DEFAULT_WAIT_TYPE).toBe('networkidle')

    expect(parseWaitArgs([])).toMatchObject({
      timeout: DEFAULT_WAIT_TIMEOUT_MS,
      state: DEFAULT_WAIT_STATE,
      type: DEFAULT_WAIT_TYPE,
    })
    expect(parseWaitArgs(['--ms', '5'])).toMatchObject({
      timeout: DEFAULT_WAIT_TIMEOUT_MS,
      state: DEFAULT_WAIT_STATE,
      type: 'time',
      ms: 5,
    })
    expect(() => validateCommandArgs('wait', { type: 'bogus', ms: 1 })).toThrow(
      `type must be one of ${WAIT_TYPES.join(', ')}`,
    )
    for (const type of WAIT_TYPES) {
      expect(() =>
        validateCommandArgs('wait', {
          type,
          ms: 1,
          selector: '#ready',
          url: 'https://example.com',
          text: 'ready',
          fn: 'true',
        }),
      ).not.toThrow()
    }

    const result = await runCli(['wait'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).toEqual({
      timeout: DEFAULT_WAIT_TIMEOUT_MS,
      state: DEFAULT_WAIT_STATE,
      type: DEFAULT_WAIT_TYPE,
    })
  })
})

describe('extension action whitelists derive from command definitions', () => {
  const EXPECTED_FIND_ACTIONS = [
    'locate',
    'click',
    'fill',
    'type',
    'hover',
    'focus',
    'check',
    'uncheck',
    'text',
  ]
  const EXPECTED_DOWNLOAD_CONTROL_ACTIONS = ['pause', 'resume', 'cancel', 'remove-file']
  const EXPECTED_EXTENSION_ACTIONS = [
    'list',
    'info',
    'reload',
    'reconnect',
    'enable',
    'disable',
    'uninstall',
  ]

  test('find 的合法 action 与 PROTOCOL_ACTION_RULES / FIND_ACTIONS 一致', async () => {
    expect([...FIND_ACTIONS] as string[]).toEqual(EXPECTED_FIND_ACTIONS)
    expect([...getProtocolActionValues('find')]).toEqual(EXPECTED_FIND_ACTIONS)

    const handlers = createCommandHandlers(stub<Parameters<typeof createCommandHandlers>[0]>({}))
    await expect(
      handlers.handle({
        scope: stub<CommandRunScope>({
          command: 'find',
          action: '',
          args: { action: 'bogus' },
          tabId: 1,
          frameSelector: null,
        }),
        executionFrame: null,
      }),
    ).rejects.toMatchObject({
      message: 'unsupported find action: bogus',
      code: 'INVALID_ACTION',
      suggestedAction: `Supported actions are: ${EXPECTED_FIND_ACTIONS.join(', ')}.`,
    })
  })

  test('downloads 控制类 action 与 COMMAND_ACTIONS.downloads 派生结果一致', () => {
    expect([...DOWNLOAD_CONTROL_ACTIONS] as string[]).toEqual(EXPECTED_DOWNLOAD_CONTROL_ACTIONS)
    const downloadsActions = COMMAND_ACTIONS.downloads?.actions ?? []
    expect(downloadsActions.filter((action) => action !== 'list' && action !== 'clear')).toEqual(
      EXPECTED_DOWNLOAD_CONTROL_ACTIONS,
    )

    for (const action of EXPECTED_DOWNLOAD_CONTROL_ACTIONS) {
      expect(isDownloadControlAction(action)).toBe(true)
    }
    expect(isDownloadControlAction('list')).toBe(false)
    expect(isDownloadControlAction('clear')).toBe(false)

    expect(() => validateCommandArgs('downloads', { action: 'pause', id: 1 })).not.toThrow()
    expect(() => validateCommandArgs('downloads', { action: 'list', id: 1 })).toThrow(
      'id is not allowed for downloads action list',
    )
  })

  test('extension 的 action 集合来自 COMMAND_ACTIONS，扩展错误提示与其一致', async () => {
    expect([...(COMMAND_ACTIONS.extension?.actions ?? [])]).toEqual(EXPECTED_EXTENSION_ACTIONS)

    const { handleTabsCommand } = createTabsCommandHandler(
      stub<Parameters<typeof createTabsCommandHandler>[0]>({}),
    )
    await expect(
      handleTabsCommand(
        stub<CommandRunScope>({
          command: 'extension',
          action: 'bogus',
          args: {},
          tabId: null,
          frameSelector: null,
        }),
      ),
    ).rejects.toThrow(
      `unsupported extension action: bogus (expected ${EXPECTED_EXTENSION_ACTIONS.join('|')})`,
    )
  })
})
