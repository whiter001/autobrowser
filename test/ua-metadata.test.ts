import { describe, expect, test } from 'bun:test'
import { deriveUserAgentOverrideHints } from '../src/core/ua-metadata.js'

describe('deriveUserAgentOverrideHints', () => {
  test('Windows Chrome UA 推导 Chromium/Google Chrome brands 与 Windows 平台', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.7339.80 Safari/537.36'

    expect(deriveUserAgentOverrideHints(ua)).toEqual({
      platform: 'Win32',
      userAgentMetadata: {
        brands: [
          { brand: 'Chromium', version: '140' },
          { brand: 'Google Chrome', version: '140' },
        ],
        fullVersionList: [
          { brand: 'Chromium', version: '140.0.7339.80' },
          { brand: 'Google Chrome', version: '140.0.7339.80' },
        ],
        platform: 'Windows',
        platformVersion: '10.0.0',
        architecture: 'x86',
        model: '',
        mobile: false,
      },
    })
  })

  test('Android Pixel UA 推导 Chrome metadata、Android 平台与 Pixel 10 model', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 15; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'

    const hints = deriveUserAgentOverrideHints(ua)

    expect(hints.platform).toBe('Linux armv81')
    expect(hints.userAgentMetadata).toEqual({
      brands: [
        { brand: 'Chromium', version: '140' },
        { brand: 'Google Chrome', version: '140' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: '140.0.0.0' },
        { brand: 'Google Chrome', version: '140.0.0.0' },
      ],
      platform: 'Android',
      platformVersion: '15.0.0',
      architecture: 'arm',
      model: 'Pixel 10',
      mobile: true,
    })
  })

  test('iPhone Safari UA 清空 brands 并推导 iOS 平台与 iPhone navigator.platform', () => {
    const ua =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

    const hints = deriveUserAgentOverrideHints(ua)

    expect(hints).toEqual({
      platform: 'iPhone',
      userAgentMetadata: {
        brands: [],
        fullVersionList: [],
        platform: 'iOS',
        platformVersion: '18.0.0',
        architecture: 'arm',
        model: 'iPhone',
        mobile: true,
      },
    })
  })

  test('macOS Safari UA 清空 brands 并推导 macOS 平台与 MacIntel', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15'

    const hints = deriveUserAgentOverrideHints(ua)

    expect(hints).toEqual({
      platform: 'MacIntel',
      userAgentMetadata: {
        brands: [],
        fullVersionList: [],
        platform: 'macOS',
        platformVersion: '10.15.7',
        architecture: 'x86',
        model: '',
        mobile: false,
      },
    })
  })

  test('非浏览器 UA 返回空对象，保持只覆盖 userAgent 的旧行为', () => {
    expect(deriveUserAgentOverrideHints('My Agent 1.0')).toEqual({})
    expect(deriveUserAgentOverrideHints('')).toEqual({})
  })
})
