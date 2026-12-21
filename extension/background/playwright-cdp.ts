import {
  readDebuggerSession,
  type CDPArgs,
  type CDPDebuggee,
  type CDPDebuggerSession,
  type CDPParams,
  type CDPResult,
} from '../../src/core/playwright-cdp-types.js'
import { createPlaywrightDomainCoordinator } from './debugger-domains.js'
import { isRecord } from '../../src/core/record.js'
import { PLAYWRIGHT_CDP_START_IDLE_WAIT_TIMEOUT_MS } from '../../src/core/timeouts.js'

interface CdpBridgeMessage {
  type?: string
  id?: string
  runId?: string
  action?: string
  tabId?: number
  method?: string
  params?: unknown
}

interface PlaywrightCdpDependencies {
  getSocket: () => WebSocket | null
  ensureDebuggerAttached: (tabId: number) => Promise<void>
  sendDebuggerSessionCommand: (
    target: CDPDebuggerSession,
    method: string,
    params?: CDPParams,
  ) => Promise<CDPResult>
  refreshInterceptors: (onlyTabId?: number) => Promise<void>
  /** start 前等待该 tab 正在执行的扩展页面命令收尾；等待期间 runs 已登记，新命令由 PAGE_SCRIPT_ACTIVE 拦截 */
  waitForTabCommandsIdle?: (tabId: number, timeoutMs: number) => Promise<void>
  /** CDP 域协调器；缺省用 sendDebuggerSessionCommand 构造共享实现，便于单测注入替身 */
  domainCoordinator?: {
    takeover(tabId: number): Promise<void>
    release(tabId: number): Promise<void>
    forget(tabId: number): void
  }
}

/** 只桥接 Playwright 所需的最小 chrome.* 协议，旧命令仍走原 command router。 */
export function createPlaywrightCdpBridge({
  getSocket,
  ensureDebuggerAttached,
  sendDebuggerSessionCommand,
  refreshInterceptors,
  waitForTabCommandsIdle,
  domainCoordinator,
}: PlaywrightCdpDependencies) {
  const runs = new Map<string, number>()
  /** 已完成 start 接管（Fetch.disable 已下发）的 tab；在此之前 Fetch 事件仍归扩展处理，不能交给尚未就绪的 Playwright */
  const fetchOwnedTabs = new Set<number>()
  const coordinator =
    domainCoordinator ??
    createPlaywrightDomainCoordinator((tabId, method) =>
      sendDebuggerSessionCommand({ tabId }, method, {}),
    )

  function respond(
    socket: WebSocket,
    message: CdpBridgeMessage,
    ok: boolean,
    result?: unknown,
    error?: unknown,
  ) {
    socket.send(
      JSON.stringify({
        type: 'cdp.response',
        id: message.id,
        runId: message.runId,
        ok,
        ...(ok ? { result } : { error: error instanceof Error ? error.message : String(error) }),
      }),
    )
  }

  async function handleMessage(socket: WebSocket, message: CdpBridgeMessage): Promise<boolean> {
    if (message.type !== 'cdp.control' && message.type !== 'cdp.command') return false
    const runId = typeof message.runId === 'string' ? message.runId : ''
    if (!runId) {
      respond(socket, message, false, undefined, new Error('missing CDP runId'))
      return true
    }

    try {
      if (message.type === 'cdp.control') {
        if (message.action === 'start') {
          if (!Number.isInteger(message.tabId) || (message.tabId ?? 0) <= 0) {
            throw new Error('cdp start requires a positive tabId')
          }
          const tabId = message.tabId!
          if ([...runs.values()].includes(tabId)) {
            throw new Error(`tab ${tabId} already has an active Playwright bridge`)
          }
          runs.set(runId, tabId)
          try {
            if (waitForTabCommandsIdle) {
              await waitForTabCommandsIdle(tabId, PLAYWRIGHT_CDP_START_IDLE_WAIT_TIMEOUT_MS)
            }
            // 等待期间 socket 断开触发 clear() 清掉 runs 时不再接管 CDP 域
            if (runs.get(runId) !== tabId) {
              throw new Error('Playwright bridge closed while waiting for tab commands to finish')
            }
            // coordinator 先 Runtime.disable（重置订阅让 Playwright 主世界重放）再 Fetch.disable（独占 Fetch 事件归属）
            await coordinator.takeover(tabId)
            if (runs.get(runId) !== tabId) {
              throw new Error('Playwright bridge closed during CDP domain takeover')
            }
            fetchOwnedTabs.add(tabId)
          } catch (error) {
            runs.delete(runId)
            fetchOwnedTabs.delete(tabId)
            // takeover 成功后 runs 被清时仍需恢复基线域；takeover 内部已恢复且未登记 activeTab 时 release 自动跳过
            await coordinator.release(tabId).catch(() => {})
            // 若失败发生在 Fetch.disable 之后，尽力把旧 route 的 Fetch 状态恢复回来
            await refreshInterceptors(tabId).catch(() => {})
            throw error
          }
          respond(socket, message, true, { tabId })
          return true
        }
        if (message.action === 'stop') {
          const tabId = runs.get(runId)
          const removed = runs.delete(runId)
          if (tabId !== undefined) fetchOwnedTabs.delete(tabId)
          // page.route 依赖存活的 Playwright 客户端；只恢复当前 tab，避免打断其它并行 run。
          // 基线域恢复与 Fetch 恢复互不依赖：都 settle 后才回执，任一失败都显式回 ok:false。
          if (removed && tabId !== undefined) {
            const results = await Promise.allSettled([
              coordinator.release(tabId),
              refreshInterceptors(tabId),
            ])
            const failures = results.flatMap((result) =>
              result.status === 'rejected'
                ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
                : [],
            )
            if (failures.length > 0) {
              throw new Error(
                `failed to restore debugger domains after Playwright stop: ${failures.join('; ')}`,
              )
            }
          }
          respond(socket, message, true, { stopped: removed })
          return true
        }
        throw new Error(`unsupported CDP control action: ${String(message.action)}`)
      }

      const tabId = runs.get(runId)
      if (tabId === undefined) throw new Error('Playwright bridge has not started')
      const params: CDPArgs = Array.isArray(message.params) ? message.params : []
      switch (message.method) {
        case 'chrome.debugger.attach':
          await ensureDebuggerAttached(tabId)
          respond(socket, message, true, {})
          return true
        case 'chrome.debugger.sendCommand': {
          // 逐项索引读取 + 守卫：target 非法时与跨 tab 边界一样拒绝。
          const target = readDebuggerSession(params[0])
          if (target?.tabId !== tabId)
            throw new Error('CDP command crossed the exclusive tab boundary')
          const method = params[1]
          if (typeof method !== 'string') throw new Error('invalid CDP command method')
          const commandParams = isRecord(params[2]) ? params[2] : undefined
          await ensureDebuggerAttached(tabId)
          const result = await sendDebuggerSessionCommand(
            { tabId, ...(target.sessionId ? { sessionId: target.sessionId } : {}) },
            method,
            commandParams,
          )
          respond(socket, message, true, result)
          return true
        }
        case 'chrome.tabs.remove': {
          const targetTabId = params[0]
          if (typeof targetTabId !== 'number' || targetTabId !== tabId)
            throw new Error('cannot remove a tab outside the exclusive run')
          await chrome.tabs.remove(targetTabId)
          respond(socket, message, true, {})
          return true
        }
        default:
          throw new Error(`unsupported Playwright extension command: ${String(message.method)}`)
      }
    } catch (error) {
      respond(socket, message, false, undefined, error)
      return true
    }
  }

  function sendEvent(runId: string, method: string, params: CDPArgs): void {
    const socket = getSocket()
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify({ type: 'cdp.event', runId, method, params }))
  }

  function handleDebuggerEvent(
    source: CDPDebuggerSession,
    method: string,
    params: CDPParams | undefined,
  ): void {
    for (const [runId, tabId] of runs) {
      if (tabId === source.tabId)
        sendEvent(runId, 'chrome.debugger.onEvent', [source, method, params])
    }
  }

  function handleDebuggerDetach(source: CDPDebuggee): void {
    const endedRunIds: string[] = []
    for (const [runId, tabId] of runs) {
      if (tabId === source.tabId) {
        sendEvent(runId, 'chrome.debugger.onDetach', [source, 'canceled'])
        endedRunIds.push(runId)
      }
    }
    // debugger 已断开则桥接不再存活，立即释放独占标记，避免 run 收尾期间挡住页面恢复命令
    for (const runId of endedRunIds) runs.delete(runId)
    if (source.tabId !== undefined) {
      fetchOwnedTabs.delete(source.tabId)
      // 会话已断不能补发 enable 恢复域，只清除 coordinator 的接管记录，避免残留脏 tabId
      coordinator.forget(source.tabId)
    }
  }

  function handleTabRemoved(tabId: number): void {
    const endedRunIds: string[] = []
    for (const [runId, candidate] of runs) {
      if (candidate === tabId) {
        sendEvent(runId, 'chrome.tabs.onRemoved', [tabId, {}])
        endedRunIds.push(runId)
      }
    }
    for (const runId of endedRunIds) runs.delete(runId)
    fetchOwnedTabs.delete(tabId)
    // tab 已关闭无法恢复基线域，只清除 coordinator 的接管记录
    coordinator.forget(tabId)
  }

  /** 命令守卫独占（含 start idle wait 阶段） */
  function ownsTab(tabId: number): boolean {
    return [...runs.values()].includes(tabId)
  }

  /** Fetch 域事件归属：只有 start 完成 Fetch.disable 接管后才为 true */
  function ownsFetch(tabId: number): boolean {
    return fetchOwnedTabs.has(tabId)
  }

  function listActiveTabIds(): number[] {
    return Array.from(new Set(runs.values()))
  }

  function clear(): void {
    fetchOwnedTabs.clear()
    if (!runs.size) return
    // 先记录仍由 bridge 接管的 tab，清空 runs 后异步恢复这些 tab 的基线域与 Fetch，避免残留半接管状态
    const tabIds = Array.from(new Set(runs.values()))
    runs.clear()
    void (async () => {
      await Promise.allSettled([
        ...tabIds.map((tabId) => coordinator.release(tabId)),
        refreshInterceptors(),
      ])
    })().catch(() => {})
  }

  return {
    handleMessage,
    handleDebuggerEvent,
    handleDebuggerDetach,
    handleTabRemoved,
    ownsTab,
    ownsFetch,
    listActiveTabIds,
    clear,
  }
}
