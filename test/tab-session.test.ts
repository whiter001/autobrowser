import { describe, expect, test } from 'bun:test'
import { createExtensionState } from '../extension/background/state.js'
import { createTabSessionRegistry } from '../extension/background/tab-session.js'
import { getNetworkEpoch, getPageEpoch } from '../extension/background/targeting.js'

function createHarness() {
  const state = createExtensionState(57978)
  const clearedFrames: number[] = []
  let attachCount = 0
  let initializedCount = 0
  let releaseAttach!: () => void
  const attachGate = new Promise<void>((resolve) => {
    releaseAttach = resolve
  })
  const registry = createTabSessionRegistry({
    state,
    attach: async () => {
      attachCount += 1
      await attachGate
    },
    detach: async () => {},
    onAttached: async () => {
      initializedCount += 1
    },
    clearFrameContext: (tabId) => clearedFrames.push(tabId),
  })
  return {
    state,
    registry,
    clearedFrames,
    releaseAttach: () => releaseAttach(),
    counts: () => ({ attachCount, initializedCount }),
  }
}

describe('tab session lifecycle', () => {
  test('deduplicates concurrent attach and initialization', async () => {
    const h = createHarness()
    const first = h.registry.ensureAttached(7)
    const second = h.registry.ensureAttached(7)
    h.releaseAttach()
    await Promise.all([first, second])

    expect(h.counts()).toEqual({ attachCount: 1, initializedCount: 1 })
    expect(h.state.targeting.attachedTabs.has(7)).toBe(true)
    await h.registry.ensureAttached(7)
    expect(h.counts()).toEqual({ attachCount: 1, initializedCount: 1 })
  })

  test('navigation invalidates refs, selected frame and isolated worlds together', () => {
    const h = createHarness()
    h.state.targeting.selectedFrames.set(7, '#child')
    const initialEpoch = h.state.targeting.pageEpochs.get(7) || 1

    h.registry.invalidatePage(7)

    expect(h.state.targeting.pageEpochs.get(7)).toBe(initialEpoch + 1)
    expect(h.state.targeting.selectedFrames.has(7)).toBe(false)
    expect(h.clearedFrames).toEqual([7])
  })

  test('navigatedWithinDocument invalidates element refs but keeps networkEpoch', () => {
    const h = createHarness()
    const initialPageEpoch = getPageEpoch(h.state, 7)
    const initialNetworkEpoch = getNetworkEpoch(h.state, 7)

    h.registry.invalidatePage(7, false)

    expect(getPageEpoch(h.state, 7)).toBe(initialPageEpoch + 1)
    expect(getNetworkEpoch(h.state, 7)).toBe(initialNetworkEpoch)
    expect(h.clearedFrames).toEqual([7])

    // 跨文档导航（默认 crossDocument=true）才同时推进 networkEpoch
    h.registry.invalidatePage(7, true)
    expect(getPageEpoch(h.state, 7)).toBe(initialPageEpoch + 2)
    expect(getNetworkEpoch(h.state, 7)).toBe(initialNetworkEpoch + 1)
  })

  test('dispose clears all per-tab runtime state', () => {
    const h = createHarness()
    h.state.targeting.targetTabId = 7
    h.state.targeting.selectedFrames.set(7, '#child')
    h.state.targeting.pageEpochs.set(7, 3)
    h.state.targeting.networkEpochs?.set(7, 3)
    h.state.session.dialogs.set(7, {
      open: true,
      type: 'confirm',
      message: 'continue?',
      defaultPrompt: '',
      url: null,
      openedAt: new Date().toISOString(),
    })
    h.state.session.emulation.set(7, { offline: true })
    h.state.session.mediaEmulation.set(7, { media: 'dark', features: {} })
    h.state.targeting.tabHandles.set(7, 't7')
    h.state.targeting.tabIdsByHandle.set('t7', 7)

    h.registry.dispose(7)

    expect(h.state.targeting.targetTabId).toBeNull()
    expect(h.state.targeting.selectedFrames.has(7)).toBe(false)
    expect(h.state.targeting.pageEpochs.has(7)).toBe(false)
    expect(h.state.targeting.networkEpochs?.has(7)).toBe(false)
    expect(h.state.targeting.tabHandles.has(7)).toBe(false)
    expect(h.state.targeting.tabIdsByHandle.has('t7')).toBe(false)
    expect(h.state.session.dialogs.has(7)).toBe(false)
    expect(h.state.session.emulation.has(7)).toBe(false)
    expect(h.state.session.mediaEmulation.has(7)).toBe(false)
    expect(h.clearedFrames).toEqual([7])
  })

  test('foreign extension frame attach refusal becomes a coded retryable error', async () => {
    const state = createExtensionState(57978)
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        throw new Error('Cannot access a chrome-extension:// URL of different extension')
      },
      detach: async () => {},
      onAttached: async () => {},
      clearFrameContext: () => {},
    })

    await expect(registry.ensureAttached(7)).rejects.toMatchObject({
      code: 'DEBUGGER_ATTACH_BLOCKED',
      retryable: true,
      details: { chromeError: 'Cannot access a chrome-extension:// URL of different extension' },
    })
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
  })

  test('other attach failures keep the original error', async () => {
    const state = createExtensionState(57978)
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        throw new Error('No tab with given id')
      },
      detach: async () => {},
      onAttached: async () => {},
      clearFrameContext: () => {},
    })

    await expect(registry.ensureAttached(7)).rejects.toThrow('No tab with given id')
  })

  test('an attach finishing after dispose cannot resurrect the tab', async () => {
    const h = createHarness()
    const pending = h.registry.ensureAttached(7)
    h.registry.dispose(7)
    h.releaseAttach()

    await expect(pending).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    expect(h.state.targeting.attachedTabs.has(7)).toBe(false)
  })
})

describe('tab session attach timeout and late completion recovery', () => {
  test('detachDebugger during a hung attach releases the slot and ignores late completion after a new attach', async () => {
    const state = createExtensionState(57978)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let attachCalls = 0
    let detachCalls = 0
    let initCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        attachCalls += 1
        if (attachCalls === 1) await firstGate
      },
      detach: async () => {
        detachCalls += 1
      },
      onAttached: async () => {
        initCalls += 1
      },
      clearFrameContext: () => {},
    })

    const stuck = registry.ensureAttached(7)
    expect(attachCalls).toBe(1)
    await registry.detachDebugger(7)
    expect(detachCalls).toBe(1)
    expect(state.targeting.attachedTabs.has(7)).toBe(false)

    // 新的 attach 不再 await 第一次卡死的 promise，可以独立完成初始化
    await registry.ensureAttached(7)
    expect(attachCalls).toBe(2)
    expect(initCalls).toBe(1)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)

    // 第一次迟到的 attach 完成时已不属于当前 ownerToken，不能拆掉新会话
    releaseFirst()
    await expect(stuck).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
    expect(detachCalls).toBe(1)
    expect(initCalls).toBe(1)
  })

  test('a late hung attach with no newer attempt cleans itself up without resurrecting attachedTabs', async () => {
    const state = createExtensionState(57978)
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let attachCalls = 0
    let detachCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        attachCalls += 1
        if (attachCalls === 1) await firstGate
      },
      detach: async () => {
        detachCalls += 1
      },
      onAttached: async () => {},
      clearFrameContext: () => {},
    })

    const stuck = registry.ensureAttached(7)
    await registry.detachDebugger(7)
    releaseFirst()
    await expect(stuck).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
    // 一次是 detachDebugger 主动 detach，一次是迟到孤儿 attach 的补偿 detach
    expect(detachCalls).toBe(2)
  })

  test('external onDetach during onAttached initialization cannot leave stale attachedTabs', async () => {
    const state = createExtensionState(57978)
    let releaseInit!: () => void
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve
    })
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {},
      onAttached: async () => {
        await initGate
      },
      clearFrameContext: () => {},
      isTargetAttached: async () => false,
    })

    const pending = registry.ensureAttached(7)
    // 等 attach 已完成并进入 onAttached
    await Promise.resolve()
    await Promise.resolve()
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
    registry.handleDetach(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
    releaseInit()
    await expect(pending).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
  })
})

describe('tab session ground-truth onDetach reconciliation', () => {
  test('a delayed onDetach from detachDebugger arriving after re-attach keeps the new session via browser truth', async () => {
    const state = createExtensionState(57978)
    let browserAttached = false
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        browserAttached = true
      },
      detach: async () => {
        browserAttached = false
      },
      onAttached: async () => {},
      clearFrameContext: () => {},
      isTargetAttached: async () => browserAttached,
    })

    await registry.ensureAttached(7)
    await registry.detachDebugger(7)
    expect(state.targeting.attachedTabs.has(7)).toBe(false)

    // 新 attach 立即在浏览器侧建立成功
    await registry.ensureAttached(7)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)

    // 旧 detach 的迟到 onDetach 现在才到：查询浏览器仍 attached，保留新会话
    registry.handleDetach(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.targeting.attachedTabs.has(7)).toBe(true)

    // 随后浏览器真的发生外部 detach：如实清理 attachedTabs
    browserAttached = false
    registry.handleDetach(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
  })

  test('an old onDetach arriving while a new chrome.debugger.attach is still pending does not cancel that attach', async () => {
    const state = createExtensionState(57978)
    let browserAttached = false
    let releaseSecondAttach!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondAttach = resolve
    })
    let attachCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        attachCalls += 1
        if (attachCalls === 2) {
          await secondGate
          browserAttached = true
        }
      },
      detach: async () => {
        browserAttached = false
      },
      onAttached: async () => {},
      clearFrameContext: () => {},
      isTargetAttached: async () => browserAttached,
    })

    await registry.ensureAttached(7)
    await registry.detachDebugger(7)

    const second = registry.ensureAttached(7)
    // 新 attach 尚在浏览器侧未完成时收到旧 onDetach：浏览器此刻未 attached，但不能取消在途的新 attach
    registry.handleDetach(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    releaseSecondAttach()
    await expect(second).resolves.toBeUndefined()
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
  })

  test('a stale onDetach event when browser is still attached without a session token is ignored safely', async () => {
    const state = createExtensionState(57978)
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {},
      onAttached: async () => {},
      clearFrameContext: () => {},
      isTargetAttached: async () => true,
    })
    // 无 session 记录却收到 attached=true 的核对结果：不凭单个事件凭空把 tab 标成已初始化
    registry.handleDetach(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
  })

  test('detachDebugger during onAttached initialization prevents completion as attached', async () => {
    const state = createExtensionState(57978)
    let releaseInit!: () => void
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve
    })
    let initStarted = false
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {},
      onAttached: async () => {
        initStarted = true
        await initGate
      },
      clearFrameContext: () => {},
    })

    const pending = registry.ensureAttached(7)
    while (!initStarted) await Promise.resolve()
    await registry.detachDebugger(7)
    releaseInit()
    await expect(pending).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
  })
})

describe('tab session pending reconcile coordination with ensureAttached', () => {
  test('ensureAttached waits for an in-flight detach reconcile instead of trusting stale attachedTabs', async () => {
    const state = createExtensionState(57978)
    let resolveTargets!: (attached: boolean) => void
    const targetsGate = new Promise<boolean>((resolve) => {
      resolveTargets = resolve
    })
    let attachCalls = 0
    let getTargetsCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {
        attachCalls += 1
      },
      detach: async () => {},
      onAttached: async () => {},
      clearFrameContext: () => {},
      isTargetAttached: async () => {
        getTargetsCalls += 1
        return await targetsGate
      },
    })

    await registry.ensureAttached(7)
    expect(attachCalls).toBe(1)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)

    // 收到外部 onDetach 但 isTargetAttached IPC 尚未返回：此时 attachedTabs 还是旧值 true
    registry.handleDetach(7)
    await Promise.resolve()
    expect(getTargetsCalls).toBe(1)

    // 新命令紧跟着到来：应当先等 reconcile，而不是直接返回旧 attached 状态或抢跑 attach
    const nextCommand = registry.ensureAttached(7)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(attachCalls).toBe(1)

    resolveTargets(false)
    await nextCommand
    expect(attachCalls).toBe(2)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
  })

  test('a stale isTargetAttached result cannot clear a session whose cdpAttached changed during the query', async () => {
    const state = createExtensionState(57978)
    let resolveTargets!: (attached: boolean) => void
    const targetsGate = new Promise<boolean>((resolve) => {
      resolveTargets = resolve
    })
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {},
      onAttached: async () => {},
      clearFrameContext: () => {},
      isTargetAttached: async () => await targetsGate,
    })

    await registry.ensureAttached(7)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
    registry.handleDetach(7)
    // reconcile 在 await 期间外部又做了 detachDebugger（清空 ownerToken/cdpAttached）
    await registry.detachDebugger(7)
    const reattach = registry.ensureAttached(7)
    // reattach 先等旧 reconcile 放行；旧 reconcile 此刻拿到过期快照 false，不能清掉后续新会话状态
    resolveTargets(false)
    await reattach
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
  })
})

describe('tab session initialization rollback', () => {
  test('onAttached failure rolls back readiness and releases the debugger', async () => {
    const state = createExtensionState(57978)
    let initCalls = 0
    let detachCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {
        detachCalls += 1
      },
      onAttached: async () => {
        initCalls += 1
        if (initCalls === 1) throw new Error('domain init failed')
      },
      clearFrameContext: () => {},
    })

    await expect(registry.ensureAttached(7)).rejects.toThrow('domain init failed')
    expect(state.targeting.attachedTabs.has(7)).toBe(false)
    expect(detachCalls).toBe(1)

    // 回滚后下一次 ensureAttached 必须重新 attach 初始化，不能把半会话当已就绪直接返回
    await registry.ensureAttached(7)
    expect(initCalls).toBe(2)
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
  })

  test('a stale onAttached failure cannot clear or detach a newer attempt', async () => {
    const state = createExtensionState(57978)
    let rejectOldInit!: (error: Error) => void
    const oldInit = new Promise<void>((_resolve, reject) => {
      rejectOldInit = reject
    })
    let resolveNewInit!: () => void
    const newInit = new Promise<void>((resolve) => {
      resolveNewInit = resolve
    })
    let initCalls = 0
    let detachCalls = 0
    const registry = createTabSessionRegistry({
      state,
      attach: async () => {},
      detach: async () => {
        detachCalls += 1
      },
      onAttached: async () => {
        initCalls += 1
        if (initCalls === 1) return await oldInit
        return await newInit
      },
      clearFrameContext: () => {},
    })

    const stale = registry.ensureAttached(7)
    const staleOutcome = stale.catch((error) => error)
    while (initCalls < 1) await Promise.resolve()
    // detachDebugger 作废第一次尝试并释放调试器，新尝试接管会话并挂在 onAttached
    await registry.detachDebugger(7)
    expect(detachCalls).toBe(1)
    const fresh = registry.ensureAttached(7)
    while (initCalls < 2) await Promise.resolve()
    expect(state.targeting.attachedTabs.has(7)).toBe(true)

    // 旧 onAttached 迟到失败：token 已作废，不能删新尝试的 attachedTabs，也不能再发破坏性 detach
    rejectOldInit(new Error('stale init failed'))
    expect(await staleOutcome).toMatchObject({ message: 'stale init failed' })
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
    expect(detachCalls).toBe(1)

    resolveNewInit()
    await fresh
    expect(state.targeting.attachedTabs.has(7)).toBe(true)
    expect(initCalls).toBe(2)
  })
})
