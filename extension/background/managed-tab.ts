export interface ManagedTabDependencies {
  createTab: (
    createProperties: chrome.tabs.CreateProperties,
  ) => Promise<chrome.tabs.Tab | undefined>
  updateTab: (
    tabId: number,
    updateProperties: chrome.tabs.UpdateProperties,
  ) => Promise<chrome.tabs.Tab | undefined>
  removeTab: (tabIds: number[]) => Promise<void>
  attach: (tabId: number) => Promise<void>
  enableNetwork: (tabId: number) => Promise<unknown>
}

/**
 * 新建标签页的统一入口。
 *
 * 真实 URL 在后台直接按目标地址创建，attach 并启用 Network 后再激活：
 * 这样完全不会出现一个空的 about:blank 中间标签。
 * 显式空白请求（未给 URL 或 about:blank）保持原有创建空白页的行为。
 * 创建后的任一准备步骤失败都会关闭该标签，避免残留半初始化的空页。
 */
export function createManagedTabFactory({
  createTab,
  updateTab,
  removeTab,
  attach,
  enableNetwork,
}: ManagedTabDependencies) {
  return async function createManagedTab(url: string): Promise<chrome.tabs.Tab | undefined> {
    const target = (url || '').trim()
    const navigates = target.length > 0 && target !== 'about:blank'
    const created = await createTab(
      navigates ? { url: target, active: false } : { url: 'about:blank' },
    )
    if (typeof created?.id !== 'number') return created

    try {
      await attach(created.id)
      await enableNetwork(created.id)
      if (!navigates) return created
      return (await updateTab(created.id, { active: true })) ?? created
    } catch (error) {
      await removeTab([created.id]).catch(() => {})
      throw error
    }
  }
}
