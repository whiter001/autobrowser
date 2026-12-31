import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import { createExtensionState } from '../extension/background/state.js'
import type { NetworkRoute, SendDebuggerCommand } from '../extension/background/types.js'
import { stubTab } from './test-doubles.js'

/**
 * 可控 CDP 替身：按方法（可选按 tab）决定立即返回、抛错、挂起或经由 gate 挂起。
 * 用挂起模拟 Chrome 不回包，配合极短的 debuggerCommandTimeoutMs 验证硬截止，不让测试真等 5 秒。
 */
function createLivenessHarness(
  options: {
    attachedTabs?: number[]
    debuggerCommandTimeoutMs?: number
    handler?: (
      tabId: number,
      method: string,
      params: Record<string, unknown> | undefined,
    ) => Promise<unknown> | undefined
  } = {},
) {
  const state = createExtensionState(57978)
  for (const tabId of options.attachedTabs ?? [1]) state.targeting.attachedTabs.add(tabId)
  const cdpCalls: Array<{
    tabId: number
    method: string
    params?: Record<string, unknown> | undefined
  }> = []
  const send: SendDebuggerCommand = async <TResult = unknown>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<TResult> => {
    cdpCalls.push({ tabId, method, params })
    const custom = options.handler?.(tabId, method, params)
    if (custom) return (await custom) as TResult
    return {} as TResult
  }
  const network = createNetworkDomain({
    state,
    getTargetTab: async (input) => stubTab(typeof input === 'number' ? input : 1),
    sendRawDebuggerCommand: send,
    sendDebuggerCommand: send,
    ...(options.debuggerCommandTimeoutMs !== undefined
      ? { debuggerCommandTimeoutMs: options.debuggerCommandTimeoutMs }
      : {}),
  })
  return { state, network, cdpCalls }
}

function routesOf(network: ReturnType<typeof createNetworkDomain>): NetworkRoute[] {
  return network.listRoutes().routes as NetworkRoute[]
}

describe('network route same-pattern replacement semantics', () => {
  test('同 tab 同 pattern 重复 route 替换旧规则并置于末尾，不同 pattern 与其它 tab 的规则并存', async () => {
    const { network } = createLivenessHarness({ attachedTabs: [1, 2] })

    const first = await network.routeRequest(1, '**/api/user', { body: { v: 1 } })
    await network.routeRequest(1, '**/api/other', { body: { other: true } })
    const second = await network.routeRequest(1, '**/api/user', { body: { v: 2 } })
    await network.routeRequest(2, '**/api/user', { body: { tab2: true } })

    // 同 tab 同 pattern 只剩 1 条且是新的 body；新规则 id 与旧的不同
    const tab1UserRoutes = routesOf(network).filter(
      (route) => route.tabId === 1 && route.pattern === '**/api/user',
    )
    expect(tab1UserRoutes).toHaveLength(1)
    expect(tab1UserRoutes[0]?.id).toBe(second.route.id)
    expect(tab1UserRoutes[0]?.body).toEqual({ v: 2 })
    expect(tab1UserRoutes[0]?.id).not.toBe(first.route.id)

    // 不同 pattern 的规则仍在，且其它 tab 的同 pattern 规则不受影响
    expect(
      routesOf(network).some(
        (route) =>
          route.tabId === 1 && route.pattern === '**/api/other' && route.body !== undefined,
      ),
    ).toBe(true)
    expect(
      routesOf(network).some((route) => route.tabId === 2 && route.pattern === '**/api/user'),
    ).toBe(true)
  })
})

describe('network route liveness', () => {
  test('同 pattern 新 mock 实际生效（fulfill body 为新值）', async () => {
    const { network, cdpCalls } = createLivenessHarness()
    await network.routeRequest(1, '**/api/user', { body: { v: 1 } })
    await network.routeRequest(1, '**/api/user', { body: { v: 2 } })

    await network.handleRequestPaused(1, {
      requestId: 'req-live',
      request: { url: 'https://example.com/api/user', method: 'GET', headers: {} },
    })
    const fulfill = cdpCalls.find(
      (call) => call.method === 'Fetch.fulfillRequest' && call.params?.requestId === 'req-live',
    )
    expect(fulfill).toBeDefined()
    const decoded = JSON.parse(atob(String(fulfill?.params?.body ?? ''))) as { v: number }
    expect(decoded.v).toBe(2)
  })

  test('unroute 对带首尾空白的 pattern 能删到并返回 removedCount/removedIds；删 0 条幂等成功', async () => {
    const { network } = createLivenessHarness()
    const { route } = await network.routeRequest(1, '/api/user', { abort: true })

    const result = await network.unrouteRequest(1, '  /api/user  ')
    expect(result.removedCount).toBe(1)
    expect(result.removedIds).toEqual([route.id])
    expect(result.routes).toHaveLength(0)

    const again = await network.unrouteRequest(1, '/api/user')
    expect(again.removedCount).toBe(0)
    expect(again.removedIds).toEqual([])
    expect(again.routes).toHaveLength(0)
  })

  test('Fetch.enable 永不回包时 routeRequest 在有限时间内 reject 且回滚内存规则', async () => {
    const { state, network } = createLivenessHarness({
      debuggerCommandTimeoutMs: 25,
      handler: (_tabId, method) =>
        method === 'Fetch.enable' ? new Promise<unknown>(() => {}) : undefined,
    })
    const startedAt = Date.now()
    await expect(
      network.routeRequest(1, '/api/user', { body: { ok: true } }),
    ).rejects.toMatchObject({ code: 'NETWORK_INTERCEPTION_REFRESH_FAILED' })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(state.network.routes).toHaveLength(0)
  })

  test('Fetch.disable 永不回包时 unrouteRequest 在有限时间内 reject 且不悬挂', async () => {
    let hangDisable = false
    const { network } = createLivenessHarness({
      debuggerCommandTimeoutMs: 25,
      handler: (_tabId, method) =>
        hangDisable && method === 'Fetch.disable' ? new Promise<unknown>(() => {}) : undefined,
    })
    await network.routeRequest(1, '/api/user', { abort: true })
    hangDisable = true
    const startedAt = Date.now()
    await expect(network.unrouteRequest(1, '/api/user')).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
    })
    expect(Date.now() - startedAt).toBeLessThan(2000)
  })

  test('Fetch.fulfillRequest 永不回包时 handleRequestPaused 不 reject 且兜底 continue', async () => {
    const continueCalls: string[] = []
    const { network } = createLivenessHarnessWithHang({
      hangMethods: new Set(['Fetch.fulfillRequest']),
      recordContinue: continueCalls,
    })
    await network.routeRequest(1, '/api/user', { body: { ok: true } })
    const startedAt = Date.now()
    await expect(
      network.handleRequestPaused(1, {
        requestId: 'req-fulfill-hang',
        request: { url: 'https://example.com/api/user', method: 'GET', headers: {} },
      }),
    ).resolves.toBeUndefined()
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(continueCalls).toContain('req-fulfill-hang')
  })

  test('Fetch.continueRequest 永不回包时 handleRequestPaused 仍不 reject 且尝试兜底 continue', async () => {
    const attempts: string[] = []
    const { network } = createLivenessHarness({
      debuggerCommandTimeoutMs: 20,
      handler: (_tabId, method, params) => {
        if (method !== 'Fetch.continueRequest') return undefined
        attempts.push(String(params?.requestId ?? ''))
        return new Promise<unknown>(() => {})
      },
    })
    const startedAt = Date.now()
    await expect(
      network.handleRequestPaused(1, {
        requestId: 'req-continue-hang',
        request: { url: 'https://example.com/api/none', method: 'GET', headers: {} },
      }),
    ).resolves.toBeUndefined()
    expect(Date.now() - startedAt).toBeLessThan(2000)
    // 主路径一次 + 兜底一次
    expect(attempts.length).toBeGreaterThanOrEqual(2)
    expect(attempts.every((id) => id === 'req-continue-hang')).toBe(true)
  })

  test('routeRequest 失败回滚不覆盖并发期间其它 tab 新增的 route', async () => {
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let enteredGate!: () => void
    const gateEntered = new Promise<void>((resolve) => {
      enteredGate = resolve
    })
    const { state, network } = createLivenessHarness({
      attachedTabs: [1, 2],
      handler: (tabId, method) => {
        if (method === 'Fetch.enable' && tabId === 1) {
          enteredGate()
          return gate.then(() => {
            throw new Error('Fetch.enable failed on tab 1')
          })
        }
        return undefined
      },
    })
    const pendingRoute = network.routeRequest(1, '/api/user', { body: { ok: true } })
    await gateEntered
    // tab 1 的 Fetch.enable 挂起期间，tab 2 并发成功新增了规则
    await network.routeRequest(2, '/api/other', { body: { tab2: true } })
    releaseGate()
    await expect(pendingRoute).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
    })
    expect(state.network.routes).toHaveLength(1)
    expect(state.network.routes[0]).toMatchObject({ tabId: 2, pattern: '/api/other' })
  })

  test('routeRequest 失败回滚在无并发变更时还原被替换的旧规则', async () => {
    let failEnable = false
    const { state, network } = createLivenessHarness({
      handler: (_tabId, method) => {
        if (failEnable && method === 'Fetch.enable') {
          return Promise.reject(new Error('Fetch.enable failed'))
        }
        return undefined
      },
    })
    await network.routeRequest(1, '/api/user', { body: { v: 1 } })
    failEnable = true
    await expect(network.routeRequest(1, '/api/user', { body: { v: 2 } })).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
    })
    expect(state.network.routes).toHaveLength(1)
    expect(state.network.routes[0]).toMatchObject({
      tabId: 1,
      pattern: '/api/user',
      body: { v: 1 },
    })
  })

  test('目标 tab 未 attach 时 routeRequest 报错不假装成功；unrouteRequest 仍能清理内存路由', async () => {
    const { state, network, cdpCalls } = createLivenessHarness({ attachedTabs: [] })
    await expect(network.routeRequest(1, '/api/user', { abort: true })).rejects.toMatchObject({
      code: 'NETWORK_INTERCEPTION_REFRESH_FAILED',
      retryable: true,
      details: { tabId: 1, reason: 'tab_not_attached' },
    })
    expect(state.network.routes).toHaveLength(0)
    expect(cdpCalls.some((call) => call.method.startsWith('Fetch.'))).toBe(false)

    // attach 后正常 route，再 detach 模拟 tab 关闭：unroute 必须仍能清理内存路由且不报错
    state.targeting.attachedTabs.add(1)
    await network.routeRequest(1, '/api/user', { abort: true })
    state.targeting.attachedTabs.delete(1)
    const removed = await network.unrouteRequest(1, '/api/user')
    expect(removed.removedCount).toBe(1)
    expect(state.network.routes).toHaveLength(0)
  })
})

/** fulfill 挂起场景的专用替身：记录 continue 调用但不让 continue 挂起 */
function createLivenessHarnessWithHang(options: {
  hangMethods: Set<string>
  recordContinue: string[]
}) {
  return createLivenessHarness({
    debuggerCommandTimeoutMs: 25,
    handler: (_tabId, method, params) => {
      if (options.hangMethods.has(method)) return new Promise<unknown>(() => {})
      if (method === 'Fetch.continueRequest') {
        options.recordContinue.push(String(params?.requestId ?? ''))
      }
      return undefined
    },
  })
}
