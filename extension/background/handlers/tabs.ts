import {
  tabsQuery,
  tabsRemove,
  windowsCreate,
  windowsGet,
  windowsGetAll,
  windowsRemove,
  windowsUpdate,
} from '../chrome.js'
import { rememberTargetTab } from '../targeting.js'
import { createToolError } from '../../../src/core/tool-error.js'
import type { ExtensionState, GetTargetTab, TabInput } from '../types.js'

interface TabLifecycleDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
}

/**
 * tab/window 生命周期命令（close / window new|list|focus|close）。
 * close --all 的关闭集合必须与 command-router/guards.ts 的独占守卫候选集合保持一致：
 * 守卫按同一归属规则判断是否有 Playwright run 正在独占其中某个 tab。
 */
export function createTabLifecycleHandlers({ state, getTargetTab }: TabLifecycleDependencies) {
  async function closeTabs(tabId: TabInput, closeAll: boolean, workspace: string | null) {
    if (closeAll) {
      const tabs = await tabsQuery({ currentWindow: true })
      const tabIds = workspace
        ? Array.from(state.workspaces.attachments.values())
            .filter(
              (attachment) => attachment.workspaceId === workspace && attachment.mode === 'owned',
            )
            .map((attachment) => attachment.tabId)
        : tabs.map((tab) => tab.id).filter((candidate) => typeof candidate === 'number')
      if (tabIds.length > 0) await tabsRemove(tabIds)
      if (workspace) {
        for (const id of tabIds) state.workspaces.attachments.delete(id)
        const record = state.workspaces.workspaces.get(workspace)
        if (record && tabIds.includes(record.targetTabId ?? -1)) record.targetTabId = null
      }
      return {
        closed: true,
        all: true,
        count: tabIds.length,
        ...(workspace ? { workspace, tabIds } : {}),
      }
    }
    const tab = await getTargetTab(tabId)
    await tabsRemove([tab.id])
    return { closed: true, all: false, tabId: tab.id }
  }

  async function createWindow() {
    const window = await windowsCreate({ url: 'about:blank', focused: true })
    const tabId = window?.tabs?.[0]?.id
    if (typeof tabId === 'number') rememberTargetTab(state, tabId)
    return { windowId: window?.id ?? null, tabId: tabId ?? null }
  }

  async function listWindows() {
    const windows = await windowsGetAll({ populate: true })
    const items = windows.map((win) => ({
      id: typeof win.id === 'number' ? win.id : null,
      focused: Boolean(win.focused),
      state: win.state ?? 'normal',
      type: win.type ?? 'normal',
      tabCount: win.tabs?.length ?? 0,
    }))
    return { windows: items, total: items.length }
  }

  /** 取窗口；不存在的 id 在真实 Chrome 里会走 lastError 拒绝，两种失败都转成统一的 not found。 */
  async function requireWindow(windowId: number): Promise<chrome.windows.Window> {
    let current: chrome.windows.Window | undefined
    try {
      current = await windowsGet(windowId)
    } catch {
      current = undefined
    }
    if (!current) {
      throw createToolError('INVALID_COMMAND_ARGS', `window not found: ${windowId}`, {
        suggestedAction: "Run 'autobrowser window list' to see current window ids.",
      })
    }
    return current
  }

  async function focusWindow(windowId: number) {
    const current = await requireWindow(windowId)
    // 只有确知最小化才带 state:'normal'，否则会把最大化/全屏窗口降级
    await windowsUpdate(windowId, {
      focused: true,
      ...(current.state === 'minimized' ? { state: 'normal' as const } : {}),
    })
    const updated = await windowsGet(windowId)
    return {
      focused: true,
      window: { id: windowId, state: updated?.state ?? current.state },
    }
  }

  async function closeWindow(windowId: number) {
    await requireWindow(windowId)
    await windowsRemove(windowId)
    return { closed: true, windowId }
  }

  return { closeTabs, createWindow, listWindows, focusWindow, closeWindow }
}
