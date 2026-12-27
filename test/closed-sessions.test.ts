import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { describeErrorCode } from '../src/core/error-actions.js'
import { createSessionsDomain, type SessionsApi } from '../extension/background/sessions.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

type SessionWithId = chrome.sessions.Session & { sessionId?: string }

function makeTab(input: {
  url?: string
  title?: string
  id?: number
  windowId?: number
  sessionId?: string
}): chrome.tabs.Tab {
  return {
    index: 0,
    pinned: false,
    highlighted: false,
    windowId: input.windowId ?? 1,
    active: false,
    frozen: false,
    incognito: false,
    selected: false,
    discarded: false,
    autoDiscardable: false,
    groupId: -1,
    lastAccessed: 0,
    ...(input.url !== undefined ? { url: input.url } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.id !== undefined ? { id: input.id } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
  }
}

function makeWindow(input: {
  id?: number
  sessionId?: string
  tabs?: chrome.tabs.Tab[]
}): chrome.windows.Window {
  return {
    focused: false,
    alwaysOnTop: false,
    incognito: false,
    ...(input.id !== undefined ? { id: input.id } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.tabs !== undefined ? { tabs: input.tabs } : {}),
  }
}

function makeSession(input: {
  lastModified: number
  topSessionId?: string
  tab?: chrome.tabs.Tab
  window?: chrome.windows.Window
}): SessionWithId {
  return {
    lastModified: input.lastModified,
    ...(input.topSessionId !== undefined ? { sessionId: input.topSessionId } : {}),
    ...(input.tab !== undefined ? { tab: input.tab } : {}),
    ...(input.window !== undefined ? { window: input.window } : {}),
  }
}

function createFakeSessionsApi(
  options: {
    sessions?: SessionWithId[]
    restored?: chrome.sessions.Session
    restoreError?: unknown
  } = {},
) {
  const calls: { getRecentlyClosed: unknown[][]; restore: unknown[][] } = {
    getRecentlyClosed: [],
    restore: [],
  }
  const api: SessionsApi = {
    getRecentlyClosed: async (...args: unknown[]) => {
      calls.getRecentlyClosed.push(args)
      return options.sessions ?? []
    },
    restore: async (...args: unknown[]) => {
      calls.restore.push(args)
      if (options.restoreError !== undefined) throw options.restoreError
      return options.restored ?? { lastModified: 1_700_000_000 }
    },
  }
  return { api, calls }
}

describe('sessions domain list', () => {
  test('calls getRecentlyClosed without a filter, sorts desc and converts seconds to ISO', async () => {
    const { api, calls } = createFakeSessionsApi({
      sessions: [
        makeSession({
          lastModified: 1_700_000_000,
          topSessionId: 'older',
          tab: makeTab({ url: 'https://older.example', title: 'Older' }),
        }),
        makeSession({
          lastModified: 1_700_000_600,
          tab: makeTab({ url: 'https://newer.example', title: 'Newer', sessionId: 'tab-sid' }),
        }),
        makeSession({
          lastModified: 1_700_000_000,
          topSessionId: 'aaa',
          tab: makeTab({ url: 'https://a.example', title: 'A' }),
        }),
      ],
    })
    const domain = createSessionsDomain(api)
    const result = await domain.list({})

    expect(calls.getRecentlyClosed).toHaveLength(1)
    expect(calls.getRecentlyClosed[0]).toEqual([])
    expect(result.chromeMaxResults).toBe(25)
    expect(result.total).toBe(3)
    expect(result.sessions.map((entry) => entry.sessionId)).toEqual(['tab-sid', 'aaa', 'older'])
    expect(result.sessions[0]).toMatchObject({
      kind: 'tab',
      lastModified: 1_700_000_600,
      lastModifiedIso: new Date(1_700_000_600 * 1000).toISOString(),
      url: 'https://newer.example',
      title: 'Newer',
    })
    expect(result.sessions[1]!.lastModifiedIso).toBe('2023-11-14T22:13:20.000Z')
  })

  test('resolves sessionId from top-level then tab/window and summarizes window tabs', async () => {
    const { api } = createFakeSessionsApi({
      sessions: [
        makeSession({
          lastModified: 100,
          topSessionId: 'top-id',
          tab: makeTab({ url: 'https://top.example', title: 'Top', sessionId: 'tab-id' }),
        }),
        makeSession({
          lastModified: 90,
          tab: makeTab({ url: 'https://tab.example', title: 'Tab', sessionId: 'tab-only' }),
        }),
        makeSession({
          lastModified: 80,
          window: makeWindow({
            id: 7,
            sessionId: 'win-only',
            tabs: [
              makeTab({ url: 'https://a.example', title: 'A', sessionId: 't1' }),
              makeTab({ url: 'https://b.example', title: 'B' }),
            ],
          }),
        }),
      ],
    })
    const result = await createSessionsDomain(api).list({})

    expect(result.sessions.map((entry) => entry.sessionId)).toEqual([
      'top-id',
      'tab-only',
      'win-only',
    ])
    const windowEntry = result.sessions[2]!
    expect(windowEntry).toMatchObject({
      kind: 'window',
      windowId: 7,
      tabCount: 2,
      tabs: [
        { url: 'https://a.example', title: 'A', sessionId: 't1' },
        { url: 'https://b.example', title: 'B', sessionId: null },
      ],
    })
  })

  test('supports limit and pageIdx pagination', async () => {
    const sessions = [1, 2, 3].map((value) =>
      makeSession({
        lastModified: value,
        topSessionId: `s${value}`,
        tab: makeTab({ url: `https://e${value}.example`, title: `E${value}` }),
      }),
    )
    const { api } = createFakeSessionsApi({ sessions })
    const result = await createSessionsDomain(api).list({ limit: 2, pageIdx: 1 })

    expect(result.total).toBe(3)
    expect(result.sessions.map((entry) => entry.sessionId)).toEqual(['s1'])
    expect(result.pagination.currentPage).toBe(1)
  })

  test('rejects cursor combined with pageIdx before calling chrome', async () => {
    const { api, calls } = createFakeSessionsApi()
    await expect(
      createSessionsDomain(api).list({ cursor: 'abc', pageIdx: 0 }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'pageIdx', pageIdx: 0 },
    })
    expect(calls.getRecentlyClosed).toHaveLength(0)
  })
})

describe('sessions domain restore', () => {
  test('restore without an id calls api.restore() with no arguments', async () => {
    const restored = makeSession({
      lastModified: 1_700_000_000,
      tab: makeTab({
        id: 42,
        windowId: 3,
        url: 'https://restored.example',
        title: 'Restored',
        sessionId: 'sid-1',
      }),
    })
    const { api, calls } = createFakeSessionsApi({ restored })
    const result = await createSessionsDomain(api).restore()

    expect(calls.restore).toHaveLength(1)
    expect(calls.restore[0]!.length).toBe(0)
    expect(result).toEqual({
      restored: true,
      sessionId: 'sid-1',
      kind: 'tab',
      tab: { id: 42, url: 'https://restored.example', title: 'Restored', windowId: 3 },
      window: null,
    })
  })

  test('restore with an id trims it and summarizes restored windows', async () => {
    const restored = makeSession({
      lastModified: 1_700_000_000,
      topSessionId: 'win-restored',
      window: makeWindow({
        id: 9,
        tabs: [
          makeTab({ url: 'https://x.example', title: 'X' }),
          makeTab({ url: 'https://y.example', title: 'Y' }),
        ],
      }),
    })
    const { api, calls } = createFakeSessionsApi({ restored })
    const result = await createSessionsDomain(api).restore('  abc  ')

    expect(calls.restore[0]).toEqual(['abc'])
    expect(result).toEqual({
      restored: true,
      sessionId: 'win-restored',
      kind: 'window',
      tab: null,
      window: { id: 9, tabCount: 2 },
    })
  })

  test('rejects blank sessionId without calling chrome', async () => {
    const { api, calls } = createFakeSessionsApi()
    await expect(createSessionsDomain(api).restore('   ')).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'sessionId' },
    })
    expect(calls.restore).toHaveLength(0)
  })

  test('wraps plain restore failures as SESSION_RESTORE_FAILED with retryable false guidance', async () => {
    const { api } = createFakeSessionsApi({ restoreError: new Error('session not found') })
    try {
      await createSessionsDomain(api).restore('old-id')
      throw new Error('expected restore to fail')
    } catch (error) {
      expect(error).toMatchObject({
        code: 'SESSION_RESTORE_FAILED',
        details: { sessionId: 'old-id', reason: 'session not found' },
      })
      expect(describeErrorCode('SESSION_RESTORE_FAILED')?.retryable).toBe(false)
    }
  })

  test('passes through errors that already carry a code', async () => {
    const coded = Object.assign(new Error('session already consumed'), { code: 'SESSION_GONE' })
    const { api } = createFakeSessionsApi({ restoreError: coded })
    await expect(createSessionsDomain(api).restore('gone-id')).rejects.toBe(coded)
  })

  test('throws SESSIONS_UNAVAILABLE when the injected root lacks chrome.sessions', async () => {
    const domain = createSessionsDomain(undefined, {})
    await expect(domain.list({})).rejects.toMatchObject({
      code: 'SESSIONS_UNAVAILABLE',
      details: { permission: 'sessions' },
    })
  })
})

describe('tab.closed protocol validation', () => {
  test('accepts valid pagination fields and rejects limit 0', () => {
    expect(() => validateCommandArgs('tab.closed.list', {})).not.toThrow()
    expect(() =>
      validateCommandArgs('tab.closed.list', { limit: 5, pageIdx: 2, pageSize: 10 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('tab.closed.list', { limit: 5, cursor: 'abc' })).not.toThrow()
    expect(() => validateCommandArgs('tab.closed.list', { limit: 0 })).toThrow('positive integer')
    expect(() => validateCommandArgs('tab.closed.list', { pageSize: 0 })).toThrow(
      'positive integer',
    )
    expect(() => validateCommandArgs('tab.closed.list', { pageIdx: -1 })).toThrow(
      'non-negative integer',
    )
  })

  test('rejects cursor combined with pageIdx including pageIdx 0', () => {
    for (const pageIdx of [0, 1]) {
      try {
        validateCommandArgs('tab.closed.list', { cursor: 'abc', pageIdx })
        throw new Error('expected validation to fail')
      } catch (error) {
        expect(error).toMatchObject({
          code: 'INVALID_COMMAND_ARGS',
          message:
            'invalid command arguments for tab.closed.list: cursor cannot be combined with pageIdx',
        })
      }
    }
  })

  test('restore accepts empty args or sessionId and rejects extra fields', () => {
    expect(() => validateCommandArgs('tab.closed.restore', {})).not.toThrow()
    expect(() => validateCommandArgs('tab.closed.restore', { sessionId: 'abc' })).not.toThrow()
    expect(() => validateCommandArgs('tab.closed.restore', { sessionId: '   ' })).toThrow(
      'non-empty string',
    )
    expect(() => validateCommandArgs('tab.closed.restore', { url: 'https://example.com' })).toThrow(
      'unexpected argument: url',
    )
  })
})

describe('cli tab closed command', () => {
  test('tab closed and tab closed list default to tab.closed.list with no extra fields', async () => {
    for (const argv of [
      ['tab', 'closed'],
      ['tab', 'closed', 'list'],
    ]) {
      const result = await runCli(argv, { ok: true, result: { sessions: [] } })
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({ command: 'tab.closed.list', args: {} })
    }
  })

  test('tab closed list forwards pagination flags', async () => {
    const result = await runCli(['tab', 'closed', 'list', '--limit', '5', '--cursor', 'abc'], {
      ok: true,
      result: { sessions: [] },
    })
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'tab.closed.list',
      args: { limit: 5, cursor: 'abc' },
    })

    const paged = await runCli(['tab', 'closed', 'list', '--page-size=10', '--page-idx=1'], {
      ok: true,
      result: { sessions: [] },
    })
    expect(paged.exitCode).toBe(0)
    expect(paged.fetchCalls[0]!.body).toEqual({
      command: 'tab.closed.list',
      args: { pageSize: 10, pageIdx: 1 },
    })
  })

  test('tab closed restore with and without sessionId', async () => {
    const latest = await runCli(['tab', 'closed', 'restore'], { ok: true, result: {} })
    expect(latest.exitCode).toBe(0)
    expect(latest.fetchCalls[0]!.body).toEqual({ command: 'tab.closed.restore', args: {} })

    const explicit = await runCli(['tab', 'closed', 'restore', 'abc'], { ok: true, result: {} })
    expect(explicit.exitCode).toBe(0)
    expect(explicit.fetchCalls[0]!.body).toEqual({
      command: 'tab.closed.restore',
      args: { sessionId: 'abc' },
    })
  })

  test('tab closed restore rejects empty sessionId without sending a request', async () => {
    for (const argv of [
      ['tab', 'closed', 'restore', ''],
      ['tab', 'closed', 'restore', '--', ''],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe('tab closed restore sessionId must be a non-empty string')
    }
  })

  test('tab closed list rejects cursor combined with pageIdx before sending', async () => {
    for (const argv of [
      ['tab', 'closed', 'list', '--cursor', 'abc', '--page-idx', '0'],
      ['tab', 'closed', 'list', '--cursor=abc', '--page-idx=1'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe('--cursor cannot be combined with --page-idx')
    }
  })

  test('invalid subcommands, extra args and unknown options fail before sending a request', async () => {
    for (const argv of [
      ['tab', 'closed', 'bogus'],
      ['tab', 'closed', 'restore', 'a', 'b'],
      ['tab', 'closed', 'list', '--bad'],
      ['tab', 'closed', 'list', 'extra'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
    }

    const bogus = await runCli(['tab', 'closed', 'bogus'])
    expect(cliErrorPayload(bogus.stdout).error.message).toBe(
      'unsupported tab closed action: bogus (expected list|restore)',
    )
  })

  test('help output wins over parse errors for nested subcommands', async () => {
    const parent = await runCli(['tab', 'closed', '--help'])
    expect(parent.exitCode).toBe(0)
    expect(parent.fetchCalls).toHaveLength(0)
    expect(parent.stdout).toContain('autobrowser tab closed <list|restore> [session-id]')

    const restore = await runCli(['tab', 'closed', 'restore', '--help'])
    expect(restore.exitCode).toBe(0)
    expect(restore.fetchCalls).toHaveLength(0)
    expect(restore.stdout).toContain('autobrowser tab closed restore [session-id]')

    const list = await runCli(['tab', 'closed', 'list', '--bad', '--help'])
    expect(list.exitCode).toBe(0)
    expect(list.fetchCalls).toHaveLength(0)
    expect(list.stdout).toContain(
      'autobrowser tab closed list [--limit <n>] [--page-idx <n>] [--page-size <n>] [--cursor <token>]',
    )
  })
})
