import { describe, expect, spyOn, test } from 'bun:test'
import * as fsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  cliErrorPayload,
  runCli,
  type CliCommandBody,
  type FetchMock,
  type RunCliResult,
} from './command-line-test-utils.js'

function readRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readBatchRequestSteps(result: RunCliResult): Record<string, unknown>[] {
  const args = readRecord(result.fetchCalls[0]?.body?.args)
  const steps = args?.steps
  if (!Array.isArray(steps)) {
    throw new Error('expected batch request steps')
  }
  return steps.map((step) => {
    const record = readRecord(step)
    if (!record) {
      throw new Error('expected batch request step object')
    }
    return record
  })
}

async function createBatchFixture(prefix: string) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), prefix))
  return { homeDir, batchFile: path.join(homeDir, 'batch.json') }
}

async function writeBatchSteps(batchFile: string, steps: unknown[], pretty = false) {
  await writeFile(batchFile, JSON.stringify(steps, null, pretty ? 2 : undefined))
}

function runBatch(homeDir: string, batchFile: string, fetchImpl: FetchMock) {
  return runCli(['batch', '--file', batchFile], undefined, { homeDir, fetchImpl })
}

function batchFetch(response: unknown): FetchMock {
  return async (url, init = {}) => {
    const body: CliCommandBody | null = init.body ? JSON.parse(init.body) : null

    if (body?.command === 'batch') {
      return {
        ok: true,
        async json() {
          return response
        },
      }
    }

    throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
  }
}

const rejectRequests: FetchMock = async () => {
  throw new Error('batch should fail before making requests')
}

function commandStep(command: string, args: Record<string, unknown>) {
  return { command, args }
}

function expectedRequestStep(command: string, args: Record<string, unknown>) {
  return { command, args, label: null }
}

function batchStep(
  index: number,
  command: string,
  args: Record<string, unknown>,
  response: unknown,
) {
  return { index, ...expectedRequestStep(command, args), response }
}

function screenshotStep(
  index: number,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
) {
  return batchStep(index, 'screenshot', args, { ok: true, result })
}

function failedClickStep() {
  return batchStep(
    2,
    'click',
    { selector: '#submit' },
    {
      ok: false,
      error: {
        message: 'selector not found',
        code: 'ELEMENT_NOT_FOUND',
      },
    },
  )
}

function screenshotResult(
  data: string,
  options: { includeDataUrl?: boolean; tabId?: number } = {},
) {
  return {
    ...(options.tabId === undefined ? {} : { tabId: options.tabId }),
    data,
    ...(options.includeDataUrl ? { dataUrl: `data:image/png;base64,${data}` } : {}),
    mimeType: 'image/png',
  }
}

async function expectFileBytes(filePath: string, bytes: Buffer) {
  expect(Buffer.compare(await readFile(filePath), bytes)).toBe(0)
}

/** 统计目标路径上的真实 writeFile 调用次数；替身透传原实现，保留真实落盘字节断言。 */
async function countWritesToPath<T>(
  targetPath: string,
  action: () => Promise<T>,
): Promise<{ result: T; writeCount: number }> {
  const originalWriteFile = fsPromises.writeFile
  let writeCount = 0
  const spy = spyOn(fsPromises, 'writeFile').mockImplementation(async (file, data, options) => {
    if (String(file) === targetPath) {
      writeCount += 1
    }
    await originalWriteFile(file, data, options)
  })
  try {
    return { result: await action(), writeCount }
  } finally {
    spy.mockRestore()
  }
}

function expectScreenshotPathResult(result: unknown, outputPath: string) {
  const record = readRecord(result)
  expect(record?.path).toBe(outputPath)
  expect(record).not.toHaveProperty('data')
  expect(record).not.toHaveProperty('dataUrl')
}

describe('cli command routing', () => {
  test('batch runs commands in sequence from file input', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-')
    await writeBatchSteps(
      batchFile,
      [commandStep('snapshot', {}), commandStep('goto', { url: 'https://example.com' })],
      true,
    )

    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: true,
        result: {
          steps: [
            batchStep(1, 'snapshot', {}, { ok: true, result: { snapshotId: 's1' } }),
            batchStep(
              2,
              'goto',
              { url: 'https://example.com' },
              { ok: true, result: { navigated: true } },
            ),
          ],
        },
      }),
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.command).toBe('batch')
    expect(result.fetchCalls[0]!.body?.args?.steps).toEqual([
      expectedRequestStep('snapshot', {}),
      expectedRequestStep('goto', { url: 'https://example.com' }),
    ])
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      result: {
        steps: [
          {
            index: 1,
            command: 'snapshot',
            args: {},
            label: null,
            response: {
              ok: true,
              result: { snapshotId: 's1' },
            },
          },
          {
            index: 2,
            command: 'goto',
            args: {
              url: 'https://example.com',
            },
            label: null,
            response: {
              ok: true,
              result: { navigated: true },
            },
          },
        ],
      },
    })
  })

  test('batch writes screenshot path output and omits inline base64 data', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-screenshot-')
    const outputPath = path.join(homeDir, 'shots', 'x.png')
    const screenshotBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff,
    ])
    const screenshotBase64 = screenshotBytes.toString('base64')
    await writeBatchSteps(batchFile, [
      {
        command: 'screenshot',
        args: {
          path: outputPath,
          full: true,
          annotate: true,
          format: 'png',
        },
      },
    ])

    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: true,
        result: {
          steps: [
            screenshotStep(
              1,
              { full: true, annotate: true, format: 'png' },
              screenshotResult(screenshotBase64, { includeDataUrl: true, tabId: 7 }),
            ),
          ],
        },
      }),
    )

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.args?.steps).toEqual([
      expectedRequestStep('screenshot', {
        full: true,
        annotate: true,
        format: 'png',
      }),
    ])
    const requestStep = readBatchRequestSteps(result)[0]
    expect(requestStep?.args).not.toHaveProperty('path')

    await expectFileBytes(outputPath, screenshotBytes)

    const payload = JSON.parse(result.stdout)
    const screenshotResultRecord = payload.result.steps[0].response.result
    expect(screenshotResultRecord.path).toBe(outputPath)
    expect(screenshotResultRecord.mimeType).toBe('image/png')
    expect(screenshotResultRecord).not.toHaveProperty('data')
    expect(screenshotResultRecord).not.toHaveProperty('dataUrl')
    expect(result.stdout).not.toContain(screenshotBase64)
  })

  test('batch writes nested screenshot outputs and omits inline base64 data recursively', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-nested-screenshot-')
    const outputPath = path.join(homeDir, 'nested', 'x.png')
    const screenshotBytes = Buffer.from('nested-screenshot-bytes')
    const screenshotBase64 = screenshotBytes.toString('base64')
    await writeBatchSteps(batchFile, [
      {
        command: 'batch',
        args: {
          steps: [
            {
              command: 'screenshot',
              args: { path: outputPath, format: 'png' },
            },
          ],
        },
      },
    ])

    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: true,
        result: {
          steps: [
            batchStep(
              1,
              'batch',
              { steps: [commandStep('screenshot', { format: 'png' })] },
              {
                ok: true,
                result: {
                  steps: [screenshotStep(1, { format: 'png' }, screenshotResult(screenshotBase64))],
                },
              },
            ),
          ],
        },
      }),
    )

    expect(result.exitCode).toBe(0)
    const outerStepArgs = readRecord(readBatchRequestSteps(result)[0]?.args)
    const nestedRequestSteps = outerStepArgs?.steps
    expect(Array.isArray(nestedRequestSteps)).toBe(true)
    const nestedRequestStep = Array.isArray(nestedRequestSteps)
      ? readRecord(nestedRequestSteps[0])
      : null
    expect(nestedRequestStep?.args).toEqual({ format: 'png' })

    await expectFileBytes(outputPath, screenshotBytes)

    const payload = JSON.parse(result.stdout)
    const nestedResult = payload.result.steps[0].response.result.steps[0].response.result
    expectScreenshotPathResult(nestedResult, outputPath)
    expect(result.stdout).not.toContain(screenshotBase64)
  })

  test('batch reports a recognizable failure when a screenshot cannot be written', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-screenshot-fail-')
    // 用已存在的目录充当输出文件，writeFile 必然失败，避免依赖平台特定的权限设置。
    const outputPath = path.join(homeDir, 'not-a-file')
    await mkdir(outputPath)
    const screenshotBytes = Buffer.from('unwritable-screenshot')
    const screenshotBase64 = screenshotBytes.toString('base64')
    await writeBatchSteps(batchFile, [
      {
        command: 'screenshot',
        args: { path: outputPath, format: 'png' },
      },
    ])

    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: true,
        result: {
          steps: [screenshotStep(1, { format: 'png' }, screenshotResult(screenshotBase64))],
        },
      }),
    )

    expect(result.exitCode).toBe(1)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('BATCH_SCREENSHOT_WRITE_FAILED')
    expect(payload.error.message).toContain('failed to write batch screenshot')
    expect(payload.error.message).toContain(outputPath)
  })

  test('batch persists an earlier screenshot when a later step fails and strips base64 everywhere', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-partial-fail-')
    const outputPath = path.join(homeDir, 'partial', 'x.png')
    const screenshotBytes = Buffer.from('partial-failure-screenshot')
    const screenshotBase64 = screenshotBytes.toString('base64')
    await writeBatchSteps(batchFile, [
      {
        command: 'screenshot',
        args: { path: outputPath, format: 'png' },
      },
      {
        command: 'click',
        args: { selector: '#submit' },
      },
    ])

    const failedClick = failedClickStep()
    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: false,
        error: {
          message: 'batch step 2 failed: click',
          code: 'BATCH_STEP_FAILED',
          details: {
            steps: [
              screenshotStep(
                1,
                { format: 'png' },
                screenshotResult(screenshotBase64, { includeDataUrl: true, tabId: 7 }),
              ),
              failedClick,
            ],
            failedStep: failedClick,
            summary: {
              total: 2,
              completed: 2,
              succeeded: 1,
              failed: 1,
              skippedCount: 0,
              retried: 0,
            },
          },
        },
      }),
    )

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(1)
    const requestSteps = readBatchRequestSteps(result)
    expect(requestSteps[0]?.args).toEqual({ format: 'png' })
    expect(requestSteps[1]?.args).toEqual({ selector: '#submit' })

    await expectFileBytes(outputPath, screenshotBytes)

    const payload = JSON.parse(result.stdout)
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('BATCH_STEP_FAILED')

    expectScreenshotPathResult(payload.result.steps[0].response.result, outputPath)
    expectScreenshotPathResult(payload.error.details.steps[0].response.result, outputPath)
    expect(payload.result.steps[1]).toEqual(failedClick)

    expect(result.stdout).not.toContain(screenshotBase64)
    expect(result.stdout).not.toContain('data:image/png;base64')
  })

  test('batch recursively persists screenshots inside a nested batch failure', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-nested-fail-')
    const outputPath = path.join(homeDir, 'nested-fail', 'x.png')
    const screenshotBytes = Buffer.from('nested-failure-screenshot')
    const screenshotBase64 = screenshotBytes.toString('base64')
    await writeBatchSteps(batchFile, [
      {
        command: 'batch',
        args: {
          steps: [
            {
              command: 'screenshot',
              args: { path: outputPath, format: 'png' },
            },
            {
              command: 'click',
              args: { selector: '#submit' },
            },
          ],
        },
      },
    ])

    const failedClick = failedClickStep()
    const nestedBatchStep = batchStep(
      1,
      'batch',
      {
        steps: [
          commandStep('screenshot', { format: 'png' }),
          commandStep('click', { selector: '#submit' }),
        ],
      },
      {
        ok: false,
        error: {
          message: 'batch step 2 failed: click',
          code: 'BATCH_STEP_FAILED',
          details: {
            steps: [
              screenshotStep(
                1,
                { format: 'png' },
                screenshotResult(screenshotBase64, { includeDataUrl: true }),
              ),
              failedClick,
            ],
            failedStep: failedClick,
          },
        },
      },
    )

    const { result, writeCount } = await countWritesToPath(outputPath, () =>
      runBatch(
        homeDir,
        batchFile,
        batchFetch({
          ok: false,
          error: {
            message: 'batch step 1 failed: batch',
            code: 'BATCH_STEP_FAILED',
            details: {
              steps: [nestedBatchStep],
              failedStep: nestedBatchStep,
            },
          },
        }),
      ),
    )

    expect(result.exitCode).toBe(1)
    expect(writeCount).toBe(1)
    await expectFileBytes(outputPath, screenshotBytes)

    const payload = JSON.parse(result.stdout)
    const nestedSteps = payload.result.steps[0].response.error.details.steps
    expectScreenshotPathResult(nestedSteps[0].response.result, outputPath)
    expectScreenshotPathResult(
      payload.error.details.steps[0].response.error.details.steps[0].response.result,
      outputPath,
    )
    const failedNestedDetails = payload.error.details.failedStep.response.error.details
    expectScreenshotPathResult(failedNestedDetails.steps[0].response.result, outputPath)
    expect(result.stdout).not.toContain(screenshotBase64)
    expect(result.stdout).not.toContain('data:image/png;base64')
  })

  test('batch writes once per logical step even when two steps share a screenshot path', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-same-path-')
    const outputPath = path.join(homeDir, 'shared', 'x.png')
    const firstBytes = Buffer.from('first-screenshot-bytes')
    const secondBytes = Buffer.from('second-screenshot-bytes')
    await writeBatchSteps(batchFile, [
      {
        command: 'screenshot',
        args: { path: outputPath, format: 'png' },
      },
      {
        command: 'screenshot',
        args: { path: outputPath, format: 'png' },
      },
    ])

    const { result, writeCount } = await countWritesToPath(outputPath, () =>
      runBatch(
        homeDir,
        batchFile,
        batchFetch({
          ok: true,
          result: {
            steps: [
              screenshotStep(1, { format: 'png' }, screenshotResult(firstBytes.toString('base64'))),
              screenshotStep(
                2,
                { format: 'png' },
                screenshotResult(secondBytes.toString('base64')),
              ),
            ],
          },
        }),
      ),
    )

    expect(result.exitCode).toBe(0)
    expect(writeCount).toBe(2)
    await expectFileBytes(outputPath, secondBytes)

    const payload = JSON.parse(result.stdout)
    expectScreenshotPathResult(payload.result.steps[0].response.result, outputPath)
    expectScreenshotPathResult(payload.result.steps[1].response.result, outputPath)
    expect(result.stdout).not.toContain(firstBytes.toString('base64'))
    expect(result.stdout).not.toContain(secondBytes.toString('base64'))
  })

  for (const badPath of ['', '   ', 123, null]) {
    test(`batch rejects invalid screenshot path ${JSON.stringify(badPath)} before sending requests`, async () => {
      const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-bad-path-')
      await writeBatchSteps(batchFile, [
        {
          command: 'screenshot',
          args: { path: badPath, format: 'png' },
        },
      ])

      const result = await runBatch(homeDir, batchFile, rejectRequests)

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const payload = cliErrorPayload(result.stdout)
      expect(payload.error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(payload.error.message).toContain('screenshot args.path must be a non-empty string')
    })
  }

  test('batch rejects array args before sending requests', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-args-')
    await writeBatchSteps(batchFile, [
      {
        command: 'goto',
        args: [],
      },
    ])

    const result = await runBatch(homeDir, batchFile, rejectRequests)

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'invalid batch step 1: args must be an object',
    )
  })

  test('batch rejects invalid nested command argument types before sending requests', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-schema-')
    await writeBatchSteps(batchFile, [
      {
        command: 'goto',
        args: {
          url: 123,
        },
      },
    ])

    const result = await runBatch(homeDir, batchFile, rejectRequests)

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
  })

  test('batch stops on the first failed step and returns structured failure', async () => {
    const { homeDir, batchFile } = await createBatchFixture('autobrowser-batch-fail-')
    await writeBatchSteps(
      batchFile,
      [commandStep('snapshot', {}), commandStep('goto', { url: 'chrome://settings' })],
      true,
    )

    const failedGoto = batchStep(
      2,
      'goto',
      { url: 'chrome://settings' },
      {
        ok: false,
        error: {
          message: 'cannot access chrome:// and edge:// urls',
          code: 'EXTENSION_COMMAND_ERROR',
        },
      },
    )
    const result = await runBatch(
      homeDir,
      batchFile,
      batchFetch({
        ok: false,
        error: {
          message: 'batch step 2 failed: goto',
          code: 'BATCH_STEP_FAILED',
          details: {
            steps: [
              batchStep(1, 'snapshot', {}, { ok: true, result: { snapshotId: 's1' } }),
              failedGoto,
            ],
            failedStep: failedGoto,
          },
        },
      }),
    )

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.command).toBe('batch')
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: {
        code: 'BATCH_STEP_FAILED',
      },
      result: {
        steps: [
          {
            index: 1,
            command: 'snapshot',
            response: {
              ok: true,
            },
          },
          {
            index: 2,
            command: 'goto',
            response: {
              ok: false,
              error: {
                message: 'cannot access chrome:// and edge:// urls',
              },
            },
          },
        ],
      },
    })
  })

  test('root --frame applies only to frame-capable batch steps, not goto', async () => {
    const steps = [
      { command: 'goto', args: { url: 'https://example.com' } },
      { command: 'click', args: { selector: '#a' } },
    ]

    const result = await runCli(['--frame', 'iframe', 'batch', JSON.stringify(steps)], {
      ok: true,
      result: {},
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.command).toBe('batch')
    const requestSteps = readBatchRequestSteps(result)
    expect(requestSteps[0]?.args).toEqual({ url: 'https://example.com' })
    expect(requestSteps[0]?.args).not.toHaveProperty('frame')
    expect(requestSteps[1]?.args).toMatchObject({ selector: '#a', frame: 'iframe' })
  })
})
