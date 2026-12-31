import { describe, expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  buildSystemOpenCommand,
  detectBrowserProfileLock,
  openUrl,
} from '../src/cli/browser-launch.js'
import { parseWindowsNetstatListeningPid } from '../src/cli/server-control.js'
import {
  parseFindArgs,
  parseNetworkHarStartArgs,
  parseNetworkRequestsArgs,
  parseNetworkRouteArgs,
  parseScreenshotArgs,
  parseSearchArgs,
  parseSnapshotArgs,
  parseWaitArgs,
} from '../src/cli/parse.js'
import { parseScrollArgs } from '../src/cli/commands/elements.js'
import { FIND_MAX_TIMEOUT_MS } from '../src/core/timeouts.js'
import type { BrowserLaunchConfig } from '../src/node/config.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('cli helpers', () => {
  test('uses rundll32 on windows for system url opens', () => {
    expect(
      buildSystemOpenCommand(
        'win32',
        'chrome-extension://bfccnpkjkbhceghimfjgnkigilidldep/connect.html?token=a&relayPort=1&ipcPort=2',
      ),
    ).toEqual({
      command: 'rundll32',
      args: [
        'url.dll,FileProtocolHandler',
        'chrome-extension://bfccnpkjkbhceghimfjgnkigilidldep/connect.html?token=a&relayPort=1&ipcPort=2',
      ],
    })
  })

  test('refuses to hand a chrome-extension URL to the system opener', async () => {
    // 没有显式浏览器时，交给 rundll32/open/xdg-open 只会弹"没有可打开此链接的应用"，
    // 所以必须在这里直接失败，把可执行建议留在 CLI 输出里。
    await expect(openUrl('chrome-extension://abc/connect.html', null)).rejects.toThrow(
      /cannot open a chrome-extension:\/\/ URL without an explicit browser/,
    )
  })

  test('never launches a real browser from a test process', async () => {
    // 用一个不存在的可执行文件：闸门生效时直接返回，闸门失效时会抛 ENOENT。
    // 子进程型 CLI 测试没法注入 openUrl 替身，这道闸门是它们不污染开发者浏览器的唯一保证。
    await expect(
      openUrl('http://127.0.0.1:57978/connect?token=test', {
        command: 'autobrowser-no-such-browser-binary',
        args: [],
      }),
    ).resolves.toBeUndefined()
  })

  test('AUTOBROWSER_DISABLE_BROWSER=0 can re-enable browser launches explicitly', async () => {
    const previous = process.env.AUTOBROWSER_DISABLE_BROWSER
    process.env.AUTOBROWSER_DISABLE_BROWSER = '0'
    try {
      await expect(
        openUrl('http://127.0.0.1:57978/connect?token=test', {
          command: 'autobrowser-no-such-browser-binary',
          args: [],
        }),
      ).rejects.toThrow()
    } finally {
      if (previous === undefined) delete process.env.AUTOBROWSER_DISABLE_BROWSER
      else process.env.AUTOBROWSER_DISABLE_BROWSER = previous
    }
  })

  test('detects browser profile lock signatures in stderr', () => {
    expect(detectBrowserProfileLock('Opening in existing browser session.\n')).toBe(true)
    expect(detectBrowserProfileLock('ERROR: profile is already in use')).toBe(true)
    expect(detectBrowserProfileLock('user data directory is already in use')).toBe(true)
    expect(detectBrowserProfileLock('')).toBe(false)
    expect(detectBrowserProfileLock('DevTools listening on ws://127.0.0.1:9222')).toBe(false)
  })

  test('parses the exact listening pid from netstat output', () => {
    const stdout = [
      '  TCP    0.0.0.0:57978    0.0.0.0:0     LISTENING       12345',
      '  TCP    0.0.0.0:579780   0.0.0.0:0     LISTENING       54321',
    ].join('\n')

    expect(parseWindowsNetstatListeningPid(stdout, 57978)).toBe(12345)
  })

  test('parses wait time aliases as milliseconds', () => {
    expect(parseWaitArgs(['time', '3'])).toMatchObject({
      type: 'time',
      ms: 3,
      timeout: 100000,
    })

    expect(parseWaitArgs(['3'])).toMatchObject({
      type: 'time',
      ms: 3,
      timeout: 100000,
    })
  })

  test('marks only a bare numeric duration as unit-ambiguous', () => {
    expect(parseWaitArgs(['3']).bareDuration).toBe(true)
    expect(parseWaitArgs(['time', '3']).bareDuration).toBeUndefined()
    expect(parseWaitArgs(['ms', '3']).bareDuration).toBeUndefined()
    expect(parseWaitArgs(['--ms', '3']).bareDuration).toBeUndefined()
    expect(parseWaitArgs(['#ready']).bareDuration).toBeUndefined()
  })

  test('uses --timeout-ms as the wait timeout name and retains --timeout as an alias', () => {
    expect(parseWaitArgs(['#ready', '--timeout-ms', '5000'])).toMatchObject({ timeout: 5000 })
    expect(parseWaitArgs(['#ready', '--timeout', '5000'])).toMatchObject({ timeout: 5000 })
  })

  test('rejects invalid wait durations', () => {
    expect(() => parseWaitArgs(['--timeout-ms', 'soon'])).toThrow('invalid timeout ms')
    expect(() => parseWaitArgs(['--timeout', 'soon'])).toThrow('invalid timeout ms')
    expect(() => parseWaitArgs(['--ms', ''])).toThrow('invalid ms')
    expect(() => parseWaitArgs(['time'])).toThrow('missing wait time value')
  })

  test('parses --gone as a text-gone wait modifier', () => {
    expect(parseWaitArgs(['--text', 'Loading', '--gone'])).toMatchObject({
      type: 'text',
      text: 'Loading',
      gone: true,
    })
  })

  test('rejects --gone without a text wait', () => {
    expect(() => parseWaitArgs(['#spinner', '--gone'])).toThrow('--gone requires --text')
  })

  test('treats find content values by presence so clearing a field is expressible', () => {
    expect(parseFindArgs(['text', 'Search', 'fill', ''])).toMatchObject({
      strategy: 'text',
      query: 'Search',
      action: 'fill',
      value: '',
    })
    expect(parseFindArgs(['label', 'Email', 'type', ' '])).toMatchObject({
      strategy: 'label',
      query: 'Email',
      action: 'type',
      value: ' ',
    })
    expect(parseFindArgs(['role', 'button', 'fill', 'a b c'])).toMatchObject({
      strategy: 'role',
      role: 'button',
      action: 'fill',
      value: 'a b c',
    })
    // 定位符与参数缺失仍然报错
    expect(() => parseFindArgs(['text', 'Search', 'fill'])).toThrow('missing value for find fill')
    expect(() => parseFindArgs(['text'])).toThrow('missing text value')
    expect(() => parseFindArgs(['text', 'Search', 'fill', '', '--position', 'middle'])).toThrow(
      'unsupported find position',
    )
  })

  test('parses find --timeout and --timeout-ms including 0', () => {
    expect(parseFindArgs(['role', 'button', '--timeout', '0'])).toMatchObject({ timeoutMs: 0 })
    expect(parseFindArgs(['role', 'button', '--timeout-ms', '1500', 'click'])).toMatchObject({
      timeoutMs: 1500,
      action: 'click',
    })
    expect(
      parseFindArgs(['text', '提交', '--timeout-ms', String(FIND_MAX_TIMEOUT_MS)]),
    ).toMatchObject({ timeoutMs: FIND_MAX_TIMEOUT_MS })
    expect(() =>
      parseFindArgs(['role', 'button', '--timeout', String(FIND_MAX_TIMEOUT_MS + 1)]),
    ).toThrow(`expected <= ${FIND_MAX_TIMEOUT_MS}`)
    expect(() => parseFindArgs(['role', 'button', '--timeout', '-1'])).toThrow('expected >= 0')
    expect(() => parseFindArgs(['role', 'button', '--timeout', '1.5'])).toThrow(
      'expected an integer',
    )
    expect(() =>
      parseFindArgs(['role', 'button', '--timeout', '100', '--timeout-ms', '200']),
    ).toThrow('duplicate find timeout option: --timeout-ms/--timeout')
    expect(() => parseFindArgs(['role', 'button', '--timeout-ms'])).toThrow(
      'missing timeout ms value',
    )
  })

  test('parses screenshot element targets from flags and positionals', () => {
    expect(parseScreenshotArgs(['--element', '#card'])).toMatchObject({
      element: '#card',
      path: null,
    })
    expect(parseScreenshotArgs(['@e3#p1'])).toMatchObject({
      element: '@e3#p1',
      path: null,
    })
    expect(parseScreenshotArgs(['out.png', '#card'])).toMatchObject({
      path: 'out.png',
      element: '#card',
    })
  })

  test('rejects screenshot element targets combined with --full', () => {
    expect(() => parseScreenshotArgs(['--element', '#card', '--full'])).toThrow(
      'cannot be combined',
    )
  })

  test('documents wait durations as milliseconds in help output', async () => {
    const result = await runCli(['help', 'wait'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('time <ms>')
    expect(result.stdout).toContain('固定时长（毫秒）')
    expect(result.stdout).toContain('--ms <ms> 等待固定时长，单位毫秒')
    expect(result.stdout).toContain('--timeout-ms <ms> 总超时时间，单位毫秒')
    expect(result.stdout).toContain('是旧版别名')
  })

  test('documents --timeout as an alias while keeping --timeout-ms canonical', async () => {
    const helps = await Promise.all(
      [['goto'], ['open'], ['reload'], ['tab', 'new'], ['eval'], ['run']].map((path) =>
        runCli(['help', ...path]),
      ),
    )

    for (const result of helps) {
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      // 正式名仍是 --timeout-ms，--timeout 只作为兼容别名出现在说明里
      expect(result.stdout).toContain('[--timeout-ms <ms>]')
      expect(result.stdout).toContain('--timeout 可作为 --timeout-ms 的别名')
    }
  })

  test('documents root server ports in help output', async () => {
    const result = await runCli(['help'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('--relay-port <port>')
    expect(result.stdout).toContain('--ipc-port <port>')
    expect(result.stdout).toContain('--tab <tN|id>')
    expect(result.stdout).toContain('--frame <@fN|selector>')
    expect(result.stdout).toContain('--extension-id <id>')
    expect(result.stdout).toContain('--browser-command <command>')
    expect(result.stdout).toContain('--browser-arg <arg>')
    expect(result.stdout).toContain('--session <name>')
    expect(result.stdout).toContain('--engine <chromium|firefox|webkit>')
    expect(result.stdout).toContain('--webdriver-url <url>')
    expect(result.stdout).toContain('--brief       输出简洁文本')
  })

  test('documents tab, find, and get help output', async () => {
    const tabHelp = await runCli(['help', 'tab'])
    expect(tabHelp.exitCode).toBe(0)
    expect(tabHelp.stdout).toContain('autobrowser tab new [url|--url <url>]')
    expect(tabHelp.stdout).toContain('autobrowser tab close [tN]')

    const tabNewHelp = await runCli(['help', 'tab', 'new'])
    expect(tabNewHelp.exitCode).toBe(0)
    expect(tabNewHelp.stdout).toContain('--url <url> 与位置 URL 等价')

    const findHelp = await runCli(['help', 'find'])
    expect(findHelp.exitCode).toBe(0)
    expect(findHelp.stdout).toContain(
      'autobrowser find <role|text|label|placeholder|alt|title|test-id|exact-name> <query> [locate|click|fill|type|hover|focus|check|uncheck|text] [value]',
    )
    expect(findHelp.stdout).toContain('--name <name>')
    expect(findHelp.stdout).toContain('--exact')
    expect(findHelp.stdout).toContain('--position <first|last|nth=N>')
    expect(findHelp.stdout).toContain('--candidates <n>')

    const getHelp = await runCli(['help', 'get'])
    expect(getHelp.exitCode).toBe(0)
    expect(getHelp.stdout).toContain('autobrowser get <attribute> [selector]')
    expect(getHelp.stdout).toContain('title、url 和 cdp-url 读取当前页面并忽略选择器')
    expect(getHelp.stdout).toContain('其他属性名会透传给页面元素')
  })

  test('documents click refs, snapshot limits, and network request filtering', async () => {
    const clickHelp = await runCli(['help', 'click'])
    expect(clickHelp.exitCode).toBe(0)
    expect(clickHelp.stdout).toContain('autobrowser click <selector|@eN>')
    expect(clickHelp.stdout).toContain('直接使用 snapshot 返回的元素引用')

    const snapshotHelp = await runCli(['help', 'snapshot'])
    expect(snapshotHelp.exitCode).toBe(0)
    expect(snapshotHelp.stdout).toContain('--limit <1..200>')
    expect(snapshotHelp.stdout).toContain('没有 --selector 选项')

    const requestsHelp = await runCli(['help', 'network', 'requests'])
    expect(requestsHelp.exitCode).toBe(0)
    expect(requestsHelp.stdout).toContain(
      'autobrowser network requests --filter centralized/policy --type xhr,fetch --sort newest',
    )
    expect(requestsHelp.stdout).toContain('--include-pattern 仅属于 network har start')
    expect(requestsHelp.stdout).toContain('data: 字体/图片资源')

    const requestHelp = await runCli(['help', 'network', 'request'])
    expect(requestHelp.exitCode).toBe(0)
    expect(requestHelp.stdout).toContain('--include-details 只属于 network requests 列表')
  })

  test('documents search help output', async () => {
    const result = await runCli(['help', 'search'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(
      'autobrowser search <query|/regex/flags> [--context <n>] [--limit <n>]',
    )
    expect(result.stdout).toContain('--context <n>')
    expect(result.stdout).toContain('--limit <n>')
  })

  test('documents eval help for timeout and complex script input', async () => {
    const result = await runCli(['help', 'eval'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain(
      'autobrowser eval [--stdin|--file <path>|--base64] [--timeout-ms <ms>] [--max-result-bytes <n>] [--arg <key=value> ...|--args-json <json-object>] [--offset <n>] [--limit <n>] [--output <path>] [--element <selector>] [--expr] <script>',
    )
    expect(result.stdout).toContain('--max-result-bytes <n>')
    expect(result.stdout).toContain('--output <path>')
    expect(result.stdout).toContain('已存在的文件会被覆盖')
    expect(result.stdout).toContain('--element <selector>')
    expect(result.stdout).toContain('--expr <script>')
    expect(result.stdout).toContain('--arg <key=value>')
    expect(result.stdout).toContain('--args-json')
    expect(result.stdout).toContain('--offset <n>')
    expect(result.stdout).toContain('--limit <n>')
    expect(result.stdout).toContain('--timeout-ms <ms>')
    expect(result.stdout).toContain('--file <path>  从文件读取复杂或多行的脚本源码')
    expect(result.stdout).toContain('--stdin  从 stdin 读取复杂或多行的脚本源码')
    expect(result.stdout).toContain('支持顶层 return 与 await')
    expect(result.stdout).toContain('复杂交互请拆成更小的浏览器命令或脚本步骤')
  })

  test('documents eval source routing and a real PowerShell stdin example', async () => {
    const result = await runCli(['help', 'eval'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('仅适用于简单的单行表达式')
    expect(result.stdout).toContain(
      '源码包含 CSS 选择器、JSON、正则、模板字符串或多行内容时，请直接使用 --file 或 --stdin',
    )
    expect(result.stdout).toContain('一次性脚本走 --stdin')
    expect(result.stdout).toContain('--base64 用于机器生成的载荷')
    expect(result.stdout).toContain('PowerShell 示例')
    expect(result.stdout).toContain("@'")
    expect(result.stdout).toContain(`document.querySelectorAll('a[href*="/n/"]')`)
    expect(result.stdout).toContain("'@ | autobrowser.exe eval --stdin")
  })

  test('routes eval source, timeout and optional result size limit', async () => {
    const script = 'JSON.stringify({ marker: "document", title: document.title })'
    const result = await runCli([
      'eval',
      '--expr',
      script,
      '--timeout-ms',
      '5000',
      '--max-result-bytes',
      '1024',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'eval',
      args: { script, timeoutMs: 5000, maxResultBytes: 1024, responseFormat: 'concise' },
    })

    const missing = await runCli(['eval', '--expr'])
    expect(missing.exitCode).toBe(1)
    expect(missing.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(missing.stdout).error.message).toContain('missing value for --expr')
  })

  test('routes the eval --timeout alias and rejects duplicate timeout names', async () => {
    const script = 'document.title'
    const aliased = await runCli(['eval', '--expr', script, '--timeout', '4500'])
    expect(aliased.exitCode).toBe(0)
    expect(aliased.fetchCalls[0]!.body?.args).toMatchObject({ timeoutMs: 4500 })

    for (const timeoutArgs of [
      ['--timeout-ms', '4500', '--timeout', '5000'],
      ['--timeout', '4500', '--timeout', '5000'],
    ]) {
      const duplicate = await runCli(['eval', '--expr', script, ...timeoutArgs])
      expect(duplicate.exitCode).toBe(1)
      expect(duplicate.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(duplicate.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain('duplicate')
    }
  })

  test('parses repeatable eval --arg values into the script args object', async () => {
    const script = 'args.keyword'
    const result = await runCli([
      'eval',
      '--expr',
      script,
      '--arg',
      'keyword=shoes',
      '--arg',
      'page=2',
      '--arg',
      'empty=',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'eval',
      args: {
        script,
        args: { keyword: 'shoes', page: '2', empty: '' },
        responseFormat: 'concise',
      },
    })
  })

  test('accepts eval --args-json and rejects mixing it with --arg', async () => {
    const script = 'args'
    const result = await runCli(['eval', '--expr', script, '--args-json', '{"keyword":"shoes"}'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).toMatchObject({ args: { keyword: 'shoes' } })

    for (const argv of [
      ['--arg', 'keyword=shoes', '--args-json', '{"keyword":"other"}'],
      ['--args-json', '{"keyword":"other"}', '--arg', 'keyword=shoes'],
    ]) {
      const mixed = await runCli(['eval', '--expr', script, ...argv])
      expect(mixed.exitCode).toBe(1)
      expect(mixed.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(mixed.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain('cannot be combined')
    }
  })

  test('rejects malformed eval --arg and --args-json payloads', async () => {
    for (const [argv, message] of [
      [['--arg', 'keyword'], 'expected key=value'],
      [['--arg', '=shoes'], 'key must be non-empty'],
      [['--arg', 'a.b=shoes'], 'must not contain "."'],
      [['--arg', 'keyword=one', '--arg', 'keyword=two'], 'duplicate --arg key'],
      [['--args-json', '[1,2]'], 'expected a JSON object'],
      [['--args-json', '{oops'], 'expected a JSON object'],
      [['--args-json', '{"a.b":"x"}'], 'must not contain "."'],
      [['--args-json', '{"":"x"}'], 'keys must be non-empty'],
      [['--arg'], 'missing value for --arg'],
    ] as const) {
      const result = await runCli(['eval', '--expr', '1', ...argv])
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toContain(message)
    }
  })

  test('forwards eval pagination options and validates their bounds', async () => {
    const script = 'document.body.innerText'
    const result = await runCli(['eval', '--expr', script, '--offset', '10', '--limit', '50'])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body?.args).toMatchObject({ offset: 10, limit: 50 })

    for (const [argv, message] of [
      [['--offset', '-1'], 'expected >= 0'],
      [['--offset', '1.5'], 'expected an integer'],
      [['--limit', '0'], 'expected >= 1'],
      [['--limit', 'x'], 'expected a finite number'],
    ] as const) {
      const invalid = await runCli(['eval', '--expr', script, ...argv])
      expect(invalid.exitCode).toBe(1)
      expect(invalid.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(invalid.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(cliErrorPayload(invalid.stdout).error.message).toContain(message)
    }
  })

  test('writes large eval results to --output and keeps stdout small', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-output-'))
    const outputPath = path.join(dir, 'result.json')
    // 120000 字节远高于 concise 的 32768 上限，必须靠 detailed 默认值才不会被扩展拒绝
    const body = '正文'.repeat(20_000)
    const script = 'document.body.innerText'
    const evalResult = { body, meta: { url: 'https://example.com/article' } }

    const result = await runCli(['eval', '--expr', script, '--output', outputPath], {
      ok: true,
      result: evalResult,
    })

    expect(result.exitCode).toBe(0)
    // output 是客户端侧落盘选项，不发给 relay；未显式指定格式时按 detailed 执行
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'eval',
      args: { script, responseFormat: 'detailed' },
    })

    const content = await readFile(outputPath, 'utf8')
    expect(content).toBe(`${JSON.stringify(evalResult, null, 2)}\n`)
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(32 * 1024)

    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      result: {
        path: outputPath,
        format: 'json',
        bytes: Buffer.byteLength(content, 'utf8'),
        meta: { url: 'https://example.com/article' },
      },
    })
    // 大正文只落盘：stdout 不应再出现结果内容
    expect(result.stdout).not.toContain('正文正文')
    expect(result.stderr).toBe('')
  })

  test('resolves eval --output against the working directory and overwrites files', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-output-'))
    const outputPath = path.join(dir, 'nested', 'result.json')
    await mkdir(path.dirname(outputPath), { recursive: true })
    await writeFile(outputPath, 'stale content')
    const relativePath = path.relative(process.cwd(), outputPath)

    const result = await runCli(['eval', '--expr', 'payload', '--output', relativePath], {
      ok: true,
      result: ['first', 'second'],
    })

    expect(result.exitCode).toBe(0)
    const payload = JSON.parse(result.stdout)
    expect(payload.result).toMatchObject({
      path: path.resolve(relativePath),
      format: 'json',
    })
    expect(payload.result.path).toBe(outputPath)
    expect(await readFile(outputPath, 'utf8')).toBe('[\n  "first",\n  "second"\n]\n')
  })

  test('keeps the concise 32KiB limit when --response-format is explicit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-output-'))
    const outputPath = path.join(dir, 'result.json')

    const result = await runCli(
      [
        'eval',
        '--expr',
        'document.body.innerText',
        '--output',
        outputPath,
        '--response-format',
        'concise',
      ],
      {
        ok: false,
        error: {
          message: 'eval result is 70000 bytes, exceeding the 32768-byte limit',
          code: 'EVAL_RESULT_TOO_LARGE',
        },
      },
    )

    // 显式 concise 不被 --output 改写，扩展仍按 32KiB 拒绝
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'eval',
      args: { script: 'document.body.innerText', responseFormat: 'concise' },
    })
    expect(result.exitCode).toBe(1)
    // 运行期错误在 JSON 模式下走 stdout，与成功响应同一位置
    const failure = JSON.parse(result.stdout)
    expect(failure.error.code).toBe('EVAL_RESULT_TOO_LARGE')
    expect(failure.error.message).toContain('exceeding the 32768-byte limit')
    await expect(readFile(outputPath, 'utf8')).rejects.toThrow()
  })

  test('forwards --max-result-bytes ahead of the --output detailed default', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-output-'))
    const outputPath = path.join(dir, 'result.json')

    const explicit = await runCli(
      ['eval', '--expr', 'value', '--output', outputPath, '--max-result-bytes', '1024'],
      { ok: true, result: { value: 1 } },
    )
    expect(explicit.fetchCalls[0]!.body?.args).toEqual({
      script: 'value',
      maxResultBytes: 1024,
      responseFormat: 'detailed',
    })

    const concise = await runCli(
      [
        'eval',
        '--expr',
        'value',
        '--output',
        outputPath,
        '--response-format',
        'concise',
        '--max-result-bytes',
        '1024',
      ],
      { ok: true, result: { value: 1 } },
    )
    // 上限显式给出时优先级最高；显式 concise 也保持不变
    expect(concise.fetchCalls[0]!.body?.args).toEqual({
      script: 'value',
      maxResultBytes: 1024,
      responseFormat: 'concise',
    })
  })

  test('rejects a missing --output value without sending the command', async () => {
    const missing = await runCli(['eval', '--expr', 'value', '--output'])

    expect(missing.exitCode).toBe(1)
    expect(missing.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(missing.stdout).error.message).toContain('missing value for --output')
  })

  test('surfaces eval --output write failures as normal CLI errors', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-output-'))
    const outputPath = path.join(dir, 'missing-dir', 'result.json')

    const result = await runCli(['eval', '--expr', 'value', '--output', outputPath], {
      ok: true,
      result: 42,
    })

    expect(result.exitCode).toBe(1)
    expect(cliErrorPayload(result.stdout).error.message).toMatch(/ENOENT|no such file/i)
  })

  test('routes CDP JSON params and rejects non-object payloads', async () => {
    const positional = await runCli([
      'cdp',
      'Runtime.evaluate',
      '{"expression":"6 * 7","returnByValue":true}',
    ])
    expect(positional.exitCode).toBe(0)
    expect(positional.fetchCalls[0]!.body).toEqual({
      command: 'cdp',
      args: { method: 'Runtime.evaluate', params: { expression: '6 * 7', returnByValue: true } },
    })

    const flagged = await runCli(['cdp', 'Page.getLayoutMetrics', '--params', '{}'])
    expect(flagged.exitCode).toBe(0)
    expect(flagged.fetchCalls[0]!.body?.args).toEqual({
      method: 'Page.getLayoutMetrics',
      params: {},
    })

    const invalid = await runCli(['cdp', 'Runtime.evaluate', '[]'])
    expect(invalid.exitCode).toBe(1)
    expect(invalid.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(invalid.stdout).error.message).toContain(
      'CDP params must be a JSON object',
    )
  })

  test('routes WebMCP discovery and object args with strict input validation', async () => {
    const listed = await runCli(['webmcp', 'list'])
    expect(listed.fetchCalls[0]!.body).toEqual({ command: 'webmcp', args: { action: 'list' } })
    const called = await runCli(['webmcp', 'call', 'lookup', '--params', '{"id":42}'])
    expect(called.fetchCalls[0]!.body).toEqual({
      command: 'webmcp',
      args: { action: 'call', name: 'lookup', args: { id: 42 } },
    })
    const invalid = await runCli(['webmcp', 'call', 'lookup', '[]'])
    expect(invalid.exitCode).toBe(1)
    expect(invalid.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(invalid.stdout).error.message).toContain(
      'WebMCP args must be a JSON object',
    )
  })

  test('parses scroll arguments into page scrolling or element scrolling', () => {
    // 单个数字：页面纵向滚动
    expect(parseScrollArgs(['600'])).toEqual({ selector: null, deltaX: 0, deltaY: 600 })
    // 两个数字：页面 XY 滚动，先 deltaX 后 deltaY
    expect(parseScrollArgs(['0', '1800'])).toEqual({ selector: null, deltaX: 0, deltaY: 1800 })
    // 选择器模式保持原有语义
    expect(parseScrollArgs(['#main'])).toEqual({ selector: '#main', deltaX: 0, deltaY: 100 })
    expect(parseScrollArgs(['#main', '0', '1800'])).toEqual({
      selector: '#main',
      deltaX: 0,
      deltaY: 1800,
    })
    expect(parseScrollArgs(['', '0', '1800'])).toEqual({
      selector: null,
      deltaX: 0,
      deltaY: 1800,
    })
    expect(() => parseScrollArgs(['0', '1800', 'extra'])).toThrow(
      'unexpected extra argument for scroll',
    )
    expect(() => parseScrollArgs(['#main', '0', '100', 'extra'])).toThrow(
      'unexpected extra argument for scroll',
    )
    expect(() => parseScrollArgs(['600', 'soon'])).toThrow('invalid scroll deltaY')
    // 选项风格参数不能被当成 CSS 选择器或数字
    expect(() => parseScrollArgs(['--direction', 'down', '--amount', '1500'])).toThrow(
      'unsupported scroll option',
    )
  })

  test('routes numeric scroll arguments as page scrolling instead of CSS selectors', async () => {
    const pageVertical = await runCli(['scroll', '600'])
    expect(pageVertical.exitCode).toBe(0)
    expect(pageVertical.fetchCalls[0]!.body).toEqual({
      command: 'scroll',
      args: { selector: null, deltaX: 0, deltaY: 600 },
    })

    const pageXY = await runCli(['scroll', '0', '1800'])
    expect(pageXY.exitCode).toBe(0)
    expect(pageXY.fetchCalls[0]!.body).toEqual({
      command: 'scroll',
      args: { selector: null, deltaX: 0, deltaY: 1800 },
    })

    const elementScroll = await runCli(['scroll', '#main', '0', '1800'])
    expect(elementScroll.fetchCalls[0]!.body).toEqual({
      command: 'scroll',
      args: { selector: '#main', deltaX: 0, deltaY: 1800 },
    })

    const emptySelector = await runCli(['scroll', '', '0', '1800'])
    expect(emptySelector.fetchCalls[0]!.body).toEqual({
      command: 'scroll',
      args: { selector: null, deltaX: 0, deltaY: 1800 },
    })
  })

  test('rejects invalid scroll deltas and extra scroll arguments', async () => {
    const invalid = await runCli(['scroll', '600', 'soon'])
    expect(invalid.exitCode).toBe(1)
    expect(invalid.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(invalid.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(cliErrorPayload(invalid.stdout).error.message).toContain('invalid scroll deltaY')

    const extra = await runCli(['scroll', '0', '1800', 'extra'])
    expect(extra.exitCode).toBe(1)
    expect(extra.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(extra.stdout).error.message).toContain(
      'unexpected extra argument for scroll',
    )

    const optionStyle = await runCli(['scroll', '--direction', 'down', '--amount', '1500'])
    expect(optionStyle.exitCode).toBe(1)
    expect(optionStyle.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(optionStyle.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(cliErrorPayload(optionStyle.stdout).error.message).toContain('unsupported scroll option')
  })

  test('documents the three scroll forms in help output', async () => {
    const result = await runCli(['help', 'scroll'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    expect(result.stdout).toContain('autobrowser scroll <deltaY>')
    expect(result.stdout).toContain('autobrowser scroll <deltaX> <deltaY>')
    expect(result.stdout).toContain('autobrowser scroll <selector> [deltaX] [deltaY]')
    expect(result.stdout).toContain('单数字：页面纵向滚动')
    expect(result.stdout).toContain('两个数字：页面 XY 滚动')
    expect(result.stdout).toContain('选择器：滚动指定元素')
  })

  test('routes feed collect with virtual-list limits and dedupe options', async () => {
    const result = await runCli([
      'feed',
      'collect',
      'article',
      '--limit',
      '30',
      '--dedupe',
      'url',
      '--max-scrolls',
      '10',
      '--pause-ms',
      '100',
      '--stall-rounds',
      '2',
    ])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'feed',
      args: {
        selector: 'article',
        limit: 30,
        dedupe: 'url',
        maxScrolls: 10,
        pauseMs: 100,
        stallRounds: 2,
      },
    })
  })

  test('collect run executes a network-first spec and writes JSONL through the CLI', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-collect-cli-'))
    const specPath = path.join(directory, 'task.json')
    await writeFile(
      specPath,
      JSON.stringify({
        name: 'cli-api',
        mode: 'network',
        startUrl: 'https://example.com',
        output: 'items.jsonl',
        network: { urlPattern: '/api/items', itemsPath: 'data.items' },
      }),
    )
    const result = await runCli(['collect', 'run', specPath], undefined, {
      fetchImpl: async (_url, init = {}) => {
        const { command, args } = JSON.parse(String(init.body))
        if (command === 'goto') return Response.json({ ok: true, result: { url: args.url } })
        if (command === 'network' && args.action === 'requests') {
          return Response.json({ ok: true, result: { requests: [{ id: 'r1' }] } })
        }
        if (command === 'network' && args.action === 'request') {
          return Response.json({
            ok: true,
            result: {
              request: {
                responseBody: JSON.stringify({ data: { items: [{ id: 42 }] } }),
                pageEpoch: 2,
              },
            },
          })
        }
        throw new Error(`unexpected command ${command}`)
      },
    })
    expect(result.exitCode).toBe(0)
    const item = JSON.parse((await readFile(path.join(directory, 'items.jsonl'), 'utf8')).trim())
    expect(item).toMatchObject({ id: 42, _meta: { task: 'cli-api', mode: 'network' } })
    expect(JSON.parse(result.stdout).result).toMatchObject({ status: 'completed', itemCount: 1 })
  })

  test('routes coordinate mouse commands and file/text drops', async () => {
    const move = await runCli(['mousemove', '15', '25'])
    expect(move.fetchCalls[0]!.body).toEqual({ command: 'mousemove', args: { x: 15, y: 25 } })
    const down = await runCli(['mousedown', 'right'])
    expect(down.fetchCalls[0]!.body).toEqual({ command: 'mousedown', args: { button: 'right' } })
    const wheel = await runCli(['mousewheel', '0', '100'])
    expect(wheel.fetchCalls[0]!.body).toEqual({
      command: 'mousewheel',
      args: { deltaX: 0, deltaY: 100 },
    })
    const up = await runCli(['mouseup'])
    expect(up.fetchCalls[0]!.body).toEqual({ command: 'mouseup', args: { button: 'left' } })

    const textDrop = await runCli(['drop', '#target', '--data', 'text/plain=hello'])
    expect(textDrop.fetchCalls[0]!.body).toEqual({
      command: 'drop',
      args: { selector: '#target', data: { 'text/plain': 'hello' }, files: [] },
    })
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-drop-'))
    const filePath = path.join(dir, 'note.txt')
    await writeFile(filePath, 'file contents')
    const fileDrop = await runCli(['drop', '#target', `--path=${filePath}`])
    expect(fileDrop.fetchCalls[0]!.body?.args?.files).toEqual([
      {
        name: 'note.txt',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('file contents').toString('base64'),
      },
    ])
  })

  test('routes element eval, locator and highlight commands', async () => {
    const evalResult = await runCli(['eval', '--element', '@e1', '--expr', 'el => el.textContent'])
    expect(evalResult.fetchCalls[0]!.body).toEqual({
      command: 'eval',
      args: { script: 'el => el.textContent', element: '@e1', responseFormat: 'concise' },
    })
    const locator = await runCli(['generate-locator', '@e1'])
    expect(locator.fetchCalls[0]!.body).toEqual({ command: 'locator', args: { selector: '@e1' } })
    const highlight = await runCli(['highlight', '@e1', '--style', '2px dashed red'])
    expect(highlight.fetchCalls[0]!.body).toEqual({
      command: 'highlight',
      args: { selector: '@e1', style: '2px dashed red' },
    })
    const clear = await runCli(['highlight', '--hide'])
    expect(clear.fetchCalls[0]!.body).toEqual({ command: 'highlight', args: { hide: true } })
  })

  test('routes media features and device presets with independent resets', async () => {
    const cases: [string[], { type: string; value: string }][] = [
      [['set', 'media-type', 'print'], { type: 'media-type', value: 'print' }],
      [['set', 'reduced-motion', 'reduce'], { type: 'reduced-motion', value: 'reduce' }],
      [['set', 'forced-colors', '--reset'], { type: 'forced-colors', value: '' }],
      [['set', 'contrast', 'more'], { type: 'contrast', value: 'more' }],
      [['set', 'device', 'iphone-15'], { type: 'device', value: 'iphone-15' }],
      [['set', 'device', '--reset'], { type: 'device', value: '' }],
    ]

    for (const [args, expected] of cases) {
      const result = await runCli(args)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls[0]!.body).toEqual({ command: 'set', args: expected })
    }
  })

  test('routes tracing, action log and automatic snapshot controls', async () => {
    const start = await runCli(['tracing', 'start'])
    expect(start.fetchCalls[0]!.body).toEqual({ command: 'tracing', args: { action: 'start' } })
    const actions = await runCli(['actions', 'clear'])
    expect(actions.fetchCalls[0]!.body).toEqual({ command: 'actions', args: { action: 'clear' } })
    const automatic = await runCli(['set', 'auto-snapshot', 'on'])
    expect(automatic.fetchCalls[0]!.body).toEqual({
      command: 'set',
      args: { type: 'auto-snapshot', enabled: true },
    })

    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-trace-cli-'))
    const output = path.join(dir, 'trace.json')
    const stopped = await runCli(['tracing', 'stop', output], {
      ok: true,
      result: { recording: false, data: '{"events":[]}', base64Encoded: false, bytes: 12 },
    })
    expect(stopped.exitCode).toBe(0)
    expect(JSON.parse(stopped.stdout).result.path).toBe(output)
    expect(await readFile(output, 'utf8')).toBe('{"events":[]}')
  })

  test('routes video lifecycle and writes WebM with chapter sidecar', async () => {
    const started = await runCli(['video', 'start', '--max-duration-ms', '1000'])
    expect(started.fetchCalls[0]!.body).toEqual({
      command: 'video',
      args: { action: 'start', maxDurationMs: 1000 },
    })
    const chapter = await runCli([
      'video',
      'chapter',
      'One',
      '--description',
      'Details',
      '--duration',
      '500',
    ])
    expect(chapter.fetchCalls[0]!.body?.args).toEqual({
      action: 'chapter',
      title: 'One',
      description: 'Details',
      durationMs: 500,
    })
    const callouts = await runCli([
      'video',
      'show-actions',
      '--duration',
      '600',
      '--highlight-style',
      '2px solid red',
    ])
    expect(callouts.fetchCalls[0]!.body?.args).toEqual({
      action: 'show-actions',
      durationMs: 600,
      highlightStyle: '2px solid red',
    })

    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-video-cli-'))
    const output = path.join(dir, 'capture.webm')
    const stopped = await runCli(['video', 'stop', output], {
      ok: true,
      result: {
        recording: false,
        data: Buffer.from('video').toString('base64'),
        bytes: 5,
        chapters: [{ title: 'One' }],
      },
    })
    expect(stopped.exitCode).toBe(0)
    expect(JSON.parse(stopped.stdout).result.path).toBe(output)
    expect(JSON.parse(stopped.stdout).result.chaptersPath).toBe(
      path.join(dir, 'capture.chapters.json'),
    )
    expect((await readFile(output)).toString()).toBe('video')
    expect(JSON.parse(await readFile(path.join(dir, 'capture.chapters.json'), 'utf8'))).toEqual([
      { title: 'One' },
    ])
  })

  test('documents configurable HAR limits in help output', async () => {
    const result = await runCli(['help', 'network', 'har', 'start'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('--har-max-requests <n>')
    expect(result.stdout).toContain('--har-max-body-bytes <n>')
    expect(result.stdout).toContain('--har-unlimited')
  })

  test('documents the download timeout ceiling and its transport allowance', async () => {
    const result = await runCli(['help', 'download'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(0)
    // 用户需要知道 1800000 不是可填的 timeoutMs：5000 毫秒留给传输，上限是 1795000。
    expect(result.stdout).toContain('--timeout-ms <1..1795000>')
    expect(result.stdout).toContain('5000')
    expect(result.stdout).toContain('1800000')
    expect(result.stdout).toContain('传输余量')
  })

  test('parses HAR capture limits for network har start', () => {
    expect(parseNetworkHarStartArgs(['--har-unlimited'])).toEqual({
      maxRequests: null,
      maxBodyBytes: null,
    })

    expect(
      parseNetworkHarStartArgs([
        '--har-max-requests',
        '5000',
        '--har-max-body-bytes',
        '1048576',
        '--include-pattern',
        'video.twimg.com',
        '--exclude-pattern',
        '/audio/',
      ]),
    ).toEqual({
      maxRequests: 5000,
      maxBodyBytes: 1048576,
      includePattern: 'video.twimg.com',
      excludePattern: '/audio/',
    })
  })

  test('parses search arguments with defaults', () => {
    expect(parseSearchArgs(['Sign in'])).toEqual({ query: 'Sign in', context: 3, limit: 20 })
    expect(parseSearchArgs(['/foo/i', '--context', '5', '--limit', '2'])).toEqual({
      query: '/foo/i',
      context: 5,
      limit: 2,
    })
    expect(() => parseSearchArgs([])).toThrow('missing search query')
    expect(() => parseSearchArgs(['x', '--bogus'])).toThrow('unsupported search option: --bogus')
    expect(() => parseSearchArgs(['x', 'extra'])).toThrow('unexpected extra search argument: extra')
  })

  test('rejects unsupported network request filter flags', () => {
    // '--filtter' 是故意拼错的 flag，用于验证未知选项会被拒绝
    expect(() => parseNetworkRequestsArgs(['--filtter', 'api'])).toThrow(
      'unsupported network option: --filtter',
    )
  })

  test('forwards @eN click targets unchanged to the extension', async () => {
    const result = await runCli(['click', '@e12'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'click',
      args: { selector: '@e12' },
    })
  })

  test('rejects snapshot --selector with positional or --target guidance', async () => {
    expect(() => parseSnapshotArgs(['--selector', '#panel'])).toThrow('--target <css>')

    const result = await runCli(['snapshot', '--selector', '#panel'])
    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const message = cliErrorPayload(result.stdout).error.message
    expect(message).toContain('positionally')
    expect(message).toContain('--target <css>')
  })

  test('explains that a single network request already returns details', async () => {
    const result = await runCli(['network', 'request', 'r9', '--include-details'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const message = cliErrorPayload(result.stdout).error.message
    expect(message).toContain('--include-details belongs to network requests')
    expect(message).toContain('already returns details')
  })

  test('rejects network requests --include-pattern with --filter guidance', async () => {
    const result = await runCli(['network', 'requests', '--include-pattern', 'centralized/policy'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const message = cliErrorPayload(result.stdout).error.message
    expect(message).toContain('network har start')
    expect(message).toContain('--filter <text>')
  })

  test('rejects unknown global flags before the command name', async () => {
    // '--selecor' 是故意拼错的 flag；放在命令名前必须直接报错而不是被当成命令/位置参数
    const result = await runCli(['--selecor', '#submit', 'click'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(result.stdout).error
    expect(error.message).toContain('unsupported global option: --selecor')
    expect(error.message).toContain('--tab')
    expect(error.message).toContain('--ipc-port')
  })

  test('rejects unsupported network har start flags', () => {
    expect(() => parseNetworkHarStartArgs(['--har-max-request', '10'])).toThrow(
      'unsupported network option: --har-max-request',
    )
    expect(() => parseNetworkHarStartArgs(['extra'])).toThrow(
      'unexpected extra network argument: extra',
    )
  })

  test('rejects unsupported network har start flags before dispatching commands', async () => {
    const result = await runCli(['network', 'har', 'start', '--har-max-request', '10'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'unsupported network option: --har-max-request',
    )
  })

  test('rejects unsupported network route arguments', () => {
    expect(() => parseNetworkRouteArgs(['**/api/*', '--bogus'])).toThrow(
      'unsupported network option: --bogus',
    )
    expect(() => parseNetworkRouteArgs(['**/api/*', '**/other/*'])).toThrow(
      'unexpected extra network argument: **/other/*',
    )
  })

  test('rejects unsupported wait --load values', () => {
    expect(parseWaitArgs(['--load'])).toMatchObject({ type: 'networkidle' })
    expect(parseWaitArgs(['--load', 'load'])).toMatchObject({ type: 'load' })
    expect(parseWaitArgs(['--load', 'networkidle'])).toMatchObject({ type: 'networkidle' })
    expect(() => parseWaitArgs(['--load', 'interactive'])).toThrow(
      'unsupported --load value: interactive',
    )
  })

  test('rejects missing global flag values before dispatching commands', async () => {
    const result = await runCli(['click', '--tab'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain('missing value for --tab')
  })

  test('rejects invalid global port values before dispatching commands', async () => {
    for (const portValue of ['not-a-port', '0', '65536']) {
      const result = await runCli(['--ipc-port', portValue, 'status'])

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.message).toContain('invalid --ipc-port')
    }
  })

  test('rejects invalid numeric command values before dispatching commands', async () => {
    const cases = [
      { argv: ['wait', '--ms', 'soon'], message: 'invalid ms' },
      {
        argv: ['screenshot', '--screenshot-quality', '101'],
        message: 'invalid screenshot quality',
      },
      { argv: ['set', 'viewport', 'wide'], message: 'invalid viewport width' },
      { argv: ['set', 'geo', '91', '0'], message: 'invalid latitude' },
      { argv: ['scroll', '#main', 'left'], message: 'invalid scroll deltaX' },
    ]

    for (const testCase of cases) {
      const result = await runCli(testCase.argv)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.message).toContain(testCase.message)
    }
  })

  test('rejects usage errors instead of silently succeeding', async () => {
    const cases = [
      { argv: ['click'], message: 'missing value for click' },
      { argv: ['cookies', 'invalid-action'], message: 'unsupported cookies action' },
      { argv: ['click', '#field', 'extra'], message: 'unexpected extra argument' },
      { argv: ['back', 'extra'], message: 'unexpected argument for back' },
      { argv: ['screenshot', '--formt', 'jpeg'], message: 'unsupported screenshot option' },
      {
        argv: ['screenshot', '--path', 'shot.png'],
        message: 'pass the output path as a positional argument: autobrowser screenshot [path]',
      },
      { argv: ['wait', '#field', '--bogus'], message: 'unsupported wait option' },
      {
        argv: ['wait', '--text', 'a', '--url', 'b'],
        message: 'wait modes cannot be combined',
      },
      { argv: ['tab', 'list', '--filter'], message: 'missing value for --filter' },
      { argv: ['reload', '--wait-until'], message: 'reload --wait-until must be' },
      {
        argv: ['eval', '--file', 'script.js', '--stdin'],
        message: '--stdin, --file, and --base64 cannot be combined',
      },
    ]

    for (const testCase of cases) {
      const result = await runCli(testCase.argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.message).toContain(testCase.message)
    }
  })

  test('screenshot --path gives positional-path guidance without a contradictory option hint', async () => {
    const result = await runCli(['screenshot', '--path', 'shot.png'])

    expect(result.exitCode).toBe(1)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'pass the output path as a positional argument',
    )
    expect(result.stdout).not.toContain('did you mean --path?')
  })

  test('passes flag-shaped text literally after a separator', async () => {
    const typed = await runCli(['type', '#field', '--', '--submit'])
    expect(typed.exitCode).toBe(0)
    expect(typed.fetchCalls[0]!.body).toEqual({
      command: 'type',
      args: { selector: '#field', value: '--submit' },
    })

    const stored = await runCli(['storage', 'set', 'flag', '--', '--session'])
    expect(stored.exitCode).toBe(0)
    expect(stored.fetchCalls[0]!.body).toEqual({
      command: 'storage',
      args: { action: 'set', key: 'flag', value: '--session' },
    })
  })

  test('rejects unsupported network request flags before dispatching commands', async () => {
    const result = await runCli(['network', 'requests', '--filtter', 'api'])

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'unsupported network option: --filtter',
    )
  })

  test('forwards console and errors pagination flags to the extension', async () => {
    const consoleResult = await runCli(['console', '--page-idx', '2', '--page-size', '10'])
    expect(consoleResult.exitCode).toBe(0)
    expect(consoleResult.fetchCalls[0]!.body).toEqual({
      command: 'console',
      args: { action: 'list', pageIdx: 2, pageSize: 10 },
    })

    const errorsResult = await runCli(['errors', '--page-idx', '0', '--page-size', '25'])
    expect(errorsResult.exitCode).toBe(0)
    expect(errorsResult.fetchCalls[0]!.body).toEqual({
      command: 'errors',
      args: { action: 'list', pageIdx: 0, pageSize: 25 },
    })

    // 不带分页参数时仍显式传 list，便于扩展区分 clear
    const bareErrors = await runCli(['errors'])
    expect(bareErrors.fetchCalls[0]!.body).toEqual({ command: 'errors', args: { action: 'list' } })
  })

  test('accepts the page alias and routes current-epoch log clearing', async () => {
    const paged = await runCli(['console', '--page', '3', '--all-epochs'])
    expect(paged.fetchCalls[0]!.body).toEqual({
      command: 'console',
      args: { action: 'list', pageIdx: 3, allEpochs: true },
    })
    const cleared = await runCli(['errors', 'clear'])
    expect(cleared.fetchCalls[0]!.body).toEqual({
      command: 'errors',
      args: { action: 'clear' },
    })
  })

  test('routes explicit recovery controls without page commands', async () => {
    const target = await runCli(['target', 'clear'])
    expect(target.fetchCalls[0]!.body).toEqual({
      command: 'target',
      args: { action: 'clear' },
    })
    const cancel = await runCli(['command', 'cancel', 'cmd_1'])
    expect(cancel.fetchCalls[0]!.body).toEqual({
      command: 'command',
      args: { action: 'cancel', commandId: 'cmd_1' },
    })
  })

  test('forwards network requests pagination flags and rejects out-of-range values', async () => {
    const result = await runCli([
      'network',
      'requests',
      '--filter',
      '/api/',
      '--page-idx',
      '1',
      '--page-size',
      '100',
    ])
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'network',
      args: { action: 'requests', filter: '/api/', pageIdx: 1, pageSize: 100 },
    })

    const oversized = await runCli(['console', '--page-size', '201'])
    expect(oversized.exitCode).toBe(1)
    expect(oversized.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(oversized.stdout).error.message).toContain('invalid page size')

    const negative = await runCli(['console', '--page-idx', '-1'])
    expect(negative.exitCode).toBe(1)
    expect(negative.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(negative.stdout).error.message).toContain('invalid page idx')
  })

  test('routes HAR start limits and capture filters to the extension', async () => {
    const result = await runCli([
      'network',
      'har',
      'start',
      '--har-unlimited',
      '--exclude-pattern',
      '/audio/',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'network',
      args: {
        action: 'har',
        subaction: 'start',
        maxRequests: null,
        maxBodyBytes: null,
        excludePattern: '/audio/',
      },
    })
  })
})

describe('cli test utility home directory lifecycle', () => {
  test('removes the auto-created temporary home after runCli returns', async () => {
    let autoHome = ''
    const result = await runCli(['eval', '--expr', '1'], undefined, {
      fetchImpl: async () => {
        autoHome = process.env.AUTOBROWSER_HOME ?? ''
        return {
          ok: true,
          async json() {
            return { ok: true, result: { value: 1 } }
          },
        }
      },
    })

    expect(result.exitCode).toBe(0)
    expect(path.basename(autoHome).startsWith('autobrowser-home-run-')).toBe(true)
    await expect(access(autoHome)).rejects.toThrow()
  })

  test('removes the auto-created temporary home when runCli throws', async () => {
    let autoHome = ''
    const outcome = runCli(['help'], undefined, {
      get openUrl(): (url: string, browserConfig: BrowserLaunchConfig | null) => Promise<void> {
        autoHome = process.env.AUTOBROWSER_HOME ?? ''
        throw new Error('setup failure')
      },
    })

    await expect(outcome).rejects.toThrow('setup failure')
    expect(path.basename(autoHome).startsWith('autobrowser-home-run-')).toBe(true)
    await expect(access(autoHome)).rejects.toThrow()
  })

  test('keeps a caller-provided home directory after runCli returns', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-home-provided-'))
    try {
      const result = await runCli(['help'], undefined, { homeDir })
      expect(result.exitCode).toBe(0)
      expect((await stat(homeDir)).isDirectory()).toBe(true)
    } finally {
      await rm(homeDir, { recursive: true, force: true })
    }
  })
})

describe('wait --selector guidance', () => {
  test('points at the positional selector form without dispatching a request', async () => {
    expect(parseWaitArgs(['.day-scroll'])).toMatchObject({
      type: 'selector',
      selector: '.day-scroll',
    })
    expect(() => parseWaitArgs(['#field', '--bogus'])).toThrow('unsupported wait option')

    const result = await runCli(['wait', '--selector', '.day-scroll'])
    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.error.code).toBe('CLI_INVALID_ARGUMENT')
    expect(payload.error.message).toContain('wait does not accept --selector')
    expect(payload.error.message).toContain('autobrowser wait <selector>')
    expect(payload.error.message).not.toContain('did you mean --selector')
  })
})
