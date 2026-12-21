import type { DownloadRecord, ErrorWithCode, ExtensionState } from './types.js'
import type { DownloadControlAction } from '../../src/core/commands/schema.js'
import { createCodedError } from './errors.js'
import { paginateList } from './pagination.js'

export type { DownloadControlAction } from '../../src/core/commands/schema.js'

/** downloads 缓冲的绝对上限（FIFO 淘汰），避免长时间运行内存无界增长 */
const DOWNLOADS_BUFFER_MAX = 200

export interface DownloadItemLike {
  id?: number
  url?: string
  filename?: string
  state?: string
  paused?: boolean
  canResume?: boolean
  exists?: boolean
  bytesReceived?: number
  totalBytes?: number
  danger?: string
  startTime?: string
  endTime?: string | null
  error?: string | null
}

/** chrome.downloads.onChanged 的 DownloadDelta：字段是 { current, previous } 结构，这里只取 current。
 * Chrome 从不在 DownloadDelta 里下发 bytesReceived，进度只能靠 chrome.downloads.search 快照补齐。 */
export interface DownloadDeltaLike {
  id?: number
  url?: { current?: string }
  filename?: { current?: string }
  state?: { current?: string }
  paused?: { current?: boolean }
  canResume?: { current?: boolean }
  exists?: { current?: boolean }
  totalBytes?: { current?: number }
  danger?: { current?: string }
  endTime?: { current?: string | null }
  error?: { current?: string | null }
}

/**
 * chrome.downloads 的最小可注入面：快照查询与四个下载控制方法。
 * 单测注入替身即可覆盖，不必启动真实浏览器；省略时运行时走真实 chrome.downloads。
 */
export interface DownloadsApi {
  search: (query: { id: number }) => Promise<DownloadItemLike[]>
  pause: (id: number) => Promise<void>
  resume: (id: number) => Promise<void>
  cancel: (id: number) => Promise<void>
  removeFile: (id: number) => Promise<void>
}

interface DownloadsDomainOptions {
  /** 终态刷新用的快照查询，默认走 chrome.downloads.search；测试可注入 */
  searchDownloads?: (query: { id: number }) => Promise<DownloadItemLike[]>
  /** 可注入的 chrome.downloads 替身；缺失的方法按权限/API 不可用处理 */
  downloadsApi?: Partial<DownloadsApi>
}

export interface DownloadControlResult {
  id: number
  action: DownloadControlAction
  /** 操作后缓冲中的最新记录；该 id 未在缓冲跟踪时为 null，绝不编造记录 */
  download: DownloadRecord | null
  /** 仅 remove-file 成功时附带：磁盘文件已删除（缓冲记录 exists 同步置 false），浏览器下载历史仍保留 */
  fileRemoved?: true
}

export interface DownloadsDomain {
  /** chrome.downloads.onCreated 回调：新增或合并一条记录 */
  handleCreated: (item: DownloadItemLike) => void
  /** chrome.downloads.onChanged 回调：按 id 合并 delta，并在完成/中断时异步刷新进度快照 */
  handleChanged: (delta: DownloadDeltaLike) => Promise<void>
  /** list（默认 subaction）：复用 paginateList 分页 */
  listDownloads: (
    pageIdx?: number,
    pageSize?: number,
    limit?: number,
    cursor?: string,
  ) => {
    downloads: DownloadRecord[]
    total: number
    pagination: ReturnType<typeof paginateList>['pagination']
  }
  clearDownloads: () => { cleared: number }
  /** 暂停进行中的下载（成功后 paused 立即为 true、canResume 为 true，state 仍为 in_progress） */
  pause: (id: number) => Promise<DownloadControlResult>
  /** 恢复已暂停或可续传的 interrupted 下载（成功后 state 为 in_progress、paused/canResume 为 false） */
  resume: (id: number) => Promise<DownloadControlResult>
  /** 取消进行中的下载（不删除磁盘文件；终态靠快照与 onChanged 补齐） */
  cancel: (id: number) => Promise<DownloadControlResult>
  /** 删除已完成下载在磁盘上的文件（不删除浏览器下载历史） */
  removeFile: (id: number) => Promise<DownloadControlResult>
  /** 注册 chrome.downloads.onCreated/onChanged 监听（依赖 manifest 的 downloads 权限） */
  registerChromeListeners: () => void
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

const defaultSearchDownloads = async (query: { id: number }): Promise<DownloadItemLike[]> => {
  // 无 downloads 权限（未声明权限的构建）时静默降级为无快照
  if (typeof chrome === 'undefined' || typeof chrome.downloads?.search !== 'function') {
    return []
  }
  return (await chrome.downloads.search(query)) as DownloadItemLike[]
}

/** 从全局 chrome.downloads 抽出方法子集；属性缺失时保留缺省，由调用点按 API 不可用报错。 */
function chromeDownloadsApi(): Partial<DownloadsApi> | undefined {
  if (typeof chrome === 'undefined' || !chrome.downloads) {
    return undefined
  }
  const downloads = chrome.downloads
  return {
    ...(typeof downloads.search === 'function'
      ? {
          search: async (query: { id: number }) =>
            (await downloads.search(query)) as DownloadItemLike[],
        }
      : {}),
    ...(typeof downloads.pause === 'function'
      ? { pause: async (id: number) => await downloads.pause(id) }
      : {}),
    ...(typeof downloads.resume === 'function'
      ? { resume: async (id: number) => await downloads.resume(id) }
      : {}),
    ...(typeof downloads.cancel === 'function'
      ? { cancel: async (id: number) => await downloads.cancel(id) }
      : {}),
    ...(typeof downloads.removeFile === 'function'
      ? { removeFile: async (id: number) => await downloads.removeFile(id) }
      : {}),
  }
}

/** 快照作废后的补偿查询次数上限，防止持续有 delta 时无限重查 */
const SNAPSHOT_RETRY_LIMIT = 2

const DOWNLOAD_CONTROL_METHODS: Record<
  DownloadControlAction,
  'pause' | 'resume' | 'cancel' | 'removeFile'
> = {
  pause: 'pause',
  resume: 'resume',
  cancel: 'cancel',
  'remove-file': 'removeFile',
}

const DOWNLOAD_CONTROL_LABELS: Record<DownloadControlAction, string> = {
  pause: 'pause',
  resume: 'resume',
  cancel: 'cancel',
  'remove-file': 'remove the file for',
}

/**
 * 创建下载域命令：列出、清空缓冲区与暂停/恢复/取消浏览器下载、删除已完成下载的磁盘文件。
 */
export function createDownloadsDomain(
  state: ExtensionState,
  options: DownloadsDomainOptions = {},
): DownloadsDomain {
  const injectedApi = options.downloadsApi
  const searchDownloads = options.searchDownloads ?? injectedApi?.search ?? defaultSearchDownloads
  /** 只保留缓冲内 id 的写入 token；全局递增，FIFO 回收后同 id 重建也不会出现 ABA */
  const revisions = new Map<number, number>()
  let writeToken = 0
  /** clear 的代次：清空后到达的旧快照一律作废，避免写进重新出现的同 id 记录 */
  let clearEpoch = 0

  function upsertDownload(record: DownloadRecord): void {
    revisions.set(record.id, ++writeToken)
    const existingIndex = state.session.downloads.findIndex((item) => item.id === record.id)
    if (existingIndex !== -1) {
      // 按 id 合并：onChanged 的 delta 只覆盖出现的字段，不重置其它字段
      state.session.downloads[existingIndex] = {
        ...state.session.downloads[existingIndex],
        ...record,
      }
      return
    }

    state.session.downloads.push(record)
    // FIFO 淘汰最旧的记录，版本表同步回收，避免长期运行后无界增长
    if (state.session.downloads.length > DOWNLOADS_BUFFER_MAX) {
      const removed = state.session.downloads.splice(
        0,
        state.session.downloads.length - DOWNLOADS_BUFFER_MAX,
      )
      for (const item of removed) revisions.delete(item.id)
    }
  }

  /**
   * 完成/中断后用 search 快照补齐 delta 里没有的进度字段。
   * 查询期间若又来了 delta，旧快照整份作废（状态变了，进度也随之失效），
   * 改为在预算内重新查询一次，避免 bytesReceived 永久停在 0。
   * acceptInProgress 仅用于 resume 控制操作成功后的刷新（resume 把 interrupted 变回 in_progress）；
   * 终态事件触发的刷新保持单向，不允许把终态退回 in_progress。
   */
  async function refreshDownloadSnapshot(
    id: number,
    revision: number,
    epoch: number,
    acceptInProgress = false,
    attempt = 0,
  ): Promise<void> {
    let items: DownloadItemLike[]
    try {
      items = await searchDownloads({ id })
    } catch {
      // 快照拿不到只是缺进度字段，delta 已合并的状态仍然可用
      return
    }

    if (epoch !== clearEpoch) {
      // 查询期间缓冲被 clear，旧快照无处可写
      return
    }

    if ((revisions.get(id) ?? 0) !== revision) {
      const stillBuffered = state.session.downloads.some((entry) => entry.id === id)
      if (attempt < SNAPSHOT_RETRY_LIMIT && stillBuffered) {
        await refreshDownloadSnapshot(
          id,
          revisions.get(id) ?? 0,
          epoch,
          acceptInProgress,
          attempt + 1,
        )
      }
      return
    }

    const current = state.session.downloads.find((entry) => entry.id === id)
    const item = items.find((candidate) => asNumber(candidate?.id) === id)
    if (!current || !item) {
      return
    }

    const patch: Partial<DownloadRecord> = {}
    const url = asString(item.url)
    const filename = asString(item.filename)
    const bytesReceived = asNumber(item.bytesReceived)
    const totalBytes = asNumber(item.totalBytes)
    const danger = asString(item.danger)
    const startTime = asString(item.startTime)
    const stateValue = asString(item.state)
    const paused = asBoolean(item.paused)
    const canResume = asBoolean(item.canResume)
    const exists = asBoolean(item.exists)
    if (url !== null) patch.url = url
    if (filename !== null) patch.filename = filename
    if (bytesReceived !== null) patch.bytesReceived = bytesReceived
    if (totalBytes !== null) patch.totalBytes = totalBytes
    if (danger !== null) patch.danger = danger
    if (startTime !== null) patch.startTime = startTime
    // paused 与 delta 一样受 revision 保护：旧快照在写入前已因 version 不匹配被丢弃
    if (paused !== null) patch.paused = paused
    if (canResume !== null) patch.canResume = canResume
    // exists 只会从 true 变为 false：本地 remove-file 已标记 false 后，旧快照不能把它翻回 true
    if (exists !== null) patch.exists = current.exists === false ? false : exists
    // 终态快照只允许推进到终态，不能把已经完成/中断的记录退回 in_progress；resume 后的刷新例外
    if (stateValue !== null && (acceptInProgress || stateValue !== 'in_progress')) {
      patch.state = stateValue
    }
    if (item.endTime != null) patch.endTime = asString(item.endTime)
    if (item.error != null) patch.error = asString(item.error)

    // 按 id 原地合并，保留缓冲顺序与分页位置
    upsertDownload({ ...current, ...patch })
  }

  function handleCreated(item: DownloadItemLike): void {
    const id = asNumber(item.id)
    if (id === null) {
      return
    }

    const canResume = asBoolean(item.canResume)
    const exists = asBoolean(item.exists)
    upsertDownload({
      id,
      url: asString(item.url) ?? '',
      filename: asString(item.filename) ?? '',
      state: asString(item.state) ?? 'in_progress',
      paused: asBoolean(item.paused) ?? false,
      ...(canResume !== null ? { canResume } : {}),
      ...(exists !== null ? { exists } : {}),
      bytesReceived: asNumber(item.bytesReceived) ?? 0,
      totalBytes: asNumber(item.totalBytes) ?? 0,
      danger: asString(item.danger) ?? '',
      startTime: asString(item.startTime) ?? new Date().toISOString(),
      ...(item.endTime != null ? { endTime: asString(item.endTime) } : {}),
      ...(item.error != null ? { error: asString(item.error) } : {}),
    })
  }

  async function handleChanged(delta: DownloadDeltaLike): Promise<void> {
    const id = asNumber(delta.id)
    if (id === null) {
      return
    }

    // onChanged 可能先于 onCreated 到达（监听器注册晚于下载开始），
    // 此时用 delta 能提供的最小骨架建一条记录，避免下载完全不可见
    const existing = state.session.downloads.find((item) => item.id === id)
    const base: DownloadRecord = existing ?? {
      id,
      url: '',
      filename: '',
      state: 'in_progress',
      paused: false,
      bytesReceived: 0,
      totalBytes: 0,
      danger: '',
      startTime: new Date().toISOString(),
    }

    const patch: Partial<DownloadRecord> = {}
    const url = asString(delta.url?.current)
    const filename = asString(delta.filename?.current)
    const stateValue = asString(delta.state?.current)
    const totalBytes = asNumber(delta.totalBytes?.current)
    const danger = asString(delta.danger?.current)
    const paused = asBoolean(delta.paused?.current)
    const canResume = asBoolean(delta.canResume?.current)
    const exists = asBoolean(delta.exists?.current)
    const endTime = delta.endTime?.current
    const error = delta.error?.current

    if (url !== null) patch.url = url
    if (filename !== null) patch.filename = filename
    if (stateValue !== null) patch.state = stateValue
    if (totalBytes !== null) patch.totalBytes = totalBytes
    if (danger !== null) patch.danger = danger
    if (paused !== null) patch.paused = paused
    if (canResume !== null) patch.canResume = canResume
    // delta 的 exists 是 Chrome 的最新事实，可以覆盖本地值（revision 仍保护旧快照）
    if (exists !== null) patch.exists = exists
    // endTime/error 的 current 可能是显式 null（如 error 清空），undefined 才是缺省
    if (endTime !== undefined) patch.endTime = endTime === null ? null : endTime
    if (error !== undefined) patch.error = error === null ? null : error

    upsertDownload({ ...base, ...patch })

    // 终态时刷新一次快照，拿到 delta 不提供的 bytesReceived/totalBytes 等进度
    if (patch.state === 'complete' || patch.state === 'interrupted') {
      await refreshDownloadSnapshot(id, revisions.get(id) ?? 0, clearEpoch)
    }
  }

  function listDownloads(pageIdx?: number, pageSize?: number, limit?: number, cursor?: string) {
    const { items, pagination } = paginateList(state.session.downloads, pageIdx, pageSize, {
      limit,
      cursor,
      queryKey: 'downloads',
      getKey: (item) => String(item.id),
    })
    return {
      downloads: items,
      total: state.session.downloads.length,
      pagination,
    }
  }

  function clearDownloads(): { cleared: number } {
    const cleared = state.session.downloads.length
    state.session.downloads = []
    // 版本表随缓冲一起回收，并推进 clear 代次让在途快照失效
    revisions.clear()
    clearEpoch += 1
    return { cleared }
  }

  function downloadsUnavailable(method: string): ErrorWithCode {
    return createCodedError(
      `the downloads API is unavailable: the extension does not hold the "downloads" permission or chrome.downloads.${method} is missing`,
      'DOWNLOADS_UNAVAILABLE',
      {
        retryable: false,
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the "downloads" permission in the prompt, then retry. Until then keep using autobrowser for everything else.',
        details: { permission: 'downloads', method },
      },
    )
  }

  function isDownloadFileErrorMessage(message: string): boolean {
    return /(download file already deleted|unable to remove file)/i.test(message)
  }

  /** 已知 Chrome 文案兜底：兼容 `Invalid downloadId`（无空格），不含宽泛的裸 `not found`。 */
  function isDownloadNotFoundMessage(message: string): boolean {
    return /(no download (?:with|for) id|no such download|download[^.\n]*not found|invalid download\s*id|unknown download|(?:download|id)[^.\n]*does not exist)/i.test(
      message,
    )
  }

  function downloadNotFoundError(
    action: DownloadControlAction,
    id: number,
    original: string,
  ): ErrorWithCode {
    return createCodedError(`download ${id} not found: ${original}`, 'DOWNLOAD_NOT_FOUND', {
      retryable: false,
      suggestedAction: `Run 'downloads list' to confirm that download ${id} still exists in Chrome's download history before retrying.`,
      details: { id, action, chromeError: original },
    })
  }

  function downloadFileError(
    action: DownloadControlAction,
    id: number,
    original: string,
  ): ErrorWithCode {
    return createCodedError(
      `cannot ${DOWNLOAD_CONTROL_LABELS[action]} download ${id}: ${original}`,
      'DOWNLOAD_FILE_ERROR',
      {
        retryable: false,
        suggestedAction: `Run 'downloads list' to check download ${id}'s state and exists flag: remove-file needs state=complete and the saved file to still exist on disk.`,
        details: { id, action, chromeError: original },
      },
    )
  }

  function downloadStateError(
    action: DownloadControlAction,
    id: number,
    original: string,
  ): ErrorWithCode {
    return createCodedError(
      `cannot ${DOWNLOAD_CONTROL_LABELS[action]} download ${id}: ${original}`,
      'DOWNLOAD_INVALID_STATE',
      {
        retryable: false,
        suggestedAction:
          "Run 'downloads list' to check the download's state, paused and canResume flags before retrying: pause needs state=in_progress with paused=false, resume needs a paused in_progress download or an interrupted download with canResume=true, cancel needs in_progress, and remove-file needs state=complete with the file still on disk (exists).",
        details: { id, action, chromeError: original },
      },
    )
  }

  /**
   * 控制调用被 Chrome 拒绝时的错误映射。
   * 缓冲外 id 先用 search 确认记录是否真的不存在（Chrome 错误文案不稳定，不能只靠英文匹配）；
   * 查到该 id 或缓冲内记录失败都不判 NOT_FOUND，search 不可用时才退回文案匹配。
   */
  async function mapChromeControlError(
    action: DownloadControlAction,
    id: number,
    error: unknown,
    buffered: boolean,
  ): Promise<ErrorWithCode> {
    const original = error instanceof Error ? error.message : String(error)
    if (isDownloadFileErrorMessage(original)) {
      return downloadFileError(action, id, original)
    }
    if (!buffered) {
      let items: DownloadItemLike[] | null = null
      try {
        items = await searchDownloads({ id })
      } catch {
        items = null
      }
      if (items !== null) {
        const found = items.some((candidate) => asNumber(candidate?.id) === id)
        return found
          ? downloadStateError(action, id, original)
          : downloadNotFoundError(action, id, original)
      }
    }
    if (isDownloadNotFoundMessage(original)) {
      return downloadNotFoundError(action, id, original)
    }
    return downloadStateError(action, id, original)
  }

  async function invokeDownloadsControl(
    action: DownloadControlAction,
    id: number,
    buffered: boolean,
  ): Promise<void> {
    const method = DOWNLOAD_CONTROL_METHODS[action]
    const source = injectedApi ?? chromeDownloadsApi()
    const fn = source?.[method]
    if (typeof fn !== 'function') {
      throw downloadsUnavailable(method)
    }
    try {
      await (fn as (id: number) => Promise<void>).call(source, id)
    } catch (error) {
      throw await mapChromeControlError(action, id, error, buffered)
    }
  }

  /** 缓冲内存在该 id 时才做前置状态校验，避免无效 API 调用；缺失时交给 Chrome 判断。 */
  function assertControlPrecondition(action: DownloadControlAction, record: DownloadRecord): void {
    const { id, state: currentState, paused, canResume } = record
    const invalid = (suggestedAction: string): never => {
      throw createCodedError(
        `cannot ${DOWNLOAD_CONTROL_LABELS[action]} download ${id}: current state=${currentState}, paused=${paused}`,
        'DOWNLOAD_INVALID_STATE',
        {
          retryable: false,
          suggestedAction,
          details: {
            id,
            action,
            state: currentState,
            paused,
            ...(canResume !== undefined ? { canResume } : {}),
          },
        },
      )
    }

    if (action === 'pause') {
      if (currentState !== 'in_progress') {
        invalid(
          currentState === 'complete'
            ? `Download ${id} is already complete; run 'downloads remove-file ${id}' if you want to delete the saved file.`
            : `Download ${id} is already ${currentState}; run 'downloads list' to inspect it.`,
        )
      }
      if (paused) {
        invalid(`Download ${id} is already paused; run 'downloads resume ${id}' to continue it.`)
      }
      return
    }

    if (action === 'resume') {
      if (currentState === 'complete') {
        invalid(
          `Download ${id} is complete and cannot be resumed; run 'downloads list' to inspect it.`,
        )
      }
      if (currentState === 'in_progress' && !paused) {
        invalid(
          `Download ${id} is not paused; run 'downloads cancel ${id}' to stop it or wait for it to finish.`,
        )
      }
      // interrupted 也走 chrome.downloads.resume（Chrome 按 canResume 判定）；只有明确不可续传才拦截，未知放行
      if (currentState === 'interrupted' && canResume === false) {
        invalid(
          `Download ${id} is interrupted and cannot be resumed (canResume=false); run 'downloads list' to inspect it.`,
        )
      }
      return
    }

    if (action === 'cancel') {
      if (currentState !== 'in_progress') {
        invalid(
          currentState === 'complete'
            ? `Download ${id} is already complete; nothing to cancel. Run 'downloads remove-file ${id}' if you want to delete the saved file (download history is kept).`
            : `Download ${id} is already ${currentState}; nothing to cancel. Run 'downloads list' to inspect it.`,
        )
      }
      return
    }

    // remove-file：只允许已完成的下载
    if (currentState !== 'complete') {
      invalid(
        currentState === 'in_progress'
          ? `Download ${id} is still in_progress; wait until state=complete before running 'downloads remove-file ${id}'. Cancelling turns it into interrupted (Chrome cleans up the unfinished temporary file itself), and remove-file rejects interrupted downloads.`
          : `Download ${id} is ${currentState}; only completed downloads have a saved file to remove. Cancelled/interrupted downloads are not eligible (Chrome cleans up their temporary files itself); run 'downloads list' to inspect it.`,
      )
    }
  }

  async function controlDownload(
    action: DownloadControlAction,
    id: number,
  ): Promise<DownloadControlResult> {
    const buffered = state.session.downloads.find((entry) => entry.id === id)
    if (buffered) {
      assertControlPrecondition(action, buffered)
    }

    await invokeDownloadsControl(action, id, buffered !== undefined)

    const current = state.session.downloads.find((entry) => entry.id === id)
    if (!current) {
      // 缓冲里没有该 id：诚实返回 null，不编造一条记录
      return {
        id,
        action,
        download: null,
        ...(action === 'remove-file' ? { fileRemoved: true as const } : {}),
      }
    }

    if (action === 'pause') {
      // pause 成功后 paused/canResume 立即确定；先本地合并，避免等待异步快照/onChanged 期间返回旧状态
      upsertDownload({ ...current, paused: true, canResume: true })
    } else if (action === 'resume') {
      // Chrome resume 成功后必然是 in_progress 且未暂停；从 interrupted 恢复时旧 error/endTime 失效
      const resumedFromInterrupted = current.state === 'interrupted'
      upsertDownload({
        ...current,
        state: 'in_progress',
        paused: false,
        canResume: false,
        ...(resumedFromInterrupted ? { error: null, endTime: null } : {}),
      })
    } else if (action === 'remove-file') {
      // 文件已删：本地先标记 exists=false，后续快照不能把它翻回 true
      upsertDownload({ ...current, exists: false })
    }

    // cancel 的终态与其余字段依赖快照与后续 onChanged 补齐；resume 允许快照确认 in_progress
    await refreshDownloadSnapshot(id, revisions.get(id) ?? 0, clearEpoch, action === 'resume')

    const latest = state.session.downloads.find((entry) => entry.id === id) ?? null
    return {
      id,
      action,
      download: latest,
      ...(action === 'remove-file' ? { fileRemoved: true as const } : {}),
    }
  }

  function registerChromeListeners(): void {
    // manifest 未声明 downloads 权限时（如旧版构建）静默跳过，避免启动报错
    if (!chrome.downloads) {
      return
    }
    chrome.downloads.onCreated.addListener((item) => handleCreated(item))
    chrome.downloads.onChanged.addListener((delta) => {
      void handleChanged(delta)
    })
  }

  return {
    handleCreated,
    handleChanged,
    listDownloads,
    clearDownloads,
    pause: async (id) => await controlDownload('pause', id),
    resume: async (id) => await controlDownload('resume', id),
    cancel: async (id) => await controlDownload('cancel', id),
    removeFile: async (id) => await controlDownload('remove-file', id),
    registerChromeListeners,
  }
}
