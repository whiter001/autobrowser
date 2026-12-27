import { describe, expect, test } from 'bun:test'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

/**
 * CLI 侧的历史记录命令：重点是「CLI 语法 → 协议参数」的映射，
 * 协议字段名必须与扩展侧读取的键一致（action/query/url/startTime/endTime/分页参数）。
 */
describe('cli history command', () => {
  test('省略 action 时默认列出历史记录', async () => {
    const result = await runCli(['history'], { ok: true, result: { entries: [] } })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'list' },
    })
  })

  test('list 映射 --start / --end 与分页参数，未给时不下发', async () => {
    const plain = await runCli(['history', 'list'], { ok: true, result: { entries: [] } })
    expect(plain.exitCode).toBe(0)
    expect(plain.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'list' },
    })

    const mapped = await runCli(
      [
        'history',
        'list',
        '--start',
        '2026-01-01T00:00:00Z',
        '--end',
        '1798761600000',
        '--limit',
        '5',
        '--page-idx',
        '2',
        '--page-size',
        '10',
      ],
      { ok: true, result: { entries: [] } },
    )
    expect(mapped.exitCode).toBe(0)
    expect(mapped.fetchCalls[0]!.body?.args).toEqual({
      action: 'list',
      startTime: '2026-01-01T00:00:00Z',
      endTime: '1798761600000',
      limit: 5,
      pageIdx: 2,
      pageSize: 10,
    })

    // --cursor 与 --page-idx 互斥，单独下发的 cursor 需原样透传。
    const cursored = await runCli(['history', 'list', '--cursor', 'abc'], {
      ok: true,
      result: { entries: [] },
    })
    expect(cursored.exitCode).toBe(0)
    expect(cursored.fetchCalls[0]!.body?.args).toEqual({ action: 'list', cursor: 'abc' })

    const equals = await runCli(['history', 'list', '--start=2026-01-01T00:00:00Z', '--limit=5'], {
      ok: true,
      result: { entries: [] },
    })
    expect(equals.exitCode).toBe(0)
    expect(equals.fetchCalls[0]!.body?.args).toEqual({
      action: 'list',
      startTime: '2026-01-01T00:00:00Z',
      limit: 5,
    })
  })

  test('search 把位置参数映射为 query，并透传时间与分页', async () => {
    const result = await runCli(
      ['history', 'search', '文档', '--start', '2026-01-01T00:00:00Z', '--limit', '3'],
      { ok: true, result: { entries: [] } },
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'search', query: '文档', startTime: '2026-01-01T00:00:00Z', limit: 3 },
    })
  })

  test('visits 把位置参数映射为 url 并透传分页，拒绝 --start/--end', async () => {
    const url = 'https://docs.example/Guide?Lang=EN#Intro'
    const result = await runCli(['history', 'visits', url, '--limit', '2', '--page-idx', '1'], {
      ok: true,
      result: { url, visits: [], total: 0, pagination: {} },
    })
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'visits', url, limit: 2, pageIdx: 1 },
    })

    for (const flag of ['--start', '--end']) {
      const rejected = await runCli(['history', 'visits', url, flag, '2026-01-01T00:00:00Z'])
      expect(rejected.exitCode).toBe(1)
      expect(rejected.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(rejected.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe(`unsupported history visits option: ${flag}`)
      expect(error.details).toMatchObject({ path: 'history' })
      expect(error.suggestedAction).toContain('help history')
    }
  })

  test('delete 把位置参数映射为 url，不接受任何选项', async () => {
    const url = 'https://example.com/a?x=1'
    const result = await runCli(['history', 'delete', url], {
      ok: true,
      result: { deleted: true, url, visitCountBeforeDelete: 1, remainingVisits: 0 },
    })
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'delete', url },
    })

    for (const argv of [
      ['history', 'delete'],
      ['history', 'delete', 'u1', 'u2'],
      ['history', 'delete', 'u1', '--limit', '5'],
    ]) {
      const rejected = await runCli(argv)
      expect(rejected.exitCode).toBe(1)
      expect(rejected.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(rejected.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }

    const blank = await runCli(['history', 'delete', '   '])
    expect(blank.exitCode).toBe(1)
    expect(blank.fetchCalls).toHaveLength(0)
    const blankError = cliErrorPayload(blank.stdout).error
    expect(blankError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(blankError.message).toContain('non-empty exact url')

    const optionError = await runCli(['history', 'delete', 'u1', '--limit', '5'])
    expect(cliErrorPayload(optionError.stdout).error.message).toBe(
      'unsupported history delete option: --limit',
    )

    for (const flag of ['--start', '--end', '--page-idx', '--page-size', '--cursor', '--limit']) {
      const value =
        flag === '--start'
          ? '2026-01-01'
          : flag === '--end'
            ? '2026-01-02'
            : flag === '--cursor'
              ? 'abc'
              : flag === '--page-idx'
                ? '0'
                : '5'
      const rejected = await runCli(['history', 'delete', url, flag, value])
      expect(rejected.exitCode).toBe(1)
      expect(rejected.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(rejected.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe(`unsupported history delete option: ${flag}`)
    }
  })

  test('delete --help 打印帮助，不发请求', async () => {
    const result = await runCli(['history', 'delete', '--help'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser history delete <url>')
  })

  test('不支持的选项报用法错误，不发请求', async () => {
    for (const argv of [
      ['history', 'list', '--bogus'],
      ['history', 'list', '--query', 'x'],
      ['history', 'search', 'docs', '--url', 'https://example.com'],
      ['history', 'visits', 'https://example.com', '--query', 'x'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.details).toMatchObject({ path: 'history' })
      expect(error.suggestedAction).toContain('help history')
    }
  })

  test('位置参数个数不对报用法错误，不发请求', async () => {
    const cases: Array<{ argv: string[]; expectMessage: string }> = [
      { argv: ['history', 'list', 'extra'], expectMessage: 'expects 0 argument' },
      { argv: ['history', 'search'], expectMessage: 'expects 1 argument' },
      { argv: ['history', 'search', 'a', 'b'], expectMessage: 'expects 1 argument' },
      { argv: ['history', 'visits'], expectMessage: 'expects 1 argument' },
      { argv: ['history', 'visits', 'u', 'extra'], expectMessage: 'expects 1 argument' },
    ]

    for (const { argv, expectMessage } of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(expectMessage)
      expect(error.details).toMatchObject({ path: 'history' })
      expect(error.suggestedAction).toContain('help history')
    }
  })

  test('分页数字参数非法时报 CLI_INVALID_ARGUMENT，不发请求', async () => {
    for (const argv of [
      ['history', 'list', '--limit', '0'],
      ['history', 'search', 'docs', '--page-size', '1.5'],
      ['history', 'visits', 'https://example.com', '--page-idx', '-1'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('action 非法时报错并列出支持的 action', async () => {
    const result = await runCli(['history', 'destroy'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(result.stdout).error
    expect(error.message).toContain('unsupported history action')
    expect(error.message).toContain('list|search|visits|delete')
    expect(error.suggestedAction).toContain('help history')
  })

  test('action 后面带 --help 打印对应帮助，不发请求', async () => {
    const list = await runCli(['history', 'list', '--help'])
    expect(list.exitCode).toBe(0)
    expect(list.fetchCalls).toHaveLength(0)
    expect(list.stdout).toContain('autobrowser history list')

    const visits = await runCli(['history', 'visits', '--help'])
    expect(visits.exitCode).toBe(0)
    expect(visits.fetchCalls).toHaveLength(0)
    expect(visits.stdout).toContain('autobrowser history visits')
  })

  test('--help 优先于解析期错误：未知选项与缺值选项都先打印帮助', async () => {
    for (const argv of [
      ['history', 'list', '--bogus', '--help'],
      ['history', 'search', '--start', '--help'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain('autobrowser history')
    }
  })

  test('-- 之后的 --help 是字面位置参数，不触发帮助', async () => {
    const list = await runCli(['history', 'list', '--', '--help'])
    expect(list.exitCode).toBe(1)
    expect(list.fetchCalls).toHaveLength(0)
    const listError = cliErrorPayload(list.stdout).error
    expect(listError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(listError.message).toContain('expects 0 argument')
    expect(list.stdout).not.toContain('autobrowser history list')

    const search = await runCli(['history', 'search', '--', '--help'], {
      ok: true,
      result: { entries: [] },
    })
    expect(search.exitCode).toBe(0)
    expect(search.fetchCalls[0]!.body).toEqual({
      command: 'history',
      args: { action: 'search', query: '--help' },
    })
  })

  test('autobrowser help history 与顶层 --help 返回 0 且不请求', async () => {
    const helpCommand = await runCli(['help', 'history'])
    expect(helpCommand.exitCode).toBe(0)
    expect(helpCommand.fetchCalls).toHaveLength(0)
    expect(helpCommand.stdout).toContain('autobrowser history')

    const top = await runCli(['history', '--help'])
    expect(top.exitCode).toBe(0)
    expect(top.fetchCalls).toHaveLength(0)
    expect(top.stdout).toContain('autobrowser history')
  })
})
