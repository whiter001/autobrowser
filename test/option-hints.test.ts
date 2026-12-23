import { describe, expect, test } from 'bun:test'
import { getCommandOptionCandidates } from '../src/cli/help.js'
import { didYouMeanOption, optionHintSuffix } from '../src/cli/option-hints.js'
import { parseConsoleArgs, parseNetworkRequestsArgs } from '../src/cli/parse.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('option hints', () => {
  test('suggests the closest known option', () => {
    // 拼写错误能被纠正；--limit 这类语义近似但字面差距大的写法由别名兜，不指望编辑距离
    expect(didYouMeanOption('--page-siz', ['--page', '--page-size', '--sort'])).toBe('--page-size')
    expect(didYouMeanOption('--page-size', ['--page', '--page-size'])).toBe('--page-size')
    expect(didYouMeanOption('  --page-siz  ', ['--page-size'])).toBe('--page-size')
  })

  test('stays silent when nothing is close enough', () => {
    expect(didYouMeanOption('--completely-different', ['--page-size'])).toBeNull()
    expect(didYouMeanOption('positional', ['--page-size'])).toBeNull()
    expect(didYouMeanOption('--x', [])).toBeNull()
    expect(optionHintSuffix('--screen', ['--page-size'])).toBe('')
  })

  test('formats the suffix only when a candidate exists', () => {
    expect(optionHintSuffix('--page-siz', ['--page-size'])).toBe(' (did you mean --page-size?)')
  })
})

describe('dispatch-wide option hints', () => {
  test('uses each command help surface for misspelled options', async () => {
    const cases = [
      { argv: ['snapshot', '--changd'], option: '--changed' },
      { argv: ['find', 'text', 'Search', '--postion', 'last'], option: '--position' },
      { argv: ['wait', '#ready', '--timeot-ms', '1000'], option: '--timeout-ms' },
      { argv: ['click', '#ready', '--tba', 't1'], option: '--tab' },
    ]

    for (const { argv, option } of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.message).toContain(`did you mean ${option}?`)
    }
  })

  test('suggests global option names before command dispatch', async () => {
    const result = await runCli(['--jso', 'status'])
    expect(cliErrorPayload(result.stdout).error.message).toContain('did you mean --json?')
  })

  test('does not suggest a before-command global flag after the command name', async () => {
    const result = await runCli(['tab', 'list', '--workspace', 'interprov-qunit-verify'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(payload.error.message).toContain('unsupported tab list option: --workspace')
    expect(payload.error.message).not.toContain('did you mean --workspace')
    expect(payload.error.message).toContain('must appear before the command name')
    expect(payload.error.message).toContain('autobrowser --workspace <value> tab list')
  })

  test('keeps before-command globals out of candidates without dropping command-owned flags', () => {
    const candidates = getCommandOptionCandidates(['tab', 'list'])
    expect(candidates).not.toContain('--workspace')
    expect(candidates).not.toContain('--session')
    expect(candidates).not.toContain('--engine')
    expect(candidates).not.toContain('--webdriver-url')
    expect(candidates).toContain('--tab')

    // storage 把 --session 当作自己的选项，节点帮助里的候选不能被全局过滤误伤。
    expect(getCommandOptionCandidates(['storage', 'get'])).toContain('--session')
  })

  test('still routes a before-command global flag placed before the command name', async () => {
    const result = await runCli(['--workspace', 'interprov-qunit-verify', 'tab', 'list'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.list',
      args: { workspace: 'interprov-qunit-verify' },
    })
  })
})

describe('pagination aliases', () => {
  test('network requests uses limit and retains page-size compatibility', () => {
    expect(parseNetworkRequestsArgs(['--limit', '5'])).toMatchObject({ limit: 5 })
    expect(parseNetworkRequestsArgs(['--page-size', '5'])).toMatchObject({ pageSize: 5 })
    expect(() => parseNetworkRequestsArgs(['--limit', '0'])).toThrow('expected >= 1')
  })

  test('network requests points at the right option when one is misspelled', () => {
    expect(() => parseNetworkRequestsArgs(['--page-siz', '5'])).toThrow(
      'unsupported network option: --page-siz (did you mean --page-size?)',
    )
  })

  test('console accepts --limit and suggests options on typos', () => {
    expect(parseConsoleArgs(['--limit', '10'])).toMatchObject({ limit: 10 })
    expect(() => parseConsoleArgs(['--levl', 'error'])).toThrow(
      'unsupported console option: --levl (did you mean --level?)',
    )
  })
})
