import { describe, expect, test } from 'bun:test'
import { LINK_BUN_USAGE, resolveLinkBunMode } from '../scripts/lib/link-bun-mode'

describe('link:bun mode selection', () => {
  test('defaults to a JS symlink on POSIX and a native launcher on Windows', () => {
    expect(resolveLinkBunMode([], 'darwin')).toBe('js')
    expect(resolveLinkBunMode([], 'linux')).toBe('js')
    expect(resolveLinkBunMode([], 'win32')).toBe('launcher')
  })

  test('selects standalone AOT on any platform', () => {
    expect(resolveLinkBunMode(['--aot'], 'darwin')).toBe('aot')
    expect(resolveLinkBunMode(['--aot'], 'linux')).toBe('aot')
    expect(resolveLinkBunMode(['--aot'], 'win32')).toBe('aot')
  })

  test('selects the Go fallback on any platform', () => {
    expect(resolveLinkBunMode(['--go'], 'darwin')).toBe('go')
    expect(resolveLinkBunMode(['--go'], 'win32')).toBe('go')
  })

  test('rejects mutually exclusive and unknown options', () => {
    expect(() => resolveLinkBunMode(['--aot', '--go'], 'darwin')).toThrow('mutually exclusive')
    expect(() => resolveLinkBunMode(['--go', '--aot'], 'win32')).toThrow('mutually exclusive')
    expect(() => resolveLinkBunMode(['--oops'], 'darwin')).toThrow(LINK_BUN_USAGE)
  })
})
