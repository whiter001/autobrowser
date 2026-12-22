import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describeErrorCode } from '../src/core/error-actions.js'
import { buildCommandExecutionUnknownResponse } from '../src/cli/connection.js'
import { createWebDriverCommandHandler } from '../src/cli/webdriver.js'
import { ResponseUploadError } from '../src/node/response-upload.js'
import {
  createIpcFetchHandler,
  createRelayFetchHandler,
  createUploadRoutes,
  type RelaySocketData,
} from '../src/server/routes.js'
import type { Runtime } from '../src/node/runtime.js'
import type { RuntimeState } from '../src/node/runtime-types.js'
import { createBatchCommandHandler } from '../extension/background/command-batch.js'
import { createCodedError } from '../extension/background/errors.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

const ERROR_FIELD_NAMES = ['message', 'code', 'retryable', 'details', 'suggestedAction']
const REQUIRED_ERROR_FIELDS = ['message', 'code', 'retryable', 'suggestedAction'].sort()

interface ErrorRecord {
  message: string
  code: string
  retryable: boolean
  details?: unknown
  suggestedAction: string
}

/** 字段集合必须恰好是五字段封套（details 仅在存在时出现），不能漏字段或多出旧名字。 */
function expectErrorFieldSet(error: ErrorRecord, options: { details: boolean }): void {
  expect(Object.keys(error).sort()).toEqual(
    options.details ? [...REQUIRED_ERROR_FIELDS, 'details'].sort() : REQUIRED_ERROR_FIELDS,
  )
  for (const key of Object.keys(error)) {
    expect(ERROR_FIELD_NAMES).toContain(key)
  }
  expect(typeof error.message).toBe('string')
  expect(error.message.length).toBeGreaterThan(0)
  expect(typeof error.code).toBe('string')
  expect(typeof error.retryable).toBe('boolean')
  expect(typeof error.suggestedAction).toBe('string')
  expect(error.suggestedAction.length).toBeGreaterThan(0)
}

/** retryable / suggestedAction 必须来自中央错误表（含未知码的既有 generic fallback）。 */
function expectCentralTableFields(error: ErrorRecord): void {
  const entry = describeErrorCode(error.code)
  if (!entry) throw new Error(`missing central error table entry for ${error.code}`)
  expect(error.retryable).toBe(entry.retryable)
  expect(error.suggestedAction).toBe(entry.action)
}

describe('unified error response envelope', () => {
  test('CLI protocol validation errors carry the full five-field envelope', async () => {
    const result = await runCli(['video', 'start', '--max-duration-ms', '-1'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('')
    const payload = cliErrorPayload(result.stdout)
    const error = payload.error as unknown as ErrorRecord

    expectErrorFieldSet(error, { details: true })
    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expectCentralTableFields(error)
  })

  test('WebDriver unsupported and catch responses carry the full envelope', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-wd-envelope-'))
    try {
      const handler = createWebDriverCommandHandler({
        engine: 'firefox',
        driverUrl: 'http://127.0.0.1:4444',
        homeDir,
        fetchImpl: Object.assign(
          async () => {
            throw new Error('connection refused')
          },
          { preconnect: () => {} },
        ),
      })

      const unsupported = await handler('network', { action: 'requests' })
      expect(unsupported.error).toBeDefined()
      const unsupportedError = unsupported.error as unknown as ErrorRecord
      expectErrorFieldSet(unsupportedError, { details: true })
      expect(unsupportedError.code).toBe('BROWSER_CAPABILITY_UNSUPPORTED')
      expectCentralTableFields(unsupportedError)

      const failed = await handler('status', {})
      expect(failed.error).toBeDefined()
      const failedError = failed.error as unknown as ErrorRecord
      expectErrorFieldSet(failedError, { details: false })
      expect(failedError.code).toBe('BROWSER_DRIVER_UNAVAILABLE')
      expectCentralTableFields(failedError)
    } finally {
      await rm(homeDir, { recursive: true, force: true })
    }
  })

  test('unknown command execution responses carry the full envelope', () => {
    const response = buildCommandExecutionUnknownResponse('click', 'x')
    expect(response.error).toBeDefined()
    const error = response.error as unknown as ErrorRecord

    expectErrorFieldSet(error, { details: true })
    expect(error.code).toBe('COMMAND_EXECUTION_UNKNOWN')
    expectCentralTableFields(error)
  })

  test('relay route errors (unauthorized/upload/missing-command/bad-json) carry the full envelope', async () => {
    const port = 43210
    const token = 'route-token'
    const runtime = stub<Runtime>({
      runtime: stub<RuntimeState>({ token }),
      responseUploadOffset: () => {
        throw new ResponseUploadError('unknown response upload', 404, 12)
      },
    })
    const ipcHandler = createIpcFetchHandler({ runtime, requestShutdown: () => {} })
    const relayHandler = createRelayFetchHandler({
      runtime,
      uploadRoutes: createUploadRoutes(runtime),
    })
    const ipcServer = stub<Bun.Server<undefined>>({ port })
    const relayServer = stub<Bun.Server<RelaySocketData>>({ port })
    const makeRequest = (pathname: string, init: RequestInit): Request =>
      new Request(`http://127.0.0.1:${port}${pathname}`, {
        ...init,
        headers: { host: `127.0.0.1:${port}`, ...(init.headers as Record<string, string>) },
      })

    const unauthorized = await ipcHandler(
      makeRequest('/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'status' }),
      }),
      ipcServer,
    )
    expect(unauthorized.status).toBe(401)
    const unauthorizedError = ((await unauthorized.json()) as { error: ErrorRecord }).error
    expectErrorFieldSet(unauthorizedError, { details: false })
    expect(unauthorizedError.code).toBe('UNAUTHORIZED')
    expectCentralTableFields(unauthorizedError)

    const uploadFailed = await relayHandler(
      makeRequest('/responses/transfer-unknown-0001', {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      }),
      relayServer,
    )
    expect(uploadFailed).toBeDefined()
    expect(uploadFailed?.status).toBe(404)
    const uploadBody = (await uploadFailed?.json()) as {
      error: ErrorRecord
      receivedBytes?: number
    }
    expectErrorFieldSet(uploadBody.error, { details: false })
    expect(uploadBody.error.code).toBe('RESPONSE_TRANSFER_ERROR')
    expect(uploadBody.receivedBytes).toBe(12)
    expectCentralTableFields(uploadBody.error)

    const authenticatedHeaders = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    }
    const missingCommand = await ipcHandler(
      makeRequest('/command', {
        method: 'POST',
        headers: authenticatedHeaders,
        body: JSON.stringify({}),
      }),
      ipcServer,
    )
    expect(missingCommand.status).toBe(400)
    const missingError = ((await missingCommand.json()) as { error: ErrorRecord }).error
    expectErrorFieldSet(missingError, { details: false })
    expect(missingError.code).toBe('COMMAND_FAILED')
    expectCentralTableFields(missingError)

    const badJson = await ipcHandler(
      makeRequest('/command', {
        method: 'POST',
        headers: authenticatedHeaders,
        body: '{',
      }),
      ipcServer,
    )
    expect(badJson.status).toBe(400)
    const badJsonError = ((await badJson.json()) as { error: ErrorRecord }).error
    expectErrorFieldSet(badJsonError, { details: false })
    expect(badJsonError.code).toBe('COMMAND_FAILED')
    expectCentralTableFields(badJsonError)
  })

  test('extension batch step failures include the central suggestedAction', async () => {
    const { handleBatchCommand } = createBatchCommandHandler(async () => {
      throw createCodedError('x', 'INVALID_DEVICE_PRESET', { details: { preset: 'x' } })
    })
    const result = await handleBatchCommand({
      continueOnError: true,
      steps: [{ command: 'snapshot', args: {} }],
    })
    const response = result.steps[0]?.response
    expect(response?.ok).toBe(false)
    if (!response || response.ok !== false) {
      throw new Error('expected failed batch step response')
    }
    const error = response.error as unknown as ErrorRecord

    expectErrorFieldSet(error, { details: true })
    expect(error.code).toBe('INVALID_DEVICE_PRESET')
    expectCentralTableFields(error)
  })
})
