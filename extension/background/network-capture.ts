import type { ExtensionState, NetworkRequestRecord } from './types.js'
import { utf8ByteLength } from '../../src/core/text.js'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../../src/core/har.js'
import type { HarCapture } from './network-capture-types.js'
import { summarizeStoredBody } from './network-body.js'
import { PERSISTENCE_KEYS, getPersistenceTracker } from './state-persistence.js'

export { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../../src/core/har.js'
export type { HarCapture } from './network-capture-types.js'

/** 恢复副本（chrome.storage.local checkpoint）的整份 JSON 上限；正常 stop 导出的 HAR 不受此限制。 */
export const HAR_CHECKPOINT_MAX_BYTES = 4 * 1024 * 1024
/** 恢复副本里单条 postData/responseBody 的上限；正常导出的 body 仍按 capture 的 maxBodyBytes 保存。 */
export const HAR_CHECKPOINT_MAX_BODY_BYTES = 16 * 1024
// 键名从持久化协议清单读取
const HAR_CHECKPOINT_STORAGE_KEY = PERSISTENCE_KEYS.harCheckpoint.key

/**
 * checkpoint 相对完整 capture 的裁剪说明。恢复副本本来就不是完整数据，
 * 这些字段让调用方在 start/stop/status/recover 中都能看到丢了什么。
 */
export interface HarCheckpointRecovery {
  /** 是否有请求被丢弃或有 body 被截断 */
  truncated: boolean
  /** capture 窗口内的完整请求数 */
  originalRequestCount: number
  /** 实际写入恢复副本的请求数 */
  storedRequestCount: number
  /** 因总量超限被丢弃的最老请求数 */
  droppedRequestCount: number
  /** 恢复副本中被截断的 body 字段数（postData / responseBody 各计一次） */
  bodiesTruncated: number
  maxBytes: number
  maxBodyBytes: number
}

function getHarMaxRequests(state: ExtensionState): number | null {
  return state.network.harMaxRequests === null
    ? null
    : (state.network.harMaxRequests ?? DEFAULT_HAR_MAX_REQUESTS)
}

/**
 * 取当前 HAR 记录的单条响应体上限；null 表示不限制。
 */
export function getHarMaxBodyBytes(state: ExtensionState): number | null {
  return state.network.harMaxBodyBytes === null
    ? null
    : (state.network.harMaxBodyBytes ?? DEFAULT_HAR_MAX_BODY_BYTES)
}

/**
 * 从持久化 checkpoint 里读出裁剪说明；旧 checkpoint 没有该字段时返回 null。
 */
export function normalizeCheckpointRecovery(value: unknown): HarCheckpointRecovery | null {
  if (!value || typeof value !== 'object') return null
  const recovery = value as Record<string, unknown>
  if (typeof recovery.truncated !== 'boolean') return null
  const count = (field: unknown) =>
    typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : 0
  return {
    truncated: recovery.truncated,
    originalRequestCount: count(recovery.originalRequestCount),
    storedRequestCount: count(recovery.storedRequestCount),
    droppedRequestCount: count(recovery.droppedRequestCount),
    bodiesTruncated: count(recovery.bodiesTruncated),
    maxBytes: count(recovery.maxBytes) || HAR_CHECKPOINT_MAX_BYTES,
    maxBodyBytes: count(recovery.maxBodyBytes) || HAR_CHECKPOINT_MAX_BODY_BYTES,
  }
}

/**
 * 生成恢复副本里的单条记录：body 超限时 clone 后截断，绝不改动 state.network.requests 中的原记录。
 * 文本截断沿用 summarizeStoredBody 的语义：base64 体清空成空 body，文本体按字节截断；
 * 截断字段与 HAR entry 的 comment 逻辑共用 *Truncated 标记。
 */
function boundRecordBodies(record: NetworkRequestRecord): {
  record: NetworkRequestRecord
  bodiesTruncated: number
} {
  let clone: NetworkRequestRecord | null = null
  let bodiesTruncated = 0

  const responseBody = typeof record.responseBody === 'string' ? record.responseBody : null
  if (responseBody) {
    const summary = summarizeStoredBody(
      responseBody,
      Boolean(record.responseBodyBase64),
      HAR_CHECKPOINT_MAX_BODY_BYTES,
    )
    if (summary.truncated) {
      clone = { ...(clone ?? record), responseBody: summary.text, responseBodyTruncated: true }
      bodiesTruncated += 1
    }
  }

  const postData = typeof record.postData === 'string' ? record.postData : null
  if (postData) {
    const summary = summarizeStoredBody(postData, false, HAR_CHECKPOINT_MAX_BODY_BYTES)
    if (summary.truncated) {
      clone = { ...(clone ?? record), postData: summary.text, postDataTruncated: true }
      bodiesTruncated += 1
    }
  }

  return { record: clone ?? record, bodiesTruncated }
}

interface BoundedCheckpointRequests {
  requests: NetworkRequestRecord[]
  recovery: HarCheckpointRecovery
}

/**
 * 恢复副本的请求列表：从最新往最旧填，总量超限时丢弃最老请求。
 * 返回的数组保持原有时间顺序（oldest → newest），harCaptureId 等元数据不变。
 */
function boundCheckpointRequests(
  requests: NetworkRequestRecord[],
  basePayload: Record<string, unknown>,
): BoundedCheckpointRequests {
  // basePayload 的 requests 是空数组，JSON 里那对中括号会在填入记录时被替换掉。
  const baseBytes = utf8ByteLength(JSON.stringify(basePayload)) - 2
  const stored: NetworkRequestRecord[] = []
  let usedBytes = 0
  let bodiesTruncated = 0

  for (let index = requests.length - 1; index >= 0; index -= 1) {
    const bounded = boundRecordBodies(requests[index]!)
    const recordBytes = utf8ByteLength(JSON.stringify(bounded.record))
    // 追加第 n+1 条时总长 = baseBytes + usedBytes + recordBytes + stored.length（多一个逗号）。
    if (baseBytes + usedBytes + recordBytes + stored.length > HAR_CHECKPOINT_MAX_BYTES) {
      break
    }
    stored.push(bounded.record)
    usedBytes += recordBytes
    bodiesTruncated += bounded.bodiesTruncated
  }
  stored.reverse()

  return {
    requests: stored,
    recovery: {
      truncated: stored.length < requests.length || bodiesTruncated > 0,
      originalRequestCount: requests.length,
      storedRequestCount: stored.length,
      droppedRequestCount: requests.length - stored.length,
      bodiesTruncated,
      maxBytes: HAR_CHECKPOINT_MAX_BYTES,
      maxBodyBytes: HAR_CHECKPOINT_MAX_BODY_BYTES,
    },
  }
}

/**
 * 计算 payload 里 recovery 的兜底值；正常路径的 payload 总是自带该字段。
 */
function checkpointRecoveryOf(payload: Record<string, unknown>): HarCheckpointRecovery {
  const parsed = normalizeCheckpointRecovery(payload.recovery)
  if (parsed) return parsed
  const requests = Array.isArray(payload.requests) ? payload.requests : []
  return {
    truncated: false,
    originalRequestCount: requests.length,
    storedRequestCount: requests.length,
    droppedRequestCount: 0,
    bodiesTruncated: 0,
    maxBytes: HAR_CHECKPOINT_MAX_BYTES,
    maxBodyBytes: HAR_CHECKPOINT_MAX_BODY_BYTES,
  }
}

interface HarCaptureController {
  /** 当前 capture 会话；未录制时为 null */
  getCapture(): HarCapture | null
  /** 切换当前 capture 会话（startHar） */
  setCapture(session: HarCapture | null): void
  /** 对外的 captureId；legacy 录制状态没有真实 id，返回 null */
  getCaptureId(session: HarCapture | null): string | null
  createCapture(
    tabId: number | null,
    options?: { includePattern?: string; excludePattern?: string },
  ): HarCapture
  captureMatchesUrl(session: HarCapture, url: string): boolean
  /** 本次 capture 的导出窗口内的请求快照 */
  captureRequests(session: HarCapture | null): NetworkRequestRecord[]
  checkpointPayload(
    recording?: boolean,
    session?: HarCapture | null,
    requests?: NetworkRequestRecord[],
  ): Record<string, unknown>
  /** 写入恢复副本，返回本次裁剪说明 */
  writeHarCheckpoint(payload?: Record<string, unknown>): Promise<HarCheckpointRecovery>
  scheduleHarCheckpoint(): void
  readHarCheckpoint(): Promise<Record<string, unknown> | null>
  /** 当前 SW 内最近一次 checkpoint 写入失败的原因 */
  getLastCheckpointError(): string | null
  clearCheckpointTimer(): void
}

/**
 * HAR 采集会话与 checkpoint 落盘：会话身份、导出窗口与断点续传都收敛在这里，
 * 网络域只负责在合适时机调用。
 */
export function createHarCaptureController({
  state,
  storageLocalGet,
  storageLocalSet,
}: {
  state: ExtensionState
  storageLocalGet: (key: string) => Promise<Record<string, unknown>>
  storageLocalSet: (items: Record<string, unknown>) => Promise<void>
}): HarCaptureController {
  let checkpointTimer: ReturnType<typeof setTimeout> | null = null
  const persistenceTracker = getPersistenceTracker(state)
  let capture: HarCapture | null = state.network.harRecording ? createCapture(null) : null
  // Legacy recording state has no original ID; its synthetic internal identity is not public.
  const unidentifiedCapture = capture
  let checkpointWrites: Promise<void> = Promise.resolve()
  /** 当前 SW 内最近一次 checkpoint 写入失败的原因；status 用它解释「为什么 recover 可能拿不到数据」 */
  let lastCheckpointError: string | null = null

  function getCapture(): HarCapture | null {
    return capture
  }

  function setCapture(session: HarCapture | null): void {
    capture = session
  }

  function getCaptureId(session: HarCapture | null): string | null {
    return session && session !== unidentifiedCapture ? session.id : null
  }

  function createCapture(
    tabId: number | null,
    options: { includePattern?: string; excludePattern?: string } = {},
  ): HarCapture {
    return {
      id: crypto.randomUUID(),
      tabId,
      startedAt: state.network.harStartedAt,
      maxRequests: getHarMaxRequests(state),
      maxBodyBytes: getHarMaxBodyBytes(state),
      includePattern: options.includePattern || null,
      excludePattern: options.excludePattern || null,
      pending: new Set(),
    }
  }

  function captureMatchesUrl(session: HarCapture, url: string): boolean {
    if (session.includePattern && !url.includes(session.includePattern)) return false
    return !session.excludePattern || !url.includes(session.excludePattern)
  }

  function captureRequests(session: HarCapture | null): NetworkRequestRecord[] {
    const records = state.network.requests.filter((record) =>
      session
        ? (session.tabId === null || record.tabId === session.tabId) &&
          captureMatchesUrl(session, String(record.url || '')) &&
          (record.harCaptureId === session.id ||
            (record.harCaptureId === undefined &&
              (!session.startedAt || String(record.startedAt || '') >= session.startedAt)))
        : true,
    )
    const maxRequests = session?.maxRequests
    // maxRequests 只收敛本次 capture 的导出窗口：按全局插入顺序取窗口内最新 N 条。
    // 不裁剪全局缓冲，导出排序仍交给 buildHar。
    if (typeof maxRequests !== 'number') {
      return records
    }
    return maxRequests <= 0 ? [] : records.slice(-maxRequests)
  }

  function checkpointPayload(
    recording = state.network.harRecording,
    session = capture,
    requests = captureRequests(session),
  ): Record<string, unknown> {
    const updatedAt = new Date().toISOString()
    // 预算基准里的计数字段取可能的最大位数（每条记录最多两个 body），
    // 保证 recovery 实际数字的位数不会超过该上界，按基准算出的 4MiB 预算对最终 payload 仍然成立。
    const basePayload: Record<string, unknown> = {
      recording,
      captureId: getCaptureId(session),
      captureTabId: session?.tabId ?? null,
      includePattern: session?.includePattern ?? null,
      excludePattern: session?.excludePattern ?? null,
      startedAt: session?.startedAt ?? state.network.harStartedAt,
      maxRequests: session ? session.maxRequests : state.network.harMaxRequests,
      maxBodyBytes: session ? session.maxBodyBytes : state.network.harMaxBodyBytes,
      updatedAt,
      requests: [],
      recovery: {
        truncated: true,
        originalRequestCount: requests.length,
        storedRequestCount: requests.length,
        droppedRequestCount: requests.length,
        bodiesTruncated: requests.length * 2,
        maxBytes: HAR_CHECKPOINT_MAX_BYTES,
        maxBodyBytes: HAR_CHECKPOINT_MAX_BODY_BYTES,
      } satisfies HarCheckpointRecovery,
    }
    const bounded = boundCheckpointRequests(requests, basePayload)
    return {
      ...basePayload,
      requests: bounded.requests,
      recovery: bounded.recovery,
    }
  }

  async function writeHarCheckpoint(payload = checkpointPayload()): Promise<HarCheckpointRecovery> {
    const recovery = checkpointRecoveryOf(payload)
    // 串行落盘避免旧 stop 的慢写覆盖新 capture 的 checkpoint。
    const write = checkpointWrites.then(async () => {
      await storageLocalSet({
        [HAR_CHECKPOINT_STORAGE_KEY]: payload,
      })
      return recovery
    })
    checkpointWrites = write.then(
      () => undefined,
      () => undefined,
    )
    try {
      const result = await write
      lastCheckpointError = null
      persistenceTracker.recordWriteSuccess(HAR_CHECKPOINT_STORAGE_KEY)
      return result
    } catch (error) {
      lastCheckpointError = error instanceof Error ? error.message : String(error)
      persistenceTracker.recordWriteFailure(HAR_CHECKPOINT_STORAGE_KEY, error)
      throw error
    }
  }

  function scheduleHarCheckpoint(): void {
    if (!state.network.harRecording || checkpointTimer) return
    checkpointTimer = setTimeout(() => {
      checkpointTimer = null
      void writeHarCheckpoint().catch((error) => console.error('failed to checkpoint HAR', error))
    }, 500)
  }

  async function readHarCheckpoint(): Promise<Record<string, unknown> | null> {
    try {
      const result = await storageLocalGet(HAR_CHECKPOINT_STORAGE_KEY)
      persistenceTracker.recordRestoreSuccess(HAR_CHECKPOINT_STORAGE_KEY)
      const checkpoint = result?.[HAR_CHECKPOINT_STORAGE_KEY]
      return checkpoint && typeof checkpoint === 'object'
        ? (checkpoint as Record<string, unknown>)
        : null
    } catch (error) {
      // 读取失败保留原有抛错行为（status/recover 需要知道拿不到 checkpoint），同时进入共享诊断
      persistenceTracker.recordRestoreFailure(HAR_CHECKPOINT_STORAGE_KEY, error)
      throw error
    }
  }

  function getLastCheckpointError(): string | null {
    return lastCheckpointError
  }

  function clearCheckpointTimer(): void {
    if (checkpointTimer) {
      clearTimeout(checkpointTimer)
      checkpointTimer = null
    }
  }

  return {
    getCapture,
    setCapture,
    getCaptureId,
    createCapture,
    captureMatchesUrl,
    captureRequests,
    checkpointPayload,
    writeHarCheckpoint,
    scheduleHarCheckpoint,
    readHarCheckpoint,
    getLastCheckpointError,
    clearCheckpointTimer,
  }
}
