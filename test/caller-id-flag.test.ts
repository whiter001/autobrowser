import { describe, expect, test } from 'bun:test'
import { resolveAutomaticWorkspaceId } from '../src/cli/caller-identity.js'
import { parseCli } from '../src/cli/flags.js'
import { resolveInvocation } from '../src/cli/invocation.js'
import { withCliEnv } from './command-line-test-utils.js'

describe('--caller-id parsing', () => {
  test('consumes the value before the command and leaves command args untouched', () => {
    const parsed = parseCli(['--caller-id', 'sub-a', 'tab', 'list'])

    expect(parsed.flags.callerId).toBe('sub-a')
    expect(parsed.args).toEqual(['tab', 'list'])
  })

  test('trims the value and rejects an empty caller id', () => {
    expect(parseCli(['--caller-id', '  sub-a  ', 'status']).flags.callerId).toBe('sub-a')
    expect(() => parseCli(['--caller-id', '   ', 'status'])).toThrow(
      '--caller-id must not be empty',
    )
  })

  test('rejects a missing value and duplicate occurrences', () => {
    expect(() => parseCli(['--caller-id'])).toThrow('missing value for --caller-id')
    expect(() => parseCli(['--caller-id', 'sub-a', '--caller-id', 'sub-b', 'status'])).toThrow(
      'duplicate option: --caller-id',
    )
  })

  test('is not consumed as a global flag after the command name', () => {
    const parsed = parseCli(['status', '--caller-id', 'sub-a'])

    expect(parsed.flags.callerId).toBeNull()
    expect(parsed.args).toEqual(['status', '--caller-id', 'sub-a'])
  })
})

describe('--caller-id resolves the workspace', () => {
  test('derives the same workspace as resolveAutomaticWorkspaceId with the same caller id', async () => {
    const expected = await resolveAutomaticWorkspaceId({ callerId: 'sub-a' })
    const invocation = await resolveInvocation(['--caller-id', 'sub-a', 'tab', 'list'])

    expect(invocation.args).toEqual(['tab', 'list'])
    expect(invocation.flags.workspace).toBe(expected)
    expect(invocation.flags.workspace).toMatch(/^ws_[0-9a-f]{32}$/)
    expect(invocation.flags.workspaceExplicitlySet).toBe(true)
  })

  test('is stable for the same caller id and distinct across caller ids', async () => {
    const first = await resolveInvocation(['--caller-id', 'sub-a', 'snapshot'])
    const second = await resolveInvocation(['--caller-id', 'sub-a', 'snapshot'])
    const other = await resolveInvocation(['--caller-id', 'sub-b', 'snapshot'])

    expect(first.flags.workspace).toBe(second.flags.workspace)
    expect(first.flags.workspace).not.toBe(other.flags.workspace)
  })

  test('takes precedence over AUTOBROWSER_CALLER_ID and AUTOBROWSER_WORKSPACE', async () => {
    const expected = await resolveAutomaticWorkspaceId({ callerId: 'sub-a' })
    await withCliEnv(
      { workspace: 'env-workspace', env: { AUTOBROWSER_CALLER_ID: 'env-caller' } },
      async () => {
        const invocation = await resolveInvocation(['--caller-id', 'sub-a', 'snapshot'])

        expect(invocation.flags.workspace).toBe(expected)
        expect(invocation.flags.workspaceExplicitlySet).toBe(true)
      },
    )
  })

  test('overrides AUTOBROWSER_WORKSPACE=off', async () => {
    const expected = await resolveAutomaticWorkspaceId({ callerId: 'sub-a' })
    await withCliEnv({ workspace: 'off' }, async () => {
      const invocation = await resolveInvocation(['--caller-id', 'sub-a', 'snapshot'])

      expect(invocation.flags.workspace).toBe(expected)
      expect(invocation.flags.workspaceExplicitlySet).toBe(true)
    })
  })

  test('resolves on help and version paths without querying the process tree', async () => {
    const seen: Array<{ callerId?: string } | undefined> = []
    const resolveWorkspace = async (options?: { callerId?: string }): Promise<string> => {
      seen.push(options)
      return `ws_${'a'.repeat(32)}`
    }

    const version = await resolveInvocation(['--caller-id', 'sub-a', 'version'], {
      resolveAutomaticWorkspaceId: resolveWorkspace,
    })
    const help = await resolveInvocation(['--caller-id', 'sub-a', '--help'], {
      resolveAutomaticWorkspaceId: resolveWorkspace,
    })

    expect(version.flags.workspace).toBe(`ws_${'a'.repeat(32)}`)
    expect(help.flags.workspace).toBe(`ws_${'a'.repeat(32)}`)
    expect(seen).toEqual([{ callerId: 'sub-a' }, { callerId: 'sub-a' }])
  })
})

describe('--caller-id conflicts', () => {
  test('rejects --caller-id combined with an explicit --workspace', async () => {
    await expect(
      resolveInvocation(['--caller-id', 'sub-a', '--workspace', 'ai-a', 'snapshot']),
    ).rejects.toThrow('--caller-id cannot be combined with --workspace')
  })

  test('rejects --caller-id combined with --no-workspace', async () => {
    await expect(
      resolveInvocation(['--caller-id', 'sub-a', '--no-workspace', 'snapshot']),
    ).rejects.toThrow('--caller-id cannot be combined with --no-workspace')
  })

  test('rejects --caller-id with non-Chromium engines', async () => {
    for (const engine of ['firefox', 'webkit']) {
      await expect(
        resolveInvocation(['--caller-id', 'sub-a', '--engine', engine, 'snapshot']),
      ).rejects.toThrow('only supported by the Chromium extension')
    }
  })
})
