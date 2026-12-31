import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import {
  summarizeNetworkRequest,
  upsertNetworkRequest,
} from '../extension/background/network-records.js'
import { NETWORK_ENABLE_PARAMS } from '../extension/background/network-enable-params.js'
import { createExtensionState } from '../extension/background/state.js'
import type { SendDebuggerCommand } from '../extension/background/types.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'

function createScopedRouteHarness(
  failMethods: string[] = [],
  playwrightOwnedTabs: Set<number> = new Set(),
  // 按 tab 精确注入失败：验证某条命令只刷新自己的目标 tab，不会被无关 tab 的 CDP 失败拖垮
  failingByTab: Map<number, Set<string>> = new Map(),
) {
  const state = createExtensionState(57978)
  state.targeting.attachedTabs.add(1)
  state.targeting.attachedTabs.add(2)
  state.targeting.attachedTabs.add(3)
  const cdpCalls: Array<{
    tabId: number
    method: string
    params?: Record<string, unknown> | undefined
  }> = []
  const failing = new Set(failMethods)
  const send = async <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> => {
    cdpCalls.push({ tabId, method, params })
    if (failing.has(method) || failingByTab.get(tabId)?.has(method)) {
      throw new Error(`${method} rejected on tab ${tabId}`)
    }
    return {} as TResult
  }
  const network = createNetworkDomain({
    state,
    getTargetTab: async (input) =>
      stubTab(typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1),
    sendRawDebuggerCommand: send,
    sendDebuggerCommand: send,
    isFetchControlledElsewhere: (tabId) => playwrightOwnedTabs.has(tabId),
  })
  return { network, cdpCalls, failing, state, playwrightOwnedTabs }
}

describe('network domain routes', () => {
  function createRouteHarness() {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    const sendCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> = []
    const recordCall = async <TResult = unknown>(
      _tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      sendCalls.push({ method, params })
      return {} as TResult
    }

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: recordCall,
      sendDebuggerCommand: recordCall,
    })

    return { state, network, sendCalls }
  }

  test('routeRequest 启用 Network 域时带上缓冲上限参数，避免响应体被默认缓冲丢弃', async () => {
    const { network, cdpCalls } = createScopedRouteHarness()

    await network.routeRequest(1, '/api/user', { abort: true })

    const enable = cdpCalls.find((call) => call.method === 'Network.enable')
    expect(enable?.params).toEqual(NETWORK_ENABLE_PARAMS)
  })

  test('routeRequest 存储自定义 mock 参数，listRoutes 原样返回', async () => {
    const { network } = createRouteHarness()

    await network.routeRequest(1, '/api/user', {
      body: { id: 1 },
      status: 201,
      contentType: 'application/vnd.api+json',
      headers: { 'x-mock': 'yes' },
    })

    const listed = network.listRoutes() as {
      routes: Array<{
        id: string
        pattern: string
        abort: boolean
        body?: unknown
        status?: number
        contentType?: string
        headers?: Record<string, string>
        createdAt?: string
      }>
    }
    expect(listed.routes).toHaveLength(1)
    expect(listed.routes[0]).toMatchObject({
      pattern: '/api/user',
      abort: false,
      body: { id: 1 },
      status: 201,
      contentType: 'application/vnd.api+json',
      headers: { 'x-mock': 'yes' },
    })
    expect(typeof listed.routes[0]?.id).toBe('string')
    expect(typeof listed.routes[0]?.createdAt).toBe('string')
  })

  test('mock 响应使用自定义 status/content-type/headers  fulfill 请求', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/user', {
      body: { id: 1 },
      status: 404,
      contentType: 'text/plain',
      headers: { 'x-mock': 'yes' },
    })

    await network.handleRequestPaused(1, {
      requestId: 'req-1',
      request: { url: 'https://example.com/api/user', method: 'GET', headers: {} },
    })

    const fulfill = sendCalls.find((call) => call.method === 'Fetch.fulfillRequest')
    expect(fulfill).toBeDefined()
    expect(fulfill?.params?.responseCode).toBe(404)
    expect(fulfill?.params?.responsePhrase).toBe('Not Found')
    const headers = fulfill?.params?.responseHeaders as Array<{ name: string; value: string }>
    // 显式 header 追加到响应头，默认 content-type 被 --content-type 覆盖
    expect(headers).toContainEqual({ name: 'content-type', value: 'text/plain' })
    expect(headers).toContainEqual({ name: 'x-mock', value: 'yes' })
  })

  test('mock 默认仍是 200 + application/json，并带默认 CORS 头', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/user', { body: { ok: true } })

    await network.handleRequestPaused(1, {
      requestId: 'req-1',
      request: { url: 'https://example.com/api/user', method: 'GET', headers: {} },
    })

    const fulfill = sendCalls.find((call) => call.method === 'Fetch.fulfillRequest')
    expect(fulfill?.params?.responseCode).toBe(200)
    const headers = fulfill?.params?.responseHeaders as Array<{ name: string; value: string }>
    expect(headers).toEqual([
      { name: 'content-type', value: 'application/json; charset=utf-8' },
      { name: 'access-control-allow-origin', value: '*' },
      { name: 'access-control-allow-methods', value: '*' },
      { name: 'access-control-allow-headers', value: '*' },
    ])
  })

  test('OPTIONS 预检命中静态 mock 时同样返回默认 CORS 头', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/user', { body: { ok: true } })
    await network.handleRequestPaused(1, {
      requestId: 'preflight-1',
      resourceType: 'Preflight',
      request: {
        url: 'https://example.com/api/user',
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      },
    })

    const fulfill = sendCalls.find((call) => call.method === 'Fetch.fulfillRequest')
    expect(fulfill).toBeDefined()
    expect(fulfill?.params?.responseCode).toBe(200)
    const headers = fulfill?.params?.responseHeaders as Array<{ name: string; value: string }>
    expect(headers).toContainEqual({ name: 'access-control-allow-origin', value: '*' })
    expect(headers).toContainEqual({ name: 'access-control-allow-methods', value: '*' })
    expect(headers).toContainEqual({ name: 'access-control-allow-headers', value: '*' })
    expect(headers).toHaveLength(4)
  })

  test('显式 header 按大小写不敏感覆盖默认头，且不产生重复头', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/user', {
      body: { ok: true },
      headers: {
        'Access-Control-Allow-Origin': 'https://app.example.com',
        'ACCESS-CONTROL-ALLOW-METHODS': 'GET, POST',
        'Content-Type': 'text/plain; charset=utf-8',
        'x-mock': 'yes',
      },
    })
    await network.handleRequestPaused(1, {
      requestId: 'req-override',
      request: { url: 'https://example.com/api/user', method: 'POST', headers: {} },
    })

    const fulfill = sendCalls.find((call) => call.method === 'Fetch.fulfillRequest')
    const headers = fulfill?.params?.responseHeaders as Array<{ name: string; value: string }>
    const names = headers.map((header) => header.name.toLowerCase())
    // 每个头只出现一次：Content-Type / ACAO / ACAM 都命中默认头并被覆盖
    expect(names).toEqual([
      'content-type',
      'access-control-allow-origin',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'x-mock',
    ])
    expect(headers).toContainEqual({
      name: 'Access-Control-Allow-Origin',
      value: 'https://app.example.com',
    })
    expect(headers).toContainEqual({
      name: 'ACCESS-CONTROL-ALLOW-METHODS',
      value: 'GET, POST',
    })
    expect(headers).toContainEqual({
      name: 'Content-Type',
      value: 'text/plain; charset=utf-8',
    })
    // 未被覆盖的默认头保持原值
    expect(headers).toContainEqual({ name: 'access-control-allow-headers', value: '*' })
  })

  test('removeHeaders 的 route 删除指定请求头后放行', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/', { removeHeaders: ['Authorization', 'X-Debug'] })

    await network.handleRequestPaused(1, {
      requestId: 'req-2',
      request: {
        url: 'https://example.com/api/list',
        method: 'GET',
        headers: { Authorization: 'Bearer t', 'x-debug': '1', Accept: '*/*' },
      },
    })

    const continued = sendCalls.find((call) => call.method === 'Fetch.continueRequest')
    expect(continued).toBeDefined()
    // 头名大小写不敏感，删除后只剩 Accept
    expect(continued?.params?.headers).toEqual([{ name: 'Accept', value: '*/*' }])
    expect(sendCalls.some((call) => call.method === 'Fetch.fulfillRequest')).toBeFalse()
  })

  test('无 removeHeaders 的 route 仍按原样放行', async () => {
    const { network, sendCalls } = createRouteHarness()

    await network.routeRequest(1, '/api/', {})

    await network.handleRequestPaused(1, {
      requestId: 'req-3',
      request: { url: 'https://example.com/api/list', method: 'GET', headers: { Accept: '*/*' } },
    })

    const continued = sendCalls.find((call) => call.method === 'Fetch.continueRequest')
    expect(continued).toBeDefined()
    expect(continued?.params?.headers).toBeUndefined()
  })
})

describe('network domain route patterns', () => {
  /**
   * 走真实链路而不是只测正则：route 命中与否由 requestWillBeSent 记录 + Fetch 暂停决定，
   * 断言落在「请求真的被 fulfill 成 mock」和记录上的 routeId/routeAction。
   */
  function createPatternHarness() {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    const sendCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> = []
    const recordCall = async <TResult = unknown>(
      _tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      sendCalls.push({ method, params })
      return {} as TResult
    }

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: recordCall,
      sendDebuggerCommand: recordCall,
    })

    const hit = async (url: string, requestId = 'req-pattern') => {
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId,
        request: { url, method: 'GET', headers: {} },
        type: 'XHR',
        timestamp: 100,
        wallTime: 100,
      })
      await network.handleRequestPaused(1, {
        requestId: `fetch-${requestId}`,
        networkId: requestId,
        resourceType: 'XHR',
        request: { url, method: 'GET', headers: {} },
        timestamp: 100.5,
      })
      return {
        fulfilled: sendCalls.some((call) => call.method === 'Fetch.fulfillRequest'),
        continued: sendCalls.some((call) => call.method === 'Fetch.continueRequest'),
        record: state.network.requestMap.get(`1:${requestId}`),
      }
    }

    return { state, network, sendCalls, hit }
  }

  test('** 能匹配 Vite 完整 URL（host/path/query），mock 真的生效', async () => {
    const { network, hit } = createPatternHarness()
    await network.routeRequest(1, '**/queryAutoDeclareFailedList', { body: { ok: true } })

    const { fulfilled, record } = await hit(
      'http://localhost:5174/common-trade/a/b/queryAutoDeclareFailedList?x=1#hash',
    )

    expect(fulfilled).toBe(true)
    expect(record).toMatchObject({ routeAction: 'mock', status: 200 })
    expect(record?.responseBody).toContain('"ok": true')
    // 命中的 route 必须写回记录，否则调用方无法确认 mock 挂在哪条规则上
    expect(typeof record?.routeId).toBe('string')
  })

  test('**/api/* 命中嵌套路径，末尾 * 不跨 /', async () => {
    const nested = createPatternHarness()
    await nested.network.routeRequest(1, '**/api/*', { body: { mocked: true } })
    expect((await nested.hit('http://localhost:5174/app/a/b/api/list?x=1')).fulfilled).toBe(true)

    const single = createPatternHarness()
    await single.network.routeRequest(1, 'https://shop.example.com/common-trade/*', {
      body: { mocked: true },
    })
    expect((await single.hit('https://shop.example.com/common-trade/list?x=1')).fulfilled).toBe(
      true,
    )

    // 单星号只在本段内生效：多一级路径不命中，请求原样放行
    const deep = createPatternHarness()
    await deep.network.routeRequest(1, 'https://shop.example.com/common-trade/*', {
      body: { mocked: true },
    })
    const missed = await deep.hit('https://shop.example.com/common-trade/a/b/list')
    expect(missed.fulfilled).toBe(false)
    expect(missed.continued).toBe(true)
    expect(missed.record?.routeId).toBeNull()
    expect(missed.record?.routeAction).toBe('continue')
  })

  test('不带通配符的 pattern 保持子串兼容行为', async () => {
    const { network, hit } = createPatternHarness()
    await network.routeRequest(1, '/api/user', { body: { mocked: true } })

    expect((await hit('https://example.com/v2/api/user?x=1')).fulfilled).toBe(true)
  })

  test('正则元字符按字面量匹配，query 也参与比较', async () => {
    const pattern = '**/policy/(latest)/list.json?x=*'

    const matched = createPatternHarness()
    await matched.network.routeRequest(1, pattern, { body: { mocked: true } })
    expect(
      (await matched.hit('http://localhost:5174/market/policy/(latest)/list.json?x=1')).fulfilled,
    ).toBe(true)

    // `.` 不能当正则通配符吞掉任意字符
    const missed = createPatternHarness()
    await missed.network.routeRequest(1, pattern, { body: { mocked: true } })
    const result = await missed.hit('http://localhost:5174/market/policy/(latest)/listXjson?x=1')
    expect(result.fulfilled).toBe(false)
    expect(result.continued).toBe(true)
  })

  test('空 pattern 不匹配任何请求', async () => {
    const { state, hit } = createPatternHarness()
    // 空串会在 routeRequest 阶段被拒；这里直接注入空白规则，验证匹配环节同样不命中
    state.network.routes.push({ id: 'route_blank', pattern: '   ', abort: false, body: 'BLANK' })

    const { fulfilled, continued, record } = await hit('https://example.com/api/user')

    expect(fulfilled).toBe(false)
    expect(continued).toBe(true)
    expect(record?.routeId).toBeNull()
  })
})

describe('network domain fetch interception', () => {
  const URL_A = 'https://example.com/api/user'

  function createInterceptionHarness(options: { deferFulfill?: boolean } = {}) {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    const sendCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> = []
    const fulfillGates: Array<() => void> = []
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(
        _tabId: number,
        method: string,
        params?: Record<string, unknown>,
      ): Promise<TResult> => {
        sendCalls.push({ method, params })
        // 挂起 fulfill：模拟 CDP 命令发出到返回之间又来了别的事件
        if (options.deferFulfill && method === 'Fetch.fulfillRequest') {
          await new Promise<void>((resolve) => fulfillGates.push(resolve))
        }
        return {} as TResult
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    const releaseFulfill = () => {
      for (const open of fulfillGates.splice(0)) open()
    }

    const sendNetworkRequest = (request: {
      requestId: string
      url?: string
      method?: string
      postData?: string
      headers?: Record<string, string>
      timestamp?: number
      redirectResponse?: Record<string, unknown>
    }) =>
      network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: request.requestId,
        request: {
          url: request.url || URL_A,
          method: request.method || 'POST',
          headers: request.headers ?? {},
          ...(request.postData === undefined ? {} : { postData: request.postData }),
        },
        ...(request.redirectResponse ? { redirectResponse: request.redirectResponse } : {}),
        type: 'XHR',
        timestamp: request.timestamp ?? 100,
        wallTime: 100,
      })

    const pauseFetch = (request: {
      requestId: string
      networkId?: string
      redirectedRequestId?: string
      url?: string
      method?: string
      postData?: string
      headers?: Record<string, string>
      timestamp?: number
    }) =>
      network.handleRequestPaused(1, {
        requestId: request.requestId,
        redirectedRequestId: request.redirectedRequestId,
        ...(request.networkId === undefined ? {} : { networkId: request.networkId }),
        resourceType: 'XHR',
        request: {
          url: request.url || URL_A,
          method: request.method || 'POST',
          headers: request.headers ?? {},
          ...(request.postData === undefined ? {} : { postData: request.postData }),
        },
        timestamp: request.timestamp ?? 100,
      })

    return { state, network, sendCalls, sendNetworkRequest, pauseFetch, releaseFulfill }
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  test('Network 先到时，Fetch 事件不覆盖已记录的时间戳/请求头/请求体', async () => {
    const { state, network, sendCalls, sendNetworkRequest, pauseFetch } =
      createInterceptionHarness()

    await sendNetworkRequest({
      requestId: 'net-1',
      postData: 'network=1',
      headers: { 'content-type': 'application/json', 'x-network': 'yes' },
      timestamp: 100,
    })
    const startedAt = state.network.requests[0]?.startedAt
    await pauseFetch({
      requestId: 'int-1',
      networkId: 'net-1',
      postData: 'fetch=1',
      headers: { 'content-type': 'application/json' },
      timestamp: 100.5,
    })

    expect(state.network.requests).toHaveLength(1)
    expect(state.network.requests[0]).toMatchObject({
      id: '1:net-1',
      requestId: 'net-1',
      startedAt,
      requestWillBeSentAt: 100,
      postData: 'network=1',
      requestHeaders: { 'content-type': 'application/json', 'x-network': 'yes' },
    })
    // Fetch.* 只能用它自己的 requestId
    expect(sendCalls.at(-1)).toEqual({
      method: 'Fetch.continueRequest',
      params: { requestId: 'int-1' },
    })
    expect(network.listRequests()).toMatchObject({ total: 1 })
  })

  test('Fetch 先到时用 networkId 建记录，随后的 Network 事件并入同一对象并补齐缺失字段', async () => {
    const { state, network, sendNetworkRequest, pauseFetch } = createInterceptionHarness()

    await pauseFetch({
      requestId: 'int-2',
      networkId: 'net-2',
      postData: 'a=1',
      headers: { 'x-fetch': '1' },
      timestamp: 99,
    })
    const created = state.network.requests[0]
    expect(created).toMatchObject({ id: '1:net-2', requestId: 'net-2', postData: 'a=1' })

    await sendNetworkRequest({ requestId: 'net-2', headers: {}, timestamp: 100 })

    expect(state.network.requests).toHaveLength(1)
    // 同一个对象：异步 body 抓取、route 决策都不会因换 key 而丢失
    expect(state.network.requests[0]).toBe(created)
    expect(created).toMatchObject({
      postData: 'a=1',
      requestHeaders: { 'x-fetch': '1' },
      requestWillBeSentAt: 100,
      startedAt: created?.startedAt,
    })
    expect(network.listRequests()).toMatchObject({ total: 1 })
  })

  test('CDP 复用同一个 id 时，拦截记录不会写进已结束的旧记录', async () => {
    const { state, network, sendNetworkRequest, pauseFetch } = createInterceptionHarness()

    await sendNetworkRequest({
      requestId: 'net-r',
      postData: 'old=1',
      headers: { 'x-old': '1' },
      timestamp: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'net-r',
      timestamp: 101,
    })
    const finished = state.network.requests[0]

    await pauseFetch({
      requestId: 'int-r',
      networkId: 'net-r',
      postData: 'new=1',
      headers: { 'x-new': '1' },
      timestamp: 200,
    })

    expect(state.network.requests).toHaveLength(1)
    expect(state.network.requests[0]).not.toBe(finished)
    expect(state.network.requests[0]).toMatchObject({
      id: '1:net-r',
      postData: 'new=1',
      requestHeaders: { 'x-new': '1' },
    })
    expect(finished).toMatchObject({ postData: 'old=1', requestHeaders: { 'x-old': '1' } })
  })

  test('没有 networkId 时回退用 Fetch 的 requestId 建记录', async () => {
    const { state, sendCalls, pauseFetch } = createInterceptionHarness()

    await pauseFetch({ requestId: 'int-9', headers: { 'x-fetch': '1' } })

    expect(state.session.downloads).toHaveLength(0)
    expect(state.network.requests).toHaveLength(1)
    expect(state.network.requests[0]).toMatchObject({ id: '1:int-9', requestId: 'int-9' })
    expect(sendCalls.find((call) => call.method === 'Fetch.continueRequest')?.params).toEqual({
      requestId: 'int-9',
    })
  })

  const ORDERS = ['network-first', 'fetch-first'] as const
  const ROUTES = [
    { kind: 'continue', route: { body: undefined }, method: 'Fetch.continueRequest', status: 200 },
    { kind: 'mock', route: { body: { ok: true } }, method: 'Fetch.fulfillRequest', status: 200 },
    { kind: 'abort', route: { abort: true }, method: 'Fetch.failRequest', status: 0 },
  ] as const

  for (const order of ORDERS) {
    for (const routeCase of ROUTES) {
      test(`${order} 的 ${routeCase.kind} 路由在 HAR 里只留一条记录`, async () => {
        const { state, network, sendCalls, sendNetworkRequest, pauseFetch } =
          createInterceptionHarness()

        await network.routeRequest(1, '/api/user', { ...routeCase.route })
        await network.startHar(1)

        const fetchEvent = {
          requestId: 'int-a',
          networkId: 'net-a',
          postData: 'a=1',
          headers: { 'x-fetch': '1' },
        }
        const networkEvent = {
          requestId: 'net-a',
          postData: 'a=1',
          headers: { 'x-network': '1' },
        }
        // 真正按顺序触发：两个 handler 都是 async，先调用就已经开始建立记录
        if (order === 'network-first') {
          await sendNetworkRequest(networkEvent)
          await pauseFetch(fetchEvent)
        } else {
          await pauseFetch(fetchEvent)
          await sendNetworkRequest(networkEvent)
        }

        const intercepted = sendCalls.find((call) => call.method === routeCase.method)
        // 拦截命令必须用 Fetch 自己的 requestId，不能用 networkId
        expect(intercepted?.params?.requestId).toBe('int-a')

        if (routeCase.kind === 'mock') {
          await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
            requestId: 'net-a',
            response: { status: 200, statusText: 'OK', headers: {}, mimeType: 'application/json' },
            timestamp: 101,
          })
        }
        if (routeCase.kind === 'abort') {
          await network.handleEvent({ tabId: 1 }, 'Network.loadingFailed', {
            requestId: 'net-a',
            errorText: 'net::ERR_FAILED',
          })
        }
        if (routeCase.kind === 'continue') {
          await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
            requestId: 'net-a',
            response: { status: 200, statusText: 'OK', headers: {}, mimeType: 'application/json' },
            timestamp: 101,
          })
          await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
            requestId: 'net-a',
            timestamp: 102,
            encodedDataLength: 10,
          })
        }

        const result = (await network.stopHar()) as {
          requestCount: number
          har: {
            log: {
              entries: Array<{
                request: { url: string }
                response: { status: number; content: { text?: string } }
              }>
            }
          }
        }

        expect(state.network.requests).toHaveLength(1)
        expect(result.requestCount).toBe(1)
        expect(result.har.log.entries).toHaveLength(1)
        expect(result.har.log.entries[0]?.request.url).toBe(URL_A)
        expect(result.har.log.entries[0]?.response.status).toBe(routeCase.status)
        // mock 响应不会被后续 Network 事件清掉
        expect(result.har.log.entries[0]?.response.content.text).toBe(
          routeCase.kind === 'mock' ? '{\n  "ok": true\n}\n' : undefined,
        )
      })
    }
  }

  test('HAR 窗口上限不淘汰全局记录，迟到的 mock 回写仍落在原记录上', async () => {
    const { state, network, sendCalls, pauseFetch, sendNetworkRequest, releaseFulfill } =
      createInterceptionHarness({ deferFulfill: true })
    state.network.harMaxRequests = 1
    await network.routeRequest(1, '/api/user', { body: { mocked: true } })

    const paused = pauseFetch({ requestId: 'int-m', networkId: 'net-m' })
    await flush()
    expect(state.network.requests.map((record) => record.id)).toEqual(['1:net-m'])

    // harMaxRequests 只约束 capture 导出窗口，新请求只追加，不挤出旧记录
    await sendNetworkRequest({ requestId: 'net-other', url: 'https://example.com/other' })
    expect(state.network.requests.map((record) => record.id)).toEqual(['1:net-m', '1:net-other'])

    releaseFulfill()
    await paused

    expect(sendCalls.some((call) => call.method === 'Fetch.fulfillRequest')).toBeTrue()
    expect(state.network.requests.map((record) => record.id)).toEqual(['1:net-m', '1:net-other'])
    expect(state.network.requestMap.get('1:net-m')?.status).toBe(200)
    expect(state.network.requestMap.size).toBe(2)
  })

  test('mock 回写晚到时不污染复用同一 networkId 的新代次记录', async () => {
    const { state, network, pauseFetch, sendNetworkRequest, releaseFulfill } =
      createInterceptionHarness({ deferFulfill: true })
    await network.routeRequest(1, '/api/old', { body: { mocked: true } })

    const paused = pauseFetch({
      requestId: 'int-1',
      networkId: 'net-x',
      url: 'https://example.com/api/old',
    })
    await flush()
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'net-x',
      timestamp: 101,
    })
    // 同一 networkId 被复用到一个新请求（URL/方法都不同）
    await pauseFetch({
      requestId: 'int-2',
      networkId: 'net-x',
      url: 'https://example.com/api/new',
      method: 'GET',
    })
    await sendNetworkRequest({
      requestId: 'net-x',
      url: 'https://example.com/api/new',
      method: 'GET',
    })

    const current = state.network.requests[0]!
    expect(state.network.requests).toHaveLength(1)
    expect(current).toMatchObject({
      id: '1:net-x',
      url: 'https://example.com/api/new',
      method: 'GET',
    })

    releaseFulfill()
    await paused

    expect(state.network.requests[0]).toBe(current)
    expect(current.status).toBeUndefined()
    expect(current.responseBody).toBeUndefined()
  })

  for (const order of ORDERS) {
    for (const sameUrl of [true, false]) {
      for (const deferFulfill of [false, true]) {
        test(`${order} redirect ${sameUrl ? '同' : '不同'} URL 保留每跳身份（延迟 mock=${deferFulfill}）`, async () => {
          const { state, network, pauseFetch, sendNetworkRequest, releaseFulfill, sendCalls } =
            createInterceptionHarness({ deferFulfill })
          const firstUrl = 'https://example.com/same'
          const nextUrl = sameUrl ? firstUrl : 'https://example.com/next'
          await sendNetworkRequest({ requestId: 'chain', url: firstUrl, method: 'GET' })
          await pauseFetch({
            requestId: 'fetch-first',
            networkId: 'chain',
            url: firstUrl,
            method: 'GET',
          })
          const { route } = await network.routeRequest(1, nextUrl, {
            body: 'NEXT_HOP',
            status: 201,
          })
          const redirect = () =>
            sendNetworkRequest({
              requestId: 'chain',
              url: nextUrl,
              method: 'GET',
              timestamp: 101,
              redirectResponse: {
                status: 302,
                statusText: 'Found',
                headers: { location: nextUrl },
              },
            })
          if (order === 'network-first') await redirect()
          const paused = pauseFetch({
            requestId: 'fetch-next',
            redirectedRequestId: 'fetch-first',
            networkId: 'chain',
            url: nextUrl,
            method: 'GET',
          })
          const current = state.network.requestMap.get('1:chain')
          if (!current) throw new Error('Expected current redirect hop in requestMap')
          if (!deferFulfill) await paused
          if (order === 'fetch-first') await redirect()
          releaseFulfill()
          await paused

          expect(state.network.requests).toHaveLength(2)
          const [previous, next] = state.network.requests
          expect(next).toBe(current)
          expect(previous).toMatchObject({
            url: firstUrl,
            method: 'GET',
            status: 302,
            routeAction: 'continue',
            routeId: null,
            redirectArchived: true,
            hopSequence: 0,
          })
          expect(previous?.responseBody).toBeUndefined()
          expect(next).toMatchObject({
            id: '1:chain',
            url: nextUrl,
            method: 'GET',
            status: 201,
            routeAction: 'mock',
            routeId: route.id,
            responseBody: 'NEXT_HOP',
            hopSequence: 1,
          })
          expect(next?.redirectArchived).toBeUndefined()
          expect(
            sendCalls.find((call) => call.method === 'Fetch.fulfillRequest')?.params?.requestId,
          ).toBe('fetch-next')
          expect(state.network.requestMap.size).toBe(2)
          expect(state.network.requestIndex.size).toBe(2)
          state.network.requests.forEach((record, index) => {
            expect(state.network.requestMap.get(record.id!)).toBe(record)
            expect(state.network.requestIndex.get(record.id!)).toBe(index)
          })
        })
      }
    }
    for (const fragments of [
      ['#fetch', ''],
      ['', '#network'],
      ['#fetch', '#network'],
    ]) {
      test(`${order} fragment ${JSON.stringify(fragments)} 不丢 mock、不改对外 URL、不重复记录`, async () => {
        const { state, network, pauseFetch, sendNetworkRequest } = createInterceptionHarness()
        await network.routeRequest(1, '/api/user', { body: 'FRAGMENT_MOCK' })
        const fetchUrl = URL_A + fragments[0]
        const networkUrl = URL_A + fragments[1]
        const fetch = () =>
          pauseFetch({ requestId: 'fetch-fragment', networkId: 'fragment', url: fetchUrl })
        const sent = () => sendNetworkRequest({ requestId: 'fragment', url: networkUrl })
        if (order === 'network-first') await sent()
        else await fetch()
        const original = state.network.requests[0]
        if (order === 'network-first') await fetch()
        else await sent()
        expect(state.network.requests).toHaveLength(1)
        expect(state.network.requests[0]).toBe(original)
        expect(original).toMatchObject({
          url: order === 'network-first' ? networkUrl : fetchUrl,
          status: 200,
          routeAction: 'mock',
          responseBody: 'FRAGMENT_MOCK',
        })
        expect(state.network.requestMap.size).toBe(1)
        expect(state.network.requestMap.get('1:fragment')).toBe(original)
        expect([...state.network.requestIndex.entries()]).toEqual([['1:fragment', 0]])
      })
    }
  }

  test('redirect 下一跳的 Fetch 事件先到时不并入上一跳记录', async () => {
    const { state, network, pauseFetch, sendNetworkRequest } = createInterceptionHarness()
    await network.routeRequest(1, '/api/new', { body: { mocked: true } })
    await network.startHar(1)

    await sendNetworkRequest({
      requestId: 'chain',
      url: 'https://example.com/api/old',
      method: 'POST',
      postData: 'a=1',
      timestamp: 100,
    })
    // 第一跳同样被 Fetch 拦截（无路由命中 → 放行），确保它的 route 决策不丢
    await pauseFetch({
      requestId: 'int-1',
      networkId: 'chain',
      url: 'https://example.com/api/old',
      method: 'POST',
      postData: 'a=1',
      timestamp: 100,
    })
    // 下一跳先被 Fetch 拦截命中 mock，之后才收到它的 requestWillBeSent
    await pauseFetch({
      requestId: 'int-2',
      networkId: 'chain',
      url: 'https://example.com/api/new',
      method: 'GET',
    })
    await sendNetworkRequest({
      requestId: 'chain',
      url: 'https://example.com/api/new',
      method: 'GET',
      timestamp: 101,
      redirectResponse: {
        status: 302,
        statusText: 'Found',
        headers: { location: '/api/new' },
        mimeType: 'text/plain',
      },
    })

    expect(state.network.requests).toHaveLength(2)
    const [previousHop, currentHop] = state.network.requests
    expect(previousHop).toMatchObject({
      url: 'https://example.com/api/old',
      method: 'POST',
      postData: 'a=1',
      status: 302,
      routeAction: 'continue',
    })
    expect(previousHop?.responseBody).toBeUndefined()
    expect(currentHop).toMatchObject({
      id: '1:chain',
      url: 'https://example.com/api/new',
      method: 'GET',
      status: 200,
      routeAction: 'mock',
    })
    expect(String(currentHop?.responseBody)).toContain('mocked')

    const result = (await network.stopHar()) as {
      har: { log: { entries: Array<{ response: { status: number; content: { text?: string } } }> } }
    }
    expect(result.har.log.entries.map((entry) => entry.response.status)).toEqual([302, 200])
  })

  test('中断请求的残留拦截标记不会吞掉同 networkId 的新代次', async () => {
    const { state, network, pauseFetch, sendNetworkRequest } = createInterceptionHarness()
    await network.routeRequest(1, '/api/old', { abort: true })

    await pauseFetch({
      requestId: 'int-a',
      networkId: 'chain',
      url: 'https://example.com/api/old',
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFailed', {
      requestId: 'chain',
      errorText: 'net::ERR_ABORTED',
    })
    expect(state.network.requests[0]).toMatchObject({
      routeAction: 'abort',
      errorText: 'net::ERR_ABORTED',
    })

    // 新代次只带来了 requestWillBeSent，没有对应的 Fetch 事件
    await sendNetworkRequest({
      requestId: 'chain',
      url: 'https://example.com/api/new',
      method: 'GET',
      timestamp: 200,
    })

    expect(state.network.requests).toHaveLength(1)
    expect(state.network.requests[0]).toMatchObject({
      id: '1:chain',
      url: 'https://example.com/api/new',
      method: 'GET',
    })
    expect(state.network.requests[0]).not.toHaveProperty('errorText')
  })
})

describe('network domain request list pagination', () => {
  function createListHarness() {
    const state = createExtensionState(57978)
    state.network.requests = [
      {
        id: '1:r1',
        requestId: 'r1',
        tabId: 1,
        url: 'https://example.com/api/a',
        method: 'GET',
        status: 200,
        resourceType: 'xhr',
      },
      {
        id: '1:r2',
        requestId: 'r2',
        tabId: 1,
        url: 'https://example.com/api/b',
        method: 'GET',
        status: 404,
        resourceType: 'xhr',
      },
      {
        id: '1:r3',
        requestId: 'r3',
        tabId: 1,
        url: 'https://example.com/static/c.css',
        method: 'GET',
        status: 200,
        resourceType: 'stylesheet',
      },
      {
        id: '2:r4',
        requestId: 'r4',
        tabId: 2,
        url: 'https://other.com/api/d',
        method: 'POST',
        status: 201,
        resourceType: 'fetch',
      },
    ]
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => {
        throw new Error('not used in this test')
      },
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })
    return { network, state }
  }

  test('assigns stable rN refs and resolves them after list reordering', async () => {
    const state = createExtensionState(57978)
    const first = upsertNetworkRequest(state, {
      id: '1:first',
      requestId: 'first-cdp-id',
      tabId: 1,
      url: 'https://example.com/first',
      responseBody: 'first',
    })
    const second = upsertNetworkRequest(state, {
      id: '1:second',
      requestId: 'second-cdp-id',
      tabId: 1,
      url: 'https://example.com/second',
      responseBody: 'second',
    })
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>() => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>() => ({}) as TResult,
    })

    expect(first.ref).toBe('r1')
    expect(second.ref).toBe('r2')
    const third = upsertNetworkRequest(state, {
      id: '2:third',
      requestId: 'third-cdp-id',
      tabId: 2,
      url: 'https://example.com/third',
      responseBody: 'third',
    })
    expect(third.ref).toBe('r3')
    state.network.requests.reverse()
    await expect(network.getRequestDetail('r2', 1)).resolves.toMatchObject({
      request: { id: '1:second', ref: 'r2' },
    })
    // rN 是全局 ref：当前目标 tab 为 1 时仍能直接解析属于 tab 2 的 r3
    await expect(network.getRequestDetail('r3', 1)).resolves.toMatchObject({
      request: { id: '2:third', ref: 'r3' },
    })
    await expect(network.getRequestDetail('r99', 1)).rejects.toMatchObject({
      code: 'STALE_REQUEST_REF',
      message: expect.stringContaining('not in the current network buffer'),
      suggestedAction: expect.stringContaining('not removed by page epoch changes'),
      details: expect.objectContaining({ reason: 'ref_not_in_network_buffer' }),
    })
  })

  test('paginates after filters with pageIdx/pageSize and reports hasNextPage', () => {
    const { network } = createListHarness()

    const result = network.listRequests({ filter: '/api/', pageSize: 1, pageIdx: 1 }) as {
      total: number
      requests: Array<{ id: string }>
      pagination: Record<string, unknown>
    }

    // 过滤先于分页：/api/ 只命中 r1/r2/r4 三条，第二页是 r2
    expect(result.total).toBe(3)
    expect(result.requests.map((request) => request.id)).toEqual(['1:r2'])
    expect(result.pagination).toMatchObject({
      currentPage: 1,
      totalPages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
      startIndex: 1,
      endIndex: 2,
      invalidPage: false,
    })
    expect(result.pagination.nextCursor).toBeString()
  })

  test('falls back to the first page with invalidPage for an out-of-range pageIdx', () => {
    const { network } = createListHarness()

    const result = network.listRequests({ filter: '/api/', pageSize: 1, pageIdx: 9 }) as {
      requests: Array<{ id: string }>
      pagination: Record<string, unknown>
    }

    expect(result.requests.map((request) => request.id)).toEqual(['1:r1'])
    expect(result.pagination).toMatchObject({
      currentPage: 0,
      invalidPage: true,
    })
  })

  test('defaults to the first page with the default page size', () => {
    const { network } = createListHarness()

    const result = network.listRequests({}) as {
      total: number
      requests: Array<{ id: string }>
      pagination: Record<string, unknown>
    }

    expect(result.total).toBe(4)
    expect(result.requests).toHaveLength(4)
    expect(result.pagination).toMatchObject({
      currentPage: 0,
      totalPages: 1,
      invalidPage: false,
    })
  })

  test('appliedFilters 回显生效的 filter/type/method/status，未传过滤时不出现', () => {
    const { network } = createListHarness()

    const unfiltered = network.listRequests({})
    expect(unfiltered).not.toHaveProperty('appliedFilters')

    const filtered = network.listRequests({
      filter: 'api',
      type: 'xhr',
      method: 'get',
      status: '200',
    }) as { appliedFilters?: Record<string, string> }
    expect(filtered.appliedFilters).toEqual({
      filter: 'api',
      type: 'xhr',
      method: 'get',
      status: '200',
    })

    const onlyType = network.listRequests({ type: 'xhr' }) as {
      appliedFilters?: Record<string, string>
    }
    expect(onlyType.appliedFilters).toEqual({ type: 'xhr' })
  })

  test('summarizeNetworkRequest 仅在 responseBodyError 存在时透出该键', () => {
    const ok = summarizeNetworkRequest({ id: '1:a', responseBody: 'body' })
    expect(ok).not.toHaveProperty('responseBodyError')

    const failed = summarizeNetworkRequest({
      id: '1:b',
      responseBodyError: 'Network.getResponseBody failed: No resource with given identifier found',
    })
    expect(failed).toMatchObject({
      responseBodyError: 'Network.getResponseBody failed: No resource with given identifier found',
    })
  })

  test('lists the newest request first when sort=newest without touching stored order', () => {
    const { network, state } = createListHarness()

    const first = network.listRequests({ sort: 'newest', pageSize: 2 }) as {
      total: number
      requests: Array<{ id: string }>
      pagination: Record<string, unknown>
    }
    // newest 在过滤之后、分页之前反转：第一页是最新两条，total 仍是过滤后的总数
    expect(first.total).toBe(4)
    expect(first.requests.map((request) => request.id)).toEqual(['2:r4', '1:r3'])
    expect(first.pagination).toMatchObject({
      currentPage: 0,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
      startIndex: 0,
      endIndex: 2,
      invalidPage: false,
    })

    const second = network.listRequests({ sort: 'newest', pageSize: 2, pageIdx: 1 }) as {
      total: number
      requests: Array<{ id: string }>
      pagination: Record<string, unknown>
    }
    expect(second.total).toBe(4)
    expect(second.requests.map((request) => request.id)).toEqual(['1:r2', '1:r1'])
    expect(second.pagination).toMatchObject({ currentPage: 1, hasNextPage: false })

    // 与过滤组合时先过滤再反转
    expect(
      (
        network.listRequests({ sort: 'newest', filter: '/api/' }) as {
          requests: Array<{ id: string }>
        }
      ).requests.map((request) => request.id),
    ).toEqual(['2:r4', '1:r2', '1:r1'])

    // 排序只影响返回结果，不改变已存储的记录顺序
    expect(state.network.requests.map((request) => request.id)).toEqual([
      '1:r1',
      '1:r2',
      '1:r3',
      '2:r4',
    ])
  })

  test('suggests all-tabs and all-epochs when the default request list is empty', () => {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => {
        throw new Error('not used in this test')
      },
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    const result = network.listRequests({}) as {
      total: number
      suggestedAction?: string
    }

    expect(result.total).toBe(0)
    expect(result).toMatchObject({ empty: true, emptyReason: 'NO_DATA' })
    expect(result.suggestedAction).toContain('--all-tabs --all-epochs')
    expect(network.listRequests({ allTabs: true })).not.toHaveProperty('meta')
  })

  test('suggests a wider scope when a nonempty list hides matching historical requests', () => {
    const { network, state } = createListHarness()
    state.network.requests = [
      {
        id: '1:current',
        tabId: 1,
        pageEpoch: 2,
        url: 'https://example.com/api/current',
        resourceType: 'xhr',
      },
      {
        id: '1:historical',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/static/old.png',
        resourceType: 'image',
      },
      {
        id: '2:other-tab',
        tabId: 2,
        pageEpoch: 2,
        url: 'https://example.com/static/other.css',
        resourceType: 'stylesheet',
      },
    ]

    const result = network.listRequests({ tabId: 1, pageEpoch: 2 }) as {
      total: number
      suggestedAction?: string
    }
    expect(result.total).toBe(1)
    expect(result.suggestedAction).toContain('Additional requests')
    expect(result.suggestedAction).toContain('--all-tabs --all-epochs')

    const typeFiltered = network.listRequests({ tabId: 1, pageEpoch: 2, type: 'xhr' })
    expect(typeFiltered).not.toHaveProperty('meta')
  })

  test('filters request lists by target tab and keeps details opt-in', () => {
    const { network } = createListHarness()
    const filtered = network.listRequests({ tabId: 2 }) as {
      total: number
      requests: Array<Record<string, unknown>>
    }
    expect(filtered.total).toBe(1)
    expect(filtered.requests[0]).toMatchObject({ id: '2:r4', tabId: 2 })
    expect(filtered.requests[0]).not.toHaveProperty('requestHeaders')
    expect(filtered.requests[0]).not.toHaveProperty('responseBody')
  })
})

describe('network domain HAR field completion', () => {
  function createHarHarness() {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => {
        throw new Error('not used in this test')
      },
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })
    return { state, network }
  }

  test('buildHarEntry maps queryString, protocol httpVersion, and ResourceTiming phases', async () => {
    const { network } = createHarHarness()

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-q',
      request: {
        url: 'https://example.com/search?q=hello&page=2',
        method: 'GET',
        headers: {},
      },
      type: 'XHR',
      timestamp: 100,
      wallTime: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-q',
      response: {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
        protocol: 'h2',
        // CDP ResourceTiming：requestTime 是秒基准，其余字段已是相对请求开始的毫秒偏移
        timing: {
          requestTime: 1_700_000_000.123,
          dnsStart: 1,
          dnsEnd: 10,
          connectStart: 10,
          connectEnd: 50,
          sslStart: 50,
          sslEnd: 80,
          sendStart: 90,
          sendEnd: 100,
          receiveHeadersEnd: 200,
        },
      },
      timestamp: 101,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-q',
      timestamp: 102,
      encodedDataLength: 10,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const detail = (await network.getRequestDetail('1:req-q')) as {
      harEntry: {
        time: number
        request: {
          url: string
          httpVersion: string
          queryString: Array<{ name: string; value: string }>
        }
        response: { httpVersion: string }
        timings: Record<string, number>
      }
    }

    // queryString 从 URL 的 query 参数解析
    expect(detail.harEntry.request.queryString).toEqual([
      { name: 'q', value: 'hello' },
      { name: 'page', value: '2' },
    ])
    // protocol 字段（h2）映射为 HAR 惯例的 HTTP/2
    expect(detail.harEntry.request.httpVersion).toBe('HTTP/2')
    expect(detail.harEntry.response.httpVersion).toBe('HTTP/2')
    // 阶段值本身就是毫秒偏移：blocked 取首个有效偏移，阶段差直接相减（不再乘 1000）
    expect(detail.harEntry.timings).toEqual({
      blocked: 1,
      dns: 9,
      connect: 40,
      ssl: 30,
      send: 10,
      wait: 100,
      receive: 1000,
    })
    // time = loadingFinished(102) - requestWillBeSent(100) = 2000ms
    expect(detail.harEntry.time).toBe(2000)
  })

  test('marks ResourceTiming phases that CDP did not report as -1', async () => {
    const { network } = createHarHarness()

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-partial',
      request: { url: 'https://example.com/partial', method: 'GET', headers: {} },
      type: 'XHR',
      timestamp: 100,
      wallTime: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-partial',
      response: {
        status: 200,
        headers: {},
        mimeType: 'application/json',
        // 只有请求起点可用，其余阶段（以及 sendEnd 之前的收尾时间）都缺失
        timing: { requestTime: 1_700_000_000.5, sendStart: 90 },
      },
      timestamp: 101,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-partial',
      timestamp: 102,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const detail = (await network.getRequestDetail('1:req-partial')) as {
      harEntry: { timings: Record<string, number> }
    }

    // 缺失阶段用 HAR 的 -1 表示不可用，不伪造 0；
    // wait/receive 仍可退回事件时间戳近似（responseReceived 101 → loadingFinished 102）
    expect(detail.harEntry.timings).toEqual({
      blocked: 90,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: -1,
      wait: 1000,
      receive: 1000,
    })
  })

  test('ignores out-of-order ResourceTiming phases instead of clamping them', async () => {
    const { network } = createHarHarness()

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-broken',
      request: { url: 'https://example.com/broken', method: 'GET', headers: {} },
      type: 'XHR',
      timestamp: 100,
      wallTime: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-broken',
      response: {
        status: 200,
        headers: {},
        mimeType: 'text/plain',
        // dnsEnd 早于 dnsStart：属于不可用数据，不能算成 0
        timing: {
          requestTime: 1_700_000_000.5,
          dnsStart: 40,
          dnsEnd: 10,
          sendStart: 90,
          sendEnd: 100,
          receiveHeadersEnd: 200,
        },
      },
      timestamp: 101,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-broken',
      timestamp: 102,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const detail = (await network.getRequestDetail('1:req-broken')) as {
      harEntry: { timings: Record<string, number> }
    }

    expect(detail.harEntry.timings).toMatchObject({ blocked: 40, dns: -1, send: 10, wait: 100 })
  })

  test('keeps the legacy timings shape and HTTP/1.1 fallback when timing is missing', async () => {
    const { network } = createHarHarness()

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-plain',
      request: { url: 'https://example.com/plain', method: 'GET', headers: {} },
      type: 'XHR',
      timestamp: 200,
      wallTime: 200,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-plain',
      response: {
        status: 200,
        statusText: 'OK',
        headers: {},
        mimeType: 'text/plain',
      },
      timestamp: 201,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-plain',
      timestamp: 202,
      encodedDataLength: 5,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const detail = (await network.getRequestDetail('1:req-plain')) as {
      harEntry: {
        request: { httpVersion: string; queryString: unknown[] }
        timings: Record<string, number>
      }
    }

    // 无 timing 时保持旧形状（send/wait/receive），httpVersion 回退 HTTP/1.1
    expect(detail.harEntry.request.httpVersion).toBe('HTTP/1.1')
    expect(detail.harEntry.request.queryString).toEqual([])
    expect(detail.harEntry.timings).toEqual({
      send: 0,
      wait: 1000,
      receive: 1000,
    })
  })
})

describe('network redirect hops', () => {
  function harness(maxRequests: number | null = null, deferredBody = false) {
    const state = createExtensionState(57978)
    state.network.harMaxRequests = maxRequests
    let resolveBody!: (body: { body: string }) => void
    const body = new Promise<{ body: string }>((resolve) => {
      resolveBody = resolve
    })
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendDebuggerCommand: stubDebuggerCommand({}),
      sendRawDebuggerCommand: stub<SendDebuggerCommand>(async () =>
        deferredBody ? await body : { body: 'final body' },
      ),
    })
    const request = async (
      url: string,
      timestamp: number,
      redirectResponse?: Record<string, unknown>,
      tabId = 1,
    ) => {
      await network.handleEvent({ tabId }, 'Network.requestWillBeSent', {
        requestId: 'chain',
        timestamp,
        request: {
          url,
          method: redirectResponse ? 'GET' : 'POST',
          ...(redirectResponse ? {} : { postData: 'original=body' }),
        },
        redirectResponse,
      })
    }
    const checkIndexes = () => {
      expect(state.network.requestMap.size).toBe(state.network.requests.length)
      expect(state.network.requestIndex.size).toBe(state.network.requests.length)
      state.network.requests.forEach((record, index) => {
        expect(state.network.requestMap.get(record.id!)).toBe(record)
        expect(state.network.requestIndex.get(record.id!)).toBe(index)
      })
    }
    return { state, network, request, resolveBody, checkIndexes }
  }

  const moved = {
    status: 301,
    statusText: 'Moved Permanently',
    headers: { Location: '/middle' },
    mimeType: 'text/html',
    protocol: 'h2',
    // CDP ResourceTiming：毫秒偏移（requestTime 为秒基准）
    timing: { requestTime: 1_700_000_000, sendStart: 1, sendEnd: 11, receiveHeadersEnd: 110 },
  }
  const found = {
    status: 302,
    statusText: 'Found',
    headers: { location: '/start' },
    mimeType: 'text/plain',
    protocol: 'http/1.1',
  }

  test('archives 301 -> 302 -> 200 including repeated URLs, fresh GET state and complete HAR', async () => {
    const { state, network, request, resolveBody, checkIndexes } = harness(null, true)
    await network.startHar(1, { maxRequests: null })
    await request('https://example.com/start', 100)
    await request('https://example.com/middle', 101, moved)
    expect((await network.getRequestDetail('chain')).request).toMatchObject({
      id: '1:chain',
      method: 'GET',
    })
    expect((await network.getRequestDetail('chain')).request).not.toHaveProperty('status')
    expect(
      ((await network.getRequestDetail('chain')).request as Record<string, unknown>).postData,
    ).toBeUndefined()
    await request('https://example.com/start', 102, found)
    checkIndexes()
    const [first, second, current] = state.network.requests
    expect(new Set(state.network.requests.map((record) => record.id)).size).toBe(3)
    expect(state.network.requests.map((record) => record.requestId)).toEqual([
      'chain',
      'chain',
      'chain',
    ])
    expect(first).toMatchObject({
      status: 301,
      postData: 'original=body',
      durationMs: 1000,
      protocol: 'h2',
      timing: moved.timing,
      responseMimeType: 'text/html',
    })
    expect(second).toMatchObject({ status: 302, durationMs: 1000 })
    expect(current?.id).toBe('1:chain')
    expect(current?.responseBody).toBeUndefined()
    expect((await network.getRequestDetail(first!.id!)).request).toBe(first)
    expect((await network.getRequestDetail(second!.id!, 1)).request).toBe(second)
    expect((await network.getRequestDetail('chain', 1)).request).toBe(current)
    expect((await network.getRequestDetail('1:chain')).request).toBe(current)
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'chain',
      timestamp: 103,
      response: { status: 200, statusText: 'OK', mimeType: 'text/plain' },
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'chain',
      timestamp: 104,
    })
    // 模拟同毫秒收到全部事件，验证排序不依赖随机归档 id。
    for (const record of state.network.requests) record.startedAt = state.network.harStartedAt
    const stopping = network.stopHar()
    expect(state.network.pendingBodyFetches.size).toBe(1)
    resolveBody({ body: 'final body' })
    const result = (await stopping) as {
      har: {
        log: {
          entries: Array<{
            request: { url: string; method: string; postData?: unknown }
            response: {
              status: number
              redirectURL: string
              content: { text?: string }
              httpVersion: string
            }
            time: number
          }>
        }
      }
    }
    const entries = result.har.log.entries
    expect(entries.map((entry) => entry.response.status)).toEqual([301, 302, 200])
    expect(entries.map((entry) => entry.request.url)).toEqual([
      'https://example.com/start',
      'https://example.com/middle',
      'https://example.com/start',
    ])
    expect(entries.map((entry) => entry.response.redirectURL)).toEqual(['/middle', '/start', ''])
    expect(entries.map((entry) => entry.response.content.text)).toEqual([
      undefined,
      undefined,
      'final body',
    ])
    expect(entries.map((entry) => entry.time)).toEqual([1000, 1000, 2000])
    expect(entries[0]?.response.httpVersion).toBe('HTTP/2')
    expect(entries[1]?.request.postData).toBeUndefined()
    expect(entries[2]?.request.postData).toBeUndefined()
    expect(state.network.pendingBodyFetches.size).toBe(0)
    expect(state.network.inFlightByTab.get(1)?.size).toBe(0)
    checkIndexes()
  })

  test('raw ids select the current hop but retain cross-tab ambiguity', async () => {
    const { network, request } = harness()
    await request('https://example.com/start', 100)
    await request('https://example.com/middle', 101, moved)
    await request('https://other.example/start', 100, undefined, 2)
    await expect(network.getRequestDetail('chain')).rejects.toThrow('ambiguous across tabs')
    expect((await network.getRequestDetail('chain', 1)).request).toMatchObject({
      id: '1:chain',
      url: 'https://example.com/middle',
    })
    expect((await network.getRequestDetail('2:chain')).request).toMatchObject({ tabId: 2 })
  })

  test('maxRequests 只限制 capture 导出窗口，全局历史与旧记录查询不受影响', async () => {
    const { state, network, request, checkIndexes } = harness()
    await network.startHar(1, { maxRequests: 2 })
    await request('https://example.com/start', 100)
    await request('https://example.com/middle', 101, moved)
    const firstId = state.network.requests[0]!.id!
    await request('https://example.com/start', 102, found)
    checkIndexes()
    // 全局缓冲保留全部 3 跳，旧记录仍可按 id 查到
    expect(state.network.requests.map((record) => record.status)).toEqual([301, 302, undefined])
    expect((await network.getRequestDetail(firstId)).request).toMatchObject({
      id: firstId,
      status: 301,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'chain',
      timestamp: 103,
      response: { status: 200, statusText: 'OK', mimeType: 'text/plain' },
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'chain',
      timestamp: 104,
    })
    const result = (await network.stopHar()) as {
      requestCount: number
      har: { log: { entries: Array<{ response: { status: number } }> } }
    }
    // 导出只取窗口内最新 2 条
    expect(result.requestCount).toBe(2)
    expect(result.har.log.entries.map((entry) => entry.response.status)).toEqual([302, 200])
    expect(state.network.requests).toHaveLength(3)
    expect((await network.getRequestDetail(firstId)).request).toMatchObject({ status: 301 })
    checkIndexes()
  })

  test('repeated redirect loops keep distinct hop ids', async () => {
    const { state, network, request, checkIndexes } = harness()
    await request('https://example.com/start', 100)
    const ids = new Set<string>()
    for (let hop = 1; hop <= 12; hop += 1) {
      await request('https://example.com/start', 100 + hop, moved)
      // 归档记录就地替换上一跳，再追加新的当前跳
      const archivedId = state.network.requests.at(-2)!.id!
      expect(ids.has(archivedId)).toBe(false)
      ids.add(archivedId)
      expect((await network.getRequestDetail('chain')).request).toMatchObject({ id: '1:chain' })
      checkIndexes()
    }
    expect(ids.size).toBe(12)
    expect(state.network.requests).toHaveLength(13)
  })

  for (const terminal of ['Network.loadingFinished', 'Network.loadingFailed']) {
    test(`窗口外请求的迟到事件不破坏全局历史与导出窗口 (${terminal})`, async () => {
      const { state, network, request, checkIndexes } = harness()
      await network.startHar(1, { maxRequests: 1 })
      await request('https://example.com/old', 100)
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: 'new',
        request: { url: 'https://example.com/new' },
      })
      await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
        requestId: 'chain',
        response: { status: 200 },
      })
      await network.handleEvent({ tabId: 1 }, terminal, { requestId: 'chain' })
      // 窗口外的记录留在全局历史里，不会被 HAR 上限淘汰
      expect(state.network.requests.map((record) => record.id)).toEqual(['1:chain', '1:new'])
      expect(state.network.inFlightByTab.get(1)?.has('chain')).toBe(false)
      checkIndexes()
      const result = (await network.stopHar()) as {
        requestCount: number
        har: { log: { entries: Array<{ request: { url: string } }> } }
      }
      expect(result.requestCount).toBe(1)
      expect(result.har.log.entries.map((entry) => entry.request.url)).toEqual([
        'https://example.com/new',
      ])
    })
  }

  for (const reject of [false, true]) {
    test(`窗口外请求的 pending body 仍写回全局记录 (${reject ? 'failure' : 'success'})`, async () => {
      const state = createExtensionState(57978)
      state.network.harRecording = true
      state.network.harMaxRequests = 1
      let finish!: () => void
      const pending = new Promise<{ body: string }>((resolve, rejectBody) => {
        finish = () => (reject ? rejectBody(new Error('cdp failed')) : resolve({ body: 'old' }))
      })
      const network = createNetworkDomain({
        state,
        getTargetTab: async () => stubTab(1),
        sendDebuggerCommand: stubDebuggerCommand({}),
        sendRawDebuggerCommand: stub<SendDebuggerCommand>(async () => await pending),
      })
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: 'old',
        request: { url: 'https://example.com/old' },
      })
      await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', { requestId: 'old' })
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: 'new',
        request: { url: 'https://example.com/new' },
      })
      finish()
      const result = (await network.stopHar()) as {
        requestCount: number
        har: { log: { entries: unknown[] } }
      }
      expect(state.network.requests.map((record) => record.id)).toEqual(['1:old', '1:new'])
      expect([...state.network.requestMap.keys()]).toEqual(['1:old', '1:new'])
      expect([...state.network.requestIndex.entries()]).toEqual([
        ['1:old', 0],
        ['1:new', 1],
      ])
      expect(state.network.requestMap.get('1:old')).toMatchObject(
        reject ? { responseBodyError: 'cdp failed' } : { responseBody: 'old' },
      )
      // 全局保留两条，导出窗口只取最新一条
      expect(result.requestCount).toBe(1)
      expect(result.har.log.entries).toHaveLength(1)
    })
  }
})

describe('network route tab scoping and interception failure rollback', () => {
  test('routes only enable Fetch and match on their target tab, and unroute leaves other tabs routes intact', async () => {
    const { network, cdpCalls } = createScopedRouteHarness()

    const { route } = await network.routeRequest(1, '/api/user', { body: { from: 'tab1' } })
    expect(route.tabId).toBe(1)
    const enableCalls = cdpCalls.filter((call) => call.method === 'Fetch.enable')
    expect(enableCalls.map((call) => call.tabId)).toEqual([1])
    // 行为变更：刷新只限定目标 tab，不再向无关 tab 发 Fetch.disable（旧实现全量刷新 tab 2/3）
    expect(cdpCalls.some((call) => call.method === 'Fetch.disable' && call.tabId !== 1)).toBe(false)

    // tab 2 上同名 URL 不被 tab 1 的 route mock，只放行
    await network.handleRequestPaused(2, {
      requestId: 'req-tab2',
      request: { url: 'https://example.com/api/user', method: 'GET', headers: {} },
    })
    expect(
      cdpCalls.some(
        (call) => call.method === 'Fetch.fulfillRequest' && call.params?.requestId === 'req-tab2',
      ),
    ).toBe(false)
    // 非匹配 tab 的请求必须真正放行，而不只是“没有 mock”
    expect(
      cdpCalls.some(
        (call) => call.method === 'Fetch.continueRequest' && call.params?.requestId === 'req-tab2',
      ),
    ).toBe(true)

    // 即便 Fetch 曾在 tab 2 上开着，路由匹配也只按所属 tab 生效
    await network.routeRequest(2, '/api/shared', { abort: true })
    await network.handleRequestPaused(1, {
      requestId: 'req-tab1-other',
      request: { url: 'https://example.com/api/shared', method: 'GET', headers: {} },
    })
    expect(
      cdpCalls.some(
        (call) =>
          call.method === 'Fetch.failRequest' && call.params?.requestId === 'req-tab1-other',
      ),
    ).toBe(false)

    // unroute 省略 url 只清当前目标 tab（tab 1）的路由，保留 tab 2 的规则
    await network.unrouteRequest(1, '')
    const remaining = network.listRoutes().routes as Array<{ tabId?: number; pattern: string }>
    expect(remaining).toHaveLength(1)
    expect(remaining[0]).toMatchObject({ tabId: 2, pattern: '/api/shared' })

    // tab 2 的 route 移除后，tab 2 关闭 Fetch，tab 1 本来就不含全局路由也不再开
    await network.unrouteRequest(2, '')
    expect(network.listRoutes().routes).toHaveLength(0)
  })

  test('route and unroute refresh only the target tab and ignore unrelated tab Fetch failures', async () => {
    // tab 2 的 Fetch.disable 必定失败：旧实现全量刷新时会把这条无关失败汇总成
    // NETWORK_INTERCEPTION_REFRESH_FAILED 并回滚内存路由，导致 tab 1 的规则根本没留下
    const failingByTab = new Map<number, Set<string>>([[2, new Set(['Fetch.disable'])]])
    const { network, cdpCalls } = createScopedRouteHarness([], new Set(), failingByTab)

    const { route } = await network.routeRequest(1, '/api/user', { body: { ok: true } })
    expect(route.tabId).toBe(1)
    expect(
      cdpCalls.filter((call) => call.method === 'Fetch.enable').map((call) => call.tabId),
    ).toEqual([1])
    expect(cdpCalls.some((call) => call.method === 'Fetch.disable' && call.tabId === 2)).toBe(false)
    expect(network.listRoutes().routes).toHaveLength(1)

    // unroute 同理：只刷新 tab 1，不向 tab 2 发 Fetch.disable，也不会被它的失败回滚
    await network.unrouteRequest(1, '/api/user')
    expect(network.listRoutes().routes).toHaveLength(0)
    expect(cdpCalls.some((call) => call.method === 'Fetch.disable' && call.tabId === 2)).toBe(false)
  })

  test('removing a legacy global route falls back to refreshing every attached tab', async () => {
    const { network, cdpCalls, state } = createScopedRouteHarness()
    // 历史全局路由（tabId 缺失）对所有 tab 生效，删除它后必须全量刷新，避免其它 tab 残留 Fetch.enable
    state.network.routes.push({ id: 'legacy-global', pattern: '/api/legacy', abort: true })
    cdpCalls.length = 0

    await network.unrouteRequest(1, '/api/legacy')

    expect(network.listRoutes().routes).toHaveLength(0)
    const disabledTabs = cdpCalls
      .filter((call) => call.method === 'Fetch.disable')
      .map((call) => call.tabId)
      .sort()
    expect(disabledTabs).toEqual([1, 2, 3])
  })

  test('Fetch.enable failure rejects routeRequest and rolls back the route list', async () => {
    const { network } = createScopedRouteHarness(['Fetch.enable'])

    await expect(
      network.routeRequest(1, '/api/user', { body: { ok: true } }),
    ).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
      retryable: true,
      details: { failures: [{ tabId: 1 }] },
    })
    expect(network.listRoutes().routes).toHaveLength(0)
  })

  test('Fetch.disable failure on unroute restores the removed routes', async () => {
    const { network, failing } = createScopedRouteHarness()
    await network.routeRequest(1, '/api/user', { abort: true })

    failing.add('Fetch.disable')
    await expect(network.unrouteRequest(1, '/api/user')).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
    })
    expect(network.listRoutes().routes).toHaveLength(1)
  })

  test('unrouteRequest with an explicit closed tabId removes its routes without consulting getTargetTab', async () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(100)
    // tab 99 先 attach 才能 route（routeRequest 要求目标 tab 已 attach）；之后 detach 模拟 tab 已关闭
    state.targeting.attachedTabs.add(99)
    const closedTabs = new Set<number>()
    let getTargetCalls = 0
    const cdpCalls: Array<{ tabId: number; method: string }> = []
    const send = async <TResult = unknown>(tabId: number, method: string): Promise<TResult> => {
      cdpCalls.push({ tabId, method })
      return {} as TResult
    }
    const network = createNetworkDomain({
      state,
      getTargetTab: async (input) => {
        getTargetCalls += 1
        const tabId = typeof input === 'number' ? input : Number(input)
        if (closedTabs.has(tabId)) throw new Error(`tab not found: ${String(input)}`)
        return stubTab(tabId)
      },
      sendRawDebuggerCommand: send,
      sendDebuggerCommand: send,
    })

    await network.routeRequest(99, '/api/user', { abort: true })
    await network.routeRequest(100, '/api/user', { abort: true })
    await network.routeRequest(99, '/api/other', { abort: true })
    await network.routeRequest(100, '/api/other', { abort: true })
    state.network.routes.push({ id: 'global-other', pattern: '/api/global', abort: true })

    // tab 99 已关闭：getTargetTab(99) 会报错，但显式数字 tabId 仍应能定向清掉它残留的路由
    closedTabs.add(99)
    state.targeting.attachedTabs.delete(99)
    getTargetCalls = 0
    const callsBeforeUnroute = cdpCalls.length

    await network.unrouteRequest(99, '/api/user')

    expect(getTargetCalls).toBe(0)
    const remaining = network.listRoutes().routes as Array<{
      id: string
      tabId?: number
      pattern: string
    }>
    expect(remaining.map((route) => `${String(route.tabId)}:${route.pattern}`).sort()).toEqual(
      ['100:/api/other', '100:/api/user', '99:/api/other', 'undefined:/api/global'].sort(),
    )
    expect(remaining.some((route) => route.id === 'global-other')).toBe(true)
    expect(cdpCalls.slice(callsBeforeUnroute).some((call) => call.tabId === 99)).toBe(false)
  })

  test('unrouteRequest without an explicit tab target resolves the default target and never clears routes when it fails', async () => {
    const state = createExtensionState(57978)
    let getTargetCalls = 0
    let sendCalls = 0
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => {
        getTargetCalls += 1
        throw new Error('no default target tab')
      },
      sendRawDebuggerCommand: async <TResult = unknown>() => {
        sendCalls += 1
        return {} as TResult
      },
      sendDebuggerCommand: async <TResult = unknown>() => {
        sendCalls += 1
        return {} as TResult
      },
    })
    state.network.routes.push(
      { id: 'tab1-route', tabId: 1, pattern: '/api/user', abort: true },
      { id: 'tab2-route', tabId: 2, pattern: '/api/user', abort: true },
    )

    for (const input of [null, undefined, ''] as const) {
      await expect(network.unrouteRequest(input, '/api/user')).rejects.toThrow(
        'no default target tab',
      )
      expect(state.network.routes.map((route) => route.id)).toEqual(['tab1-route', 'tab2-route'])
    }
    expect(getTargetCalls).toBe(3)
    expect(sendCalls).toBe(0)
  })

  test('removeRoutesForTab synchronously drops only the closed tab routes and is idempotent', async () => {
    const { network, cdpCalls, state } = createScopedRouteHarness()
    // routeRequest 要求目标 tab 已 attach；harness 默认只 attach 了 1/2/3
    state.targeting.attachedTabs.add(99)
    state.targeting.attachedTabs.add(100)
    await network.routeRequest(99, '/api/closed-a', { abort: true })
    await network.routeRequest(100, '/api/keep', { abort: true })
    await network.routeRequest(99, '/api/closed-b', { abort: true })

    const callsBeforeRemove = cdpCalls.length
    network.removeRoutesForTab(99)
    // 纯内存清理：不向已关闭 tab 或其它 tab 补发 Fetch.* 命令
    expect(cdpCalls.length).toBe(callsBeforeRemove)
    const remaining = network.listRoutes().routes as Array<{ tabId?: number; pattern: string }>
    expect(remaining.map((route) => `${String(route.tabId)}:${route.pattern}`)).toEqual([
      '100:/api/keep',
    ])

    network.removeRoutesForTab(99)
    expect(network.listRoutes().routes.map((route) => route.tabId)).toEqual([100])
  })
})

describe('network route isolation from Playwright Fetch domain and rollback races', () => {
  test('never sends Fetch.enable or Fetch.disable to Playwright-owned tabs during route/unroute on other tabs', async () => {
    const owned = new Set([2])
    const { network, cdpCalls, state } = createScopedRouteHarness([], owned)
    // 独占 tab 在 run 之前已有 route：也不能被后续其它 tab 的 route 操作发 Fetch.enable
    await network.routeRequest(1, '/api/base', { abort: true })
    await network.routeRequest(2, '/api/preexisting', { abort: true })
    cdpCalls.length = 0

    await network.routeRequest(1, '/api/user', { body: { ok: true } })
    await network.unrouteRequest(1, '')
    // 直接对独占 tab 自己下 route 也不去改它正被 Playwright 管理的 Fetch 域开关
    await network.routeRequest(2, '/api/direct', { body: { ok: true } })

    expect(cdpCalls.filter((call) => call.tabId === 2 && call.method.startsWith('Fetch.'))).toEqual(
      [],
    )
    // 行为变更：刷新限定目标 tab，无关的 tab 3 同样不应收到 Fetch.*（旧全量刷新会向它发 Fetch.disable）
    expect(cdpCalls.filter((call) => call.tabId === 3 && call.method.startsWith('Fetch.'))).toEqual(
      [],
    )
    expect(state.targeting.attachedTabs.has(2)).toBe(true)
  })

  test('unrouteRequest with null tabId resolves the default target and never clears other tabs routes', async () => {
    const { network } = createScopedRouteHarness()
    await network.routeRequest(1, '/api/a', { abort: true })
    await network.routeRequest(2, '/api/a', { abort: true })

    // harness 的 getTargetTab(null) 返回默认目标 tab 1
    await network.unrouteRequest(null, '')
    const routes = network.listRoutes().routes as Array<{ tabId?: number }>
    expect(routes.map((route) => route.tabId)).toEqual([2])

    const noTargetNetwork = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => {
        throw new Error('no target tab available')
      },
      sendRawDebuggerCommand: async <TResult = unknown>() => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>() => ({}) as TResult,
    })
    await expect(noTargetNetwork.unrouteRequest(null, '')).rejects.toThrow(
      'no target tab available',
    )
  })

  test('unroute rollback restores only removed routes and preserves concurrent additions on other tabs', async () => {
    const state = createExtensionState(57978)
    state.targeting.attachedTabs.add(1)
    state.targeting.attachedTabs.add(2)
    let blockTab1Disable = false
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let enteredGate!: () => void
    const gateEntered = new Promise<void>((resolve) => {
      enteredGate = resolve
    })

    const send = async <TResult = unknown>(tabId: number, method: string): Promise<TResult> => {
      if (method === 'Fetch.disable' && tabId === 1 && blockTab1Disable) {
        blockTab1Disable = false
        enteredGate()
        await gate
        throw new Error('Fetch.disable failed on tab 1')
      }
      return {} as TResult
    }
    const network = createNetworkDomain({
      state,
      getTargetTab: async (input) => stubTab(typeof input === 'number' ? input : 1),
      sendRawDebuggerCommand: send,
      sendDebuggerCommand: send,
    })
    await network.routeRequest(1, '/api/a', { abort: true })

    blockTab1Disable = true
    const pendingUnroute = network.unrouteRequest(1, '')
    await gateEntered
    // unroute 等待 Fetch.disable 期间，另一个 tab 并发生成了新规则
    state.network.routes.push({
      id: 'concurrent-tab2',
      tabId: 2,
      pattern: '/api/other',
      abort: true,
    })
    releaseGate()

    await expect(pendingUnroute).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
    })
    const ids = network.listRoutes().routes.map((route) => route.id)
    expect(ids).toHaveLength(2)
    expect(network.listRoutes().routes).toContainEqual(
      expect.objectContaining({ id: 'concurrent-tab2', tabId: 2 }),
    )
    expect(network.listRoutes().routes).toContainEqual(
      expect.objectContaining({ tabId: 1, pattern: '/api/a' }),
    )
  })

  test('handleRequestPaused fallback continues a request when handler setup throws', async () => {
    const { network, cdpCalls } = createScopedRouteHarness()
    await network.handleRequestPaused(1, {
      requestId: 'req-boom',
      request: {
        get url(): string {
          throw new Error('unexpected url getter failure')
        },
        method: 'GET',
        headers: {},
      },
    })
    expect(
      cdpCalls.some(
        (call) => call.method === 'Fetch.continueRequest' && call.params?.requestId === 'req-boom',
      ),
    ).toBe(true)
  })
})

describe('routeRequest parameter error code', () => {
  test('blank route pattern rejects with INVALID_COMMAND_ARGS instead of generic error', async () => {
    const { network } = createScopedRouteHarness()
    try {
      await network.routeRequest(1, '   ', {})
      throw new Error('expected routeRequest to reject')
    } catch (error) {
      expect((error as { code?: string; retryable?: boolean }).code).toBe('INVALID_COMMAND_ARGS')
      expect((error as { retryable?: boolean }).retryable).toBe(false)
    }
    expect(network.listRoutes().routes).toHaveLength(0)
  })
})
