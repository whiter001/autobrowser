import { describe, expect, test } from 'bun:test'
import { ERROR_ACTIONS } from '../src/core/error-actions.js'
import {
  classifyCommandConnectionError,
  classifyCommandOutcomeByCode,
  COMMAND_EXECUTION_UNKNOWN,
  CommandRequestError,
  isCommandExecutionUnknownCode,
  NOT_SENT_ERROR_CODES,
  READ_ONLY_RETRY_COMMANDS,
  RESULT_UNKNOWN_ERROR_CODES,
  canRetryCommandAfterDisconnect,
} from '../src/core/command-outcome.js'

/**
 * 锁定「未送达 vs 结果未知」分类表：
 * CLI 与 relay 都只消费这份结论，行为（哪些命令会被重试）不得漂移。
 */
describe('command outcome classification', () => {
  test('not-sent error codes', () => {
    for (const code of NOT_SENT_ERROR_CODES) {
      expect(classifyCommandOutcomeByCode(code)).toBe('not-sent')
      expect(ERROR_ACTIONS[code]).toBeDefined()
    }
    expect(NOT_SENT_ERROR_CODES.has('EXTENSION_DISCONNECTED')).toBe(true)
  })

  test('result-unknown error codes are never auto-replayable', () => {
    const expected = [
      'COMMAND_EXECUTION_UNKNOWN',
      'COMMAND_DEADLINE_EXCEEDED',
      'COMMAND_TIMEOUT',
      'COMMAND_CANCELLED',
      'PLAYWRIGHT_SCRIPT_TIMEOUT',
    ]
    expect([...RESULT_UNKNOWN_ERROR_CODES].sort()).toEqual([...expected].sort())
    for (const code of RESULT_UNKNOWN_ERROR_CODES) {
      expect(classifyCommandOutcomeByCode(code)).toBe('unknown')
      expect(ERROR_ACTIONS[code]).toBeDefined()
    }
  })

  test('unrelated error codes are not classified as delivery outcomes', () => {
    for (const code of ['ELEMENT_NOT_FOUND', 'CLICK_NOT_READY', 'SOME_FUTURE_CODE']) {
      expect(classifyCommandOutcomeByCode(code)).toBeNull()
    }
    expect(classifyCommandOutcomeByCode('')).toBeNull()
    expect(classifyCommandOutcomeByCode(null)).toBeNull()
    expect(classifyCommandOutcomeByCode(undefined)).toBeNull()
  })

  test('only COMMAND_EXECUTION_UNKNOWN triggers relay late-result recovery', () => {
    expect(isCommandExecutionUnknownCode(COMMAND_EXECUTION_UNKNOWN)).toBe(true)
    expect(isCommandExecutionUnknownCode('COMMAND_DEADLINE_EXCEEDED')).toBe(false)
    expect(isCommandExecutionUnknownCode('EXTENSION_DISCONNECTED')).toBe(false)
    expect(isCommandExecutionUnknownCode(undefined)).toBe(false)
  })

  test('read-only retry whitelist matches existing retry behavior', () => {
    expect([...READ_ONLY_RETRY_COMMANDS].sort()).toEqual(['get', 'snapshot', 'status', 'tab.list'])

    const retryable: Array<[string, Record<string, unknown>]> = [
      ['snapshot', {}],
      ['get', { attr: 'url' }],
      ['tab.list', {}],
      ['tab', { action: 'list' }],
      ['status', {}],
      ['command', { action: 'status' }],
      ['command', { action: 'list' }],
      // descriptor 标了 readonlyAllowed 的纯读命令与只读 action
      ['console', { action: 'list' }],
      ['console', {}],
      ['errors', { action: 'list' }],
      ['errors', {}],
      ['actions', { action: 'list' }],
      ['actions', {}],
      ['media', { action: 'list' }],
      ['read_page', {}],
      ['search', { query: 'x' }],
      ['is', { state: 'visible', selector: '#a' }],
      ['wait', { type: 'selector', selector: '#a' }],
    ]
    for (const [command, args] of retryable) {
      expect({ command, retry: canRetryCommandAfterDisconnect(command, args) }).toEqual({
        command,
        retry: true,
      })
    }

    const notRetryable: Array<[string, Record<string, unknown>]> = [
      ['click', { selector: '#a' }],
      ['fill', { selector: '#a', value: 'x' }],
      ['goto', { url: 'https://example.com' }],
      ['reload', {}],
      ['open', { url: 'https://example.com' }],
      ['back', {}],
      ['forward', {}],
      ['eval', { script: '1' }],
      ['run', { source: 'async (page) => {}' }],
      ['batch', { steps: [] }],
      ['network', { action: 'requests' }],
      ['tab.attach', { tabId: 1 }],
      ['tab', { action: 'new' }],
      ['tab', { action: 'close' }],
      ['command', { action: 'cancel' }],
      // find 的 action 含 click/fill/type 等写操作，不能自动重试
      ['find', { action: 'locate', selector: '#a' }],
      ['find', { action: 'click', selector: '#a' }],
      // readonlyAllowed 命令里的写 action / 有副作用参数必须精确拦截
      ['console', { action: 'clear' }],
      ['errors', { action: 'clear' }],
      ['actions', { action: 'clear' }],
      ['media', { action: 'list', resolve: true }],
      ['wait', { type: 'fn', fn: 'location.reload()' }],
      ['wait', { fn: 'location.reload()' }],
    ]
    for (const [command, args] of notRetryable) {
      expect({ command, retry: canRetryCommandAfterDisconnect(command, args) }).toEqual({
        command,
        retry: false,
      })
    }
  })

  test('transport failures classify not-sent only when provably undelivered', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    expect(classifyCommandConnectionError(new CommandRequestError('fetch', refused))).toBe(
      'not-sent',
    )
    // 收到响应后解码失败不能作为「未送达」证据
    expect(classifyCommandConnectionError(new CommandRequestError('response', refused))).toBe(
      'unknown',
    )
    // reset 证据优先于拒绝连接文本/码
    expect(
      classifyCommandConnectionError(
        new CommandRequestError('fetch', new Error('ENOTFOUND read ECONNRESET')),
      ),
    ).toBe('unknown')
    expect(
      classifyCommandConnectionError(
        new CommandRequestError(
          'fetch',
          Object.assign(new Error('connect failed'), {
            code: 'ECONNREFUSED',
            cause: Object.assign(new Error('connect failed'), { code: 'ECONNRESET' }),
          }),
        ),
      ),
    ).toBe('unknown')
    expect(
      classifyCommandConnectionError(new CommandRequestError('fetch', new Error('fetch failed'))),
    ).toBe('unknown')
    expect(classifyCommandConnectionError(new Error('ECONNREFUSED'))).toBeNull()
  })
})
