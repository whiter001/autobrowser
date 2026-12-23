import { describe, expect, test } from 'bun:test'
import { resolveInvocation } from '../src/cli/invocation.js'
import { cliErrorPayload, runCli, withCliEnv } from './command-line-test-utils.js'

/** 临时改写 AUTOBROWSER_WORKSPACE；runCli 保持 preserveWorkspaceEnv 时才不会被测试工具覆盖。 */
function withWorkspaceEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  return withCliEnv({ workspace: value ?? null }, run)
}

function withCallerId<T>(callerId: string, run: () => Promise<T>): Promise<T> {
  return withCliEnv({ env: { AUTOBROWSER_CALLER_ID: callerId } }, run)
}

describe('workspace CLI context', () => {
  test('forwards an explicit workspace to page commands', async () => {
    const result = await runCli(['--workspace', 'ai-a', 'snapshot'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'snapshot',
      args: { workspace: 'ai-a', responseFormat: 'concise' },
    })
  })

  test('routes attach, detach and workspace release', async () => {
    const attached = await runCli(['--workspace', 'ai-a', 'tab', 'attach', 't12', '--readonly'])
    expect(attached.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't12', readonly: true },
    })

    const detached = await runCli(['--workspace', 'ai-a', 'tab', 'detach', 't12'])
    expect(detached.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.detach',
      args: { workspace: 'ai-a', handle: 't12' },
    })

    const released = await runCli(['--workspace', 'ai-a', 'workspace', 'release', 'ai-old'])
    expect(released.fetchCalls[0]!.body).toMatchObject({
      command: 'workspace',
      args: { workspace: 'ai-a', action: 'release', workspaceId: 'ai-old' },
    })
  })

  test('routes tab mark/unmark and workspace finish', async () => {
    const marked = await runCli(['--workspace', 'ai-a', 'tab', 'mark', 't12', 'deliverable'])
    expect(marked.exitCode).toBe(0)
    expect(marked.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.mark',
      args: { workspace: 'ai-a', handle: 't12', mode: 'deliverable' },
    })

    const handoff = await runCli(['--workspace', 'ai-a', 'tab', 'mark', 't12', 'handoff'])
    expect(handoff.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.mark',
      args: { workspace: 'ai-a', handle: 't12', mode: 'handoff' },
    })

    const unmarked = await runCli(['--workspace', 'ai-a', 'tab', 'unmark', 't12'])
    expect(unmarked.fetchCalls[0]!.body).toMatchObject({
      command: 'tab.unmark',
      args: { workspace: 'ai-a', handle: 't12' },
    })

    const finished = await runCli(['--workspace', 'ai-a', 'workspace', 'finish'])
    expect(finished.fetchCalls[0]!.body).toMatchObject({
      command: 'workspace',
      args: { workspace: 'ai-a', action: 'finish' },
    })
  })

  test('rejects an invalid tab mark mode or extra arguments before dispatch', async () => {
    for (const argv of [
      ['tab', 'mark', 't1'],
      ['tab', 'mark', 't1', 'maybe'],
      ['tab', 'mark', 't1', 'deliverable', 'extra'],
      ['tab', 'unmark'],
      ['tab', 'unmark', 't1', 'extra'],
      ['workspace', 'finish', 'extra'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('open creates a workspace target while goto keeps navigation semantics', async () => {
    const opened = await runCli(['--workspace', 'ai-a', 'open', 'https://example.com'])
    expect(opened.fetchCalls[0]!.body).toMatchObject({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://example.com' },
    })

    const navigated = await runCli(['--workspace', 'ai-a', 'goto', 'https://example.com'])
    expect(navigated.fetchCalls[0]!.body).toMatchObject({ command: 'goto' })
  })

  test('open honors an explicit --tab handle instead of targeting the workspace default', async () => {
    const opened = await runCli([
      '--workspace',
      'ai-a',
      'open',
      'https://example.com',
      '--tab',
      't12',
    ])
    expect(opened.exitCode).toBe(0)
    expect(opened.fetchCalls[0]!.body).toMatchObject({
      command: 'open',
      args: { workspace: 'ai-a', url: 'https://example.com', tabId: 't12' },
    })

    // batch 步骤同样继承根级 --tab，open 不再被当成无目标命令
    const steps = JSON.stringify([
      { command: 'open', args: { url: 'https://example.com' } },
      { command: 'snapshot', args: {} },
    ])
    const batched = await runCli(['--tab', 't12', 'batch', steps])
    expect(batched.exitCode).toBe(0)
    const sentSteps = (
      batched.fetchCalls[0]!.body?.args as {
        steps?: Array<{ command: string; args: Record<string, unknown> }>
      }
    )?.steps
    expect(sentSteps?.[0]?.args.tabId).toBe('t12')
  })

  test('auto mode derives a stable workspace from the injected caller identity', async () => {
    await withCallerId('workspace-cli-test', async () => {
      const first = await withWorkspaceEnv('auto', () =>
        runCli(['workspace', 'current'], undefined, { preserveWorkspaceEnv: true }),
      )
      const second = await withWorkspaceEnv('auto', () =>
        runCli(['workspace', 'current'], undefined, { preserveWorkspaceEnv: true }),
      )
      const firstWorkspace = first.fetchCalls[0]!.body?.args?.workspace
      expect(firstWorkspace).toMatch(/^ws_[0-9a-f]{32}$/)
      expect(second.fetchCalls[0]!.body?.args?.workspace).toBe(firstWorkspace)
    })
  })

  test('defaults to auto mode when neither the flag nor the env var is set', async () => {
    await withCallerId('workspace-cli-default', async () => {
      const first = await withWorkspaceEnv(undefined, () =>
        runCli(['snapshot'], undefined, { preserveWorkspaceEnv: true }),
      )
      // 空环境变量等同未设置，仍走默认 auto
      const second = await withWorkspaceEnv('', () =>
        runCli(['snapshot'], undefined, { preserveWorkspaceEnv: true }),
      )

      const firstWorkspace = first.fetchCalls[0]!.body?.args?.workspace
      expect(firstWorkspace).toMatch(/^ws_[0-9a-f]{32}$/)
      expect(second.fetchCalls[0]!.body?.args?.workspace).toBe(firstWorkspace)
    })
  })

  test('--no-workspace disables workspace even when the env var says auto', async () => {
    const result = await withWorkspaceEnv('auto', () =>
      runCli(['--no-workspace', 'snapshot'], undefined, { preserveWorkspaceEnv: true }),
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).not.toHaveProperty('workspace')
  })

  test('AUTOBROWSER_WORKSPACE=off disables workspace case-insensitively', async () => {
    const result = await withWorkspaceEnv('OFF', () =>
      runCli(['snapshot'], undefined, { preserveWorkspaceEnv: true }),
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).not.toHaveProperty('workspace')
  })

  test('rejects --no-workspace combined with --workspace before dispatching', async () => {
    const result = await runCli(['--workspace', 'ai-a', '--no-workspace', 'snapshot'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
  })

  test('an explicit workspace overrides AUTOBROWSER_WORKSPACE=off', async () => {
    const result = await withWorkspaceEnv('off', () =>
      runCli(['--workspace', 'ai-a', 'snapshot'], undefined, { preserveWorkspaceEnv: true }),
    )

    expect(result.fetchCalls[0]!.body).toMatchObject({
      command: 'snapshot',
      args: { workspace: 'ai-a' },
    })
  })

  test('does not enable the default workspace for WebDriver engines', async () => {
    await withCallerId('workspace-cli-firefox', async () => {
      const invocation = await withWorkspaceEnv(undefined, () =>
        resolveInvocation(['--engine', 'firefox', 'snapshot']),
      )
      expect(invocation.flags.workspace).toBeNull()

      // 显式 workspace 在 WebDriver 下保持原来的报错行为
      await expect(
        resolveInvocation(['--engine', 'firefox', '--workspace', 'ai-a', 'snapshot']),
      ).rejects.toThrow('only supported by the Chromium extension')
    })
  })

  test('rejects an invalid workspace id before dispatch', async () => {
    const result = await runCli(['--workspace', 'not valid', 'snapshot'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('invalid workspace id')
  })

  test('help and version paths skip automatic identity resolution', async () => {
    let resolveCalls = 0
    const resolveWorkspace = async (): Promise<string> => {
      resolveCalls += 1
      return `ws_${'a'.repeat(32)}`
    }

    // 覆盖根 help、version 速记、命令名 help 与各命令的 --help 旗标
    for (const argv of [
      [],
      ['version'],
      ['--version'],
      ['help'],
      ['--help'],
      ['snapshot', '--help'],
      ['workspace', '--help'],
    ]) {
      const invocation = await withWorkspaceEnv(undefined, () =>
        resolveInvocation(argv, { resolveAutomaticWorkspaceId: resolveWorkspace }),
      )

      expect(invocation.flags.workspace).toBeNull()
    }
    expect(resolveCalls).toBe(0)

    // 普通命令的默认 auto 仍然解析身份
    const page = await withWorkspaceEnv(undefined, () =>
      resolveInvocation(['snapshot'], { resolveAutomaticWorkspaceId: resolveWorkspace }),
    )
    expect(resolveCalls).toBe(1)
    expect(page.flags.workspace).toBe(`ws_${'a'.repeat(32)}`)
  })

  test('keeps explicit workspace validation on help and version paths', async () => {
    let resolveCalls = 0
    const resolveWorkspace = async (): Promise<string> => {
      resolveCalls += 1
      return `ws_${'a'.repeat(32)}`
    }

    await expect(
      withWorkspaceEnv(undefined, () =>
        resolveInvocation(['--no-workspace', '--workspace', 'ai-a', 'version']),
      ),
    ).rejects.toThrow('cannot be combined')

    await expect(
      withWorkspaceEnv(undefined, () => resolveInvocation(['--workspace', 'not valid', 'help'])),
    ).rejects.toThrow('invalid workspace id')

    await expect(
      withWorkspaceEnv(undefined, () =>
        resolveInvocation(['--engine', 'firefox', '--workspace', 'ai-a', 'version']),
      ),
    ).rejects.toThrow('only supported by the Chromium extension')

    // 显式 workspace 不走自动解析，但仍要完成规范化
    const explicit = await withWorkspaceEnv(undefined, () =>
      resolveInvocation(['--workspace', 'ai-a', 'version'], {
        resolveAutomaticWorkspaceId: resolveWorkspace,
      }),
    )
    expect(explicit.flags.workspace).toBe('ai-a')
    expect(resolveCalls).toBe(0)
  })
})

describe('workspace groups CLI', () => {
  test('status is the default mode and sends no enabled flag', async () => {
    for (const argv of [
      ['workspace', 'groups'],
      ['workspace', 'groups', 'status'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'workspace',
        args: { action: 'groups' },
      })
    }
  })

  test('on and off map to a boolean enabled flag', async () => {
    const on = await runCli(['workspace', 'groups', 'on'])
    expect(on.fetchCalls[0]!.body).toEqual({
      command: 'workspace',
      args: { action: 'groups', enabled: true },
    })

    const off = await runCli(['workspace', 'groups', 'off'])
    expect(off.fetchCalls[0]!.body).toEqual({
      command: 'workspace',
      args: { action: 'groups', enabled: false },
    })
  })

  test('works without a workspace because the switch is profile-wide', async () => {
    const result = await runCli(['--no-workspace', 'workspace', 'groups', 'off'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'workspace',
      args: { action: 'groups', enabled: false },
    })
  })

  test('rejects an invalid mode or extra arguments before dispatch', async () => {
    for (const argv of [
      ['workspace', 'groups', 'maybe'],
      ['workspace', 'groups', 'on', 'extra'],
      ['workspace', 'groups', 'status', 'extra'],
    ]) {
      const result = await runCli(argv)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })
})
