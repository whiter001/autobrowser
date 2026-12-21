import { tabsQuery, tabsRemove, windowsCreate } from '../chrome.js'
import { rememberTargetTab } from '../targeting.js'
import type { ExtensionState, GetTargetTab, TabInput } from '../types.js'

interface TabLifecycleDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
}

/**
 * tab/window 生命周期命令（close / window new）。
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

  return { closeTabs, createWindow }
}
