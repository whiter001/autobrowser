import { describe, expect, test } from 'bun:test'
import { createStaleTabHandleError } from '../extension/background/targeting.js'
import type { DialogState } from '../extension/background/types.js'
import {
  createMinimalRouter,
  EMPTY_META,
  explicitTabMeta,
  fallbackTabMeta,
  openConfirmDialog,
  singlePageInfo,
} from './fixtures/minimal-router.js'

describe('command router Playwright exclusive tab guard', () => {
  test('blocks page commands on the exclusive tab while leaving control commands and other tabs working', async () => {
    const activeTabs = new Set([1])
    const { router, clickCalls, evalCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({ command: 'click', args: { selector: '#save', tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', retryable: true, details: { tabId: 1 } })
    await expect(
      router.handleCommand({ command: 'eval', args: { script: '1', tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })
    expect(clickCalls).toHaveLength(0)
    expect(evalCalls).toHaveLength(0)

    await router.handleCommand({ command: 'click', args: { selector: '#other', tabId: 2 } })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2])

    await expect(
      router.handleCommand({ command: 'command', args: { action: 'list' } }),
    ).resolves.toMatchObject({ commands: expect.any(Array) })
    await expect(router.handleCommand({ command: 'tab.list', args: {} })).resolves.toBeDefined()

    activeTabs.clear()
    await router.handleCommand({ command: 'click', args: { selector: '#again', tabId: 1 } })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2, 1])
  })

  test('does not block networkControl commands that deliberately skip tab pinning', async () => {
    const activeTabs = new Set([1])
    const { router } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({
        command: 'network',
        args: { action: 'har', subaction: 'status', tabId: 1 },
      }),
    ).resolves.toMatchObject({ recording: false })
  })

  test('does not mask an unresolved explicit handle with PAGE_SCRIPT_ACTIVE from global target tab', async () => {
    const activeTabs = new Set([1])
    const { router, state, clickCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
      clickSelector: async () => ({ clicked: true }),
    })
    state.targeting.targetTabId = 1

    // 无法解析的显式 handle 不应回退到全局目标 tab 1 的 run 状态而抛 PAGE_SCRIPT_ACTIVE
    await router.handleCommand({
      command: 'click',
      args: { selector: '#a', handle: 'unregistered-handle' },
    })
    expect(clickCalls[0]?.tabId).toBe('unregistered-handle')
  })

  test('blocks fan-out close --all and workspace finish when their candidate tabs include a run tab', async () => {
    const activeTabs = new Set<number>()
    const { router, state } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      listTabs: async () => [
        { id: 1, handle: 't1', title: 'A', url: 'https://a.example', active: true },
        { id: 2, handle: 't2', title: 'B', url: 'https://b.example', active: false },
      ],
      createTab: async (url) => ({ id: 9, url }),
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })
    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't2' },
    })
    // 当前 workspace 目标是 tab 2，但 tab 1 在跑 run：close --all 必须被 fan-out 守卫拦下
    state.targeting.targetTabId = 2
    activeTabs.add(1)
    await expect(
      router.handleCommand({
        command: 'close',
        args: { workspace: 'ai-a', all: true },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })

    // 新工作区 ai-b 无既有目标时 open 会新建 origin=created 的 tab 9；正在跑 run 时 finish 不得关掉它
    activeTabs.clear()
    await router.handleCommand({
      command: 'open',
      args: { workspace: 'ai-b', url: 'https://new.example' },
    })
    expect(state.workspaces.attachments.get(9)?.origin).toBe('created')
    activeTabs.add(9)
    await expect(
      router.handleCommand({
        command: 'workspace',
        args: { action: 'finish', workspace: 'ai-b' },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })
    expect(state.workspaces.attachments.get(9)?.workspaceId).toBe('ai-b')
  })

  test('waitForTabCommandsIdle waits for running page commands on that tab and times out if stuck', async () => {
    let releaseClick!: () => void
    const clickGate = new Promise<void>((resolve) => {
      releaseClick = resolve
    })
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const { router } = createMinimalRouter({
      clickSelector: async () => {
        markEntered()
        await clickGate
        return { clicked: true }
      },
    })

    const running = router.handleCommand({
      command: 'click',
      args: { selector: '#slow', tabId: 1 },
    })
    await entered

    const idleOutcome = router.waitForTabCommandsIdle(1, 5_000).then(() => 'idle')
    const raceBeforeRelease = await Promise.race([
      idleOutcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('still-waiting'), 30)),
    ])
    expect(raceBeforeRelease).toBe('still-waiting')
    releaseClick()
    await running
    await expect(idleOutcome).resolves.toBe('idle')

    // 再跑一个长命令验证超时路径返回 PLAYWRIGHT_SCRIPT_TIMEOUT，随后释放避免悬挂
    let releaseStuck!: () => void
    const stuckGate = new Promise<void>((resolve) => {
      releaseStuck = resolve
    })
    const slowOverride = createMinimalRouter({
      clickSelector: async () => {
        await stuckGate
        return { clicked: true }
      },
    })
    const stuckRun = slowOverride.router.handleCommand({
      command: 'click',
      args: { selector: '#stuck', tabId: 3 },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await expect(slowOverride.router.waitForTabCommandsIdle(3, 20)).rejects.toMatchObject({
      code: 'PLAYWRIGHT_SCRIPT_TIMEOUT',
      retryable: true,
      details: { tabId: 3 },
    })
    releaseStuck()
    await stuckRun
  })

  test('enforces exclusivity inside batch steps without blocking steps on unrelated tabs', async () => {
    const activeTabs = new Set([1])
    const { router, clickCalls } = createMinimalRouter({
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })

    await expect(
      router.handleCommand({
        command: 'batch',
        args: { steps: [{ command: 'click', args: { selector: '#a', tabId: 1 } }] },
      }),
    ).rejects.toMatchObject({
      code: 'BATCH_STEP_FAILED',
      details: {
        failedStep: {
          response: { ok: false, error: { code: 'PAGE_SCRIPT_ACTIVE' } },
        },
      },
    })
    expect(clickCalls).toHaveLength(0)

    const partial = (await router.handleCommand({
      command: 'batch',
      args: {
        continueOnError: true,
        steps: [
          { command: 'click', args: { selector: '#a', tabId: 1 } },
          { command: 'click', args: { selector: '#b', tabId: 2 } },
        ],
      },
    })) as { summary: { succeeded: number; failed: number } }
    expect(partial.summary).toMatchObject({ succeeded: 1, failed: 1 })
    expect(clickCalls.map((call) => call.tabId)).toEqual([2])
  })
})

describe('command router modal blocking', () => {
  test('blocks interactive commands with a MODAL_OPEN error when the target tab has an open dialog', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'click', args: { tabId: 1, selector: '#ok' } }),
    ).rejects.toMatchObject({
      code: 'MODAL_OPEN',
      message: 'page has an open confirm dialog: Continue?',
      suggestedAction: expect.stringContaining("run 'dialog accept'"),
      details: { type: 'confirm', message: 'Continue?' },
    })
  })

  test('blocks goto/wait/type while a dialog is open', async () => {
    const { router, state, navigateCalls } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'goto', args: { tabId: 1, url: 'https://example.com/x' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await expect(
      router.handleCommand({ command: 'wait', args: { tabId: 1, selector: '#done' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await expect(
      router.handleCommand({ command: 'type', args: { tabId: 1, selector: '#q', value: 'x' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    expect(navigateCalls).toHaveLength(0)
  })

  test('does not block dialog, query and snapshot commands while a dialog is open', async () => {
    const { router, state, snapshotCalls } = createMinimalRouter()
    const dialog = openConfirmDialog(1)
    state.session.dialogs.set(1, dialog)

    const status = await router.handleCommand({ command: 'dialog', args: { action: 'status' } })
    expect(status).toEqual({
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta({
        dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
      }),
    })

    const handled = await router.handleCommand({
      command: 'dialog',
      args: { tabId: 1, accept: true, promptText: 'Continue?' },
    })
    expect(handled).toBeUndefined()

    const consoleResult = await router.handleCommand({ command: 'console' })
    expect(consoleResult).toEqual({
      messages: [],
      pagination: singlePageInfo(0),
      empty: true,
      emptyReason: 'NO_DATA',
      currentEpoch: null,
      suggestedAction: expect.stringContaining('autobrowser network requests --all-epochs'),
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta({
        dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
      }),
    })

    const snapshot = await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    expect(snapshot).toEqual(expect.objectContaining({ snapshotId: 'snapshot-1' }))
    expect(snapshotCalls).toHaveLength(1)
  })

  test('routes search to the page observe domain while a dialog is open', async () => {
    const { router, state, searchCalls } = createMinimalRouter()
    const dialog = openConfirmDialog(1)
    state.session.dialogs.set(1, dialog)

    const result = await router.handleCommand({
      command: 'search',
      args: { tabId: 1, query: 'Sign in', context: 2, limit: 5 },
    })

    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0]).toEqual({
      tabId: 1,
      options: { query: 'Sign in', context: 2, limit: 5, responseFormat: 'concise' },
      frameSelector: null,
    })
    expect(result).toEqual(
      expect.objectContaining({
        readyState: 'complete',
        meta: explicitTabMeta({
          dialog: { type: dialog.type, message: dialog.message, openedAt: dialog.openedAt },
        }),
      }),
    )
  })

  test('blocks via getTargetTab fallback when no explicit target is given', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    await expect(
      router.handleCommand({ command: 'click', args: { selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
  })

  test('blocks via getTargetTab fallback when only a handle is given', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(1, openConfirmDialog(1))

    // handle 未登记在 tabIdsByHandle 时，兜底走 getTargetTab 解析实际目标 tab
    await expect(
      router.handleCommand({ command: 'click', args: { handle: 't1', selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })
  })

  test('does not block when the dialog is on a different tab', async () => {
    const { router, state } = createMinimalRouter()
    state.session.dialogs.set(2, openConfirmDialog(2))

    const result = await router.handleCommand({
      command: 'click',
      args: { tabId: 1, selector: '#ok' },
    })
    expect(result).toEqual({ found: true, selector: '#ok', meta: explicitTabMeta() })
  })
})

describe('command router recovery control plane', () => {
  test('extension actions do not resolve a tab or wait for the page queue', async () => {
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let targetCalls = 0
    const { router, state, extensionEnabledCalls } = createMinimalRouter({
      getTargetTab: async () => {
        targetCalls += 1
        return { id: 1 }
      },
      navigateTo: async () => {
        entered()
        return await new Promise(() => {})
      },
    })
    const stuck = router.handleCommand({
      command: 'goto',
      id: 'extension-stuck',
      args: { url: 'https://stuck' },
    })
    await started
    const callsBefore = targetCalls
    state.session.dialogs.set(1, { open: true, type: 'confirm', message: 'blocked' } as DialogState)
    try {
      for (const action of ['reload', 'reconnect']) {
        expect(await router.handleCommand({ command: 'extension', args: { action } })).toEqual({
          [action === 'reload' ? 'reloading' : 'reconnecting']: true,
          reconnectExpected: true,
          meta: EMPTY_META,
        })
      }
      expect(
        await router.handleCommand({
          command: 'extension',
          args: { action: 'reload', extensionId: 'other-extension' },
        }),
      ).toEqual({
        id: 'other-extension',
        reloaded: true,
        installType: 'development',
        meta: EMPTY_META,
      })
      expect(
        await router.handleCommand({ command: 'extension', args: { action: 'info' } }),
      ).toEqual({
        extensionId: 'test-extension',
        version: '0.1.3',
        buildTime: null,
        commit: null,
        userAgent: 'test-browser',
        meta: EMPTY_META,
      })
      for (const [action, enabled] of [
        ['enable', true],
        ['disable', false],
      ] as const) {
        expect(
          await router.handleCommand({
            command: 'extension',
            args: { action, extensionId: 'other-extension' },
          }),
        ).toEqual({ id: 'other-extension', enabled, meta: EMPTY_META })
      }
      expect(extensionEnabledCalls).toEqual([
        { extensionId: 'other-extension', enabled: true },
        { extensionId: 'other-extension', enabled: false },
      ])
      expect(targetCalls).toBe(callsBefore)
      await expect(
        router.handleCommand({ command: 'extension', args: { action: 'restart' } }),
      ).rejects.toThrow(
        'action must be list, info, reload, reconnect, enable, disable or uninstall',
      )
    } finally {
      router.cancelCommand('extension-stuck')
      await stuck.catch(() => {})
    }
  })

  test('tab control remains available while a page command is stuck', async () => {
    const { router, state } = createMinimalRouter({
      navigateTo: async () => new Promise(() => {}),
      listTabs: async () => [
        {
          id: 2,
          handle: 't2',
          title: 'healthy',
          url: 'https://example.com',
          active: true,
          pinned: false,
          status: 'complete',
          windowId: 1,
        },
      ],
    })
    state.targeting.targetTabId = 1
    void router
      .handleCommand({ command: 'goto', id: 'stuck', args: { url: 'https://stuck' } })
      .catch(() => {})

    const result = await router.handleCommand({ command: 'tab.list' })
    expect(result).toMatchObject({ total: 1, tabs: [{ handle: 't2' }] })
    const cancelled = await router.handleCommand({
      command: 'command',
      args: { action: 'cancel', commandId: 'stuck' },
    })
    expect(cancelled).toMatchObject({ commandId: 'stuck', cancelled: true })
  })
})

describe('stale tab handle errors', () => {
  test('createStaleTabHandleError carries a machine-readable code and guidance', () => {
    const error = createStaleTabHandleError('t99')

    expect(error).toMatchObject({
      message: 'tab not found: t99',
      code: 'STALE_TAB_HANDLE',
      suggestedAction: 'Run tab list to see open tabs and refresh handles.',
    })
  })

  test('stale tab handle errors propagate through the command path unchanged', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async () => {
        throw createStaleTabHandleError('t99')
      },
    })

    await expect(
      router.handleCommand({ command: 'tab.select', args: { handle: 't99' } }),
    ).rejects.toMatchObject({
      code: 'STALE_TAB_HANDLE',
      suggestedAction: 'Run tab list to see open tabs and refresh handles.',
    })
  })
})

describe('tab select visibility recovery', () => {
  // tab.select 走 chrome.tabs.update/windows.update 的回调封装，mock 必须同步回调；
  // 记录窗口 updateInfo 并允许模拟拒绝，用于验证恢复窗口的语义与 best-effort 容错
  function installChromeTabUpdateStub(
    tab: { id: number; windowId: number },
    options: {
      rejectWindowUpdate?: boolean
      hangWindowUpdate?: boolean
      rejectWindowGet?: boolean
      hangWindowGet?: boolean
      windowState?: string
    } = {},
  ): { windowUpdates: Array<{ windowId: number; info: unknown }>; restore: () => void } {
    const originalChrome = globalThis.chrome
    const windowUpdates: Array<{ windowId: number; info: unknown }> = []
    // 复用一个 runtime 对象：拒绝窗口更新时在回调前注入 lastError，模拟真实 API 失败路径
    const runtime: { lastError?: { message: string } } = {}
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        runtime,
        tabs: {
          update: (_tabId: number, _props: unknown, callback: (value: unknown) => void) => {
            callback(tab)
          },
        },
        windows: {
          get: (_windowId: number, callback: (value: unknown) => void) => {
            if (options.hangWindowGet) return
            if (options.rejectWindowGet) runtime.lastError = { message: 'window unavailable' }
            callback({ id: tab.windowId, state: options.windowState ?? 'minimized' })
            // 真实 lastError 只在本次回调内有效，避免污染后续 windows.update 调用
            if (options.rejectWindowGet) delete runtime.lastError
          },
          update: (windowId: number, info: unknown, callback: (value: unknown) => void) => {
            windowUpdates.push({ windowId, info })
            if (options.hangWindowUpdate) return
            if (options.rejectWindowUpdate) runtime.lastError = { message: 'window unavailable' }
            callback({ id: tab.windowId })
          },
        },
      },
    })
    const restore = () => {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalChrome,
      })
    }
    return { windowUpdates, restore }
  }

  test('restores and focuses the selected tab window without CDP calls', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub({ id: 2, windowId: 7 })
    try {
      const { router, cdpCalls } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      // focused 不会还原最小化窗口，必须同时 state:'normal'，否则 document 仍是 hidden
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true, state: 'normal' } }])
      // 置前不再经过 CDP：调试器超时不会拖住 tab.select
      expect(cdpCalls).toEqual([])
    } finally {
      restore()
    }
  })

  test('keeps the tab selected when the window update is rejected', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { rejectWindowUpdate: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      // 窗口恢复失败只影响可见性，tab 选择本身仍然完成
      expect(windowUpdates).toHaveLength(1)
      expect(result).toMatchObject({ selected: true, tab: expect.objectContaining({ id: 2 }) })
    } finally {
      restore()
    }
  })

  test('restores a minimized window with focused and normal state', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'minimized' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true, state: 'normal' } }])
    } finally {
      restore()
    }
  })

  test('focuses a maximized window without restoring it to normal', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'maximized' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      // 最大化窗口只置前，不发送 state:'normal'，避免退出最大化
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
      expect(windowUpdates[0]?.info).not.toHaveProperty('state')
    } finally {
      restore()
    }
  })

  test('focuses a normal window without changing its state', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { windowState: 'normal' },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true })
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
    } finally {
      restore()
    }
  })

  test('does not send normal state when reading the window fails', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { rejectWindowGet: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(result).toMatchObject({ selected: true, tab: expect.objectContaining({ id: 2 }) })
      // 状态未知时仍 best effort 置前，但不能误发 state:'normal'
      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
    } finally {
      restore()
    }
  })

  test('does not send normal state and still selects when reading the window hangs', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { hangWindowGet: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })
      const startedAt = Date.now()

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(windowUpdates).toEqual([{ windowId: 7, info: { focused: true } }])
      expect(result).toMatchObject({
        selected: true,
        warnings: ['window state not confirmed'],
      })
      expect(Date.now() - startedAt).toBeLessThan(2500)
    } finally {
      restore()
    }
    // 真实计时器要等满 1.5s 的窗口读取超时：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('keeps the tab selected when the window update never calls back', async () => {
    const { windowUpdates, restore } = installChromeTabUpdateStub(
      { id: 2, windowId: 7 },
      { hangWindowUpdate: true },
    )
    try {
      const { router } = createMinimalRouter({
        getTargetTab: async () => ({ id: 2 }),
      })
      const startedAt = Date.now()

      const result = await router.handleCommand({
        command: 'tab.select',
        args: { tabId: 2 },
      })

      expect(windowUpdates).toHaveLength(1)
      expect(result).toMatchObject({
        selected: true,
        warnings: ['window focus not confirmed'],
      })
      // 不能被永不回调的 chrome.windows.update 拖到 relay 30s 死线
      expect(Date.now() - startedAt).toBeLessThan(2500)
    } finally {
      restore()
    }
    // 真实计时器要等满 1.5s 的窗口更新超时：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)
})

describe('command router exclusive guard fan-out and implicit target tracking', () => {
  test('script add --global is rejected when any attached tab is running a Playwright script, while tab-local script add works', async () => {
    const activeTabs = new Set([5])
    const { router, state, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      isPageScriptActive: (tabId) => activeTabs.has(tabId),
    })
    // tab 5 在跑 run；调用方显式指定 --tab 2 想加全局脚本——全局脚本会在 tab 5 后续 goto/reload 中执行
    state.targeting.attachedTabs.add(5)
    state.targeting.attachedTabs.add(2)

    await expect(
      router.handleCommand({
        command: 'script',
        args: { action: 'add', source: 'window.x = 1', global: true, tabId: 2 },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', details: { tabId: 5 } })
    expect(addScriptCalls).toHaveLength(0)

    await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.y = 2', tabId: 2 },
    })
    expect(addScriptCalls).toHaveLength(1)
  })

  test('non-workspace open with implicit target is counted on the fallback target tab for idle wait', async () => {
    let releaseNav!: () => void
    const navGate = new Promise<void>((resolve) => {
      releaseNav = resolve
    })
    let markNavEntered!: () => void
    const navEntered = new Promise<void>((resolve) => {
      markNavEntered = resolve
    })
    let navigatedTabId: unknown
    const { router, state } = createMinimalRouter({
      // open 是 tab 目标命令，隐式目标走扩展统一的 getTargetTab 解析链：
      // mock 必须与场景前提一致（隐式目标 = 当前目标 tab 4），否则断言锁的是 mock 的常量而非契约。
      getTargetTab: async () => ({ id: 4 }),
      navigateTo: async (tabId, url) => {
        navigatedTabId = tabId
        markNavEntered()
        await navGate
        return { navigated: true, url, tabId }
      },
    })
    state.targeting.targetTabId = 4

    const openPromise = router.handleCommand({
      command: 'open',
      args: { url: 'https://example.com/open' },
    })
    await navEntered
    const idlePromise = router.waitForTabCommandsIdle(4, 5_000).then(() => 'idle')
    const before = await Promise.race([
      idlePromise,
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 30)),
    ])
    expect(before).toBe('waiting')
    releaseNav()
    await openPromise
    // 在途导航确实落在当前目标 tab 上，idle 等待的归组才对得上
    expect(navigatedTabId).toBe(4)
    await expect(idlePromise).resolves.toBe('idle')
  })
})

describe('execution count leak prevention and global script run-union guard', () => {
  test('frame ref conflict throwing inside runWithMeta releases execution count immediately', async () => {
    const { router, state } = createMinimalRouter({
      getTargetTab: async () => ({ id: 1 }),
    })
    const { recordElementRefFrame } = await import('../extension/background/targeting.js')
    recordElementRefFrame(state, 1, '@e1', null)
    recordElementRefFrame(state, 1, '@e2', '#sub-frame')

    // drag 同时携带两个不同文档来源的 ref：runWithMeta 内 resolveCommandFrameSelector fail closed 抛错
    await expect(
      router.handleCommand({
        command: 'drag',
        args: { start: '@e1', end: '@e2', tabId: 1 },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })

    // 若在计数递增后、try 前抛错导致计数泄漏，下面 30ms 内就会超时 reject；正确释放应立即返回
    await expect(router.waitForTabCommandsIdle(1, 30)).resolves.toBeUndefined()
  })

  test('script add --global also checks run tabs that have started guard ownership but are not attached yet', async () => {
    const { router, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (input) => ({
        id: typeof input === 'number' ? input : Number(String(input).replace(/^t/, '')) || 1,
      }),
      isPageScriptActive: (tabId) => tabId === 9,
      listPageScriptActiveTabIds: () => [9],
    })
    // state.targeting.attachedTabs 保持空：模拟 run 已 start（ownsTab=9）但还没 chrome.debugger.attach 的窗口

    await expect(
      router.handleCommand({
        command: 'script',
        args: { action: 'add', source: 'window.z = 1', global: true, tabId: 1 },
      }),
    ).rejects.toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE', details: { tabId: 9 } })
    expect(addScriptCalls).toHaveLength(0)
  })
})

describe('dialog protocol action execution in session handler', () => {
  test('dialog action accept/dismiss map to handleDialog booleans and unknown action is INVALID_COMMAND_ARGS', async () => {
    const { createSessionCommandHandler } =
      await import('../extension/background/command-router-session.js')
    const { createExtensionState } = await import('../extension/background/state.js')
    const state = createExtensionState(57978)
    const calls: Array<{ tabId: unknown; accept: boolean }> = []
    const autoCalls: boolean[] = []
    const session = {
      getDialogStatus: () => ({}),
      getDialogAutoAccept: () => true,
      setDialogAutoAccept: (enabled: boolean) => {
        autoCalls.push(enabled)
        return { autoAccept: enabled }
      },
      handleDialog: async (tabId: unknown, accept: boolean) => {
        calls.push({ tabId, accept })
        return { handled: true, accept }
      },
    } as unknown as Parameters<typeof createSessionCommandHandler>[0]['session']
    const { handleSessionCommand } = createSessionCommandHandler({ state, session })
    const baseScope = {
      command: 'dialog',
      args: {},
      tabId: 7,
      frameSelector: 'top',
    } as unknown as Parameters<typeof handleSessionCommand>[0]

    await handleSessionCommand({ ...baseScope, action: 'accept', args: { action: 'accept' } })
    await handleSessionCommand({ ...baseScope, action: 'dismiss', args: { action: 'dismiss' } })
    await handleSessionCommand({ ...baseScope, action: '', args: { accept: false } })
    // 显式 action 优先于冲突的 accept 布尔；auto 分支不应进入 handleDialog
    await handleSessionCommand({
      ...baseScope,
      action: 'accept',
      args: { action: 'accept', accept: false },
    })
    await handleSessionCommand({
      ...baseScope,
      action: 'dismiss',
      args: { action: 'dismiss', accept: true },
    })
    await handleSessionCommand({
      ...baseScope,
      action: 'auto',
      args: { action: 'auto', enabled: true, accept: true },
    })
    expect(calls).toEqual([
      { tabId: 7, accept: true },
      { tabId: 7, accept: false },
      { tabId: 7, accept: false },
      { tabId: 7, accept: true },
      { tabId: 7, accept: false },
    ])
    expect(autoCalls).toEqual([true])

    try {
      await handleSessionCommand({ ...baseScope, action: 'bogus', args: { action: 'bogus' } })
      throw new Error('should reject')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
    }
  })
})
