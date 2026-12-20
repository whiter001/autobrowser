import { describe, expect, test } from 'bun:test'
import {
  enableDebuggerDomains,
  REQUIRED_DEBUGGER_DOMAINS,
} from '../extension/background/debugger-domains.js'

describe('debugger domain bootstrap', () => {
  test('enables every required domain and resolves when all succeed', async () => {
    const methods: string[] = []
    await expect(
      enableDebuggerDomains(7, async (method) => {
        methods.push(method)
        return {}
      }),
    ).resolves.toBeUndefined()
    expect(methods).toEqual(REQUIRED_DEBUGGER_DOMAINS.map((domain) => `${domain}.enable`))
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
    expect(attempted.size).toBe(REQUIRED_DEBUGGER_DOMAINS.length)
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
