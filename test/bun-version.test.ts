import { describe, expect, test } from 'bun:test'
import { assertBunSupportsAot, bunSupportsAot } from '../scripts/lib/bun-version'

describe('Bun AOT version requirement', () => {
  test('accepts Bun 1.5 and newer', () => {
    expect(bunSupportsAot('1.5.0')).toBe(true)
    expect(bunSupportsAot('1.5.0-canary.1+e327932e0')).toBe(true)
    expect(bunSupportsAot('1.6.3')).toBe(true)
    expect(bunSupportsAot('2.0.0')).toBe(true)
  })

  test('rejects Bun 1.4.x, which silently ignores --aot', () => {
    expect(bunSupportsAot('1.4.4')).toBe(false)
    expect(bunSupportsAot('1.4.5')).toBe(false)
    expect(bunSupportsAot('1.3.14')).toBe(false)
  })

  test('treats an unparsable version as unsupported', () => {
    expect(bunSupportsAot('')).toBe(false)
    expect(bunSupportsAot('unknown')).toBe(false)
  })

  test('reports an actionable error instead of silently degrading', () => {
    expect(() => assertBunSupportsAot('1.4.5')).toThrow('requires Bun >= 1.5')
    expect(() => assertBunSupportsAot('1.4.5')).toThrow('--go')
    expect(() => assertBunSupportsAot('1.5.0')).not.toThrow()
  })
})
