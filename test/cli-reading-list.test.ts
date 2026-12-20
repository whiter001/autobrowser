import { describe, expect, test } from 'bun:test'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

/**
 * CLI 侧的阅读清单命令：重点是「CLI 语法 → 协议参数」的映射，
 * 协议字段名必须与扩展侧读取的键一致（action/url/query/title/hasBeenRead/分页参数）。
 */
describe('cli reading-list command', () => {
  test('省略 action 时默认列出阅读清单', async () => {
    const result = await runCli(['reading-list'], { ok: true, result: { entries: [] } })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'reading-list',
      args: { action: 'list' },
    })
  })

  test('list 映射 --read / --unread 与分页参数，不传时不下发 hasBeenRead', async () => {
    const plain = await runCli(['reading-list', 'list'], { ok: true, result: { entries: [] } })
    const plainArgs = plain.fetchCalls[0]!.body?.args as Record<string, unknown>
    expect(plainArgs).toEqual({ action: 'list' })
    expect('hasBeenRead' in plainArgs).toBe(false)

    const read = await runCli(
      [
        'reading-list',
        'list',
        '--read',
        '--limit',
        '5',
        '--page-idx',
        '2',
        '--page-size',
        '10',
        '--cursor',
        'abc',
      ],
      { ok: true, result: { entries: [] } },
    )
    expect(read.exitCode).toBe(0)
    expect(read.fetchCalls[0]!.body?.args).toEqual({
      action: 'list',
      hasBeenRead: true,
      limit: 5,
      pageIdx: 2,
      pageSize: 10,
      cursor: 'abc',
    })

    const unread = await runCli(['reading-list', 'list', '--unread'], {
      ok: true,
      result: { entries: [] },
    })
    expect(unread.fetchCalls[0]!.body?.args).toEqual({ action: 'list', hasBeenRead: false })
  })

  test('search 把关键词放进 query，并映射已读过滤与分页', async () => {
    const result = await runCli(['reading-list', 'search', '文档', '--unread', '--limit', '3'], {
      ok: true,
      result: { entries: [] },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'reading-list',
      args: { action: 'search', query: '文档', hasBeenRead: false, limit: 3 },
    })
  })

  test('get 与 remove 只带 url', async () => {
    const url = 'https://docs.example/Guide?Lang=EN#Intro'
    const get = await runCli(['reading-list', 'get', url], { ok: true, result: {} })
    expect(get.fetchCalls[0]!.body).toEqual({
      command: 'reading-list',
      args: { action: 'get', url },
    })

    const remove = await runCli(['reading-list', 'remove', url], {
      ok: true,
      result: { url, removed: true },
    })
    expect(remove.fetchCalls[0]!.body).toEqual({
      command: 'reading-list',
      args: { action: 'remove', url },
    })
  })

  test('add 未给 --title/--read/--unread 时不下发这些字段', async () => {
    const result = await runCli(['reading-list', 'add', 'https://example.com'], {
      ok: true,
      result: { url: 'https://example.com', created: true },
    })

    expect(result.exitCode).toBe(0)
    const args = result.fetchCalls[0]!.body?.args as Record<string, unknown>
    expect(args).toEqual({ action: 'add', url: 'https://example.com' })
    expect('title' in args).toBe(false)
    expect('hasBeenRead' in args).toBe(false)
  })

  test('add 映射标题与 --read / --unread，并支持 --title=x 传入以 -- 开头的标题', async () => {
    const titled = await runCli(
      ['reading-list', 'add', 'https://example.com/a', '--title', '教程', '--read'],
      { ok: true, result: { url: 'https://example.com/a', created: true } },
    )
    expect(titled.fetchCalls[0]!.body?.args).toEqual({
      action: 'add',
      url: 'https://example.com/a',
      title: '教程',
      hasBeenRead: true,
    })

    const dashed = await runCli(
      ['reading-list', 'add', 'https://example.com/b', '--title=-- 教程', '--unread'],
      { ok: true, result: { url: 'https://example.com/b', created: true } },
    )
    expect(dashed.fetchCalls[0]!.body?.args).toEqual({
      action: 'add',
      url: 'https://example.com/b',
      title: '-- 教程',
      hasBeenRead: false,
    })
  })

  test('update 只下发实际给出的字段', async () => {
    const titleOnly = await runCli(
      ['reading-list', 'update', 'https://example.com', '--title', '新标题'],
      {
        ok: true,
        result: {},
      },
    )
    expect(titleOnly.fetchCalls[0]!.body?.args).toEqual({
      action: 'update',
      url: 'https://example.com',
      title: '新标题',
    })

    const readOnly = await runCli(['reading-list', 'update', 'https://example.com', '--read'], {
      ok: true,
      result: {},
    })
    expect(readOnly.fetchCalls[0]!.body?.args).toEqual({
      action: 'update',
      url: 'https://example.com',
      hasBeenRead: true,
    })

    const combined = await runCli(
      ['reading-list', 'update', 'https://example.com', '--title', '标题', '--unread'],
      { ok: true, result: {} },
    )
    expect(combined.fetchCalls[0]!.body?.args).toEqual({
      action: 'update',
      url: 'https://example.com',
      title: '标题',
      hasBeenRead: false,
    })

    const nothing = await runCli(['reading-list', 'update', 'https://example.com'], {
      ok: true,
      result: {},
    })
    expect(nothing.fetchCalls[0]!.body?.args).toEqual({
      action: 'update',
      url: 'https://example.com',
    })
  })

  test('--read 与 --unread 同时出现报用法错误，不发请求', async () => {
    const result = await runCli(['reading-list', 'list', '--read', '--unread'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(result.stdout).error
    expect(error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(error.message).toContain('--read and --unread')
    expect(error.details).toMatchObject({ path: 'reading-list' })
    expect(error.suggestedAction).toContain('help reading-list')
  })

  test('只读 action 与 remove 拒绝不支持的选项，不发请求', async () => {
    const cases: string[][] = [
      ['reading-list', 'list', '--title', 'x'],
      ['reading-list', 'search', 'docs', '--title', 'x'],
      ['reading-list', 'get', 'https://example.com', '--read'],
      ['reading-list', 'remove', 'https://example.com', '--unread'],
      ['reading-list', 'add', 'https://example.com', '--limit', '5'],
      ['reading-list', 'update', 'https://example.com', '--cursor', 'abc'],
      ['reading-list', 'list', '--bogus'],
    ]

    for (const argv of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.details).toMatchObject({ path: 'reading-list' })
      expect(error.suggestedAction).toContain('help reading-list')
    }
  })

  test('位置参数个数不对报用法错误，不发请求', async () => {
    const cases: Array<{ argv: string[]; expectMessage: string }> = [
      { argv: ['reading-list', 'list', 'extra'], expectMessage: 'expects 0 argument' },
      { argv: ['reading-list', 'search'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'search', 'a', 'b'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'get'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'get', 'u', 'extra'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'add'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'update'], expectMessage: 'expects 1 argument' },
      { argv: ['reading-list', 'remove'], expectMessage: 'expects 1 argument' },
    ]

    for (const { argv, expectMessage } of cases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(expectMessage)
      expect(error.details).toMatchObject({ path: 'reading-list' })
      expect(error.suggestedAction).toContain('help reading-list')
    }
  })

  test('分页数字参数非法时报 CLI_INVALID_ARGUMENT，不发请求', async () => {
    for (const argv of [
      ['reading-list', 'list', '--limit', '0'],
      ['reading-list', 'list', '--page-size', '1.5'],
      ['reading-list', 'list', '--page-idx', '-1'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('action 非法时报错并列出支持的 action', async () => {
    const result = await runCli(['reading-list', 'destroy'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(result.stdout).error
    expect(error.message).toContain('unsupported reading-list action')
    expect(error.message).toContain('list|search|get|add|update|remove')
    expect(error.suggestedAction).toContain('help reading-list')
  })

  test('action 后面带 --help 打印帮助，不当成未知选项或互斥错误', async () => {
    const result = await runCli(['reading-list', 'list', '--help'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser reading-list list')

    const conflictHelp = await runCli(['reading-list', 'update', '--read', '--unread', '--help'])
    expect(conflictHelp.exitCode).toBe(0)
    expect(conflictHelp.fetchCalls).toHaveLength(0)
    expect(conflictHelp.stdout).toContain('autobrowser reading-list update')
  })

  test('顶层 --help 打印 reading-list 帮助', async () => {
    const result = await runCli(['reading-list', '--help'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser reading-list')
  })

  test('--help 优先于解析期错误：未知选项与缺值选项都先打印帮助', async () => {
    for (const argv of [
      ['reading-list', 'list', '--bogus', '--help'],
      ['reading-list', 'add', 'https://example.com', '--title', '--help'],
      ['reading-list', 'update', 'https://example.com', '--read', '--unread', '--help'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain('autobrowser reading-list')
    }
  })

  test('--title=--help 把 --help 当标题字面值，不触发帮助', async () => {
    const result = await runCli(['reading-list', 'add', 'https://example.com', '--title=--help'], {
      ok: true,
      result: { url: 'https://example.com', created: true },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).toEqual({
      action: 'add',
      url: 'https://example.com',
      title: '--help',
    })
  })

  test('-- 之后的 --help 是字面位置参数，不触发帮助', async () => {
    const list = await runCli(['reading-list', 'list', '--', '--help'])
    expect(list.exitCode).toBe(1)
    expect(list.fetchCalls).toHaveLength(0)
    const listError = cliErrorPayload(list.stdout).error
    expect(listError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(listError.message).toContain('expects 0 argument')
    expect(list.stdout).not.toContain('autobrowser reading-list list')

    const search = await runCli(['reading-list', 'search', '--', '--help'], {
      ok: true,
      result: { entries: [] },
    })
    expect(search.exitCode).toBe(0)
    expect(search.fetchCalls[0]!.body).toEqual({
      command: 'reading-list',
      args: { action: 'search', query: '--help' },
    })
  })

  test('--title -h 把 -h 作为标题值下发', async () => {
    const result = await runCli(['reading-list', 'add', 'https://example.com', '--title', '-h'], {
      ok: true,
      result: { url: 'https://example.com', created: true },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.args).toEqual({
      action: 'add',
      url: 'https://example.com',
      title: '-h',
    })
  })

  test('--title -h --help 仍打印帮助', async () => {
    const result = await runCli([
      'reading-list',
      'add',
      'https://example.com',
      '--title',
      '-h',
      '--help',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser reading-list add')
  })
})
