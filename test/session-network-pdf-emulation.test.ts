import { describe, expect, test } from 'bun:test'
import { createSessionDomain } from '../extension/background/session.js'
import { NETWORK_ENABLE_PARAMS } from '../extension/background/network-enable-params.js'
import type { ExtensionState, TabWithId } from '../extension/background/types.js'
import { stub, stubStorageLocalGet } from './test-doubles.js'

interface DebuggerCall {
  tabId: number
  method: string
  params?: Record<string, unknown> | undefined
}

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const PDF_BASE64 = Buffer.from('%PDF-1.4\nfake pdf bytes\n').toString('base64')

function createHarness() {
  const debuggerCalls: DebuggerCall[] = []
  const state = stub<ExtensionState>({
    session: stub<ExtensionState['session']>({ emulation: new Map() }),
  })
  const session = createSessionDomain({
    state,
    getTargetTab: async () => ({ id: 7, url: 'https://example.com/' }) as TabWithId,
    evaluateInTabContext: async () => {
      throw new Error('not used in this test')
    },
    sendDebuggerCommand: async <TResult>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      debuggerCalls.push({ tabId, method, params })
      if (method === 'Page.printToPDF') {
        return { data: PDF_BASE64 } as TResult
      }
      return {} as TResult
    },
    storageLocalGet: stubStorageLocalGet(async () => ({})),
    storageLocalSet: async () => {},
  })
  return { session, state, debuggerCalls }
}

describe('session setUserAgent UA-CH hints', () => {
  test('浏览器形态 UA 自动带上 metadata 与 platform', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setUserAgent(7, CHROME_UA)

    const call = debuggerCalls.find((item) => item.method === 'Emulation.setUserAgentOverride')
    expect(call?.tabId).toBe(7)
    expect(call?.params).toMatchObject({ userAgent: CHROME_UA, platform: 'Win32' })
    expect(call?.params?.userAgentMetadata).toEqual({
      brands: [
        { brand: 'Chromium', version: '140' },
        { brand: 'Google Chrome', version: '140' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: '140.0.0.0' },
        { brand: 'Google Chrome', version: '140.0.0.0' },
      ],
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      model: '',
      mobile: false,
    })
    expect(state.session.emulation.get(7)).toEqual({ ua: true })
  })

  test('显式 hints 覆盖推导的 platform/acceptLanguage/metadata', async () => {
    const { session, debuggerCalls } = createHarness()
    const customMetadata = {
      brands: [{ brand: 'Custom', version: '1' }],
      platform: 'CustomOS',
      platformVersion: '1.0.0',
      architecture: 'arm',
      model: 'CustomModel',
      mobile: true,
    }

    await session.setUserAgent(7, CHROME_UA, {
      platform: 'CustomPlatform',
      acceptLanguage: 'zh-CN,zh;q=0.9',
      userAgentMetadata: customMetadata,
    })

    const call = debuggerCalls.find((item) => item.method === 'Emulation.setUserAgentOverride')
    expect(call?.params).toEqual({
      userAgent: CHROME_UA,
      platform: 'CustomPlatform',
      acceptLanguage: 'zh-CN,zh;q=0.9',
      userAgentMetadata: customMetadata,
    })
  })

  test('reset 只发送 userAgent 空串并清除 UA 覆盖记录', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setUserAgent(7, CHROME_UA)
    debuggerCalls.length = 0

    await session.setUserAgent(7, null)
    await session.setUserAgent(7, '')

    expect(debuggerCalls).toEqual([
      { tabId: 7, method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } },
      { tabId: 7, method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } },
    ])
    expect(state.session.emulation.get(7)).toBeUndefined()
  })

  test('setDevice(pixel-10) 自动带 Chrome metadata 与 Pixel 10 model', async () => {
    const { session, debuggerCalls } = createHarness()

    await session.setDevice(7, 'pixel-10')

    const call = debuggerCalls.find((item) => item.method === 'Emulation.setUserAgentOverride')
    expect(call?.params?.userAgent).toContain('Pixel 10')
    expect(call?.params?.platform).toBe('Linux armv81')
    expect(call?.params?.userAgentMetadata).toMatchObject({
      platform: 'Android',
      platformVersion: '15.0.0',
      model: 'Pixel 10',
      mobile: true,
      brands: [
        { brand: 'Chromium', version: '140' },
        { brand: 'Google Chrome', version: '140' },
      ],
    })
  })

  test('iphone-15 清空 brands，desktop-chrome 与 reset 只发送空 userAgent', async () => {
    const { session, debuggerCalls } = createHarness()

    await session.setDevice(7, 'iphone-15')
    const iphoneCall = debuggerCalls.find(
      (item) => item.method === 'Emulation.setUserAgentOverride',
    )
    expect(iphoneCall?.params?.userAgent).toContain('iPhone')
    expect(iphoneCall?.params?.platform).toBe('iPhone')
    expect(iphoneCall?.params?.userAgentMetadata).toMatchObject({
      brands: [],
      fullVersionList: [],
      platform: 'iOS',
    })

    debuggerCalls.length = 0
    await session.setDevice(7, 'desktop-chrome')
    expect(
      debuggerCalls.find((item) => item.method === 'Emulation.setUserAgentOverride')?.params,
    ).toEqual({ userAgent: '' })

    debuggerCalls.length = 0
    await session.setDevice(7, null)
    expect(debuggerCalls.at(-1)).toMatchObject({
      method: 'Emulation.setUserAgentOverride',
      params: { userAgent: '' },
    })
  })
})

describe('session setNetwork network emulation', () => {
  const emulateCalls = (calls: DebuggerCall[]) =>
    calls.filter((item) => item.method === 'Network.emulateNetworkConditions')

  test('部分更新与当前条件合并，后续只改吞吐仍保留延迟', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setNetwork(7, { latency: 200 })
    await session.setNetwork(7, { downloadThroughput: 500000 })

    const calls = emulateCalls(debuggerCalls)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.params).toEqual({
      offline: false,
      latency: 200,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    expect(calls[1]?.params).toEqual({
      offline: false,
      latency: 200,
      downloadThroughput: 500000,
      uploadThroughput: -1,
    })
    expect(state.session.emulation.get(7)).toEqual({
      network: { latency: 200, downloadThroughput: 500000, uploadThroughput: -1 },
    })
  })

  test('显式 offline:false 生效并把 offline 键从覆盖摘要移除', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setNetwork(7, { offline: true })
    expect(state.session.emulation.get(7)).toEqual({ offline: true })

    await session.setNetwork(7, { offline: false })

    expect(emulateCalls(debuggerCalls).at(-1)?.params).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    expect(state.session.emulation.get(7)).toBeUndefined()
  })

  test('与 setOffline 互通：offline 开关保留已有非默认限速，纯 offline 不新增 network 子对象', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setOffline(7, true)
    expect(state.session.emulation.get(7)).toEqual({ offline: true })

    await session.setNetwork(7, {
      latency: 150,
      downloadThroughput: 128000,
      uploadThroughput: 64000,
      connectionType: 'wifi',
      bypassServiceWorker: true,
    })
    const bypassCall = debuggerCalls.find(
      (item) => item.method === 'Network.setBypassServiceWorker',
    )
    expect(bypassCall?.params).toEqual({ bypass: true })

    await expect(session.setOffline(7, false)).resolves.toEqual({ offline: false })
    expect(emulateCalls(debuggerCalls).at(-1)?.params).toEqual({
      offline: false,
      latency: 150,
      downloadThroughput: 128000,
      uploadThroughput: 64000,
      connectionType: 'wifi',
    })
    expect(state.session.emulation.get(7)).toEqual({
      network: {
        latency: 150,
        downloadThroughput: 128000,
        uploadThroughput: 64000,
        connectionType: 'wifi',
      },
      bypassServiceWorker: true,
    })

    await expect(session.setOffline(7, true)).resolves.toEqual({ offline: true })
    expect(emulateCalls(debuggerCalls).at(-1)?.params).toMatchObject({
      offline: true,
      latency: 150,
      downloadThroughput: 128000,
      uploadThroughput: 64000,
      connectionType: 'wifi',
    })
  })

  test('reset 清空 network/offline/bypassServiceWorker 覆盖并发出 bypass:false', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await session.setNetwork(7, {
      offline: true,
      latency: 200,
      downloadThroughput: 100,
      uploadThroughput: 50,
      connectionType: 'ethernet',
      bypassServiceWorker: true,
    })
    expect(state.session.emulation.get(7)).toBeDefined()
    debuggerCalls.length = 0

    const result = await session.setNetwork(7, { reset: true })

    expect(result).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      bypassServiceWorker: false,
    })
    expect(emulateCalls(debuggerCalls)).toHaveLength(1)
    expect(emulateCalls(debuggerCalls)[0]?.params).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    expect(
      debuggerCalls.find((item) => item.method === 'Network.setBypassServiceWorker')?.params,
    ).toEqual({ bypass: false })
    expect(state.session.emulation.get(7)).toBeUndefined()
  })

  test('直接调用域层时 reset 与 bypassServiceWorker 同传以显式 bypass 为准', async () => {
    const { session, state, debuggerCalls } = createHarness()

    const result = await session.setNetwork(7, { reset: true, bypassServiceWorker: true })

    expect(result).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      bypassServiceWorker: true,
    })
    expect(emulateCalls(debuggerCalls)).toHaveLength(1)
    expect(emulateCalls(debuggerCalls)[0]?.params).toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    })
    expect(
      debuggerCalls.find((item) => item.method === 'Network.setBypassServiceWorker')?.params,
    ).toEqual({ bypass: true })
    expect(state.session.emulation.get(7)).toEqual({ bypassServiceWorker: true })
  })

  test('纯查询不发任何 CDP，返回当前默认条件', async () => {
    const { session, debuggerCalls } = createHarness()

    await expect(session.setNetwork(7)).resolves.toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      bypassServiceWorker: false,
    })
    await expect(session.setNetwork(7, {})).resolves.toEqual({
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      bypassServiceWorker: false,
    })
    expect(debuggerCalls).toHaveLength(0)
  })
})

describe('session setCache cache toggle', () => {
  test('设置时先 Network.enable 再 setCacheDisabled，查询不发 CDP', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await expect(session.setCache(7)).resolves.toEqual({
      cacheEnabled: true,
      cacheDisabled: false,
    })
    expect(debuggerCalls).toHaveLength(0)

    await expect(session.setCache(7, false)).resolves.toEqual({
      cacheEnabled: false,
      cacheDisabled: true,
    })
    expect(debuggerCalls.map((item) => item.method)).toEqual([
      'Network.enable',
      'Network.setCacheDisabled',
    ])
    expect(debuggerCalls[0]?.params).toEqual(NETWORK_ENABLE_PARAMS)
    expect(debuggerCalls[1]?.params).toEqual({ cacheDisabled: true })
    expect(state.session.emulation.get(7)).toEqual({ cacheDisabled: true })

    const callsAfterDisable = debuggerCalls.length
    await expect(session.setCache(7)).resolves.toEqual({
      cacheEnabled: false,
      cacheDisabled: true,
    })
    expect(debuggerCalls).toHaveLength(callsAfterDisable)

    debuggerCalls.length = 0
    await expect(session.setCache(7, true)).resolves.toEqual({
      cacheEnabled: true,
      cacheDisabled: false,
    })
    expect(debuggerCalls.map((item) => item.method)).toEqual([
      'Network.enable',
      'Network.setCacheDisabled',
    ])
    expect(debuggerCalls[1]?.params).toEqual({ cacheDisabled: false })
    expect(state.session.emulation.get(7)).toBeUndefined()
  })
})

describe('session setBlockedUrls URL glob blocking', () => {
  test('设置/清空/查询发出正确 CDP 参数并维护 emulation 键', async () => {
    const { session, state, debuggerCalls } = createHarness()

    await expect(session.setBlockedUrls(7)).resolves.toEqual({ urls: [] })
    expect(debuggerCalls).toHaveLength(0)

    await expect(session.setBlockedUrls(7, ['*.png', '*.gif'])).resolves.toEqual({
      urls: ['*.png', '*.gif'],
    })
    expect(debuggerCalls.map((item) => item.method)).toEqual([
      'Network.enable',
      'Network.setBlockedURLs',
    ])
    expect(debuggerCalls[0]?.params).toEqual(NETWORK_ENABLE_PARAMS)
    expect(debuggerCalls[1]?.params).toEqual({ urls: ['*.png', '*.gif'] })
    expect(state.session.emulation.get(7)).toEqual({ blockedUrls: ['*.png', '*.gif'] })

    const callsAfterSet = debuggerCalls.length
    await expect(session.setBlockedUrls(7)).resolves.toEqual({ urls: ['*.png', '*.gif'] })
    expect(debuggerCalls).toHaveLength(callsAfterSet)

    debuggerCalls.length = 0
    await expect(session.setBlockedUrls(7, [])).resolves.toEqual({ urls: [] })
    expect(debuggerCalls.map((item) => item.method)).toEqual([
      'Network.enable',
      'Network.setBlockedURLs',
    ])
    expect(debuggerCalls[1]?.params).toEqual({ urls: [] })
    expect(state.session.emulation.get(7)).toBeUndefined()
  })
})

describe('session generatePdf print options', () => {
  const printParams = (calls: DebuggerCall[]) =>
    calls.find((item) => item.method === 'Page.printToPDF')?.params

  test('默认参数精确保持 printBackground=true 与 8.5x11in，返回 dataUrl', async () => {
    const { session, debuggerCalls } = createHarness()

    const result = await session.generatePdf(7)

    expect(printParams(debuggerCalls)).toEqual({
      printBackground: true,
      paperWidth: 8.5,
      paperHeight: 11,
    })
    expect(result).toEqual({
      tabId: 7,
      mimeType: 'application/pdf',
      dataUrl: `data:application/pdf;base64,${PDF_BASE64}`,
    })
  })

  test('format 模式换算为纸张英寸宽高且不向 CDP 透传 format', async () => {
    const { session, debuggerCalls } = createHarness()

    await session.generatePdf(7, { format: 'A4' })

    const params = printParams(debuggerCalls)
    expect(params).toEqual({ printBackground: true, paperWidth: 8.27, paperHeight: 11.7 })
    expect(params).not.toHaveProperty('format')
  })

  test('全部打印参数透传，显式 false 不与默认值混淆', async () => {
    const { session, debuggerCalls } = createHarness()

    await session.generatePdf(7, {
      paperWidth: 10,
      paperHeight: 14,
      landscape: true,
      scale: 0.75,
      marginTop: 1,
      marginBottom: 1.5,
      marginLeft: 2,
      marginRight: 2.5,
      pageRanges: '1-3',
      printBackground: false,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<header>H</header>',
      footerTemplate: '<footer>F</footer>',
    })

    expect(printParams(debuggerCalls)).toEqual({
      printBackground: false,
      paperWidth: 10,
      paperHeight: 14,
      landscape: true,
      scale: 0.75,
      marginTop: 1,
      marginBottom: 1.5,
      marginLeft: 2,
      marginRight: 2.5,
      pageRanges: '1-3',
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<header>H</header>',
      footerTemplate: '<footer>F</footer>',
    })
  })
})
