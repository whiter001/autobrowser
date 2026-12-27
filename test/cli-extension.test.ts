import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { main } from '../src/cli.js'
import { printHelp } from '../src/cli/help.js'
import { withCliEnv, withCliGlobals } from './command-line-test-utils.js'

const extensionInfo = {
  extensionId: 'test-extension',
  version: '0.1.3',
  buildTime: '2026-10-31T00:00:00.000Z',
  commit: 'abcdef1',
  userAgent: 'test-browser',
}

const installedExtensions = [
  {
    id: 'test-extension',
    name: 'autobrowser bridge',
    version: '0.1.3',
    enabled: true,
    mayDisable: true,
    type: 'extension',
  },
  {
    id: 'disabled-extension',
    name: 'disabled sample',
    version: '2.0.0',
    enabled: false,
    mayDisable: true,
    type: 'extension',
  },
]

async function runExtension(args: string[]) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-cli-extension-'))
  try {
    return await withCliEnv({ homeDir, workspace: 'off' }, () =>
      withCliGlobals(
        {
          fetchImpl: async (_url, init) => {
            const request = JSON.parse(String(init.body)) as {
              args: { action?: string; extensionId?: string }
            }
            const action = request.args.action
            const result =
              action === 'list'
                ? installedExtensions
                : action === 'info'
                  ? request.args.extensionId
                    ? { id: request.args.extensionId, name: 'sample extension', version: '2.0.0' }
                    : extensionInfo
                  : action === 'uninstall'
                    ? {
                        id: request.args.extensionId,
                        name: 'sample extension',
                        confirmRequired: true,
                        tabId: 7,
                      }
                    : action === 'enable' || action === 'disable'
                      ? { id: request.args.extensionId, enabled: action === 'enable' }
                      : action === 'reload' && request.args.extensionId
                        ? {
                            id: request.args.extensionId,
                            reloaded: true,
                            installType: 'development',
                          }
                        : {
                            [action === 'reload' ? 'reloading' : 'reconnecting']: true,
                            reconnectExpected: true,
                          }
            return Response.json({ ok: true, result })
          },
        },
        async ({ fetchCalls, stdout, stderr }) => {
          const code = await main(
            [
              '--json',
              '--server',
              'http://127.0.0.1:3000',
              '--tab',
              't99',
              '--frame',
              '@f99',
              'extension',
              ...args,
            ],
            { openUrl: async () => {} },
          )
          return {
            code,
            requests: fetchCalls.map((call) => call.body),
            stdout: stdout.join(''),
            stderr: stderr.join(''),
          }
        },
      ),
    )
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
}

describe('cli extension command', () => {
  for (const action of ['reload', 'reconnect']) {
    test(`forwards ${action} without ambient targets and writes the acknowledgement`, async () => {
      const result = await runExtension([action])
      expect(result.code).toBe(0)
      expect(result.requests).toEqual([{ command: 'extension', args: { action } }])
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        result: {
          [action === 'reload' ? 'reloading' : 'reconnecting']: true,
          reconnectExpected: true,
        },
      })
    })
  }

  test('forwards reload with an extension id and writes the completed result', async () => {
    const result = await runExtension(['reload', 'other-extension'])
    expect(result.code).toBe(0)
    expect(result.requests).toEqual([
      { command: 'extension', args: { action: 'reload', extensionId: 'other-extension' } },
    ])
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      result: { id: 'other-extension', reloaded: true, installType: 'development' },
    })
  })

  for (const [action, enabled] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    test(`forwards ${action} with the extension id and writes the applied state`, async () => {
      const result = await runExtension([action, 'other-extension'])
      expect(result.code).toBe(0)
      expect(result.requests).toEqual([
        { command: 'extension', args: { action, extensionId: 'other-extension' } },
      ])
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        result: { id: 'other-extension', enabled },
      })
    })
  }

  test('forwards uninstall with the extension id and writes the result', async () => {
    const result = await runExtension(['uninstall', 'other-extension'])
    expect(result.code).toBe(0)
    expect(result.requests).toEqual([
      { command: 'extension', args: { action: 'uninstall', extensionId: 'other-extension' } },
    ])
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      result: {
        id: 'other-extension',
        name: 'sample extension',
        confirmRequired: true,
        tabId: 7,
      },
    })
  })

  test('forwards list without ambient targets and writes the full extension array', async () => {
    const result = await runExtension(['list'])
    expect(result.code).toBe(0)
    expect(result.requests).toEqual([{ command: 'extension', args: { action: 'list' } }])
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, result: installedExtensions })
  })

  test('forwards info without ambient targets and writes the version/build result', async () => {
    const result = await runExtension(['info'])
    expect(result.code).toBe(0)
    expect(result.requests).toEqual([{ command: 'extension', args: { action: 'info' } }])
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, result: extensionInfo })
    expect(printHelp(['extension', 'info'])).toContain('buildTime')
    expect(printHelp(['extension'])).toContain('能力协商')
  })

  test('forwards info with an extension id and writes the management result', async () => {
    const result = await runExtension(['info', 'other-extension'])
    expect(result.code).toBe(0)
    expect(result.requests).toEqual([
      { command: 'extension', args: { action: 'info', extensionId: 'other-extension' } },
    ])
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      result: { id: 'other-extension', name: 'sample extension', version: '2.0.0' },
    })
  })

  test('rejects info with an empty extension id without forwarding', async () => {
    const result = await runExtension(['info', ''])
    expect(result.code).toBe(1)
    expect(result.requests).toEqual([])
    expect(result.stdout + result.stderr).toContain('missing extension id for extension info')
  })

  test('does not treat --help after the -- separator as a help request for info', async () => {
    // 与 enable/reload 一致：-- 之后是字面量，不再当帮助请求；-- 本身也计入位置参数，因此多出的 --help 报 unexpected argument。
    const result = await runExtension(['info', '--', '--help'])
    expect(result.code).toBe(1)
    expect(result.requests).toEqual([])
    expect(result.stdout + result.stderr).toContain(
      'unexpected argument for extension info: --help',
    )
    expect(result.stdout + result.stderr).not.toContain('用法：')
  })

  for (const args of [
    [],
    ['restart'],
    ['list', 'extra'],
    ['reload', 'other-extension', 'extra'],
    ['info', 'other-extension', 'extra'],
    ['enable', 'other-extension', 'extra'],
    ['disable', 'other-extension', 'extra'],
    ['uninstall', 'other-extension', 'extra'],
  ]) {
    test(`rejects invalid arguments ${JSON.stringify(args)} without forwarding`, async () => {
      const result = await runExtension(args)
      expect(result.code).toBe(1)
      expect(result.requests).toEqual([])
      expect(result.stdout + result.stderr).toMatch(
        /unsupported extension action|unexpected argument/,
      )
    })
  }

  for (const action of ['enable', 'disable', 'uninstall']) {
    test(`rejects ${action} without an extension id`, async () => {
      const result = await runExtension([action])
      expect(result.code).toBe(1)
      expect(result.requests).toEqual([])
      expect(result.stdout + result.stderr).toContain(
        `missing extension id for extension ${action}`,
      )
    })
  }

  test('rejects uninstall with a whitespace-only extension id without forwarding', async () => {
    const result = await runExtension(['uninstall', '   '])
    expect(result.code).toBe(1)
    expect(result.requests).toEqual([])
    expect(result.stdout + result.stderr).toContain('missing extension id for extension uninstall')
  })

  test('help explains code reload, relay reconnect and recovery confirmation', () => {
    expect(printHelp(['extension'])).toContain('在收到确认后异步执行')
    expect(printHelp(['extension', 'reload'])).toContain('重新加载 autobrowser 自身代码')
    expect(printHelp(['extension', 'reload'])).toContain('development')
    expect(printHelp(['extension', 'reload'])).toContain('禁用→启用')
    expect(printHelp(['extension', 'reload'])).toContain(
      'autobrowser extension reload [extension-id]',
    )
    expect(printHelp(['extension', 'reconnect'])).toContain('不重新加载代码')
    expect(printHelp(['extension', 'reload'])).toContain('status')
  })

  test('help explains enabling/disabling extensions and the self-disable guard', () => {
    expect(printHelp(['extension'])).toContain('enable')
    expect(printHelp(['extension'])).toContain('disable')
    expect(printHelp(['extension', 'enable'])).toContain('extension list')
    expect(printHelp(['extension', 'enable'])).toContain('原生确认 UI')
    expect(printHelp(['extension', 'disable'])).toContain('不能禁用 autobrowser 自身')
  })

  for (const [args, usage] of [
    [['reload', '--help'], 'autobrowser extension reload [extension-id]'],
    [['list', '--help'], 'autobrowser extension list'],
  ] as const) {
    test(`prints help for ${args.join(' ')} without sending a request`, async () => {
      const result = await runExtension([...args])
      expect(result.code).toBe(0)
      expect(result.requests).toEqual([])
      expect(result.stdout).toContain(usage)
    })
  }

  for (const [args, usage] of [
    [['info', '--help'], 'autobrowser extension info'],
    [['reconnect', '-h'], 'autobrowser extension reconnect'],
    [['enable', 'foo', '--help'], 'autobrowser extension enable <extension-id>'],
    [['disable', '--help'], 'autobrowser extension disable <extension-id>'],
    [['uninstall', '--help'], 'autobrowser extension uninstall <extension-id>'],
  ] as const) {
    test(`prints help for ${args.join(' ')} without sending a request`, async () => {
      const result = await runExtension([...args])
      expect(result.code).toBe(0)
      expect(result.requests).toEqual([])
      expect(result.stdout).toContain(usage)
    })
  }

  test('does not treat --help after the -- separator as a help request', async () => {
    const enable = await runExtension(['enable', '--', '--help'])
    expect(enable.code).toBe(1)
    expect(enable.requests).toEqual([])
    expect(enable.stdout + enable.stderr).toContain(
      'unexpected argument for extension enable: --help',
    )
    expect(enable.stdout + enable.stderr).not.toContain('用法：')

    const reload = await runExtension(['reload', '--', '--help'])
    expect(reload.code).toBe(1)
    expect(reload.requests).toEqual([])
    expect(reload.stdout + reload.stderr).toContain(
      'unexpected argument for extension reload: --help',
    )
    expect(reload.stdout + reload.stderr).not.toContain('用法：')
  })
})
