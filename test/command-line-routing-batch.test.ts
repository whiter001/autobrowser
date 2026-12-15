import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cliErrorPayload, runCli, type RunCliResult } from './command-line-test-utils.js'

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

describe('cli command routing', () => {
  test('batch runs commands in sequence from file input', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-'))
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify(
        [
          { command: 'snapshot' },
          {
            command: 'goto',
            args: {
              url: 'https://example.com',
            },
          },
        ],
        null,
        2,
      ),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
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
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0].body?.command).toBe('batch')
    expect(result.fetchCalls[0].body?.args?.steps).toEqual([
      { command: 'snapshot', args: {}, label: null },
      {
        command: 'goto',
        args: {
          url: 'https://example.com',
        },
        label: null,
      },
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
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-screenshot-'))
    const outputPath = path.join(homeDir, 'shots', 'x.png')
    const screenshotBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff,
    ])
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
        {
          command: 'screenshot',
          args: {
            path: outputPath,
            full: true,
            annotate: true,
            format: 'png',
          },
        },
      ]),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: true,
                result: {
                  steps: [
                    {
                      index: 1,
                      command: 'screenshot',
                      args: {
                        full: true,
                        annotate: true,
                        format: 'png',
                      },
                      label: null,
                      response: {
                        ok: true,
                        result: {
                          tabId: 7,
                          data: screenshotBytes.toString('base64'),
                          dataUrl: `data:image/png;base64,${screenshotBytes.toString('base64')}`,
                          mimeType: 'image/png',
                        },
                      },
                    },
                  ],
                },
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0].body?.args?.steps).toEqual([
      {
        command: 'screenshot',
        args: {
          full: true,
          annotate: true,
          format: 'png',
        },
        label: null,
      },
    ])
    const requestStep = readBatchRequestSteps(result)[0]
    expect(requestStep?.args).not.toHaveProperty('path')

    expect(Buffer.compare(await readFile(outputPath), screenshotBytes)).toBe(0)

    const payload = JSON.parse(result.stdout)
    const screenshotResult = payload.result.steps[0].response.result
    expect(screenshotResult.path).toBe(outputPath)
    expect(screenshotResult.mimeType).toBe('image/png')
    expect(screenshotResult).not.toHaveProperty('data')
    expect(screenshotResult).not.toHaveProperty('dataUrl')
    expect(result.stdout).not.toContain(screenshotBytes.toString('base64'))
  })

  test('batch writes nested screenshot outputs and omits inline base64 data recursively', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-nested-screenshot-'))
    const outputPath = path.join(homeDir, 'nested', 'x.png')
    const screenshotBytes = Buffer.from('nested-screenshot-bytes')
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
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
      ]),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: true,
                result: {
                  steps: [
                    {
                      index: 1,
                      command: 'batch',
                      args: {
                        steps: [
                          {
                            command: 'screenshot',
                            args: { format: 'png' },
                          },
                        ],
                      },
                      label: null,
                      response: {
                        ok: true,
                        result: {
                          steps: [
                            {
                              index: 1,
                              command: 'screenshot',
                              args: { format: 'png' },
                              label: null,
                              response: {
                                ok: true,
                                result: {
                                  data: screenshotBytes.toString('base64'),
                                  mimeType: 'image/png',
                                },
                              },
                            },
                          ],
                        },
                      },
                    },
                  ],
                },
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(0)
    const outerStepArgs = readRecord(readBatchRequestSteps(result)[0]?.args)
    const nestedRequestSteps = outerStepArgs?.steps
    expect(Array.isArray(nestedRequestSteps)).toBe(true)
    const nestedRequestStep = Array.isArray(nestedRequestSteps)
      ? readRecord(nestedRequestSteps[0])
      : null
    expect(nestedRequestStep?.args).toEqual({ format: 'png' })

    expect(Buffer.compare(await readFile(outputPath), screenshotBytes)).toBe(0)

    const payload = JSON.parse(result.stdout)
    const nestedResult = payload.result.steps[0].response.result.steps[0].response.result
    expect(nestedResult.path).toBe(outputPath)
    expect(nestedResult).not.toHaveProperty('data')
    expect(nestedResult).not.toHaveProperty('dataUrl')
    expect(result.stdout).not.toContain(screenshotBytes.toString('base64'))
  })

  test('batch reports a recognizable failure when a screenshot cannot be written', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-screenshot-fail-'))
    // 用已存在的目录充当输出文件，writeFile 必然失败，避免依赖平台特定的权限设置。
    const outputPath = path.join(homeDir, 'not-a-file')
    await mkdir(outputPath)
    const screenshotBytes = Buffer.from('unwritable-screenshot')
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
        {
          command: 'screenshot',
          args: { path: outputPath, format: 'png' },
        },
      ]),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: true,
                result: {
                  steps: [
                    {
                      index: 1,
                      command: 'screenshot',
                      args: { format: 'png' },
                      label: null,
                      response: {
                        ok: true,
                        result: {
                          data: screenshotBytes.toString('base64'),
                          mimeType: 'image/png',
                        },
                      },
                    },
                  ],
                },
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    const payload = cliErrorPayload(result.stdout)
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('BATCH_SCREENSHOT_WRITE_FAILED')
    expect(payload.error.message).toContain('failed to write batch screenshot')
    expect(payload.error.message).toContain(outputPath)
  })

  test('batch persists an earlier screenshot when a later step fails and strips base64 everywhere', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-partial-fail-'))
    const outputPath = path.join(homeDir, 'partial', 'x.png')
    const screenshotBytes = Buffer.from('partial-failure-screenshot')
    const screenshotBase64 = screenshotBytes.toString('base64')
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
        {
          command: 'screenshot',
          args: { path: outputPath, format: 'png' },
        },
        {
          command: 'click',
          args: { selector: '#submit' },
        },
      ]),
    )

    const failedClickStep = {
      index: 2,
      command: 'click',
      args: { selector: '#submit' },
      label: null,
      response: {
        ok: false,
        error: {
          message: 'selector not found',
          code: 'ELEMENT_NOT_FOUND',
        },
      },
    }

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: false,
                error: {
                  message: 'batch step 2 failed: click',
                  code: 'BATCH_STEP_FAILED',
                  details: {
                    steps: [
                      {
                        index: 1,
                        command: 'screenshot',
                        args: { format: 'png' },
                        label: null,
                        response: {
                          ok: true,
                          result: {
                            tabId: 7,
                            data: screenshotBase64,
                            dataUrl: `data:image/png;base64,${screenshotBase64}`,
                            mimeType: 'image/png',
                          },
                        },
                      },
                      failedClickStep,
                    ],
                    failedStep: failedClickStep,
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
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(1)
    const requestSteps = readBatchRequestSteps(result)
    expect(requestSteps[0]?.args).toEqual({ format: 'png' })
    expect(requestSteps[1]?.args).toEqual({ selector: '#submit' })

    expect(Buffer.compare(await readFile(outputPath), screenshotBytes)).toBe(0)

    const payload = JSON.parse(result.stdout)
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('BATCH_STEP_FAILED')

    const resultScreenshot = payload.result.steps[0].response.result
    expect(resultScreenshot.path).toBe(outputPath)
    expect(resultScreenshot).not.toHaveProperty('data')
    expect(resultScreenshot).not.toHaveProperty('dataUrl')

    const detailScreenshot = payload.error.details.steps[0].response.result
    expect(detailScreenshot.path).toBe(outputPath)
    expect(detailScreenshot).not.toHaveProperty('data')
    expect(detailScreenshot).not.toHaveProperty('dataUrl')
    expect(payload.result.steps[1]).toEqual(failedClickStep)

    expect(result.stdout).not.toContain(screenshotBase64)
    expect(result.stdout).not.toContain('data:image/png;base64')
  })

  test('batch recursively persists screenshots inside a nested batch failure', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-nested-fail-'))
    const outputPath = path.join(homeDir, 'nested-fail', 'x.png')
    const screenshotBytes = Buffer.from('nested-failure-screenshot')
    const screenshotBase64 = screenshotBytes.toString('base64')
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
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
      ]),
    )

    const failedClickStep = {
      index: 2,
      command: 'click',
      args: { selector: '#submit' },
      label: null,
      response: {
        ok: false,
        error: {
          message: 'selector not found',
          code: 'ELEMENT_NOT_FOUND',
        },
      },
    }

    const nestedBatchStep = {
      index: 1,
      command: 'batch',
      args: {
        steps: [
          { command: 'screenshot', args: { format: 'png' } },
          { command: 'click', args: { selector: '#submit' } },
        ],
      },
      label: null,
      response: {
        ok: false,
        error: {
          message: 'batch step 2 failed: click',
          code: 'BATCH_STEP_FAILED',
          details: {
            steps: [
              {
                index: 1,
                command: 'screenshot',
                args: { format: 'png' },
                label: null,
                response: {
                  ok: true,
                  result: {
                    data: screenshotBase64,
                    dataUrl: `data:image/png;base64,${screenshotBase64}`,
                    mimeType: 'image/png',
                  },
                },
              },
              failedClickStep,
            ],
            failedStep: failedClickStep,
          },
        },
      },
    }

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: false,
                error: {
                  message: 'batch step 1 failed: batch',
                  code: 'BATCH_STEP_FAILED',
                  details: {
                    steps: [nestedBatchStep],
                    failedStep: nestedBatchStep,
                  },
                },
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    expect(Buffer.compare(await readFile(outputPath), screenshotBytes)).toBe(0)

    const payload = JSON.parse(result.stdout)
    const nestedSteps = payload.result.steps[0].response.error.details.steps
    expect(nestedSteps[0].response.result.path).toBe(outputPath)
    expect(nestedSteps[0].response.result).not.toHaveProperty('data')
    expect(nestedSteps[0].response.result).not.toHaveProperty('dataUrl')
    expect(
      payload.error.details.steps[0].response.error.details.steps[0].response.result.path,
    ).toBe(outputPath)
    const failedNestedDetails = payload.error.details.failedStep.response.error.details
    expect(failedNestedDetails.steps[0].response.result.path).toBe(outputPath)
    expect(failedNestedDetails.steps[0].response.result).not.toHaveProperty('data')
    expect(failedNestedDetails.steps[0].response.result).not.toHaveProperty('dataUrl')
    expect(result.stdout).not.toContain(screenshotBase64)
    expect(result.stdout).not.toContain('data:image/png;base64')
  })

  for (const badPath of ['', '   ', 123, null]) {
    test(`batch rejects invalid screenshot path ${JSON.stringify(badPath)} before sending requests`, async () => {
      const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-bad-path-'))
      const batchFile = path.join(homeDir, 'batch.json')
      await writeFile(
        batchFile,
        JSON.stringify([
          {
            command: 'screenshot',
            args: { path: badPath, format: 'png' },
          },
        ]),
      )

      const result = await runCli(['batch', '--file', batchFile], undefined, {
        homeDir,
        fetchImpl: async () => {
          throw new Error('batch should fail before making requests')
        },
      })

      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const payload = cliErrorPayload(result.stdout)
      expect(payload.error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(payload.error.message).toContain('screenshot args.path must be a non-empty string')
    })
  }

  test('batch rejects array args before sending requests', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-args-'))
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
        {
          command: 'goto',
          args: [],
        },
      ]),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async () => {
        throw new Error('batch should fail before making requests')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      'invalid batch step 1: args must be an object',
    )
  })

  test('batch rejects invalid nested command argument types before sending requests', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-schema-'))
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify([
        {
          command: 'goto',
          args: {
            url: 123,
          },
        },
      ]),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async () => {
        throw new Error('batch should fail before making requests')
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
  })

  test('batch stops on the first failed step and returns structured failure', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-batch-fail-'))
    const batchFile = path.join(homeDir, 'batch.json')
    await writeFile(
      batchFile,
      JSON.stringify(
        [
          { command: 'snapshot' },
          {
            command: 'goto',
            args: {
              url: 'chrome://settings',
            },
          },
        ],
        null,
        2,
      ),
    )

    const result = await runCli(['batch', '--file', batchFile], undefined, {
      homeDir,
      fetchImpl: async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : null

        if (body?.command === 'batch') {
          return {
            ok: true,
            async json() {
              return {
                ok: false,
                error: {
                  message: 'batch step 2 failed: goto',
                  code: 'BATCH_STEP_FAILED',
                  details: {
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
                          url: 'chrome://settings',
                        },
                        label: null,
                        response: {
                          ok: false,
                          error: {
                            message: 'cannot access chrome:// and edge:// urls',
                            code: 'EXTENSION_COMMAND_ERROR',
                          },
                        },
                      },
                    ],
                    failedStep: {
                      index: 2,
                      command: 'goto',
                      args: {
                        url: 'chrome://settings',
                      },
                      label: null,
                      response: {
                        ok: false,
                        error: {
                          message: 'cannot access chrome:// and edge:// urls',
                          code: 'EXTENSION_COMMAND_ERROR',
                        },
                      },
                    },
                  },
                },
              }
            },
          }
        }

        throw new Error(`unexpected request: ${String(url)} ${JSON.stringify(body)}`)
      },
    })

    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0].body?.command).toBe('batch')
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
})
