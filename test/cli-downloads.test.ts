import { describe, expect, test } from 'bun:test'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

/**
 * CLI 侧的 downloads 命令：覆盖默认 list、分页映射、四个控制 action 的协议字段与用法错误。
 * 协议字段名必须与扩展侧读取的键一致（action/id/分页参数）。
 */
describe('cli downloads command', () => {
  test('省略 action 时默认 list，并保持原有分页参数解析', async () => {
    const plain = await runCli(['downloads'], { ok: true, result: { downloads: [] } })

    expect(plain.exitCode).toBe(0)
    expect(plain.fetchCalls).toHaveLength(1)
    expect(plain.fetchCalls[0]!.body).toEqual({
      command: 'downloads',
      args: { action: 'list' },
    })

    const paged = await runCli(
      [
        'downloads',
        'list',
        '--limit',
        '5',
        '--cursor',
        'abc',
        '--page-idx',
        '2',
        '--page-size',
        '10',
      ],
      { ok: true, result: { downloads: [] } },
    )
    expect(paged.exitCode).toBe(0)
    expect(paged.fetchCalls[0]!.body).toEqual({
      command: 'downloads',
      args: { action: 'list', limit: 5, cursor: 'abc', pageIdx: 2, pageSize: 10 },
    })
  })

  test('省略 action 直接跟分页选项仍走默认 list（兼容旧调用）', async () => {
    const result = await runCli(['downloads', '--limit', '5'], {
      ok: true,
      result: { downloads: [] },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'downloads',
      args: { action: 'list', limit: 5 },
    })
  })

  test('clear 不带额外参数并映射 action', async () => {
    const result = await runCli(['downloads', 'clear'], { ok: true, result: { cleared: 0 } })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'downloads',
      args: { action: 'clear' },
    })
  })

  test('四个控制 action 把数字 id 映射为协议 id', async () => {
    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      const result = await runCli(['downloads', action, '42'], {
        ok: true,
        result: { id: 42, action, download: null },
      })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'downloads',
        args: { action, id: 42 },
      })
    }
  })

  test('缺失或非法 id 报 CLI_INVALID_ARGUMENT 且不发请求', async () => {
    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      const cases: string[][] = [
        ['downloads', action],
        ['downloads', action, 'abc'],
        ['downloads', action, '0'],
        ['downloads', action, '-1'],
        ['downloads', action, '1.5'],
      ]

      for (const argv of cases) {
        const result = await runCli(argv)

        expect(result.exitCode).toBe(1)
        expect(result.fetchCalls).toHaveLength(0)
        const error = cliErrorPayload(result.stdout).error
        expect(error.code).toBe('CLI_INVALID_ARGUMENT')
        expect(error.details).toMatchObject({ path: 'downloads' })
        expect(error.suggestedAction).toContain('help downloads')
      }
    }
  })

  test('多余位置参数、未知选项与 clear 额外参数报 CLI_INVALID_ARGUMENT 且不发请求', async () => {
    const cases: Array<{ argv: string[]; message: string }> = [
      { argv: ['downloads', 'pause'], message: 'requires a download id' },
      { argv: ['downloads', 'pause', '1', '2'], message: 'exactly one download id argument' },
      { argv: ['downloads', 'pause', '--bogus'], message: 'unsupported downloads pause option' },
      { argv: ['downloads', 'remove-file', '1', 'extra'], message: 'exactly one download id' },
      { argv: ['downloads', 'clear', 'extra'], message: 'unexpected downloads clear argument' },
    ]

    for (const { argv, message } of cases) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(message)
      expect(error.details).toMatchObject({ path: 'downloads' })
      expect(error.suggestedAction).toContain('help downloads')
    }

    const listExtra = await runCli(['downloads', 'list', 'extra'])
    expect(listExtra.exitCode).toBe(1)
    expect(listExtra.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(listExtra.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
  })

  test('支持 -- 分隔符：控制 action 取分隔符后的 id，clear/list 可单独收尾', async () => {
    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      const result = await runCli(['downloads', action, '--', '42'], {
        ok: true,
        result: { id: 42, action, download: null },
      })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'downloads',
        args: { action, id: 42 },
      })
    }

    for (const argv of [
      ['downloads', 'clear', '--'],
      ['downloads', 'list', '--'],
      ['downloads', '--'],
    ]) {
      const result = await runCli(argv, { ok: true, result: { downloads: [] } })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'downloads',
        args: { action: argv[1] === 'clear' ? 'clear' : 'list' },
      })
    }
  })

  test('-- 之后按位置参数处理，不再当选项或帮助旗标', async () => {
    const helpAfterSeparator = await runCli(['downloads', 'pause', '--', '--help'])
    expect(helpAfterSeparator.exitCode).toBe(1)
    expect(helpAfterSeparator.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(helpAfterSeparator.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')

    const negativeAfterSeparator = await runCli(['downloads', 'pause', '--', '-1'])
    expect(negativeAfterSeparator.exitCode).toBe(1)
    expect(negativeAfterSeparator.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(negativeAfterSeparator.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')

    const clearExtra = await runCli(['downloads', 'clear', '--', 'extra'])
    expect(clearExtra.exitCode).toBe(1)
    expect(clearExtra.fetchCalls).toHaveLength(0)
    const clearError = cliErrorPayload(clearExtra.stdout).error
    expect(clearError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(clearError.message).toContain('unexpected downloads clear argument: extra')

    const listHelp = await runCli(['downloads', 'list', '--', '--help'])
    expect(listHelp.exitCode).toBe(1)
    expect(listHelp.fetchCalls).toHaveLength(0)
    const listError = cliErrorPayload(listHelp.stdout).error
    expect(listError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(listError.message).toContain('unexpected downloads list argument: --help')
  })

  test('先报未知选项，再报位置参数个数', async () => {
    for (const argv of [
      ['downloads', 'pause', '--bogus', '42'],
      ['downloads', 'pause', '42', '--bogus'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain('unsupported downloads pause option: --bogus')
      expect(error.details).toMatchObject({ path: 'downloads' })
    }
  })

  test('downloads list 后跟 clear/list 等位置 token 报多余参数，不静默退化', async () => {
    for (const token of ['clear', 'list']) {
      const result = await runCli(['downloads', 'list', token])

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(`unexpected downloads list argument: ${token}`)
      expect(error.details).toMatchObject({ path: 'downloads' })
    }
  })

  test('未知 action 报 CLI_INVALID_ARGUMENT 并列出合法 action', async () => {
    for (const token of ['destroy', '--bogus']) {
      const result = await runCli(['downloads', token])

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain('unsupported downloads action')
      expect(error.message).toContain('list|clear|pause|resume|cancel|remove-file')
      expect(error.details).toMatchObject({ path: 'downloads' })
      expect(error.suggestedAction).toContain('help downloads')
    }
  })

  test('--help / -h 与 action 后的 --help 打印帮助且不发请求', async () => {
    for (const argv of [
      ['downloads', '--help'],
      ['downloads', '-h'],
      ['downloads', 'help'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain('autobrowser downloads')
      expect(result.stdout).toContain('remove-file')
    }

    for (const action of ['list', 'clear', 'pause', 'resume', 'cancel', 'remove-file']) {
      const result = await runCli(['downloads', action, '--help'])

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain(`autobrowser downloads ${action}`)
    }

    const helpBeforeInvalidId = await runCli(['downloads', 'pause', 'abc', '--help'])
    expect(helpBeforeInvalidId.exitCode).toBe(0)
    expect(helpBeforeInvalidId.fetchCalls).toHaveLength(0)
    expect(helpBeforeInvalidId.stdout).toContain('autobrowser downloads pause')
  })
})
