import { describe, expect, test } from 'bun:test'
import {
  cancelPageCancellation,
  cleanupPageCancellation,
  installPageCancellation,
  sleepWithPageCancellation,
  throwIfPageCancelled,
} from '../extension/background/page-cancellation-helper.js'

const REGISTRY_KEY = '__autobrowserPageCancellationRegistry'

function registry(): unknown {
  return (globalThis as Record<string, unknown>)[REGISTRY_KEY]
}

describe('page cancellation helper', () => {
  test('正常 sleep 到期完成，cleanup 可重复且空 registry 删除全局键', async () => {
    installPageCancellation('normal')
    await sleepWithPageCancellation('normal', 1)
    expect(() => throwIfPageCancelled('normal')).not.toThrow()

    cleanupPageCancellation('normal')
    cleanupPageCancellation('normal')
    expect(registry()).toBeUndefined()
  })

  test('cancel 立即唤醒长 sleep、清 timer，重复 cancel 安全', async () => {
    installPageCancellation('cancelled')
    const sleeping = sleepWithPageCancellation('cancelled', 60_000)
    const startedAt = Date.now()

    cancelPageCancellation('cancelled')
    cancelPageCancellation('cancelled')

    await expect(sleeping).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(Date.now() - startedAt).toBeLessThan(100)
    expect(() => throwIfPageCancelled('cancelled')).toThrow()
    cleanupPageCancellation('cancelled')
    expect(registry()).toBeUndefined()
  })

  test('不同 operationId 的取消与清理互不影响', async () => {
    installPageCancellation('first')
    installPageCancellation('second')
    const first = sleepWithPageCancellation('first', 60_000)
    const second = sleepWithPageCancellation('second', 5)

    cancelPageCancellation('first')
    await expect(first).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await expect(second).resolves.toBeUndefined()
    expect(() => throwIfPageCancelled('second')).not.toThrow()

    cleanupPageCancellation('first')
    expect(registry()).toBeDefined()
    cleanupPageCancellation('second')
    expect(registry()).toBeUndefined()
  })

  test('install 前对未知 ID cancel 是 no-op，不留 tombstone 或全局 registry', async () => {
    cancelPageCancellation('not-installed')
    expect(registry()).toBeUndefined()

    installPageCancellation('not-installed')
    await expect(sleepWithPageCancellation('not-installed', 1)).resolves.toBeUndefined()
    cleanupPageCancellation('not-installed')
    expect(registry()).toBeUndefined()
  })

  test('cleanup 也会唤醒该 ID 的遗留 sleep，但不误伤其它 ID', async () => {
    installPageCancellation('cleanup')
    installPageCancellation('survivor')
    const sleeping = sleepWithPageCancellation('cleanup', 60_000)
    let survivorSettled = false
    const survivor = sleepWithPageCancellation('survivor', 5).then(() => {
      survivorSettled = true
    })

    cleanupPageCancellation('cleanup')
    cleanupPageCancellation('cleanup')
    await expect(sleeping).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(survivorSettled).toBe(false)
    await survivor
    cleanupPageCancellation('survivor')
    expect(registry()).toBeUndefined()
  })
})
