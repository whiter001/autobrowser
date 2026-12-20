import { describe, expect, test } from 'bun:test'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

/**
 * CLI 侧的收藏夹命令：重点是「CLI 语法 → 协议参数」的映射，
 * 协议字段名必须与扩展侧读取的键一致（id/query/url/title/folderId/recursive）。
 */
describe('cli bookmark command', () => {
  test('省略 action 时默认列出收藏夹', async () => {
    const result = await runCli(['bookmark'], { ok: true, result: { bookmarks: [] } })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'list' },
    })
  })

  test('list 带上文件夹过滤与分页参数', async () => {
    const result = await runCli(
      ['bookmark', 'list', '--folder', '11', '--limit', '5', '--page-idx', '2'],
      { ok: true, result: { bookmarks: [] } },
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'list', folderId: '11', limit: 5, pageIdx: 2 },
    })
  })

  test('search 把关键词放进 query', async () => {
    const result = await runCli(['bookmark', 'search', '内部文档'], {
      ok: true,
      result: { bookmarks: [] },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'search', query: '内部文档' },
    })
  })

  test('get / folders 只带必要参数', async () => {
    const get = await runCli(['bookmark', 'get', '42'], { ok: true, result: { id: '42' } })
    expect(get.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'get', id: '42' },
    })

    const folders = await runCli(['bookmark', 'folders'], { ok: true, result: { folders: [] } })
    expect(folders.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'folders' },
    })
  })

  test('add 传地址、标题与目标文件夹', async () => {
    const result = await runCli(
      ['bookmark', 'add', 'https://example.com', '--title', '示例', '--folder', '11'],
      { ok: true, result: { id: '99' } },
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: {
        action: 'add',
        url: 'https://example.com',
        title: '示例',
        folderId: '11',
      },
    })
  })

  test('add 不带 --title 时不下发空标题，避免覆盖浏览器默认标题', async () => {
    const result = await runCli(['bookmark', 'add', 'https://example.com'], {
      ok: true,
      result: { id: '99' },
    })

    const args = result.fetchCalls[0]!.body?.args as Record<string, unknown>
    expect(args.title).toBeUndefined()
    expect(args.url).toBe('https://example.com')
  })

  test('update 只下发真正改了的字段', async () => {
    const result = await runCli(['bookmark', 'update', '42', '--title', '新标题'], {
      ok: true,
      result: { id: '42' },
    })

    expect(result.exitCode).toBe(0)
    const args = result.fetchCalls[0]!.body?.args as Record<string, unknown>
    expect(args).toEqual({ action: 'update', id: '42', title: '新标题' })
  })

  test('delete 只有显式 --recursive 才带上 recursive', async () => {
    const plain = await runCli(['bookmark', 'delete', '42'], { ok: true, result: { id: '42' } })
    const plainArgs = plain.fetchCalls[0]!.body?.args as Record<string, unknown>
    expect(plainArgs.recursive).toBeUndefined()

    const recursive = await runCli(['bookmark', 'delete', '42', '--recursive'], {
      ok: true,
      result: { id: '42', removed: 'tree' },
    })
    expect(recursive.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'delete', id: '42', recursive: true },
    })
  })

  test('不支持的选项与错误的参数个数直接报用法错误，不发请求', async () => {
    const badOption = await runCli(['bookmark', 'list', '--title', 'x'])
    expect(badOption.exitCode).toBe(1)
    expect(badOption.fetchCalls).toHaveLength(0)
    const badOptionError = cliErrorPayload(badOption.stdout).error
    expect(badOptionError.message).toContain('--title')
    // 用法错误必须走 CLI_INVALID_ARGUMENT：agent 靠错误码区分「写法错」与「运行失败」。
    expect(badOptionError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(badOptionError.suggestedAction).toContain('help bookmark')

    const badCount = await runCli(['bookmark', 'get'])
    expect(badCount.exitCode).toBe(1)
    expect(badCount.fetchCalls).toHaveLength(0)
    const badCountError = cliErrorPayload(badCount.stdout).error
    expect(badCountError.message).toContain('expects 1 argument')
    expect(badCountError.code).toBe('CLI_INVALID_ARGUMENT')
    expect(badCountError.suggestedAction).toContain('help bookmark')
  })

  test('action 非法时报错并列出支持的 action', async () => {
    const result = await runCli(['bookmark', 'destroy'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain('unsupported bookmark action')
  })

  test('action 后面带 --help 打印帮助，不当成未知选项', async () => {
    const result = await runCli(['bookmark', 'list', '--help'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser bookmark list')
  })

  test('folders 支持分页参数', async () => {
    const result = await runCli(['bookmark', 'folders', '--limit', '5'], {
      ok: true,
      result: { folders: [] },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'bookmark',
      args: { action: 'folders', limit: 5 },
    })
  })
})
