import { describe, expect, test } from 'bun:test'
import {
  createPlaywrightDomainCoordinator,
  enableDebuggerDomains,
  REQUIRED_DEBUGGER_DOMAINS,
} from '../extension/background/debugger-domains.js'
import { NETWORK_ENABLE_PARAMS } from '../extension/background/network-enable-params.js'

describe('debugger domain bootstrap', () => {
  test('enables every required domain, passing buffer params only to Network.enable', async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    await expect(
      enableDebuggerDomains(7, async (method, params) => {
        calls.push(params === undefined ? { method } : { method, params })
        return {}
      }),
    ).resolves.toBeUndefined()
    expect(calls.map((call) => call.method)).toEqual(
      [...REQUIRED_DEBUGGER_DOMAINS, 'Log'].map((domain) => `${domain}.enable`),
    )
    expect(calls.find((call) => call.method === 'Network.enable')?.params).toEqual(
      NETWORK_ENABLE_PARAMS,
    )
    for (const domain of REQUIRED_DEBUGGER_DOMAINS.filter((name) => name !== 'Network')) {
      expect(calls.find((call) => call.method === `${domain}.enable`)).not.toHaveProperty('params')
    }
  })

  test('waits for late failures before throwing DEBUGGER_DOMAIN_INIT_FAILED', async () => {
    let releaseLate!: () => void
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve
    })
    let pageSettled = false
    const attempted = new Set<string>()
    const pending = enableDebuggerDomains(7, async (method) => {
      attempted.add(method)
      if (method === 'Console.enable') throw new Error('console unavailable')
      if (method === 'Network.enable') {
        await lateGate
        throw new Error('network rejected late')
      }
      if (method === 'Page.enable') pageSettled = true
      return {}
    })

    // 早失败不能提前抛错：必须等晚失败也 settle，避免其余 enable 请求在 detach 途中继续飞行
    const earlyOutcome = await Promise.race([
      pending.then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 20)),
    ])
    expect(earlyOutcome).toBe('pending')
    // 必需域 + best-effort 的 Log 域
    expect(attempted.size).toBe(REQUIRED_DEBUGGER_DOMAINS.length + 1)
    expect(pageSettled || attempted.has('Page.enable')).toBe(true)

    releaseLate()
    let failure: unknown
    try {
      await pending
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: 'DEBUGGER_DOMAIN_INIT_FAILED',
      retryable: true,
      details: { tabId: 7, failedDomains: ['Console', 'Network'] },
    })
    const message = (failure as Error).message
    expect(message).toContain('Console')
    expect(message).toContain('console unavailable')
    expect(message).toContain('Network')
    expect(message).toContain('network rejected late')
  })
})

describe('Playwright domain coordinator', () => {
  test('release forwards Network buffer params through the coordinator send callback', async () => {
    const calls: Array<{ tabId: number; method: string; params?: Record<string, unknown> }> = []
    const coordinator = createPlaywrightDomainCoordinator(async (tabId, method, params) => {
      calls.push(params === undefined ? { tabId, method } : { tabId, method, params })
      return {}
    })

    await coordinator.takeover(7)
    calls.length = 0
    await coordinator.release(7)

    expect(calls.find((call) => call.method === 'Network.enable')?.params).toEqual(
      NETWORK_ENABLE_PARAMS,
    )
    for (const domain of REQUIRED_DEBUGGER_DOMAINS.filter((name) => name !== 'Network')) {
      expect(calls.find((call) => call.method === `${domain}.enable`)).not.toHaveProperty('params')
    }
  })

  test('takeover disables Runtime then Fetch and release re-enables baseline domains', async () => {
    const calls: Array<{ tabId: number; method: string }> = []
    const coordinator = createPlaywrightDomainCoordinator(async (tabId, method) => {
      calls.push({ tabId, method })
      return {}
    })

    // 未 takeover 的 tab release 是 no-op，不能向会话凭空发 enable
    await coordinator.release(9)
    expect(calls).toEqual([])

    await coordinator.takeover(7)
    expect(calls).toEqual([
      { tabId: 7, method: 'Runtime.disable' },
      { tabId: 7, method: 'Fetch.disable' },
    ])

    calls.length = 0
    await coordinator.release(7)
    expect(calls).toEqual(
      [...REQUIRED_DEBUGGER_DOMAINS, 'Log'].map((domain) => ({
        tabId: 7,
        method: `${domain}.enable`,
      })),
    )
    expect(calls).toContainEqual({ tabId: 7, method: 'Runtime.enable' })

    // release 幂等：成功后再次调用不再重复恢复
    calls.length = 0
    await coordinator.release(7)
    expect(calls).toEqual([])
  })

  test('takeover restores baseline domains on mid-takeover failure and rethrows the original error', async () => {
    const calls: string[] = []
    const takeoverError = new Error('Fetch.disable failed')
    const coordinator = createPlaywrightDomainCoordinator(async (_tabId, method) => {
      calls.push(method)
      if (method === 'Fetch.disable') throw takeoverError
      if (method === 'Console.enable') throw new Error('console recovery failed')
      return {}
    })

    let caught: unknown
    try {
      await coordinator.takeover(7)
    } catch (error) {
      caught = error
    }
    // 恢复失败不能盖住原始 takeover 错误
    expect(caught).toBe(takeoverError)
    expect(calls).toEqual([
      'Runtime.disable',
      'Fetch.disable',
      'Runtime.enable',
      'Console.enable',
      'Network.enable',
      'Page.enable',
      'Log.enable',
    ])
    // 失败的 takeover 不登记 active tab，后续 release 不再向会话重发 enable
    calls.length = 0
    await coordinator.release(7)
    expect(calls).toEqual([])
  })

  test('release rejects with DEBUGGER_DOMAIN_INIT_FAILED when a baseline domain fails to restore', async () => {
    const calls: string[] = []
    const coordinator = createPlaywrightDomainCoordinator(async (_tabId, method) => {
      calls.push(method)
      if (method === 'Network.enable') throw new Error('network down')
      return {}
    })

    await coordinator.takeover(7)
    calls.length = 0
    let caught: unknown
    try {
      await coordinator.release(7)
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'DEBUGGER_DOMAIN_INIT_FAILED',
      retryable: true,
      details: { tabId: 7, failedDomains: ['Network'] },
    })
    expect(calls).toEqual([
      'Runtime.enable',
      'Console.enable',
      'Network.enable',
      'Page.enable',
      'Log.enable',
    ])
    // 恢复失败后仍清理 active 状态，重复 release 变成 no-op
    calls.length = 0
    await coordinator.release(7)
    expect(calls).toEqual([])
  })

  test('forget clears takeover state without sending CDP commands and allows later takeover', async () => {
    const calls: Array<{ tabId: number; method: string }> = []
    const coordinator = createPlaywrightDomainCoordinator(async (tabId, method) => {
      calls.push({ tabId, method })
      return {}
    })

    await coordinator.takeover(7)
    calls.length = 0

    // detach/tab 移除后会话已不可用：forget 只清本地记录，不能向死会话发 enable；重复调用无副作用
    coordinator.forget(7)
    coordinator.forget(7)
    expect(calls).toEqual([])
    await coordinator.release(7)
    expect(calls).toEqual([])

    // 清理后该 tab 重新 takeover/release 仍按正常接管周期恢复基线域
    calls.length = 0
    await coordinator.takeover(7)
    await coordinator.release(7)
    expect(calls).toEqual([
      { tabId: 7, method: 'Runtime.disable' },
      { tabId: 7, method: 'Fetch.disable' },
      ...[...REQUIRED_DEBUGGER_DOMAINS, 'Log'].map((domain) => ({
        tabId: 7,
        method: `${domain}.enable`,
      })),
    ])
  })
})
