import { describe, expect, test } from 'bun:test'
import { runCli, withCliEnv } from './command-line-test-utils.js'

interface CapturedRequest {
  command: string
  args: Record<string, unknown>
}

async function runCommandList(
  argv: string[],
  options: { envWorkspace?: string | null } = {},
): Promise<{
  exitCode: number | void
  requests: CapturedRequest[]
  stdout: string
}> {
  const envWorkspace = options.envWorkspace === undefined ? 'off' : options.envWorkspace
  return await withCliEnv({ workspace: envWorkspace }, async () => {
    const result = await runCli(
      ['--json', '--server', 'http://127.0.0.1:3000', ...argv],
      { ok: true, result: { commands: [], total: 0 } },
      { preserveWorkspaceEnv: true },
    )
    return {
      exitCode: result.exitCode,
      requests: result.fetchCalls.map((call) => call.body as CapturedRequest),
      stdout: result.stdout,
    }
  })
}

describe('cli command list options', () => {
  test('forwards sort and for-tab to the extension', async () => {
    const { exitCode, requests } = await runCommandList([
      'command',
      'list',
      '--sort',
      'newest',
      '--for-tab',
      't2',
      '--limit',
      '5',
    ])

    expect(exitCode).toBe(0)
    expect(requests).toEqual([
      {
        command: 'command',
        args: { action: 'list', sort: 'newest', forTab: 't2', limit: 5 },
      },
    ])
  })

  test('forwards an explicit for-workspace filter', async () => {
    const { exitCode, requests } = await runCommandList([
      'command',
      'list',
      '--for-workspace',
      'ws-b',
    ])

    expect(exitCode).toBe(0)
    expect(requests).toEqual([
      { command: 'command', args: { action: 'list', forWorkspace: 'ws-b' } },
    ])
  })

  test('scopes the list to an explicitly selected global workspace', async () => {
    const { exitCode, requests } = await runCommandList(['--workspace', 'ws-a', 'command', 'list'])

    expect(exitCode).toBe(0)
    expect(requests).toEqual([
      {
        command: 'command',
        args: { action: 'list', workspace: 'ws-a', forWorkspace: 'ws-a' },
      },
    ])
  })

  test('keeps the default oldest-first list unchanged', async () => {
    const { exitCode, requests } = await runCommandList(['command', 'list'])

    expect(exitCode).toBe(0)
    expect(requests).toEqual([{ command: 'command', args: { action: 'list' } }])
  })

  test('does not filter by the default automatic workspace', async () => {
    const { exitCode, requests } = await runCommandList(['command', 'list'], {
      envWorkspace: null,
    })

    expect(exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.command).toBe('command')
    expect(requests[0]?.args.action).toBe('list')
    // auto 仍会注入 workspace 供目标隔离，但不能因此收窄历史
    expect(requests[0]?.args.workspace).toBeString()
    expect(requests[0]?.args).not.toHaveProperty('forWorkspace')
    // 进程级慢用例：auto workspace 需要解析调用方进程树（Windows 下会冷启动 PowerShell），
    // 默认 5s 在负载下会误杀，显式给 30s 预算。
  }, 30_000)

  test('filters by an explicitly configured workspace environment variable', async () => {
    const { exitCode, requests } = await runCommandList(['command', 'list'], {
      envWorkspace: 'ws-env',
    })

    expect(exitCode).toBe(0)
    expect(requests).toEqual([
      {
        command: 'command',
        args: { action: 'list', workspace: 'ws-env', forWorkspace: 'ws-env' },
      },
    ])
  })

  test('rejects an unsupported sort value before contacting the extension', async () => {
    const { exitCode, requests, stdout } = await runCommandList([
      'command',
      'list',
      '--sort',
      'latest',
    ])

    expect(exitCode).toBe(1)
    expect(requests).toHaveLength(0)
    expect(stdout).toContain('unsupported command list sort')
  })

  test('rejects an unknown list option', async () => {
    const { exitCode, requests, stdout } = await runCommandList(['command', 'list', '--unknown'])

    expect(exitCode).toBe(1)
    expect(requests).toHaveLength(0)
    expect(stdout).toContain('unsupported command list option')
  })
})
