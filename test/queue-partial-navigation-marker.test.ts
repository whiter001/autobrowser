import { describe, expect, test } from 'bun:test'
import { createCommandQueue } from '../extension/background/command-queue.js'

describe('command queue partial navigation marker', () => {
  test('completed partial 只记导航标记与短 errorText 而不存完整 result，普通完成形状不变', async () => {
    const writes: Array<Record<string, unknown>> = []
    const queue = createCommandQueue({
      storage: {
        get: async () => ({}),
        set: async (items) => {
          writes.push(items)
        },
      },
    })
    await queue.ready()

    const bigResult = {
      outcome: 'partial',
      committed: false,
      navigationError: 'net::ERR_PROXY_CONNECTION_FAILED',
      dataUrl: 'x'.repeat(50_000),
    }
    const result = await queue.enqueue('tab:1', async () => bigResult, {
      id: 'nav-partial-1',
      command: 'goto',
    })
    expect(result).toBe(bigResult)

    const entry = queue.list().find((item) => item.id === 'nav-partial-1')
    expect(entry?.state).toBe('completed')
    expect(entry?.navigationUncommitted).toBe(true)
    expect(entry?.navigationError).toBe('net::ERR_PROXY_CONNECTION_FAILED')
    expect(entry).not.toHaveProperty('result')

    // 持久化写盘里同样只有小标记、不含 5 万字节的结果载荷
    const lastWrite = writes.at(-1) || {}
    expect(JSON.stringify(lastWrite)).not.toContain('x'.repeat(500))

    await queue.enqueue('tab:1', async () => ({ okValue: 1 }), { id: 'plain-1', command: 'eval' })
    const plainEntry = queue.list().find((item) => item.id === 'plain-1')
    expect(plainEntry).not.toHaveProperty('navigationUncommitted')
  })
})
