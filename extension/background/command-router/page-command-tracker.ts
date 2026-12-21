import { createCodedError } from '../errors.js'

/**
 * 页面命令执行计数与 idle 等待者的唯一归属模块。
 *
 * Playwright bridge 在接管 CDP 域前调用 waitForTabCommandsIdle，依赖「某 tab 是否还有在途
 * 扩展页面命令」这一事实；计数与等待者必须放在同一处，否则释放与唤醒会各看一份副本，
 * 出现计数已归零却没人唤醒等待者（或反之）的分叉。
 */
export function createPageCommandTracker() {
  const activePageCommandCounts = new Map<number, number>()
  const pageCommandIdleWaiters = new Map<number, Set<() => void>>()

  /**
   * 记录本命令占用的页面 tab，返回释放函数（幂等）。
   * 调用方在 guard 的同步检查之后立刻调用，保证「guard 通过 → 计数递增」之间没有 await 窗口。
   */
  function beginPageCommandExecutions(tabIds: readonly number[]): () => void {
    const uniqueTabIds = Array.from(new Set(tabIds))
    for (const tabId of uniqueTabIds) {
      activePageCommandCounts.set(tabId, (activePageCommandCounts.get(tabId) ?? 0) + 1)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const tabId of uniqueTabIds) {
        const remaining = (activePageCommandCounts.get(tabId) ?? 1) - 1
        if (remaining > 0) {
          activePageCommandCounts.set(tabId, remaining)
          continue
        }
        activePageCommandCounts.delete(tabId)
        const waiters = pageCommandIdleWaiters.get(tabId)
        if (!waiters) continue
        pageCommandIdleWaiters.delete(tabId)
        for (const resolve of waiters) resolve()
      }
    }
  }

  /** 供 Playwright bridge start 在接管 CDP 域前等待该 tab 当前在途的扩展页面命令收尾 */
  async function waitForTabCommandsIdle(tabId: number, timeoutMs: number): Promise<void> {
    const deadlineMs = Date.now() + timeoutMs
    while (true) {
      // 先跑一个宏任务节拍：batch 前一步骤结束与下一步骤同步进入执行计数之间不会插进 idle 判定
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (!activePageCommandCounts.has(tabId)) return
      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        throw createCodedError(
          `timed out waiting for running commands on tab ${tabId} before starting a Playwright script`,
          'PLAYWRIGHT_SCRIPT_TIMEOUT',
          {
            retryable: true,
            suggestedAction:
              "Check running commands with 'command list', wait for them to finish or close the tab, then retry run.",
            details: { tabId },
          },
        )
      }
      await new Promise<void>((resolve) => {
        const waiters = pageCommandIdleWaiters.get(tabId) ?? new Set<() => void>()
        const removeWaiter = () => {
          waiters.delete(onIdle)
          if (waiters.size === 0) pageCommandIdleWaiters.delete(tabId)
        }
        const timer = setTimeout(() => {
          removeWaiter()
          resolve()
        }, remainingMs)
        const onIdle = () => {
          clearTimeout(timer)
          removeWaiter()
          resolve()
        }
        waiters.add(onIdle)
        pageCommandIdleWaiters.set(tabId, waiters)
      })
    }
  }

  return { beginPageCommandExecutions, waitForTabCommandsIdle }
}
