import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('cli network/session command forwarding', () => {
  test('routes network route list to the extension', async () => {
    const result = await runCli(['network', 'route', 'list'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'network',
      args: { action: 'route', subaction: 'list' },
    })
  })

  test('forwards network route mock options to the extension', async () => {
    const result = await runCli([
      'network',
      'route',
      '**/api/*',
      '--status',
      '503',
      '--header',
      'X-Mock: yes',
      '--remove-headers',
      'authorization,x-debug',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'network',
      args: {
        action: 'route',
        url: '**/api/*',
        abort: false,
        status: 503,
        headers: { 'X-Mock': 'yes' },
        removeHeaders: ['authorization', 'x-debug'],
      },
    })
  })

  test('forwards network route --body-file JSON unchanged for large and BOM-prefixed files', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-body-file-'))
    try {
      // 刻意超过 Windows 命令行约 32KB 的上限，并带中文与嵌套结构，验证 relay 收到的数据完整且一致
      const body = {
        code: 0,
        data: {
          rows: Array.from({ length: 200 }, (_, index) => ({
            id: index,
            unitName: `测试交易单元-${index}`,
            memo: 'x'.repeat(200),
          })),
        },
      }
      const json = JSON.stringify(body)
      expect(json.length).toBeGreaterThan(32 * 1024)

      const plainPath = path.join(dir, 'body.json')
      const bomPath = path.join(dir, 'body-bom.json')
      await writeFile(plainPath, json, 'utf8')
      await writeFile(bomPath, `\uFEFF${json}`, 'utf8')

      for (const filePath of [plainPath, bomPath]) {
        const result = await runCli(['network', 'route', '**/api/*', '--body-file', filePath])

        expect(result.exitCode).toBe(0)
        expect(result.fetchCalls).toHaveLength(1)
        expect(result.fetchCalls[0]!.body).toEqual({
          command: 'network',
          args: {
            action: 'route',
            url: '**/api/*',
            abort: false,
            body,
          },
        })
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rejects unusable network route --body-file inputs before sending a request', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-body-file-err-'))
    try {
      const invalidPath = path.join(dir, 'invalid.json')
      const missingPath = path.join(dir, 'missing.json')
      await writeFile(invalidPath, '{"rows": ', 'utf8')

      const cases: Array<{ argv: string[]; message: string }> = [
        {
          argv: ['network', 'route', '**/api/*', '--body-file'],
          message: 'missing body-file value',
        },
        {
          argv: ['network', 'route', '**/api/*', '--body-file', invalidPath],
          message: 'invalid JSON in body file',
        },
        {
          argv: ['network', 'route', '**/api/*', '--body-file', missingPath],
          message: 'cannot read body file',
        },
        {
          argv: ['network', 'route', '**/api/*', '--body', '{"a":1}', '--body-file', invalidPath],
          message: '--body and --body-file cannot be combined',
        },
        {
          argv: ['network', 'route', '**/api/*', '--body-file', invalidPath, '--body', '{"a":1}'],
          message: '--body and --body-file cannot be combined',
        },
      ]

      for (const testCase of cases) {
        const result = await runCli(testCase.argv)
        expect(result.exitCode).toBe(1)
        expect(result.fetchCalls).toHaveLength(0)
        expect(cliErrorPayload(result.stdout).error.message).toContain(testCase.message)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('forwards cookies get filters and delete to the extension', async () => {
    const filtered = await runCli(['cookies', 'get', '--domain', 'example.com', '--path', '/'])
    expect(filtered.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: { action: 'get', domain: 'example.com', path: '/' },
    })

    const listed = await runCli(['cookies', 'list', '--domain', 'example.com'])
    expect(listed.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: { action: 'get', domain: 'example.com' },
    })

    const deleted = await runCli(['cookies', 'delete', 'sid'])
    expect(deleted.fetchCalls[0]!.body).toEqual({
      command: 'cookies',
      args: { action: 'delete', name: 'sid' },
    })
  })

  test('forwards storage session flag and delete to the extension', async () => {
    const deleted = await runCli(['storage', 'delete', '--session', 'draft'])
    expect(deleted.fetchCalls[0]!.body).toEqual({
      command: 'storage',
      args: { action: 'delete', key: 'draft', session: true },
    })

    const listed = await runCli(['storage', 'get', '--session'])
    expect(listed.fetchCalls[0]!.body).toEqual({
      command: 'storage',
      args: { action: 'get', session: true },
    })
  })

  test('forwards set permission/ua/timezone/locale to the extension', async () => {
    const granted = await runCli(['set', 'permission', 'geolocation'])
    expect(granted.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'permission', name: 'geolocation' },
    })

    const resetPermission = await runCli(['set', 'permission', 'geolocation', '--reset'])
    expect(resetPermission.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'permission', name: 'geolocation', reset: true },
    })

    const ua = await runCli(['set', 'ua', 'My Agent 1.0'])
    expect(ua.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'ua', value: 'My Agent 1.0' },
    })

    const resetUa = await runCli(['set', 'ua', '--reset'])
    expect(resetUa.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'ua', value: '' },
    })

    const timezone = await runCli(['set', 'timezone', 'Asia/Shanghai'])
    expect(timezone.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'timezone', value: 'Asia/Shanghai' },
    })

    const locale = await runCli(['set', 'locale', 'zh-CN'])
    expect(locale.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'locale', value: 'zh-CN' },
    })
  })

  test('forwards network requests --filter to the paginated extension query', async () => {
    const result = await runCli(['network', 'requests', '--filter', 'queryUnit'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'network',
      args: { action: 'requests', filter: 'queryUnit' },
    })
  })

  test('forwards console level filtering to the paginated extension query', async () => {
    const payload = {
      ok: true,
      result: {
        messages: [
          { type: 'error', text: 'e', timestamp: 1 },
          { type: 'warning', text: 'w', timestamp: 2 },
        ],
        pagination: { currentPage: 0, totalPages: 2, hasNextPage: true },
      },
    }

    const filtered = await runCli(['console', '--level', 'warning', '--page-size', '1'], payload)
    expect(filtered.exitCode).toBe(0)
    expect(filtered.fetchCalls[0]!.body).toEqual({
      command: 'console',
      args: { action: 'list', level: 'warning', pageSize: 1 },
    })
    const filteredOutput = JSON.parse(filtered.stdout)
    expect(filteredOutput.result.messages.map((message: { type: string }) => message.type)).toEqual(
      ['error', 'warning'],
    )
    expect(filteredOutput.result.pagination).toEqual({ hasMore: true })

    const unfiltered = await runCli(['console'], payload)
    expect(unfiltered.fetchCalls[0]!.body?.args).not.toHaveProperty('level')
  })
})
