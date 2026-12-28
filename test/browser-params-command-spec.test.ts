import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { COMMAND_ACTIONS } from '../src/core/commands/schema.js'

interface CapturedCommandArgsError {
  code?: string
  message: string
  details?: Record<string, unknown>
}

function expectInvalidArgs(
  command: string,
  args: unknown,
  messagePart?: string,
): CapturedCommandArgsError {
  let caught: unknown
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  const error = caught as CapturedCommandArgsError
  expect(error.code).toBe('INVALID_COMMAND_ARGS')
  if (messagePart !== undefined) {
    expect(error.message).toContain(messagePart)
  }
  return error
}

function expectValidArgs(command: string, args: unknown): void {
  expect(() => validateCommandArgs(command, args)).not.toThrow()
}

describe('set command browser params protocol validation', () => {
  test('set actions 包含 network/cache/block-urls', () => {
    const actions = COMMAND_ACTIONS.set?.actions ?? []
    expect(actions).toEqual(expect.arrayContaining(['network', 'cache', 'block-urls']))
  })

  test('set ua 接受 platform/acceptLanguage/userAgentMetadata 与空 value', () => {
    const metadata = {
      brands: [{ brand: 'Chromium', version: '140' }],
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
    }
    expectValidArgs('set', {
      type: 'ua',
      value:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      platform: 'Win32',
      acceptLanguage: 'en-US',
      userAgentMetadata: metadata,
    })
    expectValidArgs('set', { type: 'ua', value: '' })
    expectValidArgs('set', { type: 'ua', value: 'My Agent 1.0' })
    // value 省略等同恢复默认值
    expectValidArgs('set', { type: 'ua' })
  })

  test('set ua 拒绝非法字段取值', () => {
    expectInvalidArgs(
      'set',
      { type: 'ua', value: 'x', platform: '' },
      'platform must be a non-empty string',
    )
    expectInvalidArgs(
      'set',
      { type: 'ua', value: 'x', acceptLanguage: '' },
      'acceptLanguage must be a non-empty string',
    )
    expectInvalidArgs(
      'set',
      { type: 'ua', value: 'x', userAgentMetadata: ['not', 'a', 'record'] },
      'userAgentMetadata must be an object',
    )
    expectInvalidArgs(
      'set',
      { type: 'device', value: 'pixel-10', platform: 'Win32' },
      'unexpected argument: platform',
    )
  })

  test('set network 正例覆盖查询、部分更新与 reset', () => {
    expectValidArgs('set', { type: 'network' })
    expectValidArgs('set', {
      type: 'network',
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      offline: false,
      bypassServiceWorker: false,
      connectionType: 'WIFI',
    })
    expectValidArgs('set', {
      type: 'network',
      latency: 200,
      downloadThroughput: 500000,
      uploadThroughput: 100000,
      offline: true,
      connectionType: 'cellular4g',
    })
    expectValidArgs('set', { type: 'network', reset: true })
    expectValidArgs('set', { type: 'network', reset: false, latency: 10 })
  })

  test('set network 拒绝越界数值、非法 connectionType 与 reset 冲突', () => {
    expectInvalidArgs('set', { type: 'network', latency: -1 }, 'latency must be >= 0')
    expectInvalidArgs(
      'set',
      { type: 'network', downloadThroughput: -2 },
      'downloadThroughput must be >= -1',
    )
    expectInvalidArgs(
      'set',
      { type: 'network', uploadThroughput: -1.5 },
      'uploadThroughput must be >= -1',
    )
    expectInvalidArgs(
      'set',
      { type: 'network', connectionType: '5g' },
      'unsupported connectionType',
    )
    for (const field of [
      { latency: 1 },
      { downloadThroughput: 1 },
      { uploadThroughput: 1 },
      { offline: false },
      { bypassServiceWorker: true },
      { connectionType: 'wifi' },
    ]) {
      expectInvalidArgs(
        'set',
        { type: 'network', reset: true, ...field },
        'reset cannot be combined with other network condition fields',
      )
    }
  })

  test('set cache 接受可选 enabled，拒绝跨 type 字段', () => {
    expectValidArgs('set', { type: 'cache' })
    expectValidArgs('set', { type: 'cache', enabled: true })
    expectValidArgs('set', { type: 'cache', enabled: false })
    expectInvalidArgs('set', { type: 'cache', enabled: 'on' }, 'enabled must be a boolean')
    expectInvalidArgs('set', { type: 'cache', latency: 1 }, 'unexpected argument: latency')
  })

  test('set block-urls 接受可选 urls/空数组/reset，拒绝 reset 与非空 urls 冲突', () => {
    expectValidArgs('set', { type: 'block-urls' })
    expectValidArgs('set', { type: 'block-urls', urls: ['*.png', 'https://example.com/*'] })
    expectValidArgs('set', { type: 'block-urls', urls: [] })
    expectValidArgs('set', { type: 'block-urls', reset: true })
    expectValidArgs('set', { type: 'block-urls', reset: true, urls: [] })
    expectInvalidArgs(
      'set',
      { type: 'block-urls', reset: true, urls: ['*.png'] },
      'reset cannot be combined with non-empty urls',
    )
    expectInvalidArgs(
      'set',
      { type: 'block-urls', urls: ['   '] },
      'urls must not contain empty strings',
    )
  })
})

describe('pdf command protocol validation', () => {
  test('pdf 接受全部打印参数与 timeoutMs', () => {
    expectValidArgs('pdf', {})
    expectValidArgs('pdf', { timeoutMs: 5000 })
    expectValidArgs('pdf', { format: 'A4' })
    expectValidArgs('pdf', { paperWidth: 8.5, paperHeight: 11 })
    expectValidArgs('pdf', {
      format: 'letter',
      landscape: true,
      scale: 1.5,
      marginTop: 0,
      marginBottom: 1,
      marginLeft: 0.5,
      marginRight: 0,
      pageRanges: '1-3,5',
      printBackground: false,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '',
      footerTemplate: '<footer>F</footer>',
    })
  })

  test('pdf 拒绝非法 format、format 与纸张宽高互斥、非法尺寸与 scale', () => {
    const formatError = expectInvalidArgs('pdf', { format: 'b5' }, 'unsupported pdf format')
    expect(formatError.details?.allowedValues).toContain('a4')
    expectInvalidArgs('pdf', { format: 'A4', paperWidth: 8 }, 'format cannot be combined with')
    expectInvalidArgs('pdf', { format: 'A4', paperHeight: 11 }, 'format cannot be combined with')
    expectInvalidArgs('pdf', { paperWidth: 0 }, 'paperWidth must be > 0')
    expectInvalidArgs('pdf', { paperHeight: -1 }, 'paperHeight must be > 0')
    expectInvalidArgs('pdf', { scale: 0.05 }, 'scale must be between 0.1 and 2')
    expectInvalidArgs('pdf', { scale: 2.1 }, 'scale must be between 0.1 and 2')
    expectValidArgs('pdf', { scale: 0.1 })
    expectValidArgs('pdf', { scale: 2 })
  })

  test('pdf 拒绝负 margin/空白 pageRanges/错误布尔类型', () => {
    for (const key of ['marginTop', 'marginBottom', 'marginLeft', 'marginRight']) {
      expectInvalidArgs('pdf', { [key]: -0.5 }, `${key} must be a non-negative number`)
    }
    expectInvalidArgs('pdf', { pageRanges: '   ' }, 'pageRanges must be a non-empty string')
    expectInvalidArgs('pdf', { landscape: 'yes' }, 'landscape must be a boolean')
    expectInvalidArgs('pdf', { printBackground: 1 }, 'printBackground must be a boolean')
  })

  test('pdf 不接收导航/等待参数', () => {
    expectInvalidArgs(
      'pdf',
      { waitFor: 'selector', selector: '#a' },
      'unexpected argument: waitFor',
    )
    expectInvalidArgs('pdf', { waitUntil: 'load' }, 'unexpected argument: waitUntil')
  })
})

describe('network route resourceTypes protocol validation', () => {
  test('resourceTypes 配合 abort 或 body 的正例通过', () => {
    expectValidArgs('network', {
      action: 'route',
      url: 'https://example.com/',
      abort: true,
      resourceTypes: ['image', 'Font'],
    })
    expectValidArgs('network', {
      action: 'route',
      url: '**/*',
      body: { ok: true },
      resourceTypes: ['XHR', 'fetch'],
    })
    expectValidArgs('network', {
      action: 'route',
      url: 'https://example.com/',
      abort: false,
      body: null,
      resourceTypes: ['Image'],
    })
    expectValidArgs('network', {
      action: 'route',
      url: 'https://example.com/',
      abort: true,
      resourceTypes: [],
    })
  })

  test('resourceTypes 拒绝非法类型、缺少 abort/body 与 list subaction', () => {
    const invalidTypeError = expectInvalidArgs(
      'network',
      { action: 'route', url: 'https://example.com/', abort: true, resourceTypes: ['Img'] },
      'unsupported resourceType',
    )
    expect(invalidTypeError.details?.allowedValues).toContain('Image')
    expectInvalidArgs(
      'network',
      { action: 'route', url: 'https://example.com/', resourceTypes: ['Image'] },
      'resourceTypes requires abort or body on network route',
    )
    expectInvalidArgs(
      'network',
      { action: 'route', url: 'https://example.com/', abort: false, resourceTypes: ['Image'] },
      'resourceTypes requires abort or body on network route',
    )
    expectInvalidArgs(
      'network',
      { action: 'route', subaction: 'list', resourceTypes: ['Image'] },
      'unexpected argument: resourceTypes',
    )
  })
})
