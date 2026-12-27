import { describe, expect, spyOn, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { createToolError } from '../src/core/tool-error.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { createTabsCommandHandler } from '../extension/background/command-router-tabs.js'
import { createExtensionControl } from '../extension/background/extension-control.js'
import type { ExtensionControlDomain } from '../extension/background/extension-control.js'
import { lazyValue } from '../extension/background/lazy.js'
import { stub, stubArray } from './test-doubles.js'

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0))
const extensionInfo = {
  extensionId: 'test-extension',
  version: '0.1.3',
  buildTime: '2026-10-31T00:00:00.000Z',
  commit: 'abcdef1',
  userAgent: 'test-browser',
}
const installedExtensions = stubArray<chrome.management.ExtensionInfo>([
  {
    id: 'test-extension',
    name: 'autobrowser bridge',
    version: '0.1.3',
    enabled: true,
    installType: 'development',
    type: 'extension',
    description: 'browser bridge for AI agents',
    homepageUrl: 'https://example.com/autobrowser',
    mayDisable: true,
    isApp: false,
    permissions: ['storage', 'tabs'],
    hostPermissions: ['<all_urls>'],
  },
  {
    id: 'disabled-extension',
    name: 'disabled sample',
    version: '2.0.0',
    enabled: false,
    installType: 'normal',
    type: 'extension',
    description: 'disabled sample extension',
    mayDisable: true,
    isApp: false,
    permissions: [],
    hostPermissions: [],
  },
])
const info = async () => extensionInfo
const list = async () => installedExtensions

describe('extension control', () => {
  test('info awaits the injected result without scheduling a reload or reconnect', async () => {
    const control = createExtensionControl({
      info,
      list,
      reload: () => {
        throw new Error('unexpected reload')
      },
      reconnect: () => {
        throw new Error('unexpected reconnect')
      },
      selfId: 'test-extension',
      setEnabled: async () => {},
      schedule: () => {
        throw new Error('unexpected schedule')
      },
    })
    expect(await control.info()).toEqual(extensionInfo)
  })

  test('info with an installed id returns the picked management fields', async () => {
    const control = createExtensionControl({
      info,
      list,
      reload: () => {
        throw new Error('unexpected reload')
      },
      reconnect: () => {
        throw new Error('unexpected reconnect')
      },
      selfId: 'test-extension',
      setEnabled: async () => {},
      schedule: () => {
        throw new Error('unexpected schedule')
      },
    })
    expect(await control.info('test-extension')).toEqual({
      id: 'test-extension',
      name: 'autobrowser bridge',
      version: '0.1.3',
      enabled: true,
      installType: 'development',
      type: 'extension',
      description: 'browser bridge for AI agents',
      homepageUrl: 'https://example.com/autobrowser',
      mayDisable: true,
      isApp: false,
      permissions: ['storage', 'tabs'],
      hostPermissions: ['<all_urls>'],
    })
  })

  test('info omits homepageUrl when the installed extension has none', async () => {
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
    })
    const result = await control.info('disabled-extension')
    expect(result).toEqual({
      id: 'disabled-extension',
      name: 'disabled sample',
      version: '2.0.0',
      enabled: false,
      installType: 'normal',
      type: 'extension',
      description: 'disabled sample extension',
      mayDisable: true,
      isApp: false,
      permissions: [],
      hostPermissions: [],
    })
    expect(result).not.toHaveProperty('homepageUrl')
  })

  test('info tolerates missing or non-array permissions fields from external API data', async () => {
    const partialList = async () =>
      stubArray<chrome.management.ExtensionInfo>([
        {
          id: 'partial-extension',
          name: 'partial',
          version: '1.0.0',
          enabled: true,
          installType: 'normal',
          type: 'extension',
          description: 'partial extension',
          mayDisable: true,
          isApp: false,
          hostPermissions: 'storage' as unknown as string[],
        },
      ])
    const control = createExtensionControl({
      info,
      list: partialList,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
    })
    const result = await control.info('partial-extension')
    expect(result).toMatchObject({ id: 'partial-extension', permissions: [], hostPermissions: [] })
  })

  test('info with an unknown id reports EXTENSION_NOT_FOUND and points to extension list', async () => {
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
    })
    await expect(control.info('missing-extension')).rejects.toMatchObject({
      code: 'EXTENSION_NOT_FOUND',
      message: 'extension not found: missing-extension',
      suggestedAction: "Run 'autobrowser extension list' to get an installed extension id.",
    })
  })

  test('list awaits the injected result without scheduling a reload or reconnect', async () => {
    const control = createExtensionControl({
      info,
      list,
      reload: () => {
        throw new Error('unexpected reload')
      },
      reconnect: () => {
        throw new Error('unexpected reconnect')
      },
      selfId: 'test-extension',
      setEnabled: async () => {},
      schedule: () => {
        throw new Error('unexpected schedule')
      },
    })
    expect(await control.list()).toEqual(installedExtensions)
  })

  for (const action of ['reload', 'reconnect'] as const) {
    test(`${action} returns a small acknowledgement before the scheduled callback`, async () => {
      const events: string[] = []
      const scheduled: Array<{ callback: () => void; delayMs: number }> = []
      const control = createExtensionControl({
        info,
        list,
        reload: () => {
          events.push('reload')
        },
        reconnect: () => {
          events.push('reconnect')
        },
        selfId: 'test-extension',
        setEnabled: async () => {},
        schedule: (callback, delayMs) => scheduled.push({ callback, delayMs }),
      })

      const result = control[action]()
      expect(result).toEqual(
        action === 'reload'
          ? { reloading: true, reconnectExpected: true }
          : { reconnecting: true, reconnectExpected: true },
      )
      events.push(JSON.stringify(result))
      expect(events).toHaveLength(1)
      expect(scheduled).toHaveLength(1)
      expect(scheduled[0]!.delayMs).toBe(50)
      scheduled[0]!.callback()
      await nextTurn()
      expect(events).toEqual([JSON.stringify(result), action])
    })

    for (const asyncFailure of [false, true]) {
      test(`${action} logs ${asyncFailure ? 'async rejection' : 'sync exception'} without rejecting the acknowledgement`, async () => {
        const failure = new Error('control failed')
        const callback = () => {
          if (asyncFailure) return Promise.reject(failure)
          throw failure
        }
        let run!: () => void
        const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
        try {
          const control = createExtensionControl({
            info,
            list,
            reload: callback,
            reconnect: callback,
            selfId: 'test-extension',
            setEnabled: async () => {},
            schedule: (scheduled) => {
              run = scheduled
            },
          })
          expect(control[action]()).toHaveProperty('reconnectExpected', true)
          expect(errorSpy).not.toHaveBeenCalled()
          expect(() => run()).not.toThrow()
          await nextTurn()
          expect(errorSpy).toHaveBeenCalledTimes(1)
          expect(errorSpy).toHaveBeenCalledWith(
            `failed to ${action} autobrowser extension`,
            failure,
          )
        } finally {
          errorSpy.mockRestore()
        }
      })
    }
  }

  for (const [action, enabled] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    test(`${action} forwards the id and enabled flag and returns the applied state`, async () => {
      const calls: Array<{ extensionId: string; enabled: boolean }> = []
      const control = createExtensionControl({
        info,
        list,
        reload: () => {},
        reconnect: () => {},
        selfId: 'test-extension',
        setEnabled: (extensionId, value) => {
          calls.push({ extensionId, enabled: value })
        },
      })

      expect(await control.setEnabled('other-extension', enabled)).toEqual({
        id: 'other-extension',
        enabled,
      })
      expect(calls).toEqual([{ extensionId: 'other-extension', enabled }])
    })
  }

  test('rejects disabling autobrowser itself without calling the management API', async () => {
    let called = false
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: () => {
        called = true
      },
    })

    await expect(control.setEnabled('test-extension', false)).rejects.toMatchObject({
      code: 'EXTENSION_SELF_DISABLE',
      message: 'cannot disable the autobrowser extension itself',
      suggestedAction:
        'Use chrome://extensions or edge://extensions to manage the autobrowser extension manually.',
    })
    expect(called).toBe(false)
  })

  test('enabling autobrowser itself behaves like an ordinary idempotent operation', async () => {
    const calls: Array<{ extensionId: string; enabled: boolean }> = []
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: (extensionId, enabled) => {
        calls.push({ extensionId, enabled })
      },
    })

    expect(await control.setEnabled('test-extension', true)).toEqual({
      id: 'test-extension',
      enabled: true,
    })
    expect(calls).toEqual([{ extensionId: 'test-extension', enabled: true }])
  })

  test('uses a deferred timer by default', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list,
      reload: () => {
        calls.push('reload')
      },
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
    })
    expect(control.reload()).toEqual({ reloading: true, reconnectExpected: true })
    expect(calls).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(calls).toEqual(['reload'])
  })

  test('reports the target id when reloading the autobrowser id explicitly', async () => {
    const scheduled: Array<() => void> = []
    let reloaded = false
    const control = createExtensionControl({
      info,
      list,
      reload: () => {
        reloaded = true
      },
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {
        throw new Error('unexpected setEnabled')
      },
      schedule: (callback) => scheduled.push(callback),
    })

    expect(control.reload('test-extension')).toEqual({
      reloading: true,
      reconnectExpected: true,
    })
    expect(scheduled).toHaveLength(1)
    expect(reloaded).toBe(false)
    scheduled[0]!()
    await nextTurn()
    expect(reloaded).toBe(true)
  })

  test('reloads another development unpacked extension by disabling then enabling it', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list: async () =>
        stubArray<chrome.management.ExtensionInfo>([
          {
            id: 'dev-extension',
            name: 'dev sample',
            version: '1.0.0',
            enabled: true,
            mayDisable: true,
            installType: 'development',
          },
        ]),
      reload: () => {
        throw new Error('unexpected self reload')
      },
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async (extensionId, enabled) => {
        calls.push(`${extensionId}:${enabled}`)
      },
    })

    expect(await control.reload('dev-extension')).toEqual({
      id: 'dev-extension',
      reloaded: true,
      installType: 'development',
    })
    expect(calls).toEqual(['dev-extension:false', 'dev-extension:true'])
  })

  test('rejects reloading an unknown extension without touching the management API', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list: async () => [],
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async (extensionId, enabled) => {
        calls.push(`${extensionId}:${enabled}`)
      },
    })

    await expect(control.reload('missing-extension')).rejects.toMatchObject({
      code: 'EXTENSION_NOT_FOUND',
      message: 'extension not found: missing-extension',
    })
    expect(calls).toEqual([])
  })

  for (const [label, fixture] of [
    [
      'a non-development extension',
      {
        id: 'store-extension',
        name: 'store sample',
        version: '1.0.0',
        enabled: true,
        mayDisable: true,
        installType: 'normal',
      },
    ],
    [
      'a disabled development extension',
      {
        id: 'store-extension',
        name: 'disabled dev sample',
        version: '1.0.0',
        enabled: false,
        mayDisable: true,
        installType: 'development',
      },
    ],
    [
      'a development extension that cannot be disabled',
      {
        id: 'store-extension',
        name: 'policy dev sample',
        version: '1.0.0',
        enabled: true,
        mayDisable: false,
        installType: 'development',
      },
    ],
  ] as const) {
    test(`rejects reloading ${label} without touching the management API`, async () => {
      const calls: string[] = []
      const control = createExtensionControl({
        info,
        list: async () => stubArray<chrome.management.ExtensionInfo>([fixture]),
        reload: () => {},
        reconnect: () => {},
        selfId: 'test-extension',
        setEnabled: async (extensionId, enabled) => {
          calls.push(`${extensionId}:${enabled}`)
        },
      })

      await expect(control.reload('store-extension')).rejects.toMatchObject({
        code: 'EXTENSION_RELOAD_UNSUPPORTED',
      })
      expect(calls).toEqual([])
    })
  }

  test('surfaces a re-enable failure after the target was disabled', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list: async () =>
        stubArray<chrome.management.ExtensionInfo>([
          {
            id: 'dev-extension',
            name: 'dev sample',
            version: '1.0.0',
            enabled: true,
            mayDisable: true,
            installType: 'development',
          },
        ]),
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async (extensionId, enabled) => {
        calls.push(`${extensionId}:${enabled}`)
        if (enabled) throw new Error('browser refused')
      },
    })

    await expect(control.reload('dev-extension')).rejects.toMatchObject({
      code: 'EXTENSION_RELOAD_FAILED',
      message: 'failed to re-enable extension dev-extension after disabling it: browser refused',
    })
    expect(calls).toEqual(['dev-extension:false', 'dev-extension:true'])
  })
})

describe('extension uninstall', () => {
  const enabledOtherExtensions = stubArray<chrome.management.ExtensionInfo>([
    {
      id: 'other-extension',
      name: 'other sample',
      version: '1.0.0',
      enabled: true,
      installType: 'normal',
      type: 'extension',
      description: 'other sample extension',
      mayDisable: true,
      isApp: false,
      permissions: [],
      hostPermissions: [],
    },
  ])

  test('opens the uninstall confirmation tab for an enabled extension', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list: async () => enabledOtherExtensions,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async (extensionId) => {
        calls.push(extensionId)
        return 77
      },
    })

    expect(await control.uninstall('other-extension')).toEqual({
      id: 'other-extension',
      name: 'other sample',
      confirmRequired: true,
      tabId: 77,
    })
    expect(calls).toEqual(['other-extension'])
  })

  test('opens the uninstall confirmation tab for a disabled extension as well', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async (extensionId) => {
        calls.push(extensionId)
        return 88
      },
    })

    expect(await control.uninstall('disabled-extension')).toEqual({
      id: 'disabled-extension',
      name: 'disabled sample',
      confirmRequired: true,
      tabId: 88,
    })
    expect(calls).toEqual(['disabled-extension'])
  })

  test('rejects an unknown extension without opening the confirmation tab', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async (extensionId) => {
        calls.push(extensionId)
        return 77
      },
    })

    await expect(control.uninstall('missing-extension')).rejects.toMatchObject({
      code: 'EXTENSION_NOT_FOUND',
      message: 'extension not found: missing-extension',
      details: { extensionId: 'missing-extension' },
    })
    expect(calls).toEqual([])
  })

  test('rejects uninstalling autobrowser itself without opening the confirmation tab', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async (extensionId) => {
        calls.push(extensionId)
        return 77
      },
    })

    await expect(control.uninstall('test-extension')).rejects.toMatchObject({
      code: 'EXTENSION_SELF_UNINSTALL',
      retryable: false,
      message: 'cannot uninstall the autobrowser extension itself',
    })
    expect(calls).toEqual([])
  })

  test('rejects an extension that cannot be disabled without opening the confirmation tab', async () => {
    const calls: string[] = []
    const control = createExtensionControl({
      info,
      list: async () =>
        stubArray<chrome.management.ExtensionInfo>([
          {
            id: 'policy-extension',
            name: 'policy sample',
            version: '1.0.0',
            enabled: true,
            installType: 'admin',
            type: 'extension',
            description: 'policy managed extension',
            mayDisable: false,
            isApp: false,
            permissions: [],
            hostPermissions: [],
          },
        ]),
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async (extensionId) => {
        calls.push(extensionId)
        return 77
      },
    })

    await expect(control.uninstall('policy-extension')).rejects.toMatchObject({
      code: 'EXTENSION_UNINSTALL_UNSUPPORTED',
      retryable: false,
      details: { extensionId: 'policy-extension' },
    })
    expect(calls).toEqual([])
  })

  test('wraps a failed confirmation page open with a non-retryable coded error and plain reason', async () => {
    const control = createExtensionControl({
      info,
      list: async () => enabledOtherExtensions,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async () => {
        throw new Error('popup blocked')
      },
    })

    let caught: unknown
    try {
      await control.uninstall('other-extension')
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'EXTENSION_UNINSTALL_FAILED',
      retryable: false,
      message: 'failed to open uninstall confirmation page for other-extension: popup blocked',
      details: { extensionId: 'other-extension', reason: 'popup blocked' },
    })
    expect((caught as { details?: unknown }).details).toEqual({
      extensionId: 'other-extension',
      reason: 'popup blocked',
    })
  })

  test('keeps a coded error from the confirmation page dependency instead of wrapping it', async () => {
    const control = createExtensionControl({
      info,
      list: async () => enabledOtherExtensions,
      reload: () => {},
      reconnect: () => {},
      selfId: 'test-extension',
      setEnabled: async () => {},
      openUninstallConfirm: async () => {
        throw createToolError('EXTENSION_NOT_FOUND', 'already gone')
      },
    })

    await expect(control.uninstall('other-extension')).rejects.toMatchObject({
      code: 'EXTENSION_NOT_FOUND',
      message: 'already gone',
    })
  })
})

describe('extension uninstall protocol validation', () => {
  function captureValidationError(args: unknown): { code?: string; message: string } {
    try {
      validateCommandArgs('extension', args)
    } catch (error) {
      return error as { code?: string; message: string }
    }
    throw new Error('expected validateCommandArgs to throw')
  }

  test('accepts uninstall with a non-empty extensionId', () => {
    expect(() =>
      validateCommandArgs('extension', { action: 'uninstall', extensionId: 'abc' }),
    ).not.toThrow()
  })

  test('rejects uninstall without extensionId', () => {
    const error = captureValidationError({ action: 'uninstall' })
    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.message).toContain('extensionId must be a non-empty string')
  })

  test('rejects uninstall with an empty extensionId', () => {
    const error = captureValidationError({ action: 'uninstall', extensionId: '' })
    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.message).toContain('extensionId must be a non-empty string')
  })

  test('rejects an unexpected extensionId on actions that do not accept it', () => {
    const error = captureValidationError({ action: 'list', extensionId: 'abc' })
    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.message).toContain('unexpected argument: extensionId')
  })
})

describe('extension uninstall routing', () => {
  test('routes extension uninstall to extensionControl().uninstall', async () => {
    const calls: string[] = []
    const extensionControl = lazyValue(
      stub<ExtensionControlDomain>({
        uninstall: async (extensionId: string) => {
          calls.push(extensionId)
          return { id: extensionId, name: 'sample', confirmRequired: true as const, tabId: null }
        },
      }),
    )
    const { handleTabsCommand } = createTabsCommandHandler(
      stub<Parameters<typeof createTabsCommandHandler>[0]>({ extensionControl }),
    )

    const result = await handleTabsCommand(
      stub<CommandRunScope>({
        command: 'extension',
        action: 'uninstall',
        args: { extensionId: 'abc' },
        tabId: null,
        frameSelector: null,
      }),
    )

    expect(calls).toEqual(['abc'])
    expect(result).toEqual({ id: 'abc', name: 'sample', confirmRequired: true, tabId: null })
  })
})
