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
 * 记录有界（最多 ACTION_INVOCATION_MAX_TABS 个标签页，超限淘汰调用时间最早的），
 * 并在 tab 关闭或顶层文档导航后删除对应条目（后者见 registerActionInvocationNavigationListener）。
 */
export const ACTION_INVOCATION_STORAGE_KEY = 'autobrowser.actionInvocation.v1'

/**
 * 记录最多保留的标签页条目数：与仓库既有的会话级有界记录（NEW_TAB_MAX_RECORDS=20）同一量级。
 * 超过上限时按调用时间淘汰最旧的条目 —— 诊断关心最近的调用，最旧条目最先失去意义。
 */
export const ACTION_INVOCATION_MAX_TABS = 20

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

/**
 * 只保留调用时间最新的若干条；时间相同时把 tabId 小的当作更旧。没有超限时原样返回。
 */
function trimOldestInvocations(tabs: Record<string, string>): Record<string, string> {
  const keys = Object.keys(tabs)
  if (keys.length <= ACTION_INVOCATION_MAX_TABS) return tabs
  const oldestFirst = [...keys].sort((left, right) => {
    const delta = Date.parse(tabs[left] ?? '') - Date.parse(tabs[right] ?? '')
    return delta !== 0 ? delta : Number(left) - Number(right)
  })
  const evicted = new Set(oldestFirst.slice(0, keys.length - ACTION_INVOCATION_MAX_TABS))
  const kept: Record<string, string> = {}
  for (const key of keys) {
    const value = tabs[key]
    if (!evicted.has(key) && value !== undefined) kept[key] = value
  }
  return kept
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
  return { tabs: trimOldestInvocations(tabs) }
}

/**
 * 记录一次真实调用：只写被点击的那个 tabId，其它标签页的条目原样保留（超过上限时淘汰最旧的）。
 * tabId 非法或时间戳不可解析时返回原记录（不产生不可用的状态）。
 */
export function recordActionInvocation(
  record: ActionInvocationRecord,
  tabId: number,
  invokedAt: string,
): ActionInvocationRecord {
  if (!isPositiveTabId(tabId) || !isTimestamp(invokedAt)) return record
  return { tabs: trimOldestInvocations({ ...record.tabs, [String(tabId)]: invokedAt }) }
}

/**
 * 删除某个 tabId 的记录（tab 关闭、或在顶层导航后 activeTab 授予失效）。
 * tabId 非法或本来就没有该条目时返回原记录。
 */
export function removeActionInvocation(
  record: ActionInvocationRecord,
  tabId: number,
): ActionInvocationRecord {
  if (!isPositiveTabId(tabId)) return record
  const key = String(tabId)
  if (!Object.prototype.hasOwnProperty.call(record.tabs, key)) return record
  const tabs = { ...record.tabs }
  delete tabs[key]
  return { tabs }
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
  /** 读取当前记录；storage 读失败时按无记录处理（只读诊断，不因此中断调用方）。 */
  read: () => Promise<ActionInvocationRecord>
  /**
   * 记录一次调用（读-改-写串行）。
   * storage 读失败时放弃本次写入并 reject：拿空记录当基底会把其它 tab 的既有记录整份抹掉，
   * 留给下一次点击/写入在成功读取后再补。
   */
  record: (tabId: number, invokedAt?: string) => Promise<ActionInvocationRecord>
  /**
   * 删除某个标签页的记录（tab 关闭、或顶层导航后 activeTab 失效）。
   * 读失败时同样放弃本次写入并 reject；本来没有该 tab 的条目时不写盘。
   */
  forget: (tabId: number) => Promise<ActionInvocationRecord>
}

type RawRead = { ok: true; record: ActionInvocationRecord } | { ok: false; error: unknown }

/**
 * 读-改-写包装。记录是「一个键里的整份对象」，所以连续点多个标签页时必须串行，
 * 否则后一次写入会用旧快照覆盖前一次、丢掉另一个 tabId 的记录。
 */
export function createActionInvocationStore(
  storage: ActionInvocationStorage,
): ActionInvocationStore {
  let tail: Promise<unknown> = Promise.resolve()

  async function readRaw(): Promise<RawRead> {
    try {
      return { ok: true, record: normalizeActionInvocation(await storage.get()) }
    } catch (error) {
      return { ok: false, error }
    }
  }

  async function read(): Promise<ActionInvocationRecord> {
    const raw = await readRaw()
    // 读失败时退回空记录：点击记录只是诊断/错误文案的辅助信息，不能反过来打断用户点击。
    return raw.ok ? raw.record : { tabs: {} }
  }

  function serialize(task: () => Promise<ActionInvocationRecord>): Promise<ActionInvocationRecord> {
    const next = tail.then(task)
    // 单次读/写失败不能堵死后续点击：队列尾巴吞掉错误，错误仍抛给本次调用方。
    tail = next.catch(() => undefined)
    return next
  }

  async function update(
    mutate: (record: ActionInvocationRecord) => ActionInvocationRecord,
  ): Promise<ActionInvocationRecord> {
    const raw = await readRaw()
    if (!raw.ok) {
      // 读失败时放弃本次写入：空/陈旧基底写回会抹掉其它 tab 的既有记录。错误抛给调用方兜底。
      const reason = raw.error instanceof Error ? raw.error.message : String(raw.error)
      throw new Error(`failed to read action invocation record; write skipped (${reason})`, {
        cause: raw.error,
      })
    }
    const updated = mutate(raw.record)
    // 变更函数返回原引用表示无需写盘（例如删除一个本来不存在的 tabId）。
    if (updated === raw.record) return updated
    await storage.set(updated)
    return updated
  }

  function record(
    tabId: number,
    invokedAt: string = new Date().toISOString(),
  ): Promise<ActionInvocationRecord> {
    return serialize(
      async () => await update((current) => recordActionInvocation(current, tabId, invokedAt)),
    )
  }

  function forget(tabId: number): Promise<ActionInvocationRecord> {
    return serialize(async () => await update((current) => removeActionInvocation(current, tabId)))
  }

  return { read, record, forget }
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

export interface ActionInvocationNavigationEvent {
  addListener: (
    listener: (details: { tabId?: number | undefined; frameId?: number | undefined }) => void,
  ) => void
}

/**
 * 注册顶层文档导航提交（chrome.webNavigation.onCommitted，frameId === 0）后清除该 tab 的调用记录。
 *
 * 本地探针（Chrome for Testing 153，无 host_permissions 的探针扩展，用 scripting.executeScript
 * 是否成功判定 activeTab）实测：
 * - 跨 origin 导航会撤销该 tab 的 activeTab 授予；
 * - 同 origin 路径导航 / reload 仍保留授予；fragment / history.pushState 不改变授予，
 *   它们分别触发 onReferenceFragmentUpdated / onHistoryStateUpdated，不触发 onCommitted。
 * 这里对任何顶层文档提交都清除记录，是保守取舍：记录只用于只读诊断，video start 的授权判定
 * 始终由 Chromium 完成 —— 宁可同 origin 导航后少报一个仍有效的 invokedTabId，也不在跨 origin
 * 导航后继续显示已失效的 invokedTabId。子框架导航不改变顶层文档的授予，忽略。
 */
export function registerActionInvocationNavigationListener(
  event: ActionInvocationNavigationEvent,
  store: ActionInvocationStore,
): void {
  event.addListener((details) => {
    if (details?.frameId !== 0) return
    const tabId = details.tabId
    if (!isPositiveTabId(tabId)) return
    void store.forget(tabId).catch((error: unknown) => {
      console.warn('autobrowser: failed to clear action invocation after navigation', tabId, error)
    })
  })
}
