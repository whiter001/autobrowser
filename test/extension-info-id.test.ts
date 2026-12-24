import { describe, expect, test } from 'bun:test'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { createTabsCommandHandler } from '../extension/background/command-router-tabs.js'
import type { ExtensionControlDomain } from '../extension/background/extension-control.js'
import { lazyValue } from '../extension/background/lazy.js'
import { stub } from './test-doubles.js'

function createHandler(infoCalls: Array<string | undefined>) {
  const extensionControl = lazyValue(
    stub<ExtensionControlDomain>({
      info: async (extensionId?: string) => {
        infoCalls.push(extensionId)
        return {
          id: extensionId ?? '',
          name: 'sample',
          version: '2.0.0',
          enabled: true,
          installType: 'normal',
          type: 'extension',
          description: 'sample extension',
          mayDisable: true,
          isApp: false,
          permissions: [],
          hostPermissions: [],
        }
      },
    }),
  )
  const { handleTabsCommand } = createTabsCommandHandler(
    stub<Parameters<typeof createTabsCommandHandler>[0]>({ extensionControl }),
  )
  return async (args: Record<string, unknown>) => {
    await handleTabsCommand(
      stub<CommandRunScope>({
        command: 'extension',
        action: 'info',
        args,
        tabId: null,
        frameSelector: null,
      }),
    )
  }
}

describe('extension info id routing', () => {
  test('forwards a valid extensionId to extensionControl().info', async () => {
    const infoCalls: Array<string | undefined> = []
    const run = createHandler(infoCalls)
    await run({ action: 'info', extensionId: 'other-extension' })
    expect(infoCalls).toEqual(['other-extension'])
  })

  test('trims surrounding whitespace from extensionId before forwarding', async () => {
    const infoCalls: Array<string | undefined> = []
    const run = createHandler(infoCalls)
    await run({ action: 'info', extensionId: '  other-extension  ' })
    expect(infoCalls).toEqual(['other-extension'])
  })

  test('ignores missing, non-string or whitespace-only extensionId', async () => {
    const infoCalls: Array<string | undefined> = []
    const run = createHandler(infoCalls)
    await run({ action: 'info' })
    await run({ action: 'info', extensionId: 123 })
    await run({ action: 'info', extensionId: '   ' })
    expect(infoCalls).toEqual([undefined, undefined, undefined])
  })
})
