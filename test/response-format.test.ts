import { describe, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseCli } from '../src/cli/flags.js'
import { presentCommandResult } from '../src/cli/response-presenters.js'
import { runCli } from './command-line-test-utils.js'

describe('response format', () => {
  test('defaults to concise and accepts detailed explicitly', () => {
    expect(parseCli(['network', 'requests']).flags.responseFormat).toBe('concise')
    expect(
      parseCli(['network', 'requests', '--response-format', 'detailed']).flags.responseFormat,
    ).toBe('detailed')
    expect(() => parseCli(['network', 'requests', '--response-format', 'full'])).toThrow(
      'concise or detailed',
    )
    expect(() =>
      parseCli(['--raw', '--response-format', 'detailed', 'network', 'requests']),
    ).toThrow('cannot be combined')
  })

  test('projects network lists and pagination without changing detailed output', () => {
    const result = {
      total: 2,
      requests: [
        {
          id: '11:ABCDEF',
          requestId: 'ABCDEF',
          ref: 'r1',
          tabId: 11,
          method: 'GET',
          url: 'https://example.com/api',
          status: 200,
          resourceType: 'xhr',
          durationMs: 12,
        },
      ],
      pagination: { hasNextPage: true, nextCursor: 'next', totalPages: 2 },
    }

    expect(presentCommandResult('network', result, 'concise')).toEqual({
      total: 2,
      requests: [
        {
          ref: 'r1',
          method: 'GET',
          url: 'https://example.com/api',
          status: 200,
          type: 'xhr',
          durationMs: 12,
        },
      ],
      pagination: { hasMore: true, nextCursor: 'next' },
    })
    expect(presentCommandResult('network', result, 'detailed')).toBe(result)
  })

  test('bounds concise network detail bodies and omits duplicate HAR/summary data', () => {
    const result = presentCommandResult(
      'network',
      {
        request: {
          ref: 'r1',
          method: 'GET',
          url: 'https://example.com/large',
          responseBody: '界'.repeat(10_000),
        },
        summary: { duplicated: true },
        harEntry: { duplicated: true },
      },
      'concise',
    ) as {
      request: { responseBody: string; responseBodyTruncated: boolean }
      truncated: boolean
    }

    expect(result.truncated).toBe(true)
    expect(result.request.responseBodyTruncated).toBe(true)
    expect(new TextEncoder().encode(result.request.responseBody).byteLength).toBeLessThanOrEqual(
      16_384,
    )
    expect(result).not.toHaveProperty('summary')
    expect(result).not.toHaveProperty('harEntry')
  })

  test('concise downloads list keeps paused, canResume and exists', () => {
    const result = presentCommandResult(
      'downloads',
      {
        total: 1,
        downloads: [
          {
            id: 7,
            url: 'https://example.com/a.zip',
            filename: '/tmp/a.zip',
            state: 'in_progress',
            paused: true,
            canResume: true,
            exists: true,
            bytesReceived: 40,
            totalBytes: 100,
            danger: 'safe',
            startTime: '2026-01-01T00:00:00.000Z',
          },
        ],
        pagination: { hasNextPage: false },
      },
      'concise',
    )

    expect(result).toEqual({
      total: 1,
      downloads: [
        {
          id: 7,
          filename: '/tmp/a.zip',
          state: 'in_progress',
          paused: true,
          canResume: true,
          exists: true,
          bytesReceived: 40,
          totalBytes: 100,
        },
      ],
      pagination: { hasMore: false },
    })
  })

  test('concise tab list preserves explicit null workspace ownership', () => {
    const result = presentCommandResult(
      'tab.list',
      {
        tabs: [
          {
            handle: 't1',
            title: 'Existing page',
            url: 'https://example.com',
            workspace: null,
            attachment: null,
            attachable: true,
          },
        ],
      },
      'concise',
    )

    expect(result).toMatchObject({
      tabs: [{ workspace: null, attachment: null, attachable: true }],
    })
  })

  test('eval --output defaults to detailed unless the format is explicit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-eval-format-'))
    const outputPath = path.join(dir, 'result.json')

    const defaulted = await runCli(['eval', '--expr', '1 + 1', '--output', outputPath], {
      ok: true,
      result: 2,
    })
    expect(defaulted.fetchCalls[0]!.body?.args?.responseFormat).toBe('detailed')

    const explicit = await runCli(
      ['eval', '--expr', '1 + 1', '--output', outputPath, '--response-format', 'concise'],
      { ok: true, result: 2 },
    )
    expect(explicit.fetchCalls[0]!.body?.args?.responseFormat).toBe('concise')
  })
})
