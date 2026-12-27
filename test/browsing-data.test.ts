import { describe, expect, test } from 'bun:test'
import {
  BROWSING_DATA_TYPES,
  normalizeBrowsingDataOrigin,
  normalizeBrowsingDataTypes,
} from '../src/core/browsing-data.js'
import { validateCommandArgs } from '../src/core/command-spec/index.js'
import {
  createBrowsingDataDomain,
  type BrowsingDataApi,
} from '../extension/background/browsing-data.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

type RemovalOptions = Parameters<BrowsingDataApi['remove']>[0]
type DataTypeSet = Parameters<BrowsingDataApi['remove']>[1]
type SettingsResult = Awaited<ReturnType<BrowsingDataApi['settings']>>

interface RemoveCall {
  options: RemovalOptions
  dataToRemove: DataTypeSet
}

const ALL_TYPES: DataTypeSet = {
  cookies: true,
  cache: true,
  localStorage: true,
  indexedDB: true,
  cacheStorage: true,
  serviceWorkers: true,
}

function makeSettings(overrides: Partial<SettingsResult> = {}): SettingsResult {
  return {
    options: {},
    dataToRemove: ALL_TYPES,
    dataRemovalPermitted: ALL_TYPES,
    ...overrides,
  }
}

function createFakeApi(
  options: {
    settings?: () => Promise<SettingsResult>
    remove?: (options: RemovalOptions, dataToRemove: DataTypeSet) => Promise<void>
  } = {},
) {
  const removeCalls: RemoveCall[] = []
  let settingsCalls = 0
  const api: BrowsingDataApi = {
    settings: async () => {
      settingsCalls += 1
      return await (options.settings ?? (async () => makeSettings()))()
    },
    remove: async (removeOptions, dataToRemove) => {
      removeCalls.push({ options: removeOptions, dataToRemove })
      if (options.remove) await options.remove(removeOptions, dataToRemove)
    },
  }
  return {
    api,
    removeCalls,
    get settingsCalls() {
      return settingsCalls
    },
  }
}

function captureValidationError(command: string, args: unknown) {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error(`expected validateCommandArgs(${command}) to throw`)
}

describe('shared browsing-data normalizers', () => {
  test('normalizes http(s) origins and rejects other protocols or garbage', () => {
    expect(normalizeBrowsingDataOrigin('https://Example.com/path?q=1#hash')).toBe(
      'https://example.com',
    )
    expect(normalizeBrowsingDataOrigin('  http://localhost:5173/app  ')).toBe(
      'http://localhost:5173',
    )
    for (const value of [
      undefined,
      null,
      42,
      '',
      '   ',
      'not a url',
      'chrome://extensions',
      'file:///tmp/x',
      'ftp://example.com',
    ]) {
      expect(normalizeBrowsingDataOrigin(value)).toBeNull()
    }
  })

  test('validates and deduplicates allowed data types', () => {
    expect(normalizeBrowsingDataTypes(['localStorage', ' cache ', 'localStorage'])).toEqual([
      'localStorage',
      'cache',
    ])
    expect(normalizeBrowsingDataTypes([...BROWSING_DATA_TYPES])).toEqual([...BROWSING_DATA_TYPES])
    for (const value of [
      undefined,
      null,
      [],
      'localStorage',
      ['history'],
      ['passwords'],
      ['downloads'],
      ['formData'],
      ['localStorage', 'history'],
      [''],
      ['localStorage', 1],
    ]) {
      expect(normalizeBrowsingDataTypes(value)).toBeNull()
    }
  })
})

describe('browsing-data domain', () => {
  test('settings passes through read-only settings fields', async () => {
    const expected = makeSettings({
      options: { origins: ['https://example.com'] },
      dataRemovalPermitted: { cookies: true, cache: false },
    })
    const { api, removeCalls } = createFakeApi({ settings: async () => expected })
    const domain = createBrowsingDataDomain(api)

    const result = await domain.settings()
    expect(result).toEqual({
      options: expected.options,
      dataToRemove: expected.dataToRemove,
      dataRemovalPermitted: expected.dataRemovalPermitted,
    })
    expect(removeCalls).toHaveLength(0)
  })

  test('remove normalizes origins/types/since and calls chrome.browsingData.remove', async () => {
    const fake = createFakeApi()
    const { removeCalls } = fake
    const domain = createBrowsingDataDomain(fake.api)

    const result = await domain.remove({
      origins: [
        'https://Example.com/path?x=1',
        'https://example.com/other',
        'http://localhost:5173/app',
      ],
      types: ['localStorage', 'indexedDB', 'localStorage'],
      since: '2026-01-01T00:00:00Z',
    })

    expect(result).toEqual({
      removed: true,
      origins: ['https://example.com', 'http://localhost:5173'],
      types: ['localStorage', 'indexedDB'],
      since: Date.parse('2026-01-01T00:00:00Z'),
      notPermittedTypes: [],
    })
    expect(removeCalls).toHaveLength(1)
    expect(removeCalls[0]!.options).toEqual({
      origins: ['https://example.com', 'http://localhost:5173'],
      since: Date.parse('2026-01-01T00:00:00Z'),
      originTypes: { unprotectedWeb: true },
    })
    expect(removeCalls[0]!.dataToRemove).toEqual({ localStorage: true, indexedDB: true })
    expect(fake.settingsCalls).toBe(1)

    const withoutSince = await domain.remove({
      origins: ['http://localhost:5173/app'],
      types: ['cache'],
      since: '1798761600000',
    })
    expect(withoutSince.since).toBe(1798761600000)
    expect(removeCalls[1]!.options).toEqual({
      origins: ['http://localhost:5173'],
      since: 1798761600000,
      originTypes: { unprotectedWeb: true },
    })

    const omittedSince = await domain.remove({
      origins: ['http://localhost:5173'],
      types: ['cache'],
    })
    expect('since' in omittedSince).toBe(false)
    expect('since' in removeCalls[2]!.options).toBe(false)
    expect(removeCalls[2]!.dataToRemove).toEqual({ cache: true })
  })

  test('reports notPermittedTypes and warning when browser policy blocks types', async () => {
    const { api, removeCalls } = createFakeApi({
      settings: async () =>
        makeSettings({
          dataRemovalPermitted: {
            cookies: true,
            cache: false,
            localStorage: false,
            indexedDB: true,
            cacheStorage: true,
            serviceWorkers: true,
          },
        }),
    })
    const domain = createBrowsingDataDomain(api)

    const result = await domain.remove({
      origins: ['https://example.com'],
      types: ['cookies', 'cache', 'localStorage'],
    })
    expect(result.notPermittedTypes).toEqual(['cache', 'localStorage'])
    expect(result.warning).toBe(
      'Some data types are blocked from removal by browser policy; check notPermittedTypes.',
    )
    expect(removeCalls).toHaveLength(1)
  })

  test('remove still runs when reading settings fails and reports notPermittedTypes as unknown', async () => {
    const { api, removeCalls } = createFakeApi({
      settings: async () => {
        throw new Error('settings unavailable')
      },
    })
    const domain = createBrowsingDataDomain(api)

    const result = await domain.remove({
      origins: ['https://example.com'],
      types: ['cookies'],
    })
    expect(result.notPermittedTypes).toBeNull()
    expect(result.warning).toContain(
      'Could not verify policy removal permissions before deletion; notPermittedTypes is unknown (null).',
    )
    expect(removeCalls).toHaveLength(1)
  })

  test('remove reports notPermittedTypes as unknown when dataRemovalPermitted has an invalid shape', async () => {
    const { api, removeCalls } = createFakeApi({
      settings: async () =>
        ({
          options: {},
          dataToRemove: ALL_TYPES,
          dataRemovalPermitted: [],
        }) as unknown as SettingsResult,
    })
    const domain = createBrowsingDataDomain(api)

    const result = await domain.remove({
      origins: ['https://example.com'],
      types: ['cookies', 'cache'],
    })
    expect(result.notPermittedTypes).toBeNull()
    expect(result.warning).toBe(
      "Could not verify policy removal permissions before deletion; notPermittedTypes is unknown (null). Verify the target site's data state manually.",
    )
    expect(removeCalls).toHaveLength(1)
  })

  test('rejects invalid origins without calling remove', async () => {
    const { api, removeCalls } = createFakeApi()
    const domain = createBrowsingDataDomain(api)

    for (const origins of [
      undefined,
      null,
      'https://example.com',
      [],
      [''],
      ['not a url'],
      ['chrome://extensions'],
      ['file:///x'],
      ['ftp://example.com'],
      ['https://example.com', 42],
    ]) {
      await expect(domain.remove({ origins, types: ['cache'] })).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }
    expect(removeCalls).toHaveLength(0)
  })

  test('rejects disallowed or empty types without calling remove', async () => {
    const { api, removeCalls } = createFakeApi()
    const domain = createBrowsingDataDomain(api)

    for (const types of [
      undefined,
      [],
      ['history'],
      ['passwords'],
      ['downloads'],
      ['formData'],
      ['cache', 'history'],
      '',
      [1],
    ]) {
      await expect(
        domain.remove({ origins: ['https://example.com'], types }),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    }
    expect(removeCalls).toHaveLength(0)
  })

  test('rejects invalid since without calling remove', async () => {
    const { api, removeCalls } = createFakeApi()
    const domain = createBrowsingDataDomain(api)

    for (const since of ['not-a-date', '2026-02-30', -1, null, true, '']) {
      await expect(
        domain.remove({ origins: ['https://example.com'], types: ['cache'], since }),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    }
    expect(removeCalls).toHaveLength(0)
  })

  test('wraps plain remove failures as BROWSING_DATA_REMOVE_FAILED without retrying', async () => {
    let removeAttempts = 0
    const { api } = createFakeApi({
      remove: async () => {
        removeAttempts += 1
        throw new Error('disk error')
      },
    })
    const domain = createBrowsingDataDomain(api)

    await expect(
      domain.remove({ origins: ['https://example.com'], types: ['cache'] }),
    ).rejects.toMatchObject({
      code: 'BROWSING_DATA_REMOVE_FAILED',
      message: 'browsing-data remove failed: disk error',
    })
    expect(removeAttempts).toBe(1)
  })

  test('preserves coded errors thrown by chrome.browsingData.remove', async () => {
    const { api } = createFakeApi({
      remove: async () => {
        throw Object.assign(new Error('blocked by policy'), { code: 'QUOTA_EXCEEDED' })
      },
    })
    const domain = createBrowsingDataDomain(api)

    await expect(
      domain.remove({ origins: ['https://example.com'], types: ['cache'] }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  test('throws BROWSING_DATA_UNAVAILABLE when the browsingData API is missing', async () => {
    const domain = createBrowsingDataDomain(undefined, {})

    await expect(domain.settings()).rejects.toMatchObject({ code: 'BROWSING_DATA_UNAVAILABLE' })
    await expect(
      domain.remove({ origins: ['https://example.com'], types: ['cache'] }),
    ).rejects.toMatchObject({ code: 'BROWSING_DATA_UNAVAILABLE' })
  })

  test('uses root injection for the default API factory', async () => {
    const removeCalls: RemoveCall[] = []
    const root = {
      browsingData: {
        settings: async () => makeSettings(),
        remove: async (options: RemovalOptions, dataToRemove: DataTypeSet) => {
          removeCalls.push({ options, dataToRemove })
        },
      },
    }
    const domain = createBrowsingDataDomain(undefined, root)

    const settings = await domain.settings()
    expect(settings.dataRemovalPermitted).toEqual(ALL_TYPES)
    await domain.remove({ origins: ['https://example.com'], types: ['cookies'] })
    expect(removeCalls[0]!.options).toEqual({
      origins: ['https://example.com'],
      originTypes: { unprotectedWeb: true },
    })
    expect(removeCalls[0]!.dataToRemove).toEqual({ cookies: true })
  })
})

describe('browsing-data protocol validation', () => {
  test('accepts valid settings and remove args', () => {
    expect(() => validateCommandArgs('browsing-data.settings', {})).not.toThrow()
    expect(() =>
      validateCommandArgs('browsing-data.remove', {
        origins: ['https://example.com/path'],
        types: ['localStorage', 'indexedDB'],
        since: '2026-01-01T00:00:00Z',
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('browsing-data.remove', {
        origins: ['http://localhost:5173'],
        types: ['cache'],
        since: 1798761600000,
      }),
    ).not.toThrow()
  })

  test('rejects invalid remove args', () => {
    const invalidCases: Array<{ args: Record<string, unknown>; field: string }> = [
      { args: { types: ['cache'] }, field: 'origins' },
      { args: { origins: [], types: ['cache'] }, field: 'origins' },
      { args: { origins: ['chrome://extensions'], types: ['cache'] }, field: 'origins' },
      { args: { origins: ['file:///x'], types: ['cache'] }, field: 'origins' },
      { args: { origins: ['https://example.com'], types: [] }, field: 'types' },
      { args: { origins: ['https://example.com'], types: ['history'] }, field: 'types' },
      { args: { origins: ['https://example.com'], types: ['passwords'] }, field: 'types' },
      {
        args: { origins: ['https://example.com'], types: ['cache'], since: 'not-a-time' },
        field: 'since',
      },
    ]
    for (const { args, field } of invalidCases) {
      const error = captureValidationError('browsing-data.remove', args)
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.details).toMatchObject({ field })
    }
  })

  test('rejects unexpected arguments on remove and any field on settings', () => {
    const extra = captureValidationError('browsing-data.remove', {
      origins: ['https://example.com'],
      types: ['cache'],
      bogus: true,
    })
    expect(extra.code).toBe('INVALID_COMMAND_ARGS')
    expect(extra.details).toMatchObject({ field: 'bogus' })

    const settingsOrigins = captureValidationError('browsing-data.settings', {
      origins: ['https://example.com'],
    })
    expect(settingsOrigins.code).toBe('INVALID_COMMAND_ARGS')
    expect(settingsOrigins.details).toMatchObject({ field: 'origins' })

    const settingsTypes = captureValidationError('browsing-data.settings', { types: ['cache'] })
    expect(settingsTypes.code).toBe('INVALID_COMMAND_ARGS')
    expect(settingsTypes.details).toMatchObject({ field: 'types' })
  })
})

describe('browsing-data batch step restrictions', () => {
  test('rejects browsing-data.remove as an object or string batch step', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          {
            command: 'browsing-data.remove',
            args: { origins: ['https://example.com'], types: ['localStorage'] },
          },
        ],
      }),
    ).toThrow('browsing-data.remove cannot run as a batch step')
    expect(() => validateCommandArgs('batch', { steps: ['browsing-data.remove'] })).toThrow(
      'browsing-data.remove cannot run as a batch step',
    )
  })

  test('rejects browsing-data.remove nested inside a nested batch', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          {
            command: 'batch',
            args: {
              steps: [
                {
                  command: 'browsing-data.remove',
                  args: { origins: ['https://example.com'], types: ['localStorage'] },
                },
              ],
            },
          },
        ],
      }),
    ).toThrow('browsing-data.remove cannot run as a batch step')
  })

  test('allows read-only browsing-data.settings inside batch', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'browsing-data.settings', args: {} }],
      }),
    ).not.toThrow()
    expect(() => validateCommandArgs('batch', { steps: ['browsing-data.settings'] })).not.toThrow()
  })
})

describe('cli browsing-data command', () => {
  test('remove parses repeated/comma origins, --types= equals form and passes --since through', async () => {
    const result = await runCli(
      [
        'browsing-data',
        'remove',
        '--origin',
        'https://Example.com/path',
        '--origin=https://example.com/other,http://localhost:5173/app',
        '--types=localStorage,cache',
        '--since',
        '2026-01-01T00:00:00Z',
      ],
      { ok: true, result: { removed: true } },
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'browsing-data.remove',
      args: {
        origins: ['https://example.com', 'http://localhost:5173'],
        types: ['localStorage', 'cache'],
        since: '2026-01-01T00:00:00Z',
      },
    })

    const spaceForm = await runCli(
      [
        'browsing-data',
        'remove',
        '--origin',
        'http://localhost:5173',
        '--types',
        'indexedDB,serviceWorkers',
      ],
      { ok: true, result: { removed: true } },
    )
    expect(spaceForm.exitCode).toBe(0)
    expect(spaceForm.fetchCalls[0]!.body).toEqual({
      command: 'browsing-data.remove',
      args: {
        origins: ['http://localhost:5173'],
        types: ['indexedDB', 'serviceWorkers'],
      },
    })
  })

  test('settings sends an empty args object without touching the target tab', async () => {
    const result = await runCli(['browsing-data', 'settings'], { ok: true, result: {} })
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'browsing-data.settings',
      args: {},
    })
  })

  test('bare browsing-data prints help and exits 0 without requesting', async () => {
    const result = await runCli(['browsing-data'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser browsing-data')
  })

  test('rejects missing or invalid --origin/--types/--since locally without requesting', async () => {
    const invalidCases: Array<{ argv: string[]; message: string }> = [
      {
        argv: ['browsing-data', 'remove', '--types', 'localStorage'],
        message: 'browsing-data remove requires --origin',
      },
      {
        argv: ['browsing-data', 'remove', '--origin', 'https://example.com'],
        message: 'browsing-data remove requires --types',
      },
      {
        argv: ['browsing-data', 'remove', '--origin', 'chrome://extensions', '--types', 'cache'],
        message: 'invalid origin: chrome://extensions',
      },
      {
        argv: ['browsing-data', 'remove', '--origin', 'https://example.com', '--types', 'history'],
        message: `invalid --types history (allowed: ${BROWSING_DATA_TYPES.join('|')})`,
      },
      {
        argv: [
          'browsing-data',
          'remove',
          '--origin',
          'https://example.com',
          '--types',
          'cache',
          '--since',
          '2026-02-30',
        ],
        message: 'invalid --since 2026-02-30',
      },
    ]

    for (const { argv, message } of invalidCases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(message)
    }
  })

  test('unsupported action and extra settings args fail locally', async () => {
    const bogus = await runCli(['browsing-data', 'destroy'])
    expect(bogus.exitCode).toBe(1)
    expect(bogus.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(bogus.stdout).error.message).toContain('remove|settings')

    const extraSettings = await runCli(['browsing-data', 'settings', '--origin', 'https://a.com'])
    expect(extraSettings.exitCode).toBe(1)
    expect(extraSettings.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(extraSettings.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
  })

  test('remove/settings --help print the matching help path without requesting', async () => {
    const removeHelp = await runCli(['browsing-data', 'remove', '--help'])
    expect(removeHelp.exitCode).toBe(0)
    expect(removeHelp.fetchCalls).toHaveLength(0)
    expect(removeHelp.stdout).toContain('autobrowser browsing-data remove')

    const settingsHelp = await runCli(['browsing-data', 'settings', '--help'])
    expect(settingsHelp.exitCode).toBe(0)
    expect(settingsHelp.fetchCalls).toHaveLength(0)
    expect(settingsHelp.stdout).toContain('autobrowser browsing-data settings')

    const topHelp = await runCli(['browsing-data', '--help'])
    expect(topHelp.exitCode).toBe(0)
    expect(topHelp.fetchCalls).toHaveLength(0)
    expect(topHelp.stdout).toContain('autobrowser browsing-data')
  })

  test('help flags win when given as the value position of --origin/--types/--since', async () => {
    for (const argv of [
      ['browsing-data', 'remove', '--origin', '-h'],
      ['browsing-data', 'remove', '--origin', '--help'],
      ['browsing-data', 'remove', '--since', '-h'],
      ['browsing-data', 'remove', '--types', '-h'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain('autobrowser browsing-data remove')
    }
  })

  test('rejects empty option values, trailing comma types and -- after separator without requesting', async () => {
    const invalidCases: Array<{ argv: string[]; message?: string }> = [
      {
        argv: ['browsing-data', 'remove', '--origin=', '--types', 'cache'],
        message: 'invalid origin: ',
      },
      {
        argv: ['browsing-data', 'remove', '--origin', 'https://example.com', '--types='],
        message: 'invalid --types',
      },
      {
        argv: [
          'browsing-data',
          'remove',
          '--origin',
          'https://example.com',
          '--types',
          'localStorage,',
        ],
        message: 'invalid --types localStorage,',
      },
      {
        argv: ['browsing-data', 'remove', '--', '--help'],
        message: 'unexpected argument for browsing-data remove: --help',
      },
    ]

    for (const { argv, message } of invalidCases) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      if (message !== undefined) expect(error.message).toContain(message)
    }
  })
})
