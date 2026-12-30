import { clearRemovedTabId } from '../../src/core/tab-selection.js'
import { toForeignExtensionFrameError } from './debugger-attach-error.js'
import {
  bumpNetworkEpoch,
  clearRemovedPageEpoch,
  clearRemovedTabHandle,
  clearSelectedFrame,
  createStaleTabHandleError,
  invalidatePageRefs,
} from './targeting.js'
import type { ExtensionState } from './types.js'

interface TabSessionDependencies {
  state: ExtensionState
  attach: (target: { tabId: number }, requiredVersion: string) => Promise<void>
  detach: (target: { tabId: number }) => Promise<void>
  onAttached: (tabId: number) => Promise<void>
  clearFrameContext: (tabId: number) => void
  /** 查询浏览器侧当前 tab 是否仍处于 debugger attached（用于核对 onDetach 事件是否针对已换代的新会话） */
  isTargetAttached?: (tabId: number) => Promise<boolean>
}

interface TabSessionRecord {
  attachPromise: Promise<void> | null
  disposed: boolean
  /** 当前有效会话归属的 attach 尝试令牌；成功建立后保留到 detach/dispose，供迟到的旧尝试识别自己不再拥有会话 */
  ownerToken: object | null
  /** 浏览器侧 chrome.debugger.attach 已完成（onAttached 可能仍在进行）；用于区分新 attach 是否已在途但未完成 */
  cdpAttached: boolean
}

/** 每个 tab 的 CDP 生命周期唯一所有者；全局 target/handle 清理由 dispose 一并收口。 */
export function createTabSessionRegistry({
  state,
  attach,
  detach,
  onAttached,
  clearFrameContext,
  isTargetAttached,
}: TabSessionDependencies) {
  const sessions = new Map<number, TabSessionRecord>()
  const pendingReconciles = new Map<number, Promise<void>>()

  function getSession(tabId: number): TabSessionRecord {
    let session = sessions.get(tabId)
    if (!session) {
      session = {
        attachPromise: null,
        disposed: false,
        ownerToken: null,
        cdpAttached: false,
      }
      sessions.set(tabId, session)
    }
    return session
  }

  async function ensureAttached(tabId: number): Promise<void> {
    // 刚收到 onDetach 正在核对浏览器真实状态时先等核对完成，避免把已断开但仍挂着 attachedTabs 的会话当真
    while (pendingReconciles.has(tabId)) {
      const pending = pendingReconciles.get(tabId)
      if (!pending) break
      await pending
    }
    if (state.targeting.attachedTabs.has(tabId)) return
    const session = getSession(tabId)
    if (session.disposed) throw createStaleTabHandleError(tabId)
    if (session.attachPromise) return await session.attachPromise

    const token = {}
    session.ownerToken = token
    const handleStaleAttempt = async (): Promise<never> => {
      // 新尝试已接管会话（ownerToken 属于别人）时绝不碰它的 attachedTabs 或底层 debugger；
      // 只有无人认领（被 detachDebugger/handleDetach 作废）或 dispose 时才补偿清理迟到的孤儿连接。
      if (session.ownerToken !== null && session.ownerToken !== token) {
        throw createStaleTabHandleError(tabId)
      }
      if (session.ownerToken === token) session.ownerToken = null
      state.targeting.attachedTabs.delete(tabId)
      session.cdpAttached = false
      await detach({ tabId }).catch(() => {})
      throw createStaleTabHandleError(tabId)
    }

    const pendingAttach = (async () => {
      try {
        await attach({ tabId }, '1.3')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('already attached')) throw toForeignExtensionFrameError(error)
      }
      if (session.disposed || session.ownerToken !== token) {
        return await handleStaleAttempt()
      }
      session.cdpAttached = true
      state.targeting.attachedTabs.add(tabId)
      try {
        await onAttached(tabId)
      } catch (error) {
        // 仅本次尝试仍拥有会话时回滚就绪标记；已被 detachDebugger / 新尝试接管时不能碰别人的状态
        if (session.ownerToken === token) {
          state.targeting.attachedTabs.delete(tabId)
          session.cdpAttached = false
          session.ownerToken = null
          // 不 await：detach 卡死也不能阻塞原始初始化错误抛出，也不能让下一次 ensureAttached 永久等待
          void detach({ tabId }).catch(() => {})
        }
        throw error
      }
      // 初始化期间若被外部 detach / 超时恢复作废，不能让残留的 attachedTabs 冒充已就绪
      if (session.disposed || session.ownerToken !== token) {
        return await handleStaleAttempt()
      }
    })()
    session.attachPromise = pendingAttach
    try {
      await pendingAttach
    } finally {
      if (session.attachPromise === pendingAttach) session.attachPromise = null
      // 未完成建立的失败尝试释放自己的令牌；已成功建立的会话保留 ownerToken 供迟到旧尝试判归属
      if (session.ownerToken === token && !state.targeting.attachedTabs.has(tabId)) {
        session.ownerToken = null
        session.cdpAttached = false
      }
    }
  }

  async function detachDebugger(tabId: number): Promise<void> {
    const session = sessions.get(tabId)
    const hadPendingAttach = Boolean(session?.attachPromise)
    // 同步作废在途 attach 并释放 attachPromise 占位：卡在 chrome.debugger.attach 时它尚未进 attachedTabs，
    // 若不主动清理，后续 ensureAttached 会一直 await 同一个永不完成的 promise，tab 永远无法恢复。
    // 迟到完成的旧 attach 因 ownerToken 失效会自行退出；若期间已有新尝试接管则不会干扰新会话。
    if (session) {
      session.ownerToken = null
      session.attachPromise = null
      session.cdpAttached = false
    }
    if (!state.targeting.attachedTabs.has(tabId) && !hadPendingAttach) return
    state.targeting.attachedTabs.delete(tabId)
    try {
      await detach({ tabId })
    } catch (error) {
      console.warn('failed to detach debugger from tab', tabId, error)
    }
  }

  /**
   * 不靠 onDetach 与 detach 调用的先后顺序或事件计数（浏览器事件可能迟到、乱序或丢失）：
   * 收到 onDetach 时查询浏览器当前真实 attach 状态，并用 ownerToken 快照确认期间没有发生新状态变更。
   */
  async function reconcileDetachedTab(tabId: number): Promise<void> {
    const session = sessions.get(tabId)
    // cdpAttached=false 时 attachedTabs 必然也为 false：没有已建立会话要清理，在途新 attach 由自己收尾，绝不插手
    if (!session || !session.cdpAttached) return
    const observedToken = session.ownerToken
    const observedAttachedFlag = state.targeting.attachedTabs.has(tabId)
    let stillAttached = false
    try {
      stillAttached = isTargetAttached ? await isTargetAttached(tabId) : false
    } catch {
      stillAttached = false
    }
    // getTargets 是调用时刻的快照：查询前后任一字段有变（含同一次 attach 在查询中途完成 false→true）都不应用旧结论覆盖
    if (
      sessions.get(tabId) !== session ||
      !session.cdpAttached ||
      session.ownerToken !== observedToken ||
      state.targeting.attachedTabs.has(tabId) !== observedAttachedFlag
    ) {
      return
    }
    // 浏览器侧 debugger 仍 attached：说明这条 onDetach 属于旧会话，当前 attachedTabs 原样保留
    if (stillAttached) return

    state.targeting.attachedTabs.delete(tabId)
    session.cdpAttached = false
    session.ownerToken = null
    session.attachPromise = null
  }

  function handleDetach(tabId: number): void {
    const task = reconcileDetachedTab(tabId)
      .catch((error: unknown) => {
        console.warn('failed to reconcile detached tab state', tabId, error)
      })
      .finally(() => {
        if (pendingReconciles.get(tabId) === task) pendingReconciles.delete(tabId)
      })
    pendingReconciles.set(tabId, task)
  }

  function invalidatePage(tabId: number, crossDocument = true): void {
    invalidatePageRefs(state, tabId)
    clearFrameContext(tabId)
    // 只有主框架跨文档导航/刷新才推进 networkEpoch：SPA 路由切换仍让 pageEpoch/元素引用失效，
    // 但不把刚抓到的请求藏到旧代次
    if (crossDocument) bumpNetworkEpoch(state, tabId)
  }

  function dispose(tabId: number): void {
    const session = sessions.get(tabId)
    if (session) {
      session.disposed = true
      session.ownerToken = null
      session.cdpAttached = false
    }
    sessions.delete(tabId)
    clearSelectedFrame(state, tabId)
    state.targeting.targetTabId = clearRemovedTabId(state.targeting.targetTabId, tabId)
    clearRemovedTabHandle(state, tabId)
    clearRemovedPageEpoch(state, tabId)
    state.session.dialogs.delete(tabId)
    state.session.emulation.delete(tabId)
    state.session.mediaEmulation.delete(tabId)
    clearFrameContext(tabId)
  }

  return { ensureAttached, detachDebugger, handleDetach, invalidatePage, dispose }
}
