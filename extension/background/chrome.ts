import type { TabWithId } from './types.js'

function rejectChromeLastError(reject: (reason?: unknown) => void): boolean {
  const error = chrome.runtime.lastError
  if (!error) {
    return false
  }

  reject(new Error(error.message))
  return true
}

function runChromeCallback<TResult>(
  invoke: (callback: (result: TResult) => void) => void,
): Promise<TResult> {
  return new Promise((resolve, reject) => {
    invoke((result: TResult) => {
      if (rejectChromeLastError(reject)) {
        return
      }

      resolve(result)
    })
  })
}

function runChromeVoidCallback(invoke: (callback: () => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    invoke(() => {
      if (rejectChromeLastError(reject)) {
        return
      }

      resolve()
    })
  })
}

/**
 * chrome.storage.local.get 的 Promise 封装。
 */
export function storageLocalGet<T extends Record<string, unknown> = Record<string, unknown>>(
  keys: string | string[] | null,
): Promise<T> {
  return runChromeCallback((callback) => {
    chrome.storage.local.get(keys, (items) => callback(items as T))
  })
}

/**
 * chrome.storage.local.set 的 Promise 封装。
 */
export function storageLocalSet(items: Record<string, unknown>): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.storage.local.set(items, callback)
  })
}

/**
 * chrome.storage.session.get 的 Promise 封装：会话级、不落盘的扩展状态（例如用户调用记录）。
 */
export function storageSessionGet<T extends Record<string, unknown> = Record<string, unknown>>(
  key: string,
): Promise<T> {
  return runChromeCallback((callback) => {
    chrome.storage.session.get(key, (items) => callback(items as T))
  })
}

/**
 * chrome.storage.session.set 的 Promise 封装。
 */
export function storageSessionSet(items: Record<string, unknown>): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.storage.session.set(items, callback)
  })
}

/**
 * 无 chrome 环境（如 Node 单测）时安全降级为空结果；其余走 Promise 版 storage API。
 */
export async function storageLocalGetOrEmpty(key: string): Promise<Record<string, unknown>> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return {}
  return await chrome.storage.local.get(key)
}

/** 无 chrome 环境时静默跳过写入。 */
export async function storageLocalSetIfAvailable(items: Record<string, unknown>): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return
  await chrome.storage.local.set(items)
}

/**
 * chrome.tabs.get 的 Promise 封装。
 */
export function tabsGet(tabId: number): Promise<TabWithId> {
  return runChromeCallback((callback) => {
    chrome.tabs.get(tabId, (tab) => callback(tab as TabWithId))
  })
}

/**
 * chrome.tabs.query 的 Promise 封装。
 */
export function tabsQuery(queryInfo: chrome.tabs.QueryInfo): Promise<chrome.tabs.Tab[]> {
  return runChromeCallback((callback) => {
    chrome.tabs.query(queryInfo, callback)
  })
}

/**
 * chrome.tabs.remove 的 Promise 封装，支持单个或批量标签 ID。
 */
export function tabsRemove(tabIds: number | number[]): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.tabs.remove(Array.isArray(tabIds) ? tabIds : [tabIds], callback)
  })
}

/**
 * chrome.tabs.update 的 Promise 封装。
 */
export function tabsUpdate(
  tabId: number,
  updateProperties: chrome.tabs.UpdateProperties,
): Promise<chrome.tabs.Tab | undefined> {
  return runChromeCallback((callback) => {
    chrome.tabs.update(tabId, updateProperties, callback)
  })
}

export function tabsReload(tabId: number): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.tabs.reload(tabId, callback)
  })
}

/**
 * chrome.tabs.create 的 Promise 封装。
 */
export function tabsCreate(
  createProperties: chrome.tabs.CreateProperties,
): Promise<chrome.tabs.Tab | undefined> {
  return runChromeCallback((callback) => {
    chrome.tabs.create(createProperties, callback)
  })
}

/**
 * chrome.tabs.duplicate 的 Promise 封装。
 */
export function tabsDuplicate(tabId: number): Promise<chrome.tabs.Tab | undefined> {
  return runChromeCallback((callback) => {
    chrome.tabs.duplicate(tabId, callback)
  })
}

/**
 * chrome.tabs.group 的 Promise 封装，返回标签落到的组 id；省略 groupId 时由浏览器新建组。
 */
export function tabsGroup(tabIds: number[], groupId?: number): Promise<number> {
  return runChromeCallback((callback) => {
    const options: chrome.tabs.GroupOptions = {
      tabIds: tabIds as [number, ...number[]],
      ...(groupId === undefined ? {} : { groupId }),
    }
    chrome.tabs.group(options, (result) => callback(result))
  })
}

/**
 * chrome.tabs.ungroup 的 Promise 封装。
 */
export function tabsUngroup(tabIds: number[]): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.tabs.ungroup(tabIds as [number, ...number[]], callback)
  })
}

/**
 * chrome.tabGroups.get 的 Promise 封装；组不存在时由调用方转成缓存失效。
 */
export function tabGroupsGet(groupId: number): Promise<chrome.tabGroups.TabGroup> {
  return runChromeCallback((callback) => {
    chrome.tabGroups.get(groupId, callback)
  })
}

/**
 * chrome.tabGroups.update 的 Promise 封装。
 */
export function tabGroupsUpdate(
  groupId: number,
  updateProperties: chrome.tabGroups.UpdateProperties,
): Promise<chrome.tabGroups.TabGroup | undefined> {
  return runChromeCallback((callback) => {
    chrome.tabGroups.update(groupId, updateProperties, callback)
  })
}

/**
 * chrome.windows.create 的 Promise 封装。
 */
export function windowsCreate(
  createData: chrome.windows.CreateData,
): Promise<chrome.windows.Window | undefined> {
  return runChromeCallback((callback) => {
    chrome.windows.create(createData, callback)
  })
}

/**
 * chrome.windows.getAll 的 Promise 封装。
 */
export function windowsGetAll(
  queryInfo?: chrome.windows.QueryOptions,
): Promise<chrome.windows.Window[]> {
  return runChromeCallback((callback) => {
    chrome.windows.getAll(queryInfo ?? {}, callback)
  })
}

/**
 * chrome.windows.remove 的 Promise 封装。
 */
export function windowsRemove(windowId: number): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.windows.remove(windowId, callback)
  })
}

/**
 * chrome.windows.get 的 Promise 封装。
 */
export function windowsGet(windowId: number): Promise<chrome.windows.Window | undefined> {
  return runChromeCallback((callback) => {
    chrome.windows.get(windowId, callback)
  })
}

/**
 * chrome.windows.update 的 Promise 封装。
 */
export function windowsUpdate(
  windowId: number,
  updateInfo: chrome.windows.UpdateInfo,
): Promise<chrome.windows.Window | undefined> {
  return runChromeCallback((callback) => {
    chrome.windows.update(windowId, updateInfo, callback)
  })
}

/**
 * chrome.debugger.attach 的 Promise 封装，失败原因由统一的回调错误处理转成异常。
 */
export function debuggerAttach(
  target: chrome.debugger.Debuggee,
  requiredVersion: string,
): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.debugger.attach(target, requiredVersion, callback)
  })
}

/**
 * chrome.debugger.detach 的 Promise 封装。
 */
export function debuggerDetach(target: chrome.debugger.Debuggee): Promise<void> {
  return runChromeVoidCallback((callback) => {
    chrome.debugger.detach(target, callback)
  })
}

/**
 * chrome.debugger.sendCommand 的 Promise 封装，CDP 调用统一从这里走。
 */
export function debuggerSendCommand<TResult = unknown>(
  target: chrome.debugger.DebuggerSession,
  method: string,
  commandParams: Record<string, unknown> = {},
): Promise<TResult> {
  return runChromeCallback((callback) => {
    chrome.debugger.sendCommand(
      target,
      method,
      commandParams,
      callback as (result?: object) => void,
    )
  })
}
