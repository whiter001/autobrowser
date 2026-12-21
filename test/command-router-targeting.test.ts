import { describe, expect, test } from 'bun:test'
import {
  createStaleTabHandleError,
  invalidatePageRefs,
  recordElementRefFrame,
} from '../extension/background/targeting.js'
import type { ExtensionState, TabInput } from '../extension/background/types.js'
import { stub } from './test-doubles.js'
import { createMinimalRouter, openConfirmDialog } from './fixtures/minimal-router.js'

/** 路由测试只构造了部分 state；targeting helper 只需要 targeting，用共享替身补齐类型并保留同一引用。 */
function asExtensionState(state: {
  targeting: Partial<ExtensionState['targeting']>
}): ExtensionState {
  return stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>(state.targeting),
  })
}

function asTabInput(value: unknown): TabInput {
  return value as TabInput
}

describe('command target pinning', () => {
  test('applies a handle target to the page action and to meta', async () => {
    // 生产环境 getTargetTab 对无法解析的目标回落到当前 targetTabId，
    // 这里用同样的回落规则暴露"handle 只进 meta、页面动作仍打当前 tab"的缺陷
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({
        id: typeof tabId === 'number' ? tabId : 1,
      }),
    })
    state.targeting.targetTabId = 1
    // 生产环境 getOrCreateTabHandle 同时维护两个方向的映射
    state.targeting.tabHandles.set(2, 't2')
    state.targeting.tabIdsByHandle.set('t2', 2)

    const result = await router.handleCommand({
      command: 'click',
      args: { handle: 't2', selector: '#ok' },
    })

    expect(clickCalls).toEqual([{ tabId: 2, selector: '#ok' }])
    expect(result).toMatchObject({
      found: true,
      selector: '#ok',
      meta: {
        tabId: 2,
        tabHandle: 't2',
        target: { tabId: 2, handle: 't2', explicit: true },
      },
    })
  })

  test('keeps the pinned tab when the target tab changes while the command is queued', async () => {
    let releaseStuck!: () => void
    const { router, state, snapshotCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({ id: typeof tabId === 'number' ? tabId : 1 }),
      navigateTo: async (tabId: unknown, url: string) => {
        if (url === 'https://stuck') {
          await new Promise<void>((resolve) => {
            releaseStuck = resolve
          })
        }
        return { navigated: true, tabId, url }
      },
    })
    state.targeting.targetTabId = 1

    const stuck = router
      .handleCommand({ command: 'goto', args: { url: 'https://stuck' } })
      .catch(() => undefined)
    await Bun.sleep(5)
    // 无显式目标的命令按入队时的 targetTabId=1 排队
    const queued = router.handleCommand({ command: 'snapshot' })
    await Bun.sleep(5)

    // 生产环境执行过 tab 2 的命令后 targetTabId 会变成 2（getTargetTab 会 rememberTargetTab）
    await router.handleCommand({
      command: 'snapshot',
      args: { tabId: 2 },
    })
    state.targeting.targetTabId = 2
    releaseStuck()

    const queuedResult = (await queued) as { meta: Record<string, unknown> }
    await stuck
    // 最后一条是无显式目标、排队等待的那次 snapshot
    expect(snapshotCalls.at(-1)?.tabId).toBe(1)
    expect(queuedResult.meta.tabId).toBe(1)
  })

  test('reports a stale handle instead of silently acting on the current tab', async () => {
    // t99 会先派生回 tabId 99（SW 重启后句柄映射为空时也能解析），
    // 真正判定"已失效"的是浏览器侧的 tab 存在性校验，这里用同一个契约模拟。
    const { router, state, clickCalls } = createMinimalRouter({
      clickSelector: async (tabId?: unknown) => {
        if (tabId === 99) throw createStaleTabHandleError(asTabInput(tabId))
        return { clicked: true }
      },
    })
    state.targeting.targetTabId = 1

    await expect(
      router.handleCommand({ command: 'click', args: { handle: 't99', selector: '#ok' } }),
    ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })
    // 目标钉在 t99 上，没有静默回落到当前 tab 1
    expect(clickCalls).toEqual([{ tabId: 99, selector: '#ok' }])
  })

  test('pins each batch step when the step starts instead of pinning the whole batch', async () => {
    // page-input 内部在 focus 与 insert/Enter 之间会重新解析目标；
    // 可变变量模拟 step 执行期间另一条命令把 target 改成了 tab 2
    let currentTargetTabId: number | null = 1
    const resolvedTargets: Array<{ atFocus: unknown; atInsert: unknown }> = []
    const { router } = createMinimalRouter({
      typeIntoSelector: async (tabId: unknown) => {
        const atFocus = tabId ?? currentTargetTabId
        currentTargetTabId = 2
        resolvedTargets.push({ atFocus, atInsert: tabId ?? currentTargetTabId })
        return { found: true, selector: '#q', typed: true }
      },
    })

    await router.handleCommand({
      command: 'batch',
      args: { steps: [{ command: 'type', args: { selector: '#q', value: 'hi', submit: true } }] },
    })

    // step 开始时固定为 tab 1：focus 与后续输入/Enter 都留在 tab 1
    expect(resolvedTargets).toEqual([{ atFocus: 1, atInsert: 1 }])
  })

  test('lets a batch step that follows tab.select act on the newly selected tab', async () => {
    const originalChrome = globalThis.chrome
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        runtime: { lastError: undefined },
        tabs: {
          update: (_tabId: number, _props: unknown, callback: (tab: unknown) => void) => {
            callback({ id: 2, windowId: 1 })
          },
        },
        windows: {
          get: (_windowId: number, callback: (window: unknown) => void) => {
            callback({ id: 1, state: 'normal' })
          },
          update: (_windowId: number, _info: unknown, callback: (window: unknown) => void) => {
            callback({ id: 1 })
          },
        },
      },
    })

    try {
      // 未指定目标时按当前 targetTabId 回落，模拟生产环境 loadTargetTab 的解析顺序
      const harness = createMinimalRouter({
        getTargetTab: async (tabId?: unknown) => ({
          id:
            typeof tabId === 'number'
              ? tabId
              : tabId === 't2'
                ? 2
                : (harness.state.targeting.targetTabId ?? 1),
        }),
      })
      const { router, typeCalls } = harness
      harness.state.targeting.targetTabId = 1
      harness.state.targeting.tabHandles.set(2, 't2')
      harness.state.targeting.tabIdsByHandle.set('t2', 2)

      await router.handleCommand({
        command: 'batch',
        args: {
          steps: [
            { command: 'tab.select', args: { handle: 't2' } },
            { command: 'type', args: { selector: '#q', value: 'hi' } },
          ],
        },
      })

      // 固定发生在每个 step 自己的执行前，因此后续 step 用的是 tab.select 之后的 target
      expect(typeCalls).toEqual([{ tabId: 2, selector: '#q', value: 'hi', submit: false }])
    } finally {
      Object.defineProperty(globalThis, 'chrome', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalChrome,
      })
    }
  })

  test('re-checks the dialog on the fixed tab right before a queued command runs', async () => {
    let releaseStuck!: () => void
    const { router, state, clickCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => ({ id: typeof tabId === 'number' ? tabId : 1 }),
      navigateTo: async (tabId: unknown, url: string) => {
        if (url === 'https://stuck') {
          await new Promise<void>((resolve) => {
            releaseStuck = resolve
          })
        }
        return { navigated: true, tabId, url }
      },
    })
    state.targeting.targetTabId = 1

    const stuck = router
      .handleCommand({ command: 'goto', args: { url: 'https://stuck' } })
      .catch(() => undefined)
    await Bun.sleep(5)
    const queued = router.handleCommand({ command: 'click', args: { selector: '#ok' } })
    await Bun.sleep(5)

    // 入队时没有对话框，排队期间页面弹出 confirm
    state.session.dialogs.set(1, openConfirmDialog(1))
    releaseStuck()

    await expect(queued).rejects.toMatchObject({ code: 'MODAL_OPEN' })
    await stuck
    expect(clickCalls).toEqual([])
  })
})

describe('element ref source frame routing', () => {
  test('a ref observed at top returns to the top document after switching into a subframe', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await router.handleCommand({ command: 'frame', args: { selector: '#sub' } })
    expect(state.targeting.selectedFrames.get(1)).toBe('#sub')

    // 未显式 --frame：@e7#p1 的来源是主文档，不能被 selectedFrames 带到子 frame
    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: 'top', meta: { frame: null } })
  })

  test('the latest subframe observation wins for the same tab+ref', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await router.handleCommand({ command: 'frame', args: { selector: '#sub' } })
    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    // 切回主框架后，最新观察仍是子 frame，同号 ref 应回到子 frame
    await router.handleCommand({ command: 'frame', args: { selector: 'top' } })
    expect(state.targeting.selectedFrames.has(1)).toBe(false)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: '#sub' })
  })

  test('an explicit --frame still wins over the registered source frame', async () => {
    const { router } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1', frame: '#explicit' },
    })
    expect(result).toMatchObject({ routedFrame: '#explicit' })
  })

  test('navigation clears registrations so an old ref falls back to the current selection', async () => {
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => ({ elements: [{ ref: '@e7#p1' }] }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })

    await router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    invalidatePageRefs(asExtensionState(state), 1)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e7#p1' },
    })
    expect(result).toMatchObject({ routedFrame: null })
  })

  test('refs returned by find are registered with the frame find actually used', async () => {
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async () => ({ found: true, match: { ref: '@e9#p2' } }),
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })
    state.targeting.selectedFrames.set(1, '#sub')

    await router.handleCommand({
      command: 'find',
      args: { tabId: 1, strategy: 'role', role: 'button', name: 'Go', action: 'locate' },
    })
    state.targeting.selectedFrames.delete(1)

    const result = await router.handleCommand({
      command: 'click',
      args: { selector: '@e9#p2' },
    })
    expect(result).toMatchObject({ routedFrame: '#sub' })
  })

  test('a queued observation updates the ref source before a later queued click runs', async () => {
    let releaseSnapshot!: () => void
    let markSnapshotStarted!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    const snapshotStarted = new Promise<void>((resolve) => {
      markSnapshotStarted = resolve
    })
    const { router, state } = createMinimalRouter({
      snapshotTab: async () => {
        markSnapshotStarted()
        await gate
        return { elements: [{ ref: '@e7#p1' }] }
      },
      clickSelector: async (_tabId, _selector, frame) => ({ routedFrame: frame ?? null }),
    })
    // 入队前来源是 A；排在前面的 snapshot 会在等待期间把它改成 B（通过 selectedFrames 作为执行 frame）
    recordElementRefFrame(asExtensionState(state), 1, '@e7#p1', '#A')
    state.targeting.selectedFrames.set(1, '#B')

    const observation = router.handleCommand({ command: 'snapshot', args: { tabId: 1 } })
    await snapshotStarted
    const click = router.handleCommand({ command: 'click', args: { tabId: 1, selector: '@e7#p1' } })
    releaseSnapshot()

    await observation
    // 若在入队时一次性解析，click 会错误地走旧来源 #A
    expect(await click).toMatchObject({ routedFrame: '#B' })
  })

  test('conflicting ref source frames fail closed before any page input', async () => {
    const { router, state, fillFieldsCalls } = createMinimalRouter()
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', null)
    recordElementRefFrame(asExtensionState(state), 1, '@e2#p1', '#sub')

    const failure = router.handleCommand({
      command: 'fillform',
      args: {
        tabId: 1,
        fields: [
          { selector: '@e1#p1', value: 'a' },
          { selector: '@e2#p1', value: 'b' },
        ],
      },
    })

    await expect(failure).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      suggestedAction: expect.stringContaining('snapshot'),
    })
    // 冲突必须在任何页面动作之前被拦住，不能悄悄退回当前 selected frame
    expect(fillFieldsCalls).toHaveLength(0)
  })

  test('commands without registered refs keep the previous frame behavior', async () => {
    const { router, fillFieldsCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'fillform',
      args: { tabId: 1, fields: [{ selector: '#plain', value: '1' }] },
    })
    // 普通选择器与未登记的 @e 引用都不改变原有 frame 选择
    await router.handleCommand({
      command: 'fillform',
      args: { tabId: 1, fields: [{ selector: '@e99#p1', value: '1' }] },
    })

    expect(fillFieldsCalls).toHaveLength(2)
  })

  test('find routes by @e within ref source frame without an explicit --frame', async () => {
    const frames: unknown[] = []
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async (_tabId, _options, frame) => {
        frames.push(frame)
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', 'child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: '@e1#p1',
        action: 'locate',
      },
    })
    expect(frames[0]).toBe('child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: ['.panel', '@e1#p1'],
        action: 'locate',
      },
    })
    expect(frames[1]).toBe('child-frame')
  })

  test('conflicting @e within refs fail closed before the find handler runs', async () => {
    let findCalls = 0
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async () => {
        findCalls += 1
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', null)
    recordElementRefFrame(asExtensionState(state), 1, '@e2#p1', 'child-frame')

    await expect(
      router.handleCommand({
        command: 'find',
        args: {
          tabId: 1,
          strategy: 'role',
          role: 'button',
          within: ['@e1#p1', '@e2#p1'],
          action: 'locate',
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      message: expect.stringContaining('different frames'),
    })
    expect(findCalls).toBe(0)
  })

  test('css-only within does not trigger ref frame routing', async () => {
    const frames: unknown[] = []
    const { router, state } = createMinimalRouter({
      findSemanticTarget: async (_tabId, _options, frame) => {
        frames.push(frame)
        return { found: true, match: { ref: '@e9#p1' } }
      },
    })
    recordElementRefFrame(asExtensionState(state), 1, '@e1#p1', 'child-frame')

    await router.handleCommand({
      command: 'find',
      args: {
        tabId: 1,
        strategy: 'role',
        role: 'button',
        within: '.panel',
        action: 'locate',
      },
    })
    expect(frames).toEqual([null])
  })
})
