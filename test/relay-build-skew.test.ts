import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { compareRelayBuilds, type BuildInfo } from '../src/core/build-info.js'
import { annotateRelayBuildMismatch } from '../src/cli/relay-build-skew.js'
import { formatStatusSummary } from '../src/cli/commands/server.js'
import { createRuntime } from '../src/node/runtime.js'
import {
  createRelayFetchHandler,
  createUploadRoutes,
  type RelaySocketData,
} from '../src/server/routes.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

const CLI_BUILD: BuildInfo = {
  version: '0.1.7',
  commit: 'a458338',
  buildTime: '2026-12-01T02:13:16.000Z',
}

const RELAY_OLD_BUILD: BuildInfo = {
  version: '0.1.7',
  commit: 'b123456',
  buildTime: '2026-11-15T02:13:16.000Z',
}

const GENERIC_SUGGESTION =
  "See 'autobrowser help <command>' for usage or run 'autobrowser command list'."
const OLD_RELAY_ERROR = {
  message: 'unsupported command',
  code: 'INVALID_COMMAND_ARGS',
  retryable: false,
  details: { reason: 'unsupported command', command: 'notification' },
  suggestedAction: GENERIC_SUGGESTION,
}

function buildInfo(
  version: string | null,
  commit: string | null,
  buildTime: string | null = '2026-11-15T02:13:16.000Z',
): BuildInfo {
  return { version, commit, buildTime }
}

function errorDetails(payload: unknown): Record<string, unknown> {
  const record = payload as Record<string, unknown>
  const error = record.error as Record<string, unknown>
  return error.details as Record<string, unknown>
}

describe('compareRelayBuilds', () => {
  test('treats same version and same commit as consistent, ignoring buildTime', () => {
    expect(
      compareRelayBuilds(
        buildInfo('0.1.7', 'a458338', '2026-12-01T02:13:16.000Z'),
        buildInfo('0.1.7', 'a458338', '2026-11-15T02:13:16.000Z'),
      ),
    ).toEqual({
      consistent: true,
      reason: null,
      cli: '0.1.7',
      relay: '0.1.7',
      hint: null,
    })
  })

  test('flags same-version commit mismatches and points at server restart', () => {
    const skew = compareRelayBuilds(CLI_BUILD, RELAY_OLD_BUILD)

    expect(skew.consistent).toBe(false)
    expect(skew.reason).toBe('commit')
    expect(skew.cli).toBe('0.1.7')
    expect(skew.relay).toBe('0.1.7')
    expect(skew.hint).toContain('a458338')
    expect(skew.hint).toContain('b123456')
    expect(skew.hint).toContain('server restart')
    expect(skew.hint).toContain('unsupported command')
    expect(skew.hint).toContain('extension reload')
    expect(skew.hint).toContain('does not restart')
  })

  test('flags version mismatches with both versions and commits', () => {
    const skew = compareRelayBuilds(buildInfo('0.1.7', 'a458338'), buildInfo('0.1.5', 'c999999'))

    expect(skew.consistent).toBe(false)
    expect(skew.reason).toBe('version')
    expect(skew.cli).toBe('0.1.7')
    expect(skew.relay).toBe('0.1.5')
    expect(skew.hint).toContain('0.1.7')
    expect(skew.hint).toContain('0.1.5')
    expect(skew.hint).toContain('a458338')
    expect(skew.hint).toContain('c999999')
    expect(skew.hint).toContain('autobrowser server restart')
  })

  test('stays inconclusive when either side lacks a version', () => {
    const missing = compareRelayBuilds(buildInfo('0.1.7', 'a458338'), buildInfo(null, null))
    expect(missing.consistent).toBeNull()
    expect(missing.reason).toBeNull()
    expect(missing.hint).toBeNull()

    expect(
      compareRelayBuilds(buildInfo(null, null), buildInfo('0.1.7', null)).consistent,
    ).toBeNull()
  })

  test('does not guess a commit mismatch when the old relay has no commit', () => {
    const skew = compareRelayBuilds(buildInfo('0.1.7', 'a458338'), buildInfo('0.1.7', null))
    expect(skew.consistent).toBe(true)
    expect(skew.reason).toBeNull()
    expect(skew.hint).toBeNull()
  })

  test('never uses buildTime to decide whether CLI and relay match', () => {
    const skew = compareRelayBuilds(
      buildInfo('0.1.7', 'a458338', '2026-12-01T02:13:16.000Z'),
      buildInfo('0.1.7', 'a458338', '2026-11-15T02:13:16.000Z'),
    )
    expect(skew.consistent).toBe(true)
  })
})

describe('annotateRelayBuildMismatch', () => {
  test('rewrites an INVALID_COMMAND_ARGS rejection when CLI and relay builds differ', () => {
    const payload = { ok: false, error: { ...OLD_RELAY_ERROR } }
    const annotated = annotateRelayBuildMismatch(payload, CLI_BUILD, RELAY_OLD_BUILD)

    expect(annotated).not.toBe(payload)
    expect(annotated.error?.code).toBe('INVALID_COMMAND_ARGS')
    expect(annotated.error?.retryable).toBe(false)
    expect(annotated.error?.message).toContain('unsupported command')
    expect(annotated.error?.message).toContain('background relay is running a different build')
    expect(annotated.error?.message).toContain('b123456')
    expect(annotated.error?.message).toContain('a458338')
    expect(annotated.error?.suggestedAction).toContain('autobrowser server restart')
    expect(annotated.error?.suggestedAction).not.toBe(GENERIC_SUGGESTION)

    const details = errorDetails(annotated)
    expect(details.reason).toBe('unsupported command')
    expect(details.command).toBe('notification')
    expect(details.relayVersionSkew).toMatchObject({
      consistent: false,
      reason: 'commit',
      cli: '0.1.7',
      relay: '0.1.7',
    })
  })

  test('replaces non-record details with only relayVersionSkew', () => {
    const payload = {
      ok: false,
      error: { ...OLD_RELAY_ERROR, details: ['not', 'a', 'plain', 'object'] },
    }
    const annotated = annotateRelayBuildMismatch(payload, CLI_BUILD, RELAY_OLD_BUILD)

    const details = errorDetails(annotated)
    expect(Object.keys(details)).toEqual(['relayVersionSkew'])
    expect(details.relayVersionSkew).toMatchObject({ consistent: false, reason: 'commit' })
  })

  test('returns the original object for other errors, successes and consistent builds', () => {
    const otherError = {
      ok: false,
      error: { ...OLD_RELAY_ERROR, code: 'ELEMENT_NOT_FOUND' },
    }
    expect(annotateRelayBuildMismatch(otherError, CLI_BUILD, RELAY_OLD_BUILD)).toBe(otherError)

    const success = { ok: true, result: { done: true } }
    expect(annotateRelayBuildMismatch(success, CLI_BUILD, RELAY_OLD_BUILD)).toBe(success)

    const sameBuild = { ok: false, error: { ...OLD_RELAY_ERROR } }
    expect(annotateRelayBuildMismatch(sameBuild, CLI_BUILD, CLI_BUILD)).toBe(sameBuild)

    const unknownRelayBuild = { ok: false, error: { ...OLD_RELAY_ERROR } }
    expect(annotateRelayBuildMismatch(unknownRelayBuild, CLI_BUILD, buildInfo(null, null))).toBe(
      unknownRelayBuild,
    )
  })
})

describe('connection flow relay build mismatch annotation', () => {
  test('successful commands do not fetch /status or read CLI build info', async () => {
    let cliReadCalls = 0
    const result = await runCli(
      ['get', 'title'],
      { ok: true, result: 'Example' },
      {
        dependencies: {
          readCliBuildInfo: async () => {
            cliReadCalls += 1
            return CLI_BUILD
          },
        },
      },
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(String(result.fetchCalls[0]!.url)).toEndWith('/command')
    expect(cliReadCalls).toBe(0)
  })

  test('rewrites INVALID_COMMAND_ARGS on a local relay with a stale build without replaying', async () => {
    let commandCalls = 0
    let statusCalls = 0
    const result = await runCli(['notification', 'list'], undefined, {
      dependencies: { readCliBuildInfo: async () => CLI_BUILD },
      fetchImpl: async (url) => {
        if (String(url).endsWith('/status')) {
          statusCalls += 1
          return Response.json({
            token: 'live-token',
            relayPort: 57978,
            ipcPort: 57979,
            buildInfo: RELAY_OLD_BUILD,
          })
        }
        if (String(url).endsWith('/command')) {
          commandCalls += 1
          return Response.json({ ok: false, error: OLD_RELAY_ERROR })
        }
        throw new Error(`unexpected URL: ${String(url)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    expect(commandCalls).toBe(1)
    expect(statusCalls).toBe(1)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.code).toBe('INVALID_COMMAND_ARGS')
    expect(payload.error.message).toContain('unsupported command')
    expect(payload.error.message).toContain('background relay is running a different build')
    expect(payload.error.suggestedAction).toContain('autobrowser server restart')
    expect(errorDetails(payload).relayVersionSkew).toMatchObject({
      consistent: false,
      reason: 'commit',
    })
  })

  test('keeps the original rejection when the relay build matches the CLI build', async () => {
    let commandCalls = 0
    let statusCalls = 0
    const result = await runCli(['notification', 'list'], undefined, {
      dependencies: { readCliBuildInfo: async () => CLI_BUILD },
      fetchImpl: async (url) => {
        if (String(url).endsWith('/status')) {
          statusCalls += 1
          return Response.json({
            token: 'live-token',
            relayPort: 57978,
            ipcPort: 57979,
            buildInfo: CLI_BUILD,
          })
        }
        if (String(url).endsWith('/command')) {
          commandCalls += 1
          return Response.json({ ok: false, error: OLD_RELAY_ERROR })
        }
        throw new Error(`unexpected URL: ${String(url)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    expect(commandCalls).toBe(1)
    expect(statusCalls).toBe(1)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.message).toBe(OLD_RELAY_ERROR.message)
    expect(payload.error.suggestedAction).toBe(GENERIC_SUGGESTION)
    expect(errorDetails(payload)).toEqual(OLD_RELAY_ERROR.details)
  })

  test('does not annotate or probe /status for a non-local server', async () => {
    let commandCalls = 0
    const result = await runCli(
      ['--server', 'http://127.0.0.1:3000', '--ipc-port', '3001', 'notification', 'list'],
      undefined,
      {
        dependencies: { readCliBuildInfo: async () => CLI_BUILD },
        fetchImpl: async (url) => {
          if (String(url).endsWith('/command')) {
            commandCalls += 1
            return Response.json({ ok: false, error: OLD_RELAY_ERROR })
          }
          throw new Error(`unexpected URL: ${String(url)}`)
        },
      },
    )

    expect(result.exitCode).toBe(1)
    expect(commandCalls).toBe(1)
    expect(result.fetchCalls).toHaveLength(1)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.suggestedAction).toBe(GENERIC_SUGGESTION)
    expect(errorDetails(payload)).toEqual(OLD_RELAY_ERROR.details)
  })

  test('local argument validation failures are never annotated or probed', async () => {
    const result = await runCli(['cdp', 'Runtime.disable'], undefined, {
      dependencies: { readCliBuildInfo: async () => CLI_BUILD },
    })

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.code).toBe('INVALID_COMMAND_ARGS')
    expect(payload.error.suggestedAction).not.toContain('server restart')
  })
})

describe('status summary relay skew', () => {
  const baseStatus = {
    relayPort: 57978,
    ipcPort: 57979,
    extensionConnected: true,
    snapshot: { tabs: [] },
  }

  test('prints relay mismatch and warning hint when relayVersionSkew is inconsistent', () => {
    const summary = formatStatusSummary({
      ...baseStatus,
      relayVersionSkew: {
        consistent: false,
        reason: 'version',
        cli: '0.1.7',
        relay: '0.1.5',
        hint: "Run 'autobrowser server restart' to load the current build.",
      },
    })

    expect(summary).toContain('relay version: CLI 0.1.7 != relay 0.1.5')
    expect(summary).toContain("warning: Run 'autobrowser server restart'")
  })

  test('prints same-version commit skew for the relay without an identical version inequality', () => {
    const summary = formatStatusSummary({
      ...baseStatus,
      relayVersionSkew: {
        consistent: false,
        reason: 'commit',
        cli: '0.1.7',
        relay: '0.1.7',
        hint: 'CLI a458338, relay b123456.',
      },
    })

    expect(summary).toContain('relay version: same 0.1.7, different commits')
    expect(summary).not.toContain('relay version: CLI 0.1.7 != relay 0.1.7')
    expect(summary).toContain('warning: CLI a458338, relay b123456.')
  })

  test('stays quiet when relayVersionSkew is absent or consistent', () => {
    expect(formatStatusSummary(baseStatus)).not.toContain('relay version:')
    expect(formatStatusSummary(baseStatus)).not.toContain('warning:')

    const consistent = formatStatusSummary({
      ...baseStatus,
      relayVersionSkew: {
        consistent: true,
        reason: null,
        cli: '0.1.7',
        relay: '0.1.7',
        hint: null,
      },
    })
    expect(consistent).not.toContain('relay version:')
    expect(consistent).not.toContain('warning:')
  })
})

describe('runtime build info snapshot', () => {
  const tempDirs: string[] = []
  const runtimes: Array<Awaited<ReturnType<typeof createRuntime>>> = []

  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) {
      runtime.detachExtension()
      await runtime.persist()
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  test('runtime.snapshot() and /status expose top-level buildInfo without leaking the token', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-relay-build-info-'))
    tempDirs.push(homeDir)
    const runtime = await createRuntime({ homeDir })
    runtimes.push(runtime)

    const snapshot = runtime.snapshot()
    expect(Object.keys(snapshot.buildInfo).sort()).toEqual(['buildTime', 'commit', 'version'])
    for (const value of Object.values(snapshot.buildInfo)) {
      expect(value === null || typeof value === 'string').toBe(true)
    }

    const handler = createRelayFetchHandler({
      runtime,
      uploadRoutes: createUploadRoutes(runtime),
    })
    const response = await handler(
      new Request('http://127.0.0.1:57978/status', { headers: { host: '127.0.0.1:57978' } }),
      stub<Bun.Server<RelaySocketData>>({ port: 57978 }),
    )
    expect(response?.status).toBe(200)
    const status = (await response?.json()) as Record<string, unknown>
    expect(status.buildInfo).toEqual(snapshot.buildInfo)
    expect(status.token).toBeUndefined()
  })
})

describe('version and doctor relay build display', () => {
  const extensionInfo = {
    extensionId: 'test-extension',
    version: '0.1.5',
    buildTime: '2026-11-15T02:13:16.000Z',
    commit: 'a458338',
    userAgent: 'test-browser',
  }

  test('version --json includes relay build info and text prints the relay line only when present', async () => {
    const relayBuild = {
      version: '0.1.5',
      commit: 'a458338',
      buildTime: '2026-11-15T02:13:16.000Z',
    }
    const statusWithRelay = {
      relayPort: 57978,
      ipcPort: 57979,
      extensionConnected: true,
      buildInfo: relayBuild,
      snapshot: { extension: { extensionId: 'test-extension', version: '0.1.5' }, tabs: [] },
    }
    const fetchImpl = async (url: string) =>
      url.endsWith('/status')
        ? Response.json(statusWithRelay)
        : Response.json({ ok: true, result: extensionInfo })

    const json = await runCli(
      ['--json', '--server', 'http://127.0.0.1:3000', 'version'],
      undefined,
      { fetchImpl },
    )
    expect(json.exitCode).toBe(0)
    const payload = JSON.parse(json.stdout)
    expect(payload.result.relay).toEqual(relayBuild)
    expect(payload.result.relayVersionSkew).toMatchObject({
      consistent: null,
      reason: null,
      hint: null,
    })

    const text = await runCli(['--server', 'http://127.0.0.1:3000', 'version'], undefined, {
      fetchImpl,
    })
    expect(text.stdout).toContain('relay 0.1.5 (a458338) built 2026-11-15T02:13:16.000Z')

    const withoutBuildInfo = await runCli(
      ['--server', 'http://127.0.0.1:3000', 'version'],
      undefined,
      {
        fetchImpl: async (url: string) =>
          url.endsWith('/status')
            ? Response.json({ ...statusWithRelay, buildInfo: undefined })
            : Response.json({ ok: true, result: extensionInfo }),
      },
    )
    expect(withoutBuildInfo.stdout).not.toContain('relay ')
  })

  test('doctor warns about relay build skew without failing the whole check', async () => {
    const status = {
      relayPort: 57978,
      ipcPort: 57979,
      extensionConnected: true,
      relayVersionSkew: {
        consistent: false,
        reason: 'commit',
        cli: '0.1.7',
        relay: '0.1.7',
        hint: "Run 'autobrowser server restart' to load the current build.",
      },
      snapshot: {
        extension: { extensionId: 'test-extension', version: '0.1.7' },
        tabs: [
          {
            id: 11,
            handle: 't11',
            title: 'Example',
            url: 'https://example.com',
            active: true,
            pinned: false,
            status: 'complete',
            windowId: 1,
          },
        ],
        activeTabId: 11,
        targetTabId: 11,
      },
    }

    const text = await runCli(['doctor'], status)
    expect(text.exitCode).toBe(0)
    expect(text.stdout).toMatch(/relay\s+warn\s+same 0\.1\.7, different commits/)
    expect(text.stdout).toContain('autobrowser server restart')

    const json = await runCli(['--json', 'doctor'], status)
    expect(json.exitCode).toBe(0)
    const payload = JSON.parse(json.stdout)
    const relayCheck = (payload.result.checks as Array<Record<string, unknown>>).find(
      (check) => check.name === 'relay',
    )
    expect(relayCheck).toMatchObject({
      status: 'warn',
      suggestedAction: "Run 'autobrowser server restart' to load the current build.",
    })
  })
})
