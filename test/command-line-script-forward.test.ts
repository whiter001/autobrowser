import { describe, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('cli script command forwarding', () => {
  test('documents script help output', async () => {
    const scriptHelp = await runCli(['help', 'script'])
    expect(scriptHelp.exitCode).toBe(0)
    expect(scriptHelp.stdout).toContain('autobrowser script <add|list|remove>')
    expect(scriptHelp.stdout).toContain(
      'autobrowser script add [--global] [--stdin|--file <path>|--base64] [--tab <id|tN>] <source>',
    )
    expect(scriptHelp.stdout).toContain('autobrowser script remove <id|--all>')
    expect(scriptHelp.stdout).toContain('--global 与 --tab 互斥')
  })

  test('forwards script add with a positional source', async () => {
    const result = await runCli(['script', 'add', 'window.__injected = true'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true' },
    })
  })

  test('forwards --global as a boolean and keeps it out of the script source', async () => {
    const result = await runCli(['script', 'add', '--global', 'window.__injected = true'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', global: true },
    })
  })

  test('forwards the root --tab target for script add', async () => {
    const result = await runCli(['script', 'add', '--tab', 't3', 'window.__injected = true'])

    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', tabId: 't3' },
    })
  })

  test('rejects --global together with --tab before reading the source or sending a request', async () => {
    // 静默忽略 --tab 会让调用方以为只注册了某个 tab，实际是全量注入
    const result = await runCli([
      'script',
      'add',
      '--global',
      '--tab',
      't3',
      'window.__injected = true',
    ])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toEqual([])
    // 参数错误走统一 JSON 出口（stdout），与成功响应同一位置
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'cannot combine --global with --tab',
    )

    // 冲突先于源码读取：不存在的 --file 也必须报参数冲突，而不是 ENOENT
    const fromMissingFile = await runCli([
      'script',
      'add',
      '--global',
      '--tab',
      't3',
      '--file',
      path.join(os.tmpdir(), 'autobrowser-missing-init-script.js'),
    ])
    expect(fromMissingFile.exitCode).toBe(1)
    expect(fromMissingFile.fetchCalls).toEqual([])
    expect(cliErrorPayload(fromMissingFile.stdout).error.message).toContain(
      'cannot combine --global with --tab',
    )
  })

  test('forwards script add reading the source from --file and --base64', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-script-'))
    const scriptPath = path.join(tempDir, 'init.js')
    await writeFile(scriptPath, 'window.__fromFile = 1\n', 'utf8')

    const fromFile = await runCli(['script', 'add', '--file', scriptPath])
    expect(fromFile.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'add', source: 'window.__fromFile = 1' },
    })

    const fromBase64 = await runCli([
      'script',
      'add',
      '--base64',
      Buffer.from('window.__b64 = 2', 'utf8').toString('base64'),
    ])
    expect(fromBase64.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'add', source: 'window.__b64 = 2' },
    })
  })

  test('forwards script list and remove without any tab target', async () => {
    const listed = await runCli(['script', 'list'])
    expect(listed.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'list' },
    })

    const listedWithTabFlag = await runCli(['script', 'list', '--tab', 't3'])
    expect(listedWithTabFlag.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'list' },
    })

    const removed = await runCli(['script', 'remove', 'script_abc'])
    expect(removed.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'remove', id: 'script_abc' },
    })

    const removedAll = await runCli(['script', 'remove', '--all'])
    expect(removedAll.fetchCalls[0]!.body).toEqual({
      command: 'script',
      args: { action: 'remove', all: true },
    })
  })
})
