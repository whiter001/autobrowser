import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cliErrorPayload, runCli, type CliCommandBody } from './command-line-test-utils.js'

async function expectCommandBody(argv: string[], expectedBody: CliCommandBody) {
  const result = await runCli(argv)
  expect(result.exitCode).toBe(0)
  expect(result.fetchCalls).toHaveLength(1)
  expect(result.fetchCalls[0]!.body).toEqual(expectedBody)
  return result
}

async function expectCliError(argv: string[], messagePart: string) {
  const result = await runCli(argv)
  expect(result.exitCode).not.toBe(0)
  expect(result.fetchCalls).toHaveLength(0)
  const error = cliErrorPayload(result.stdout)
  expect(error.ok).toBe(false)
  expect(error.error.message).toContain(messagePart)
  return result
}

describe('cli pdf arguments and output', () => {
  test('pdf 无参数发送空 args 并保留 dataUrl 回执', async () => {
    const dataUrl = 'data:application/pdf;base64,AAAA'
    const result = await runCli(['pdf'], {
      ok: true,
      result: { tabId: 7, mimeType: 'application/pdf', dataUrl },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({ command: 'pdf', args: {} })
    const output = JSON.parse(result.stdout) as {
      ok: boolean
      result: Record<string, unknown>
    }
    expect(output.ok).toBe(true)
    expect(output.result.dataUrl).toBe(dataUrl)
  })

  test('pdf 全部打印 flags 正确映射', async () => {
    const result = await expectCommandBody(
      [
        'pdf',
        '--format',
        'A4',
        '--landscape',
        '--scale',
        '1.5',
        '--margin',
        '2',
        '--margin-top',
        '1',
        '--page-ranges',
        '1-3',
        '--no-print-background',
        '--prefer-css-page-size',
        '--display-header-footer',
        '--header-template',
        '<h1>Header</h1>',
        '--footer-template',
        '<footer>Footer</footer>',
      ],
      {
        command: 'pdf',
        args: {
          format: 'a4',
          landscape: true,
          scale: 1.5,
          marginTop: 1,
          marginBottom: 2,
          marginLeft: 2,
          marginRight: 2,
          pageRanges: '1-3',
          printBackground: false,
          preferCSSPageSize: true,
          displayHeaderFooter: true,
          headerTemplate: '<h1>Header</h1>',
          footerTemplate: '<footer>Footer</footer>',
        },
      },
    )
    expect(result.exitCode).toBe(0)
  })

  test('pdf --margin 与单侧覆盖和参数顺序无关', async () => {
    const expectedArgs = {
      marginTop: 1,
      marginBottom: 3,
      marginLeft: 4,
      marginRight: 5,
    }
    for (const marginArgs of [
      ['--margin', '2', '--margin-top', '1'],
      ['--margin-top', '1', '--margin', '2'],
    ]) {
      await expectCommandBody(
        ['pdf', ...marginArgs, '--margin-bottom', '3', '--margin-left', '4', '--margin-right', '5'],
        { command: 'pdf', args: expectedArgs },
      )
    }
    await expectCommandBody(['pdf', '--margin', '2'], {
      command: 'pdf',
      args: { marginTop: 2, marginBottom: 2, marginLeft: 2, marginRight: 2 },
    })
  })

  test('pdf --paper-width/--paper-height 与 --print-background 开关映射', async () => {
    await expectCommandBody(['pdf', '--paper-width', '10', '--paper-height', '14'], {
      command: 'pdf',
      args: { paperWidth: 10, paperHeight: 14 },
    })
    await expectCommandBody(['pdf', '--print-background'], {
      command: 'pdf',
      args: { printBackground: true },
    })
  })

  test('pdf 把 dataUrl 解码落盘并自动创建父目录，--json 回执不含 dataUrl', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-pdf-cli-'))
    try {
      const outPath = path.join(dir, 'nested', 'out.pdf')
      const bytes = Buffer.from('%PDF-1.4\npdf cli test\n')
      const dataUrl = `data:application/pdf;base64,${bytes.toString('base64')}`
      const result = await runCli(['pdf', outPath, '--json'], {
        ok: true,
        result: { tabId: 7, mimeType: 'application/pdf', dataUrl },
      })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({ command: 'pdf', args: {} })
      const written = await readFile(outPath)
      expect(written.equals(bytes)).toBe(true)
      const output = JSON.parse(result.stdout) as {
        ok: boolean
        result: Record<string, unknown>
      }
      expect(output.ok).toBe(true)
      expect(output.result).toMatchObject({
        tabId: 7,
        mimeType: 'application/pdf',
        path: outPath,
        bytes: bytes.byteLength,
      })
      expect(output.result).not.toHaveProperty('dataUrl')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('pdf 非 JSON 模式有输出路径时只打印路径行', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-pdf-cli-raw-'))
    try {
      const outPath = path.join(dir, 'raw.pdf')
      const dataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-1.4 raw').toString('base64')}`
      const result = await runCli(['pdf', outPath, '--raw'], {
        ok: true,
        result: { tabId: 7, mimeType: 'application/pdf', dataUrl },
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe(`${outPath}\n`)
      expect((await readFile(outPath)).toString()).toBe('%PDF-1.4 raw')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('pdf 解析错误返回非零退出码且不发请求', async () => {
    await expectCliError(['pdf', '--path', 'out.pdf'], 'unsupported pdf option --path')
    await expectCliError(
      ['pdf', '--format', 'a4', '--paper-width', '8'],
      '--format cannot be combined with --paper-width or --paper-height',
    )
    await expectCliError(['pdf', '--format', 'b5'], 'invalid pdf format')
    await expectCliError(['pdf', '--scale', '0.05'], 'scale')
    await expectCliError(['pdf', '--scale', '2.1'], 'scale')
    await expectCliError(['pdf', '--margin', '-1'], 'margin')
    await expectCliError(['pdf', '--paper-width', '0'], 'paper width')
    await expectCliError(['pdf', '--landscape', '--landscape'], 'duplicate option: --landscape')
    await expectCliError(
      ['pdf', '--print-background', '--no-print-background'],
      '--no-print-background cannot be combined with --print-background',
    )
    await expectCliError(['pdf', '--format'], 'missing value for --format')
    await expectCliError(['pdf', 'a.pdf', 'b.pdf'], 'unexpected extra argument for pdf')
  })
})

describe('cli set ua', () => {
  test('set ua 解析 platform/accept-language 与空格拼接的 UA 文本', async () => {
    await expectCommandBody(
      ['set', 'ua', '--platform', 'Win32', '--accept-language', 'zh-CN', 'My', 'Agent', '2.0'],
      {
        command: 'set',
        args: {
          type: 'ua',
          value: 'My Agent 2.0',
          platform: 'Win32',
          acceptLanguage: 'zh-CN',
        },
      },
    )
    await expectCommandBody(['set', 'ua', '--', '--platform', 'literal-ua'], {
      command: 'set',
      args: { type: 'ua', value: '--platform literal-ua' },
    })
    await expectCommandBody(['set', 'ua', '--reset'], {
      command: 'set',
      args: { type: 'ua', value: '' },
    })
  })

  test('set ua 拒绝未知 flag、reset 冲突、缺值与重复选项', async () => {
    await expectCliError(['set', 'ua', '--foo'], 'unsupported set ua option: --foo')
    await expectCliError(
      ['set', 'ua', '--reset', 'Agent'],
      '--reset cannot be combined with user agent text or other set ua options',
    )
    await expectCliError(
      ['set', 'ua', '--reset', '--platform', 'Win32'],
      '--reset cannot be combined with user agent text or other set ua options',
    )
    await expectCliError(['set', 'ua', '--platform'], 'missing value for --platform')
    await expectCliError(
      ['set', 'ua', '--platform', 'Win32', '--platform', 'Linux'],
      'duplicate option: --platform',
    )
  })
})

describe('cli set network', () => {
  test('set network 无参查询与完整字段（含保留 false）映射', async () => {
    await expectCommandBody(['set', 'network'], {
      command: 'set',
      args: { type: 'network' },
    })
    await expectCommandBody(
      [
        'set',
        'network',
        '--latency',
        '200',
        '--download',
        '500000',
        '--upload-throughput',
        '100000',
        '--offline',
        'false',
        '--connection-type',
        'WIFI',
        '--bypass-service-worker',
        'false',
      ],
      {
        command: 'set',
        args: {
          type: 'network',
          latency: 200,
          downloadThroughput: 500000,
          uploadThroughput: 100000,
          offline: false,
          connectionType: 'wifi',
          bypassServiceWorker: false,
        },
      },
    )
  })

  test('set network 裸 --offline/--bypass-service-worker 与 --reset', async () => {
    await expectCommandBody(['set', 'network', '--offline', '--bypass-service-worker'], {
      command: 'set',
      args: { type: 'network', offline: true, bypassServiceWorker: true },
    })
    await expectCommandBody(['set', 'network', '--reset'], {
      command: 'set',
      args: { type: 'network', reset: true },
    })
  })

  test('set network 拒绝别名重复、--reset 冲突、非法取值与缺值', async () => {
    await expectCliError(
      ['set', 'network', '--download', '1', '--download-throughput', '2'],
      'duplicate option: --download-throughput',
    )
    await expectCliError(
      ['set', 'network', '--upload', '1', '--upload-throughput', '2'],
      'duplicate option: --upload-throughput',
    )
    await expectCliError(
      ['set', 'network', '--reset', '--latency', '10'],
      '--reset cannot be combined with other set network options',
    )
    await expectCliError(
      ['set', 'network', '--reset', '--offline'],
      '--reset cannot be combined with other set network options',
    )
    await expectCliError(['set', 'network', '--connection-type', '5g'], 'invalid connection type')
    await expectCliError(['set', 'network', '--latency', '-1'], 'latency')
    await expectCliError(['set', 'network', '--latency'], 'missing value for --latency')
    await expectCliError(
      ['set', 'network', '--latency', '1', '--latency', '2'],
      'duplicate option: --latency',
    )
    await expectCliError(['set', 'network', '--foo'], 'unsupported set network option: --foo')
  })
})

describe('cli set cache', () => {
  test('set cache 查询、开启与关闭映射', async () => {
    await expectCommandBody(['set', 'cache'], { command: 'set', args: { type: 'cache' } })
    for (const verb of ['on', 'true', 'reset', '--reset']) {
      await expectCommandBody(['set', 'cache', verb], {
        command: 'set',
        args: { type: 'cache', enabled: true },
      })
    }
    for (const verb of ['off', 'false']) {
      await expectCommandBody(['set', 'cache', verb], {
        command: 'set',
        args: { type: 'cache', enabled: false },
      })
    }
  })

  test('set cache 拒绝非法值与多余参数', async () => {
    await expectCliError(['set', 'cache', 'maybe'], 'invalid set cache value')
    await expectCliError(['set', 'cache', 'on', 'off'], 'unexpected extra arguments for set cache')
  })
})

describe('cli set block-urls', () => {
  test('set block-urls 多 pattern 去重、无参查询、--reset 与 -- 字面量', async () => {
    await expectCommandBody(['set', 'block-urls'], {
      command: 'set',
      args: { type: 'block-urls' },
    })
    await expectCommandBody(['set', 'block-urls', '*.png', '*.gif', '*.png'], {
      command: 'set',
      args: { type: 'block-urls', urls: ['*.png', '*.gif'] },
    })
    await expectCommandBody(['set', 'block-urls', '--reset'], {
      command: 'set',
      args: { type: 'block-urls', urls: [] },
    })
    await expectCommandBody(['set', 'block-urls', '--', '--weird', '*.png'], {
      command: 'set',
      args: { type: 'block-urls', urls: ['--weird', '*.png'] },
    })
  })

  test('set block-urls 拒绝 reset 冲突、未知选项与空 pattern', async () => {
    await expectCliError(
      ['set', 'block-urls', '--reset', '*.png'],
      '--reset cannot be combined with URL patterns',
    )
    await expectCliError(['set', 'block-urls', '--foo'], 'unsupported set block-urls option: --foo')
    await expectCliError(['set', 'block-urls', '--reset', '--reset'], 'duplicate option: --reset')
    await expectCliError(['set', 'block-urls', ''], 'blocked URL pattern must not be empty')
  })
})

describe('cli network route resource types', () => {
  test('--resource-type 可重复、大小写归一化并去重后发送', async () => {
    await expectCommandBody(
      [
        'network',
        'route',
        '*',
        '--abort',
        '--resource-type',
        'Image',
        '--resource-type',
        'font',
        '--resource-type',
        'image',
      ],
      {
        command: 'network',
        args: { action: 'route', url: '*', abort: true, resourceTypes: ['Image', 'Font'] },
      },
    )
    await expectCommandBody(
      ['network', 'route', '**/*', '--body', '{"ok":true}', '--resource-type', 'xhr'],
      {
        command: 'network',
        args: {
          action: 'route',
          url: '**/*',
          abort: false,
          body: { ok: true },
          resourceTypes: ['XHR'],
        },
      },
    )
  })

  test('--resource-type 缺少 abort/body 或非法类型时非零退出且不发请求', async () => {
    await expectCliError(
      ['network', 'route', '*', '--resource-type', 'Image'],
      '--resource-type requires --abort or --body/--body-file',
    )
    await expectCliError(
      ['network', 'route', '*', '--abort', '--resource-type', 'img'],
      'invalid resource type',
    )
    await expectCliError(
      ['network', 'route', '*', '--abort', '--resource-type'],
      'missing resource-type value',
    )
  })
})
