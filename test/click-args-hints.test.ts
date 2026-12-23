import { describe, expect, test } from 'bun:test'
import { parseClickArgs } from '../src/cli/commands/elements.js'
import { CLI_ERROR_CODES, CliUsageError } from '../src/cli/cli-error.js'

function captureClickError(rest: string[]): CliUsageError {
  try {
    parseClickArgs(rest)
  } catch (error) {
    if (error instanceof CliUsageError) return error
    throw error
  }
  throw new Error(`expected parseClickArgs(${JSON.stringify(rest)}) to throw`)
}

describe('parseClickArgs option hints', () => {
  test('--text points to find text click / snapshot or a CSS selector', () => {
    const error = captureClickError(['--text', '新增'])
    expect(error.code).toBe(CLI_ERROR_CODES.INVALID_ARGUMENT)
    expect(error.details).toEqual({ path: 'click' })
    expect(error.message).toContain('click does not accept --text')
    expect(error.message).toContain('find text <text> click')
    expect(error.message).toContain('snapshot')
    expect(error.message).toContain('click <selector>')
  })

  test('--name points to the same replacement paths', () => {
    const error = captureClickError(['--name', 'x'])
    expect(error.code).toBe(CLI_ERROR_CODES.INVALID_ARGUMENT)
    expect(error.details).toEqual({ path: 'click' })
    expect(error.message).toContain('click does not accept --name')
    expect(error.message).toContain('find text <text> click')
  })

  test('--selector explains positional selector usage', () => {
    const error = captureClickError(['--selector', '.a'])
    expect(error.code).toBe(CLI_ERROR_CODES.INVALID_ARGUMENT)
    expect(error.details).toEqual({ path: 'click' })
    expect(error.message).toContain('click does not accept --selector')
    expect(error.message).toContain('click <selector>')
    expect(error.message).toContain('@eN')
  })

  test('literal --text after -- is accepted as the selector', () => {
    const parsed = parseClickArgs(['--', '--text'])
    expect(parsed.selector).toBe('--text')
    expect(parsed.followNewTab).toBe(false)
    expect(parsed.verifyDelivery).toBe(false)
  })

  test('plain positional selector still parses unchanged', () => {
    const parsed = parseClickArgs(['.btn'])
    expect(parsed).toEqual({ selector: '.btn', followNewTab: false, verifyDelivery: false })
  })
})
