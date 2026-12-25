import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CommandResponse } from '../src/cli/client.js'
import { pageCommandRegistry } from '../src/cli/commands/page.js'
import type { CommandContext, CommandResultPayload } from '../src/cli/commands/types.js'
import { writeEvalResultToFile } from '../src/cli/eval-output.js'
import { parseWaitArgs } from '../src/cli/parse.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-wait-fix-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('eval --output JSON string unwrapping', () => {
  test('writes a JSON object string as an object and flags the summary', async () => {
    await withTempDir(async (dir) => {
      const outputPath = path.join(dir, 'result.json')
      const body = { kind: 'article', md: '# title', images: ['a.png'] }

      const result = await runCli(
        ['eval', '--expr', 'return JSON.stringify(payload)', '--output', outputPath],
        { ok: true, result: JSON.stringify(body) },
      )

      expect(result.exitCode).toBe(0)
      const content = await readFile(outputPath, 'utf8')
      expect(content).toBe(`${JSON.stringify(body, null, 2)}\n`)
      expect(JSON.parse(content)).toEqual(body)
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        result: {
          path: outputPath,
          format: 'json',
          bytes: Buffer.byteLength(content, 'utf8'),
          unwrappedJsonString: true,
        },
      })
    })
  })

  test('keeps scriptFile meta on the summary for string results from --file without polluting the file', async () => {
    await withTempDir(async (dir) => {
      const scriptPath = path.join(dir, 'extract.js')
      const outputPath = path.join(dir, 'result.json')
      const source = 'return JSON.stringify({ kind: "article", md: "正文" })'
      await writeFile(scriptPath, source, 'utf8')
      const body = { kind: 'article', md: '正文' }

      const result = await runCli(
        ['eval', '--file', scriptPath, '--file-max-age-ms', '60000', '--output', outputPath],
        { ok: true, result: JSON.stringify(body) },
      )

      expect(result.exitCode).toBe(0)
      const summary = JSON.parse(result.stdout).result
      expect(summary.unwrappedJsonString).toBe(true)
      expect(summary.meta.scriptFile.path).toBe(scriptPath)
      expect(typeof summary.meta.scriptFile.ageMs).toBe('number')
      expect(summary.meta.scriptFile.size).toBe(Buffer.byteLength(source, 'utf8'))
      const onDisk = JSON.parse(await readFile(outputPath, 'utf8'))
      expect(onDisk).toEqual(body)
    })
  })

  test('unwraps a JSON array string as well', async () => {
    await withTempDir(async (dir) => {
      const outputPath = path.join(dir, 'result.json')
      const body = [{ id: 1 }, { id: 2 }]

      const result = await runCli(
        ['eval', '--expr', 'return JSON.stringify(rows)', '--output', outputPath],
        { ok: true, result: JSON.stringify(body) },
      )

      expect(result.exitCode).toBe(0)
      const content = await readFile(outputPath, 'utf8')
      expect(content).toBe(`${JSON.stringify(body, null, 2)}\n`)
      expect(JSON.parse(result.stdout).result.unwrappedJsonString).toBe(true)
    })
  })

  test('keeps plain text and JSON scalar strings encoded as a JSON string', async () => {
    await withTempDir(async (dir) => {
      for (const raw of ['plain text', '42', 'null', '"quoted"']) {
        const outputPath = path.join(dir, `${Buffer.from(raw).toString('hex')}.json`)

        const result = await runCli(['eval', '--expr', 'return value', '--output', outputPath], {
          ok: true,
          result: raw,
        })

        expect(result.exitCode).toBe(0)
        const content = await readFile(outputPath, 'utf8')
        expect(content).toBe(`${JSON.stringify(raw, null, 2)}\n`)
        const summary = JSON.parse(result.stdout) as { result: Record<string, unknown> }
        expect(summary.result).not.toHaveProperty('unwrappedJsonString')
      }
    })
  })

  test('keeps object results, including meta, unchanged', async () => {
    await withTempDir(async (dir) => {
      const outputPath = path.join(dir, 'result.json')
      const body = { value: 1, meta: { tabId: 4 } }

      const result = await runCli(['eval', '--expr', 'payload', '--output', outputPath], {
        ok: true,
        result: body,
      })

      expect(result.exitCode).toBe(0)
      expect(await readFile(outputPath, 'utf8')).toBe(`${JSON.stringify(body, null, 2)}\n`)
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        result: {
          path: outputPath,
          format: 'json',
          bytes: Buffer.byteLength(`${JSON.stringify(body, null, 2)}\n`, 'utf8'),
          meta: { tabId: 4 },
        },
      })
    })
  })

  test('does not write the output file when the eval payload failed', async () => {
    await withTempDir(async (dir) => {
      const outputPath = path.join(dir, 'result.json')
      const failed = {
        ok: false,
        error: { code: 'EVAL_FAILED', message: 'boom' },
      } as CommandResponse

      const returned = await writeEvalResultToFile(failed, outputPath)

      expect(returned).toBe(failed)
      await expect(readFile(outputPath, 'utf8')).rejects.toThrow()
    })
  })
})

describe('eval --file freshness checks', () => {
  test('accepts a matching --file-mtime and echoes ageMs in scriptFile meta', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      const source = 'return { value: "ok" }'
      await writeFile(filePath, source, 'utf8')
      const expectedMtime = (await stat(filePath)).mtime.toISOString()

      for (const mtimeArg of [expectedMtime, String(Date.parse(expectedMtime))]) {
        const result = await runCli(['eval', '--file', filePath, '--file-mtime', mtimeArg], {
          ok: true,
          result: { value: 'ok', meta: { tabId: 7 } },
        })

        expect(result.exitCode).toBe(0)
        expect(result.fetchCalls[0]!.body).toEqual({
          command: 'eval',
          args: { script: source, responseFormat: 'concise' },
        })
        const payload = JSON.parse(result.stdout) as {
          result: { meta: { tabId: number; scriptFile: { ageMs: number; path: string } } }
        }
        expect(payload.result.meta.tabId).toBe(7)
        expect(payload.result.meta.scriptFile.path).toBe(path.resolve(filePath))
        expect(typeof payload.result.meta.scriptFile.ageMs).toBe('number')
        expect(payload.result.meta.scriptFile.ageMs).toBeGreaterThanOrEqual(0)
      }
    })
  })

  test('rejects a mismatched --file-mtime with SCRIPT_FILE_STALE before sending eval', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      const source = 'return 1'
      await writeFile(filePath, source, 'utf8')
      const fileStat = await stat(filePath)
      const expectedMtime = '2000-01-01T00:00:00.000Z'

      const result = await runCli(['eval', '--file', filePath, '--file-mtime', expectedMtime], {
        ok: true,
        result: { value: 1 },
      })

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('SCRIPT_FILE_STALE')
      expect(error.retryable).toBe(false)
      expect(error.message).toContain('--file-mtime')
      expect(error.suggestedAction).toBeTruthy()
      expect(error.details).toEqual({
        command: 'eval',
        path: path.resolve(filePath),
        expectedMtime,
        actualMtime: fileStat.mtime.toISOString(),
        actualSize: fileStat.size,
      })
    })
  })

  test('rejects a file older than --file-max-age-ms with SCRIPT_FILE_STALE', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      await writeFile(filePath, 'return 1', 'utf8')
      const oldTime = new Date(Date.now() - 60_000)
      await utimes(filePath, oldTime, oldTime)
      const fileStat = await stat(filePath)

      const result = await runCli(['eval', '--file', filePath, '--file-max-age-ms', '1000'], {
        ok: true,
        result: { value: 1 },
      })

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('SCRIPT_FILE_STALE')
      expect(error.retryable).toBe(false)
      const details = error.details as {
        command?: string
        path?: string
        maxAgeMs?: number
        actualAgeMs?: number
        actualMtime?: string
      }
      expect(details.command).toBe('eval')
      expect(details.path).toBe(path.resolve(filePath))
      expect(details.maxAgeMs).toBe(1000)
      expect(details.actualAgeMs).toBeGreaterThanOrEqual(1000)
      expect(details.actualMtime).toBe(fileStat.mtime.toISOString())
    })
  })

  test('accepts a fresh file under --file-max-age-ms', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      await writeFile(filePath, 'return 1', 'utf8')

      const result = await runCli(['eval', '--file', filePath, '--file-max-age-ms', '60000'], {
        ok: true,
        result: { value: 1 },
      })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
    })
  })

  test('requires --file for the freshness options', async () => {
    for (const [argv, message] of [
      [['--file-mtime', '1735000000000'], '--file-mtime requires --file'],
      [['--file-max-age-ms', '1000'], '--file-max-age-ms requires --file'],
    ] as const) {
      const result = await runCli(['eval', '--expr', '1', ...argv])

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe(message)
    }
  })

  test('rejects duplicate, missing and invalid freshness option values', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      await writeFile(filePath, 'return 1', 'utf8')

      for (const [argv, message] of [
        [
          ['--file-mtime', '1735000000000', '--file-mtime', '1735000000000'],
          'duplicate option: --file-mtime',
        ],
        [['--file-mtime'], 'missing value for --file-mtime'],
        [['--file-mtime', 'not-a-time'], 'invalid --file-mtime value'],
        [
          ['--file-max-age-ms', '1000', '--file-max-age-ms', '2000'],
          'duplicate option: --file-max-age-ms',
        ],
        [['--file-max-age-ms'], 'missing value for --file-max-age-ms'],
        [['--file-max-age-ms', '0'], 'invalid file max age ms'],
        [['--file-max-age-ms', '-1'], 'invalid file max age ms'],
        [['--file-max-age-ms', '1.5'], 'invalid file max age ms'],
        [['--file-max-age-ms', 'soon'], 'invalid file max age ms'],
      ] as const) {
        const result = await runCli(['eval', '--file', filePath, ...argv])

        expect(result.exitCode).toBe(1)
        expect(result.fetchCalls).toHaveLength(0)
        const error = cliErrorPayload(result.stdout).error
        expect(error.code).toBe('CLI_INVALID_ARGUMENT')
        expect(error.message).toContain(message)
      }
    })
  })

  test('rejects a stat failure without sending eval', async () => {
    await withTempDir(async (dir) => {
      const requests: unknown[] = []
      const context = stub<CommandContext>({
        flags: stub<CommandContext['flags']>({
          server: 'http://127.0.0.1:3000',
          file: path.join(dir, 'missing.js'),
          stdin: false,
          base64: false,
          responseFormatExplicitlySet: false,
        }),
        homeDir: os.tmpdir(),
        dependencies: {},
        writeHelp: () => 0,
        writeResult: (payload: CommandResultPayload) => {
          requests.push(payload)
        },
        requestCommand: async () => {
          requests.push('request')
          return { ok: true, result: { value: 1 } }
        },
        openConnectFlow: async () => false,
        getStatus: async () => ({}),
        getCommandStatus: async () => ({}),
        resolveEvalScript: async () => 'return 1',
        getCdpUrl: async () => '',
        extractScreenshotData: () => {
          throw new Error('not used')
        },
        resolveScreenshotOutputPath: async () => '',
        collectHarFromNetwork: async () => ({}),
        writeHarFile: async () => '',
      })

      await expect(
        pageCommandRegistry.eval!(['--file-max-age-ms', '1000'], context),
      ).rejects.toMatchObject({ code: 'CLI_ERROR' })
      expect(requests).toHaveLength(0)
    })
  })
})

describe('wait duration units', () => {
  test('parses suffixed durations without the bare-duration warning marker', () => {
    expect(parseWaitArgs(['3s'])).toMatchObject({ type: 'time', ms: 3000, timeout: 100000 })
    expect(parseWaitArgs(['3s']).bareDuration).toBeUndefined()
    expect(parseWaitArgs(['500ms'])).toMatchObject({ type: 'time', ms: 500 })
    expect(parseWaitArgs(['500ms']).bareDuration).toBeUndefined()
    expect(parseWaitArgs(['1.5s'])).toMatchObject({ type: 'time', ms: 1500 })
    expect(parseWaitArgs(['0s'])).toMatchObject({ type: 'time', ms: 0 })
    expect(parseWaitArgs(['0ms'])).toMatchObject({ type: 'time', ms: 0 })
  })

  test('supports unit suffixes in the explicit time and ms forms', () => {
    expect(parseWaitArgs(['time', '3s'])).toMatchObject({ type: 'time', ms: 3000 })
    expect(parseWaitArgs(['time', '1.5s'])).toMatchObject({ type: 'time', ms: 1500 })
    expect(parseWaitArgs(['time', '500ms'])).toMatchObject({ type: 'time', ms: 500 })
    expect(parseWaitArgs(['time', '0s'])).toMatchObject({ type: 'time', ms: 0 })
    expect(parseWaitArgs(['ms', '500'])).toMatchObject({ type: 'time', ms: 500 })
    expect(parseWaitArgs(['ms', '0'])).toMatchObject({ type: 'time', ms: 0 })
    expect(parseWaitArgs(['time', '3']).bareDuration).toBeUndefined()
  })

  test('keeps existing wait parsing compatible', () => {
    expect(parseWaitArgs(['3'])).toMatchObject({ type: 'time', ms: 3 })
    expect(parseWaitArgs(['3']).bareDuration).toBe(true)
    expect(parseWaitArgs(['time', '3000'])).toMatchObject({ type: 'time', ms: 3000 })
    expect(parseWaitArgs(['ms', '3'])).toMatchObject({ type: 'time', ms: 3 })
    expect(parseWaitArgs(['foo'])).toMatchObject({ type: 'selector', selector: 'foo' })
    expect(() => parseWaitArgs(['time'])).toThrow('missing wait time value')
  })

  test('rejects invalid suffixed durations', () => {
    expect(() => parseWaitArgs(['3.5ms'])).toThrow('expected a non-negative integer')
    expect(() => parseWaitArgs(['time', '1.5ms'])).toThrow('expected a non-negative integer')
    expect(() => parseWaitArgs(['time', '-1s'])).toThrow('expected a non-negative number')
    expect(() => parseWaitArgs(['-1s'])).toThrow('expected a non-negative number')
    expect(() => parseWaitArgs(['time', 'abc'])).toThrow('invalid wait time')
  })

  test('routes suffixed wait durations to the extension without warnings', async () => {
    for (const [argv, ms] of [
      [['wait', '3s'], 3000],
      [['wait', '500ms'], 500],
      [['wait', 'time', '1.5s'], 1500],
      [['wait', 'ms', '500'], 500],
    ] as const) {
      const result = await runCli([...argv], {
        ok: true,
        result: { waited: true, condition: 'time', ms },
      })

      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'wait',
        args: { timeout: 100000, state: 'visible', type: 'time', ms },
      })
      const payload = JSON.parse(result.stdout) as { result: { warnings?: string[] } }
      expect(payload.result.warnings).toBeUndefined()
    }
  })

  test('warns for every positive bare duration and suggests the explicit unit suffix', async () => {
    const result = await runCli(['wait', '300'], {
      ok: true,
      result: { waited: true, condition: 'time', ms: 300 },
    })

    expect(result.exitCode).toBe(0)
    const warning = (JSON.parse(result.stdout) as { result: { warnings?: string[] } }).result
      .warnings?.[0]
    expect(warning).toContain('wait 300 is in milliseconds (300ms), not 300 seconds')
    expect(warning).toContain('wait time 300000')
    expect(warning).toContain('or use an explicit unit suffix like "300ms"')

    const zero = await runCli(['wait', '0'], {
      ok: true,
      result: { waited: true, condition: 'time', ms: 0 },
    })
    expect(zero.exitCode).toBe(0)
    expect(JSON.parse(zero.stdout).result.warnings).toBeUndefined()
  })
})
