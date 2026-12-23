import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CommandResponse } from '../src/cli/client.js'
import { pageCommandRegistry } from '../src/cli/commands/page.js'
import type { CommandContext, CommandResultPayload } from '../src/cli/commands/types.js'
import { stub } from './test-doubles.js'

interface RecordedRequest {
  baseUrl: string
  command: string
  args: Record<string, unknown>
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-meta-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createEvalContext(options: {
  file: string | null
  response: CommandResponse
  resolveEvalScript?: (rest: string[]) => Promise<string>
  requests?: RecordedRequest[]
  written?: CommandResultPayload[]
}): CommandContext {
  return stub<CommandContext>({
    flags: stub<CommandContext['flags']>({
      server: 'http://127.0.0.1:3000',
      file: options.file,
      stdin: false,
      base64: false,
      responseFormatExplicitlySet: false,
    }),
    homeDir: os.tmpdir(),
    dependencies: {},
    writeHelp: () => 0,
    writeResult: (payload) => {
      options.written?.push(payload)
    },
    requestCommand: async (baseUrl, command, args: Record<string, unknown> = {}) => {
      options.requests?.push({ baseUrl, command, args })
      return options.response
    },
    openConnectFlow: async () => false,
    getStatus: async () => ({}),
    getCommandStatus: async () => ({}),
    resolveEvalScript: options.resolveEvalScript ?? (async () => ''),
    getCdpUrl: async () => '',
    extractScreenshotData: () => {
      throw new Error('not used')
    },
    resolveScreenshotOutputPath: async () => '',
    collectHarFromNetwork: async () => ({}),
    writeHarFile: async () => '',
  })
}

describe('eval --file script file meta', () => {
  test('echoes script file path, mtime and size into result.meta without changing args', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'old.js')
      const source = 'return "中文"'
      await writeFile(filePath, source, 'utf8')
      const requests: RecordedRequest[] = []
      const written: CommandResultPayload[] = []
      const context = createEvalContext({
        file: filePath,
        resolveEvalScript: async () => await readFile(filePath, 'utf8'),
        response: {
          ok: true,
          result: { value: 'ok', meta: { tabId: 7, url: 'https://example.test/' } },
        },
        requests,
        written,
      })

      const code = await pageCommandRegistry.eval!([], context)

      expect(code).toBe(0)
      expect(requests).toEqual([
        { baseUrl: 'http://127.0.0.1:3000', command: 'eval', args: { script: source } },
      ])
      expect(requests[0]!.args).not.toHaveProperty('scriptFile')
      expect(requests[0]!.args).not.toHaveProperty('file')

      const payload = written[0] as CommandResponse
      expect(payload).toMatchObject({
        ok: true,
        result: {
          value: 'ok',
          meta: {
            tabId: 7,
            url: 'https://example.test/',
            scriptFile: { path: path.resolve(filePath), size: Buffer.byteLength(source, 'utf8') },
          },
        },
      })
      const scriptFile = (
        payload.result as { meta: { scriptFile: { path: string; mtime: string; size: number } } }
      ).meta.scriptFile
      expect(scriptFile.size).toBe(Buffer.byteLength(source, 'utf8'))
      expect(new Date(scriptFile.mtime).toISOString()).toBe(scriptFile.mtime)
    })
  })

  test('--output summary keeps scriptFile meta while the full result goes to the file', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      const outputPath = path.join(dir, 'result.json')
      const source = 'return 123'
      await writeFile(filePath, source, 'utf8')
      const requests: RecordedRequest[] = []
      const written: CommandResultPayload[] = []
      const context = createEvalContext({
        file: filePath,
        resolveEvalScript: async () => source,
        response: { ok: true, result: { value: 123, meta: { tabId: 3, title: 'T' } } },
        requests,
        written,
      })

      const code = await pageCommandRegistry.eval!(['--output', outputPath], context)

      expect(code).toBe(0)
      expect(requests[0]!.args).toEqual({ script: source, responseFormat: 'detailed' })
      expect(requests[0]!.args).not.toHaveProperty('scriptFile')

      const summary = written[0] as {
        result: {
          path: string
          meta: {
            tabId: number
            title: string
            scriptFile: { path: string; mtime: string; size: number }
          }
        }
      }
      expect(summary.result).toMatchObject({
        path: path.resolve(outputPath),
        meta: {
          tabId: 3,
          title: 'T',
          scriptFile: { path: path.resolve(filePath), size: Buffer.byteLength(source, 'utf8') },
        },
      })

      const onDisk = JSON.parse(await readFile(outputPath, 'utf8')) as {
        value: number
        meta: { tabId: number; scriptFile: { path: string; mtime: string; size: number } }
      }
      expect(onDisk.value).toBe(123)
      expect(onDisk.meta.tabId).toBe(3)
      expect(onDisk.meta.scriptFile).toMatchObject({
        path: path.resolve(filePath),
        size: Buffer.byteLength(source, 'utf8'),
      })
    })
  })

  test('does not add scriptFile when --file is not used', async () => {
    const requests: RecordedRequest[] = []
    const written: CommandResultPayload[] = []
    const context = createEvalContext({
      file: null,
      resolveEvalScript: async (rest) => `return ${rest.join(' ')}`,
      response: { ok: true, result: { value: 2, meta: { tabId: 5 } } },
      requests,
      written,
    })

    const code = await pageCommandRegistry.eval!(['--expr', '1 + 1'], context)

    expect(code).toBe(0)
    const payload = written[0] as { result: { value: number; meta: Record<string, unknown> } }
    expect(payload.result).toEqual({ value: 2, meta: { tabId: 5 } })
    expect(payload.result.meta).not.toHaveProperty('scriptFile')
  })

  test('passes failed payloads through untouched even with --file', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      await writeFile(filePath, 'return 1', 'utf8')
      const failed: CommandResponse = {
        ok: false,
        error: { code: 'EVAL_FAILED', message: 'boom' },
        result: { meta: { tabId: 1 } },
      }
      const written: CommandResultPayload[] = []
      const context = createEvalContext({
        file: filePath,
        resolveEvalScript: async () => 'return 1',
        response: failed,
        written,
      })

      const code = await pageCommandRegistry.eval!([], context)

      expect(code).toBe(0)
      expect(written[0]).toEqual(failed)
      expect(
        ((written[0] as CommandResponse).result as { meta: Record<string, unknown> }).meta,
      ).not.toHaveProperty('scriptFile')
    })
  })

  test('leaves primitive result values untouched when --file is used', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'script.js')
      await writeFile(filePath, 'return 42', 'utf8')
      const written: CommandResultPayload[] = []
      const context = createEvalContext({
        file: filePath,
        resolveEvalScript: async () => 'return 42',
        response: { ok: true, result: 42 },
        written,
      })

      const code = await pageCommandRegistry.eval!([], context)

      expect(code).toBe(0)
      expect((written[0] as CommandResponse).result).toBe(42)
    })
  })

  test('ignores stat failures so a successful eval still returns its result', async () => {
    await withTempDir(async (dir) => {
      const written: CommandResultPayload[] = []
      const context = createEvalContext({
        file: path.join(dir, 'missing.js'),
        resolveEvalScript: async () => 'return 1',
        response: { ok: true, result: { value: 1, meta: { tabId: 2 } } },
        written,
      })

      const code = await pageCommandRegistry.eval!([], context)

      expect(code).toBe(0)
      expect(written[0]).toMatchObject({
        ok: true,
        result: { value: 1, meta: { tabId: 2 } },
      })
      expect(
        ((written[0] as CommandResponse).result as { meta: Record<string, unknown> }).meta,
      ).not.toHaveProperty('scriptFile')
    })
  })
})
