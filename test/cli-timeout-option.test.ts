import { describe, expect, test } from 'bun:test'
import { parseTimeoutOption, parseWaitArgs } from '../src/cli/parse.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('parseTimeoutOption', () => {
  test('returns none for unrelated tokens or out-of-range index', () => {
    expect(parseTimeoutOption(['--state', 'visible'], 0, { current: undefined })).toEqual({
      kind: 'none',
    })
    expect(parseTimeoutOption(['--timeout-ms', '100'], 5, { current: undefined })).toEqual({
      kind: 'none',
    })
  })

  test('returns duplicate with the matched flag when a timeout was already set', () => {
    expect(parseTimeoutOption(['--timeout-ms', '100'], 0, { current: 5000 })).toEqual({
      kind: 'duplicate',
      flag: '--timeout-ms',
    })
    expect(parseTimeoutOption(['--timeout', '100'], 0, { current: 5000 })).toEqual({
      kind: 'duplicate',
      flag: '--timeout',
    })
  })

  test('parses both the canonical flag and the alias into value results', () => {
    expect(parseTimeoutOption(['--timeout-ms', '2500'], 0, { current: undefined })).toEqual({
      kind: 'value',
      timeoutMs: 2500,
      nextIndex: 1,
    })
    expect(parseTimeoutOption(['#ready', '--timeout', '3000'], 1, { current: undefined })).toEqual({
      kind: 'value',
      timeoutMs: 3000,
      nextIndex: 2,
    })
  })

  test('does not recognize --timeout when allowAlias is false', () => {
    expect(
      parseTimeoutOption(['--timeout', '100'], 0, { current: undefined, allowAlias: false }),
    ).toEqual({ kind: 'none' })
    expect(parseTimeoutOption(['--timeout', '100'], 0, { current: 10, allowAlias: false })).toEqual(
      { kind: 'none' },
    )
  })

  test('enforces positive integer values and the optional max bound', () => {
    expect(() => parseTimeoutOption(['--timeout-ms', '0'], 0, { current: undefined })).toThrow(
      'invalid timeout ms "0": expected >= 1',
    )
    expect(() => parseTimeoutOption(['--timeout-ms', '1.5'], 0, { current: undefined })).toThrow(
      'invalid timeout ms "1.5": expected an integer',
    )
    expect(() => parseTimeoutOption(['--timeout-ms'], 0, { current: undefined })).toThrow(
      'missing timeout ms value',
    )
    expect(() =>
      parseTimeoutOption(['--timeout-ms', '101'], 0, { current: undefined, max: 100 }),
    ).toThrow('invalid timeout ms "101": expected <= 100')
  })

  test('delegates to parseValue with the raw token and lets its error bubble unchanged', () => {
    const seen: Array<string | undefined> = []
    const parseValue = (raw: string | undefined): number => {
      seen.push(raw)
      if (raw === 'bad') throw new SyntaxError('custom parse failure')
      return 42
    }
    expect(
      parseTimeoutOption(['--timeout-ms', 'ok'], 0, { current: undefined, parseValue }),
    ).toEqual({ kind: 'value', timeoutMs: 42, nextIndex: 1 })
    expect(seen).toEqual(['ok'])

    let caught: unknown
    try {
      parseTimeoutOption(['--timeout-ms', 'bad'], 0, { current: undefined, parseValue })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SyntaxError)
    expect((caught as Error).message).toBe('custom parse failure')
    expect(seen).toEqual(['ok', 'bad'])
  })
})

describe('parseWaitArgs timeout options', () => {
  test('accepts a single --timeout-ms or --timeout alias', () => {
    expect(parseWaitArgs(['#ready', '--timeout-ms', '5000'])).toMatchObject({ timeout: 5000 })
    expect(parseWaitArgs(['#ready', '--timeout', '5000'])).toMatchObject({ timeout: 5000 })
    expect(parseWaitArgs(['#ready'])).toMatchObject({ timeout: 100000 })
  })

  test('rejects duplicate timeout flags including cross-name alias mixes', () => {
    for (const rest of [
      ['--timeout-ms', '100', '--timeout-ms', '200'],
      ['--timeout-ms', '100', '--timeout', '200'],
      ['--timeout', '100', '--timeout', '200'],
    ]) {
      expect(() => parseWaitArgs(rest)).toThrow(
        'duplicate wait timeout option: --timeout-ms/--timeout',
      )
    }
  })
})

describe('cli wait timeout duplicate rejection', () => {
  test('rejects duplicate --timeout-ms/--timeout before sending any /command request', async () => {
    for (const timeoutArgs of [
      ['--timeout-ms', '100', '--timeout-ms', '200'],
      ['--timeout-ms', '100', '--timeout', '200'],
      ['--timeout', '100', '--timeout', '200'],
    ]) {
      const result = await runCli(['wait', ...timeoutArgs])
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
      expect(error.message).toBe('duplicate wait timeout option: --timeout-ms/--timeout')
    }
  })

  test('forwards a single timeout as the protocol wait timeout field', async () => {
    const result = await runCli(['wait', 'time', '10', '--timeout-ms', '500'], {
      ok: true,
      result: { ok: true },
    })
    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body?.args).toMatchObject({ type: 'time', ms: 10, timeout: 500 })
  })
})
