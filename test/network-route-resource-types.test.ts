import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import { createExtensionState } from '../extension/background/state.js'
import { stubTab } from './test-doubles.js'

function createHarness() {
  const state = createExtensionState(57978)
  state.targeting.attachedTabs.add(1)
  const sendCalls: Array<{
    tabId: number
    method: string
    params?: Record<string, unknown> | undefined
  }> = []
  const recordCall = async <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> => {
    sendCalls.push({ tabId, method, params })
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

describe('network route resourceTypes filtering', () => {
  test('routeRequest 归一化 resourceTypes 并存到 route 上', async () => {
    const { network } = createHarness()

    await network.routeRequest(1, '*', { abort: true, resourceTypes: ['image', 'Font'] })

    const listed = network.listRoutes() as {
      routes: Array<{ pattern: string; resourceTypes?: string[] }>
    }
    expect(listed.routes).toHaveLength(1)
    expect(listed.routes[0]?.resourceTypes).toEqual(['Image', 'Font'])
  })

  test('只对匹配资源类型 abort，不匹配类型走 continue 且不影响其他 tab', async () => {
    const { network, sendCalls } = createHarness()

    await network.routeRequest(1, '*', { abort: true, resourceTypes: ['image', 'Font'] })

    await network.handleRequestPaused(1, {
      requestId: 'req-img',
      networkId: 'n-img',
      resourceType: 'Image',
      timestamp: 1,
      request: { url: 'https://example.com/a.png', method: 'GET', headers: {} },
    })
    expect(
      sendCalls.some(
        (call) => call.method === 'Fetch.failRequest' && call.params?.requestId === 'req-img',
      ),
    ).toBe(true)

    await network.handleRequestPaused(1, {
      requestId: 'req-doc',
      networkId: 'n-doc',
      resourceType: 'Document',
      timestamp: 2,
      request: { url: 'https://example.com/index.html', method: 'GET', headers: {} },
    })
    expect(
      sendCalls.some(
        (call) => call.method === 'Fetch.failRequest' && call.params?.requestId === 'req-doc',
      ),
    ).toBe(false)
    expect(
      sendCalls.some(
        (call) => call.method === 'Fetch.continueRequest' && call.params?.requestId === 'req-doc',
      ),
    ).toBe(true)

    await network.handleRequestPaused(2, {
      requestId: 'req-other-tab',
      networkId: 'n-other-tab',
      resourceType: 'Image',
      timestamp: 3,
      request: { url: 'https://example.com/b.png', method: 'GET', headers: {} },
    })
    expect(
      sendCalls.some(
        (call) => call.method === 'Fetch.failRequest' && call.params?.requestId === 'req-other-tab',
      ),
    ).toBe(false)
    expect(
      sendCalls.some(
        (call) =>
          call.method === 'Fetch.continueRequest' && call.params?.requestId === 'req-other-tab',
      ),
    ).toBe(true)
  })

  test('无 resourceTypes 的旧路由对任意资源类型仍然 abort', async () => {
    const { network, sendCalls } = createHarness()

    await network.routeRequest(1, '*', { abort: true })
    await network.handleRequestPaused(1, {
      requestId: 'req-legacy',
      networkId: 'n-legacy',
      resourceType: 'Document',
      timestamp: 1,
      request: { url: 'https://example.com/doc', method: 'GET', headers: {} },
    })

    expect(
      sendCalls.some(
        (call) => call.method === 'Fetch.failRequest' && call.params?.requestId === 'req-legacy',
      ),
    ).toBe(true)
  })

  test('routeRequest 拒绝非法资源类型与缺少 abort/body 的类型过滤', async () => {
    const { network, state } = createHarness()

    await expect(
      network.routeRequest(1, '*', { abort: true, resourceTypes: ['Img'] }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS', retryable: false })
    await expect(network.routeRequest(1, '*', { resourceTypes: ['Image'] })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      retryable: false,
    })
    expect(state.network.routes).toHaveLength(0)
  })
})
