import { describe, expect, test } from 'bun:test'
import { buildCliErrorEnvelope } from '../src/cli/cli-error.js'
import { buildInvalidCommandArgsEnvelope } from '../src/cli/connection-flow.js'
import { buildExtensionErrorEnvelope } from '../src/node/runtime-messages.js'
import { buildCommandErrorEnvelope as buildServerCommandErrorEnvelope } from '../src/server/routes.js'
import { buildCommandErrorEnvelope as buildExtensionCommandErrorEnvelope } from '../extension/background/errors.js'
import { createToolError } from '../src/core/tool-error.js'
import type { ErrorEnvelope } from '../src/core/error-envelope.js'

/**
 * 五处产出路径必须共用同一套错误封套构造：
 * relay IPC（server/routes）、relay 扩展消息还原（runtime-messages）、
 * CLI 解析期（cli-error）、CLI 参数校验（connection-flow）、扩展序列化（extension/errors）。
 */
const PATHS: Array<{ name: string; build: (error: unknown) => ErrorEnvelope }> = [
  { name: 'server-ipc', build: buildServerCommandErrorEnvelope },
  { name: 'runtime-extension', build: buildExtensionErrorEnvelope },
  { name: 'cli-parse', build: (error) => buildCliErrorEnvelope(error) },
  { name: 'cli-args', build: buildInvalidCommandArgsEnvelope },
  { name: 'extension-serialize', build: buildExtensionCommandErrorEnvelope },
]

function buildAll(error: unknown): Record<string, ErrorEnvelope> {
  return Object.fromEntries(PATHS.map(({ name, build }) => [name, build(error)]))
}

function fieldSet(envelope: ErrorEnvelope): string {
  return Object.keys(envelope).sort().join(',')
}

describe('error envelope contract', () => {
  test('same input yields the same envelope across all five production paths', () => {
    const cases: Array<{ label: string; error: unknown }> = [
      {
        label: 'with details',
        error: createToolError('ELEMENT_NOT_FOUND', 'element missing', {
          details: { selector: '#a' },
        }),
      },
      {
        label: 'with result',
        error: createToolError('WAIT_NOT_CONFIRMED', 'wait failed', {
          details: {
            selector: '#a',
            result: { url: 'https://example.com/final', outcome: 'completed' },
          },
        }),
      },
      {
        label: 'only message + code',
        error: Object.assign(new Error('only message'), { code: 'ELEMENT_NOT_FOUND' }),
      },
      {
        label: 'unknown code',
        error: Object.assign(new Error('mystery failure'), {
          code: 'SOME_FUTURE_CODE',
          details: { hint: 'x' },
        }),
      },
      {
        label: 'diagnose pointer fields',
        error: createToolError('ELEMENT_NOT_FOUND', 'element missing', {
          details: {
            selector: '#a',
            commandId: 'cmd_1',
            diagnoseCommand: 'autobrowser diagnose cmd_1',
            cause: 'not_rendered',
          },
        }),
      },
    ]

    const rows: string[] = []
    for (const { label, error } of cases) {
      const envelopes = buildAll(error)
      const entries = Object.entries(envelopes)
      const reference = entries[0]![1]
      for (const [name, envelope] of entries.slice(1)) {
        // 同一输入 → 同一封套：字段集合与取值逐项一致
        expect({ case: label, path: name, envelope }).toEqual({
          case: label,
          path: name,
          envelope: reference,
        })
      }
      rows.push(`${label.padEnd(26)} | ${fieldSet(reference)}`)
    }
    // 契约测试输出：同一输入下五条路径共用的封套字段集合
    console.log(`\n[error-envelope contract] field sets across all 5 paths:\n${rows.join('\n')}`)
  })

  test('envelope fields keep their existing semantics (result/cause/pointer extraction)', () => {
    const resultError = createToolError('WAIT_NOT_CONFIRMED', 'wait failed', {
      details: { result: { url: 'https://example.com/final' } },
    })
    for (const envelope of Object.values(buildAll(resultError))) {
      expect(envelope.result).toEqual({ url: 'https://example.com/final' })
      expect(envelope.code).toBe('WAIT_NOT_CONFIRMED')
      expect(envelope.retryable).toBe(true)
    }

    const pointerError = createToolError('ELEMENT_NOT_FOUND', 'element missing', {
      details: {
        commandId: 'cmd_9',
        diagnoseCommand: 'autobrowser diagnose cmd_9',
        cause: 'not_rendered',
      },
    })
    for (const envelope of Object.values(buildAll(pointerError))) {
      expect(envelope.commandId).toBe('cmd_9')
      expect(envelope.diagnoseCommand).toBe('autobrowser diagnose cmd_9')
      expect(envelope.cause).toBe('not_rendered')
    }
  })

  test('message-only error without a code keeps each path legacy fallback code but same field set', () => {
    const envelopes = buildAll(new Error('only message'))

    // 字段集合一致：code/message/retryable/suggestedAction，无 details/result/cause/pointer
    const sets = new Set(Object.values(envelopes).map(fieldSet))
    expect(sets.size).toBe(1)
    expect([...sets][0]).toBe('code,message,retryable,suggestedAction')

    for (const envelope of Object.values(envelopes)) {
      expect(envelope.message).toBe('only message')
      expect(envelope.retryable).toBe(false)
      expect(envelope.suggestedAction).toEqual(expect.any(String))
    }

    // 无错误码时的兜底码是各端既有协议的一部分，必须保持不变
    expect(
      Object.fromEntries(
        Object.entries(envelopes).map(([name, envelope]) => [name, envelope.code]),
      ),
    ).toEqual({
      'server-ipc': 'COMMAND_FAILED',
      'runtime-extension': 'EXTENSION_ERROR',
      'cli-parse': 'CLI_ERROR',
      'cli-args': 'INVALID_COMMAND_ARGS',
      'extension-serialize': 'EXTENSION_COMMAND_ERROR',
    })
  })
})
