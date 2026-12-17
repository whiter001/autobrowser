import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { main } from '../src/cli.js'
import { printHelp } from '../src/cli/help.js'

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
  const previousHome = process.env.AUTOBROWSER_HOME
  const previousWorkspace = process.env.AUTOBROWSER_WORKSPACE
  const stdout: string[] = []
  const stderr: string[] = []
  const requests: unknown[] = []
  const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    requests.push(request)
    const action = request.args.action
    const result =
      action === 'list'
        ? installedExtensions
        : action === 'info'
          ? extensionInfo
          : action === 'enable' || action === 'disable'
            ? { id: request.args.extensionId, enabled: action === 'enable' }
            : action === 'reload' && request.args.extensionId
              ? { id: request.args.extensionId, reloaded: true, installType: 'development' }
              : {
                  [action === 'reload' ? 'reloading' : 'reconnecting']: true,
                  reconnectExpected: true,
                }
    return Response.json({ ok: true, result })
  }) as typeof fetch)
  const stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  process.env.AUTOBROWSER_HOME = homeDir
  // 直接调 main 的旧行为测试：关闭默认 auto workspace，避免请求里出现动态 ws_ 身份
  process.env.AUTOBROWSER_WORKSPACE = 'off'
  try {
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
    return { code, requests, stdout: stdout.join(''), stderr: stderr.join('') }
  } finally {
    fetchSpy.mockRestore()
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    if (previousHome === undefined) delete process.env.AUTOBROWSER_HOME
    else process.env.AUTOBROWSER_HOME = previousHome
    if (previousWorkspace === undefined) delete process.env.AUTOBROWSER_WORKSPACE
    else process.env.AUTOBROWSER_WORKSPACE = previousWorkspace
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

  for (const args of [
    [],
    ['restart'],
    ['list', 'extra'],
    ['reload', 'other-extension', 'extra'],
    ['info', 'extra'],
    ['enable', 'other-extension', 'extra'],
    ['disable', 'other-extension', 'extra'],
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

  for (const action of ['enable', 'disable']) {
    test(`rejects ${action} without an extension id`, async () => {
      const result = await runExtension([action])
      expect(result.code).toBe(1)
      expect(result.requests).toEqual([])
      expect(result.stdout + result.stderr).toContain(
        `missing extension id for extension ${action}`,
      )
    })
  }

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
})
