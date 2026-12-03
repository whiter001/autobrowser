import { describe, expect, test } from 'bun:test'
import {
  parseConsoleArgs,
  parseNetworkRequestsArgs,
  parseNetworkRouteArgs,
} from '../src/cli/parse.js'

describe('cli network route and console argument parsing', () => {
  test('parses network route mock options', () => {
    expect(
      parseNetworkRouteArgs([
        '**/api/*',
        '--status',
        '404',
        '--content-type',
        'text/plain',
        '--header',
        'X-Mock: yes',
        '--header',
        'X-Other: a:b',
        '--remove-headers',
        'Authorization, X-Debug',
      ]),
    ).toEqual({
      url: '**/api/*',
      abort: false,
      status: 404,
      contentType: 'text/plain',
      headers: { 'X-Mock': 'yes', 'X-Other': 'a:b' },
      removeHeaders: ['Authorization', 'X-Debug'],
    })
  })

  test('rejects invalid network route options', () => {
    expect(() => parseNetworkRouteArgs(['**/api/*', '--status'])).toThrow('missing status value')
    expect(() => parseNetworkRouteArgs(['**/api/*', '--status', '99'])).toThrow('expected >= 100')
    expect(() => parseNetworkRouteArgs(['**/api/*', '--header', 'NoColon'])).toThrow(
      'expected "Name: Value"',
    )
    expect(() => parseNetworkRouteArgs(['**/api/*', '--remove-headers'])).toThrow(
      'missing remove-headers value',
    )
  })

  test('parses --body-file as a path without touching the filesystem', () => {
    expect(parseNetworkRouteArgs(['**/api/*', '--body-file', 'body.json'])).toEqual({
      url: '**/api/*',
      abort: false,
      bodyFile: 'body.json',
    })
  })

  test('keeps inline --body parsing unchanged', () => {
    expect(parseNetworkRouteArgs(['**/api/*', '--body', '{"rows":[]}'])).toEqual({
      url: '**/api/*',
      abort: false,
      body: { rows: [] },
    })
  })

  test('rejects missing or conflicting body sources', () => {
    expect(() => parseNetworkRouteArgs(['**/api/*', '--body-file'])).toThrow(
      'missing body-file value',
    )
    expect(() => parseNetworkRouteArgs(['**/api/*', '--body-file', ''])).toThrow(
      'missing body-file value',
    )
    expect(() =>
      parseNetworkRouteArgs(['**/api/*', '--body', '{"a":1}', '--body-file', 'body.json']),
    ).toThrow('--body and --body-file cannot be combined')
    expect(() =>
      parseNetworkRouteArgs(['**/api/*', '--body-file', 'body.json', '--body', '{"a":1}']),
    ).toThrow('--body and --body-file cannot be combined')
  })

  test('parses console level with strict validation', () => {
    expect(parseConsoleArgs([])).toEqual({ level: null })
    expect(parseConsoleArgs(['--level', 'warning'])).toEqual({ level: 'warning' })
    expect(() => parseConsoleArgs(['--level', 'verbose'])).toThrow('unsupported console level')
    expect(() => parseConsoleArgs(['--bogus'])).toThrow('unsupported console option')
    expect(() => parseConsoleArgs(['extra'])).toThrow('unexpected extra console argument')
  })

  test('routes pattern flags on network requests to --filter instead of a nearest neighbour', () => {
    for (const flag of ['--include-pattern', '--exclude-pattern']) {
      expect(() => parseNetworkRequestsArgs([flag, 'centralized/policy'])).toThrow(
        'belongs to network har start',
      )
      expect(() => parseNetworkRequestsArgs([flag, 'centralized/policy'])).toThrow(
        '--filter <text>',
      )
    }
  })
})
