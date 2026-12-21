/**
 * 会话级「用户调用扩展」记录 —— 给 tabCapture 的 activeTab 前置条件提供可观测性。
 *
 * 为什么需要「用户调用」：Chromium 只允许在「扩展被真实用户手势调用过」的标签页上使用
 * chrome.tabCapture.getMediaStreamId（activeTab 授予）；点击工具栏图标是唯一的用户入口。
 * 程序化的 chrome.scripting.executeScript 注入与 chrome.action.openPopup() 都不授予 activeTab，
 * 没被调用过的标签页会报 "Extension has not been invoked for the current page"。
 *
 * 为什么放 chrome.storage.session：MV3 Service Worker 随时会被回收重启，内存记录会丢；
 * 而 activeTab 授予只在本次浏览器会话内有效，所以记录也只应该是会话级的 —— 不写 storage.local
 * （不落盘、不进 8 个持久化键集合），浏览器重启后不会留下虚假的「调用过」记录。
 *
 * 记录按 tabId 精确区分：在别的标签页点图标只改那一个 tabId 的条目，不会覆盖/抹掉本页记录。
 */
export const ACTION_INVOCATION_STORAGE_KEY = 'autobrowser.actionInvocation.v1'

export interface ActionInvocationRecord {
  /** tabId（十进制字符串）→ 该标签页最近一次被用户调用扩展的时间（ISO 8601） */
  tabs: Record<string, string>
}

export interface ActionInvocationSummary {
  tabId: number
  invokedAt: string
}

function isPositiveTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

/** 只接受合法 tabId 与可解析的时间戳；脏数据按空记录/跳过该条目处理，不抛错。 */
export function normalizeActionInvocation(raw: unknown): ActionInvocationRecord {
  const tabs: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return { tabs }
  const rawTabs = (raw as { tabs?: unknown }).tabs
  if (!rawTabs || typeof rawTabs !== 'object') return { tabs }
  for (const [key, value] of Object.entries(rawTabs as Record<string, unknown>)) {
    if (!/^[1-9]\d*$/.test(key)) continue
    const tabId = Number(key)
    if (!Number.isSafeInteger(tabId) || !isTimestamp(value)) continue
    tabs[key] = value
  }
  return { tabs }
}

/**
 * 记录一次真实调用：只写被点击的那个 tabId，其它标签页的条目原样保留。
 * tabId 非法或时间戳不可解析时返回原记录（不产生不可用的状态）。
 */
export function recordActionInvocation(
  record: ActionInvocationRecord,
  tabId: number,
  invokedAt: string,
): ActionInvocationRecord {
  if (!isPositiveTabId(tabId) || !isTimestamp(invokedAt)) return record
  return { tabs: { ...record.tabs, [String(tabId)]: invokedAt } }
}

/** 最近一次调用发生在哪个标签页（按记录时间取最大；从未调用返回 null）。 */
export function latestActionInvocation(
  record: ActionInvocationRecord,
): ActionInvocationSummary | null {
  let latest: ActionInvocationSummary | null = null
  let latestMs = Number.NEGATIVE_INFINITY
  for (const [key, invokedAt] of Object.entries(record.tabs)) {
    const tabId = Number(key)
    const invokedMs = Date.parse(invokedAt)
    if (!isPositiveTabId(tabId) || !Number.isFinite(invokedMs)) continue
    if (invokedMs > latestMs) {
      latestMs = invokedMs
      latest = { tabId, invokedAt }
    }
  }
  return latest
}

export interface ActionInvocationStorage {
  /** 读取存储里的原始值（storage.session 里这个键的内容，可能不存在） */
  get: () => Promise<unknown>
  /** 写回序列化后的整份记录 */
  set: (record: ActionInvocationRecord) => Promise<void>
}

export interface ActionInvocationStore {
  read: () => Promise<ActionInvocationRecord>
  record: (tabId: number, invokedAt?: string) => Promise<ActionInvocationRecord>
}

/**
 * 读-改-写包装。记录是「一个键里的整份对象」，所以连续点多个标签页时必须串行，
 * 否则后一次写入会用旧快照覆盖前一次、丢掉另一个 tabId 的记录。
 */
export function createActionInvocationStore(
  storage: ActionInvocationStorage,
): ActionInvocationStore {
  let tail: Promise<unknown> = Promise.resolve()

  async function read(): Promise<ActionInvocationRecord> {
    try {
      return normalizeActionInvocation(await storage.get())
    } catch {
      // 读失败时退回空记录：点击记录只是诊断/错误文案的辅助信息，不能反过来打断用户点击。
      return { tabs: {} }
    }
  }

  function record(
    tabId: number,
    invokedAt: string = new Date().toISOString(),
  ): Promise<ActionInvocationRecord> {
    const next = tail.then(async () => {
      const updated = recordActionInvocation(await read(), tabId, invokedAt)
      await storage.set(updated)
      return updated
    })
    // 单次写入失败不能堵死后续点击：队列尾巴吞掉错误，错误仍抛给本次调用方。
    tail = next.catch(() => undefined)
    return next
  }

  return { read, record }
}

export interface ActionClickedEvent {
  addListener: (listener: (tab: { id?: number | undefined }) => void) => void
}

/**
 * 注册 chrome.action.onClicked：只记录「本次调用发生在哪个标签页」。
 * 职责边界：不自动开始/停止录制，也不动其它标签页的记录 —— activeTab 的授予由 Chromium
 * 在真实用户调用时自行完成，处理器不做、也无法做任何程序化授权。
 */
export function registerActionInvocationListener(
  event: ActionClickedEvent,
  store: ActionInvocationStore,
): void {
  event.addListener((tab) => {
    const tabId = tab.id
    if (!isPositiveTabId(tabId)) return
    void store.record(tabId).catch((error: unknown) => {
      console.warn('autobrowser: failed to record action invocation', tabId, error)
    })
  })
}
