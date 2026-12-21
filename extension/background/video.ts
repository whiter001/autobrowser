import { resolveAgentSelector } from '../../src/core/agent-selectors.js'
import { VIDEO_DEFAULT_MAX_DURATION_MS } from '../../src/core/timeouts.js'
import { latestActionInvocation, type ActionInvocationRecord } from './action-invocation.js'
import { createCodedError } from './errors.js'
import type { ErrorWithCode } from './error-types.js'
import {
  VIDEO_MAX_BYTES,
  VIDEO_TOO_LARGE_MESSAGE,
  VideoTransferAssembler,
  VideoTransferError,
  type VideoSessionInfo,
} from './video-transfer.js'
import type { EvaluateInTabContextOptions, FrameSelector, GetTargetTab, TabInput } from './types.js'

interface VideoChapter {
  title: string
  description?: string
  durationMs?: number
  at: string
}

interface ActionCalloutOptions {
  durationMs: number
  position: string
  highlightStyle?: string | undefined
}

interface VideoResult {
  data: string
  bytes: number
  mimeType: string
}

interface ActiveVideo {
  startedAt: string
  maxDurationMs: number
  chapters: VideoChapter[]
  callouts?: ActionCalloutOptions | undefined
  timer: ReturnType<typeof setTimeout>
  stopping?: Promise<Record<string, unknown>>
  completed?: Record<string, unknown>
  /** offscreen 侧会话 id：握手恢复与孤儿判定都以它对齐。 */
  sessionId: string
  /** 最近一次已知的已产出字节数（握手时用于观测/诊断）。 */
  bytes?: number
}

interface VideoMessageResponse {
  ok: boolean
  error?: string
  code?: string
  sessions?: unknown
  [key: string]: unknown
}

interface VideoBrowserApi {
  getMediaStreamId: (tabId: number) => Promise<string>
  ensureOffscreen: () => Promise<void>
  sendMessage: (message: Record<string, unknown>) => Promise<VideoMessageResponse>
  /**
   * 读取会话级「用户最近在哪个标签页调用过扩展」记录（chrome.storage.session）。
   * 只用于 video status 的只读诊断字段与 VIDEO_TAB_NOT_INVOKED 的 details；缺省视为无记录。
   */
  readActionInvocation?: (() => Promise<ActionInvocationRecord>) | undefined
  /**
   * 直接交付完整结果的回调（旧/测试替身路径）。
   * 生产环境走分段传输，由 addTransferMessageHandler 注册的协议处理器交付。
   */
  addResultListener?:
    | ((listener: (result: { tabId: number } & VideoResult) => void) => void)
    | undefined
  /** 背景页把 offscreen 发来的视频分段协议消息转交视频域处理。 */
  addTransferMessageHandler?:
    | ((handler: (message: Record<string, unknown>) => Promise<Record<string, unknown>>) => void)
    | undefined
  hasOffscreen?: (() => Promise<boolean>) | undefined
}

interface VideoDependencies {
  getTargetTab: GetTargetTab
  evaluateInTabContext: <TValue = unknown>(
    tabId: TabInput,
    expression: string,
    options?: EvaluateInTabContextOptions,
  ) => Promise<{ value: TValue | null }>
  browser: VideoBrowserApi
  /** 校验 tab 是否仍存在；缺省回落到 getTargetTab（仅测试/非生产路径需要）。 */
  tabExists?: ((tabId: number) => Promise<boolean>) | undefined
}

interface VideoWaiter {
  resolve: (result: VideoResult) => void
  reject: (error: Error) => void
  sessionId?: string
}

type VideoDiagnosticKind =
  | 'recovered'
  | 'orphan-discarded'
  | 'orphan-pending'
  | 'stale-local'
  | 'detach'
  | 'tab-closed'
  | 'recovery-failed'

interface VideoDiagnosticEvent {
  at: string
  kind: VideoDiagnosticKind
  tabId: number
  sessionId?: string
  detail?: string
  bytes?: number
}

interface PendingOrphan {
  tabId: number
  sessionId: string
  state: string
  startedAt: string
  bytes: number
  reason: string
  error: string
  at: string
}

const MAX_DIAGNOSTIC_EVENTS = 100

/**
 * Chromium 拒绝 getMediaStreamId 的原文（extensions/browser/permissions 侧）：
 * "Extension has not been invoked for the current page (see activeTab permission). ..."
 * 只认这一句：其它 tabCapture 失败（例如 chrome:// 页面）不该被归到「未调用」。
 */
const TAB_NOT_INVOKED_PATTERN = /has not been invoked for the current page/i

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

function toCodedError(error: unknown): ErrorWithCode {
  if (error instanceof VideoTransferError) return createCodedError(error.message, error.code)
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return error as ErrorWithCode
  }
  return createCodedError(error instanceof Error ? error.message : String(error), 'VIDEO_ERROR')
}

function normalizeSessionInfo(raw: unknown): VideoSessionInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const { tabId, sessionId, startedAt, maxDurationMs, bytes, mimeType, state } = raw as Record<
    string,
    unknown
  >
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId <= 0) return null
  if (typeof sessionId !== 'string' || !sessionId) return null
  if (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) return null
  if (typeof maxDurationMs !== 'number' || !Number.isFinite(maxDurationMs) || maxDurationMs <= 0)
    return null
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
  if (typeof mimeType !== 'string' || !mimeType) return null
  if (state !== 'recording' && state !== 'stopping' && state !== 'completed') return null
  return { tabId, sessionId, startedAt, maxDurationMs, bytes, mimeType, state }
}

/**
 * 创建视频域：播放探测、录制、分段回传与下载。
 */
export function createVideoDomain({
  getTargetTab,
  evaluateInTabContext,
  browser,
  tabExists,
}: VideoDependencies) {
  const activeVideos = new Map<number, ActiveVideo>()
  const resultWaiters = new Map<number, VideoWaiter>()
  const transferAssembler = new VideoTransferAssembler()
  const events: VideoDiagnosticEvent[] = []
  const pendingOrphans = new Map<string, PendingOrphan>()
  let lastRecoveryAt: string | null = null
  let recoveredCount = 0
  let discardedOrphanCount = 0
  let pendingRecovery: Promise<void> | null = null

  function recordEvent(
    kind: VideoDiagnosticKind,
    tabId: number,
    extra: { sessionId?: string; detail?: string; bytes?: number } = {},
  ): void {
    const event: VideoDiagnosticEvent = { at: new Date().toISOString(), kind, tabId }
    if (extra.sessionId !== undefined) event.sessionId = extra.sessionId
    if (extra.detail !== undefined) event.detail = extra.detail
    if (extra.bytes !== undefined) event.bytes = extra.bytes
    events.push(event)
    if (events.length > MAX_DIAGNOSTIC_EVENTS) {
      events.splice(0, events.length - MAX_DIAGNOSTIC_EVENTS)
    }
  }

  function resolveWaiter(result: { tabId: number } & VideoResult): boolean {
    const waiter = resultWaiters.get(result.tabId)
    if (!waiter) return false
    resultWaiters.delete(result.tabId)
    waiter.resolve({ data: result.data, bytes: result.bytes, mimeType: result.mimeType })
    return true
  }

  function rejectWaiter(tabId: number, error: Error): void {
    const waiter = resultWaiters.get(tabId)
    if (!waiter) return
    resultWaiters.delete(tabId)
    waiter.reject(error)
  }

  /** 读会话级调用记录；读失败按无记录处理，诊断信息不能反过来打断录制流程。 */
  async function readInvocation(): Promise<ActionInvocationRecord> {
    if (!browser.readActionInvocation) return { tabs: {} }
    try {
      return await browser.readActionInvocation()
    } catch {
      return { tabs: {} }
    }
  }

  /** video status 的只读诊断字段：用户最近一次在哪个标签页调用过扩展。 */
  function invocationFields(record: ActionInvocationRecord): {
    invokedTabId: number | null
    invokedAt: string | null
  } {
    const latest = latestActionInvocation(record)
    return {
      invokedTabId: latest ? latest.tabId : null,
      invokedAt: latest ? latest.invokedAt : null,
    }
  }

  // 旧/测试替身路径：完整结果直接回调；生产环境由分段重组完成后 resolve 等待者。
  browser.addResultListener?.((result) => {
    resolveWaiter(result)
  })

  /**
   * 分段协议处理器（生产路径）：接收 offscreen 逐段回传的帧并重组。
   * 没有对应等待者的分段直接拒绝：SW 重启后旧等待者已丢失，不能把半个视频留在内存里。
   */
  async function handleTransferMessage(
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const tabId =
      typeof message.tabId === 'number' && Number.isSafeInteger(message.tabId)
        ? message.tabId
        : null
    const transferId = typeof message.transferId === 'string' ? message.transferId : ''
    try {
      if (tabId === null || !resultWaiters.has(tabId)) {
        throw createCodedError('No active video result waiter', 'VIDEO_ERROR')
      }
      const result = await transferAssembler.accept(message)
      if (result) {
        const waiter = resultWaiters.get(result.tabId)
        if (!waiter) throw createCodedError('No active video result waiter', 'VIDEO_ERROR')
        resultWaiters.delete(result.tabId)
        waiter.resolve({ data: result.data, bytes: result.bytes, mimeType: result.mimeType })
      }
      return { ok: true }
    } catch (error) {
      if (transferId) transferAssembler.release(transferId)
      const coded = toCodedError(error)
      if (tabId !== null) rejectWaiter(tabId, coded)
      return { ok: false, error: coded.message, code: coded.code || 'VIDEO_ERROR' }
    }
  }

  browser.addTransferMessageHandler?.(handleTransferMessage)

  async function stopRecording(
    tabId: number,
    active: ActiveVideo,
  ): Promise<Record<string, unknown>> {
    if (active.stopping) return await active.stopping
    active.stopping = (async () => {
      try {
        const resultPromise = new Promise<VideoResult>((resolve, reject) => {
          resultWaiters.set(tabId, {
            resolve,
            reject,
            ...(active.sessionId ? { sessionId: active.sessionId } : {}),
          })
        })
        // 响应失败时 resultPromise 可能永不被消费或稍后 reject：先挂 catch 避免未处理拒绝，
        // 真正的错误仍由下面 await 或 response 检查抛出。
        resultPromise.catch(() => {})
        const response = await browser.sendMessage({ type: 'autobrowser.video.stop', tabId })
        if (!response.ok)
          throw createCodedError(
            response.error || 'Failed to stop recording',
            typeof response.code === 'string' && response.code ? response.code : 'VIDEO_ERROR',
          )
        const result = await resultPromise
        if (result.bytes > VIDEO_MAX_BYTES)
          throw createCodedError(VIDEO_TOO_LARGE_MESSAGE, 'RESPONSE_TOO_LARGE')
        const completed = {
          recording: false,
          startedAt: active.startedAt,
          stoppedAt: new Date().toISOString(),
          chapters: active.chapters,
          ...result,
        }
        active.completed = completed
        return completed
      } finally {
        clearTimeout(active.timer)
        resultWaiters.delete(tabId)
      }
    })()
    return await active.stopping
  }

  async function checkTabExists(tabId: number): Promise<boolean> {
    if (tabExists) {
      try {
        return await tabExists(tabId)
      } catch {
        return false
      }
    }
    try {
      await getTargetTab(tabId)
      return true
    } catch {
      return false
    }
  }

  /**
   * 向 offscreen 询问现有会话。返回 null 表示无法确定（offscrreen 不可用/旧版不支持握手），
   * 此时不能做反向清理，避免把仍在录制的本地会话误判成残留。
   */
  async function listOffscreenSessions(): Promise<VideoSessionInfo[] | null> {
    try {
      if (browser.hasOffscreen && !(await browser.hasOffscreen())) return []
      const response = await browser.sendMessage({ type: 'autobrowser.video.list' })
      if (!response || response.ok !== true) return null
      const rawSessions = Array.isArray(response.sessions) ? response.sessions : []
      const sessions: VideoSessionInfo[] = []
      for (const raw of rawSessions) {
        const info = normalizeSessionInfo(raw)
        if (info) sessions.push(info)
      }
      return sessions
    } catch (error) {
      console.warn('autobrowser: failed to list offscreen video sessions', error)
      return null
    }
  }

  function adoptSession(session: VideoSessionInfo): void {
    const startedMs = Date.parse(session.startedAt)
    const maxDurationMs =
      session.maxDurationMs > 0 ? session.maxDurationMs : VIDEO_DEFAULT_MAX_DURATION_MS
    const elapsed = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0
    const remaining = Math.max(0, maxDurationMs - elapsed)
    const tabId = session.tabId
    const active: ActiveVideo = {
      startedAt: Number.isFinite(startedMs) ? session.startedAt : new Date().toISOString(),
      maxDurationMs,
      chapters: [],
      sessionId: session.sessionId,
      bytes: session.bytes,
      timer: setTimeout(() => {
        const current = activeVideos.get(tabId)
        if (current) void stopRecording(tabId, current).catch(() => {})
      }, remaining),
    }
    activeVideos.set(tabId, active)
    recoveredCount += 1
    recordEvent('recovered', tabId, { sessionId: session.sessionId, bytes: session.bytes })
  }

  async function discardOrphan(session: VideoSessionInfo, reason: string): Promise<boolean> {
    const key = `${session.tabId}:${session.sessionId}`
    try {
      const response = await browser.sendMessage({
        type: 'autobrowser.video.discard',
        tabId: session.tabId,
        sessionId: session.sessionId,
      })
      if (!response.ok) throw new Error(response.error || 'Failed to discard orphan video session')
      pendingOrphans.delete(key)
      discardedOrphanCount += 1
      recordEvent('orphan-discarded', session.tabId, {
        sessionId: session.sessionId,
        detail: reason,
        bytes: session.bytes,
      })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      pendingOrphans.set(key, {
        tabId: session.tabId,
        sessionId: session.sessionId,
        state: session.state,
        startedAt: session.startedAt,
        bytes: session.bytes,
        reason,
        error: message,
        at: new Date().toISOString(),
      })
      recordEvent('orphan-pending', session.tabId, {
        sessionId: session.sessionId,
        detail: `${reason}: ${message}`,
        bytes: session.bytes,
      })
      console.warn('autobrowser: failed to discard orphan video session', session.tabId, message)
      return false
    }
  }

  async function runRecovery(): Promise<void> {
    const at = new Date().toISOString()
    const sessions = await listOffscreenSessions()
    if (sessions === null) {
      recordEvent('recovery-failed', 0, { detail: 'failed to list offscreen video sessions' })
      return
    }
    lastRecoveryAt = at
    const seenTabs = new Set<number>()
    for (const session of sessions) {
      seenTabs.add(session.tabId)
      const localActive = activeVideos.get(session.tabId)
      const waiter = resultWaiters.get(session.tabId)
      if (localActive && localActive.sessionId === session.sessionId) {
        // 本后台生命周期内已建立关联：只同步已产出字节，等待计时器/stop 正常收敛。
        localActive.bytes = session.bytes
        continue
      }
      if (waiter && waiter.sessionId === session.sessionId) continue
      if (localActive || waiter) {
        // 本地已绑定另一会话：offscreen 这条无法归属，按孤儿终止，保留本地权威状态。
        await discardOrphan(session, 'conflicting local video session')
        continue
      }
      if (session.state !== 'recording') {
        // SW 重启时停止/回传进行中的会话已没有本地等待者，结果无法交付，直接丢弃释放内存。
        await discardOrphan(session, `session is ${session.state} without a result waiter`)
        continue
      }
      if (!(await checkTabExists(session.tabId))) {
        await discardOrphan(session, 'tab no longer exists')
        continue
      }
      adoptSession(session)
    }
    // 反向对账：本地 active/waiter 在 offscreen 中已不存在（offscreen 被重建/崩溃）时清理本地残留。
    for (const [tabId, active] of activeVideos) {
      if (seenTabs.has(tabId)) continue
      clearTimeout(active.timer)
      activeVideos.delete(tabId)
      const waiter = resultWaiters.get(tabId)
      if (waiter) {
        resultWaiters.delete(tabId)
        waiter.reject(
          createCodedError('Video recording session is no longer available', 'VIDEO_ERROR'),
        )
      }
      recordEvent('stale-local', tabId, {
        sessionId: active.sessionId,
        detail: 'offscreen session missing',
      })
    }
    for (const [tabId, waiter] of resultWaiters) {
      if (seenTabs.has(tabId)) continue
      resultWaiters.delete(tabId)
      waiter.reject(
        createCodedError('Video recording session is no longer available', 'VIDEO_ERROR'),
      )
      recordEvent('stale-local', tabId, {
        ...(waiter.sessionId ? { sessionId: waiter.sessionId } : {}),
        detail: 'result waiter without offscreen session',
      })
    }
  }

  async function recover(): Promise<void> {
    if (pendingRecovery) return await pendingRecovery
    pendingRecovery = runRecovery()
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        recordEvent('recovery-failed', 0, { detail })
        console.warn('autobrowser: failed to recover offscreen video sessions', error)
      })
      .finally(() => {
        pendingRecovery = null
      })
    return await pendingRecovery
  }

  /** 启动时若已发起握手恢复，命令先等它结束，避免读到未对账的中间态。 */
  async function awaitRecovery(): Promise<void> {
    if (!pendingRecovery) return
    try {
      await pendingRecovery
    } catch {
      // recover 内部已记录诊断，不阻塞正常命令。
    }
  }

  async function cleanupOrphans(): Promise<{
    attempted: number
    discarded: number
    remaining: number
  }> {
    const pending = [...pendingOrphans.values()]
    let discarded = 0
    for (const orphan of pending) {
      if (
        await discardOrphan(
          {
            tabId: orphan.tabId,
            sessionId: orphan.sessionId,
            startedAt: orphan.startedAt,
            maxDurationMs: VIDEO_DEFAULT_MAX_DURATION_MS,
            bytes: orphan.bytes,
            mimeType: 'video/webm',
            state:
              orphan.state === 'recording' || orphan.state === 'stopping'
                ? orphan.state
                : 'completed',
          },
          orphan.reason,
        )
      ) {
        discarded += 1
      }
    }
    return { attempted: pending.length, discarded, remaining: pendingOrphans.size }
  }

  async function cleanupTabOffscreen(tabId: number): Promise<void> {
    try {
      if (browser.hasOffscreen && !(await browser.hasOffscreen())) return
      const response = await browser.sendMessage({ type: 'autobrowser.video.discard', tabId })
      if (!response.ok) throw new Error(response.error || 'Failed to discard video session')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn('autobrowser: failed to discard video session for closed tab', tabId, message)
    }
  }

  async function start(tabId: TabInput, maxDurationMs = VIDEO_DEFAULT_MAX_DURATION_MS) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    // 生产环境在开始新录制前先和 offscreen 对账，避免上一次 SW 重启遗留的孤儿录制继续占着标签流/内存。
    if (browser.hasOffscreen) await recover()
    if (activeVideos.has(tab.id))
      throw createCodedError('Video recording is already active', 'VIDEO_ACTIVE')
    if (!Number.isFinite(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 3_600_000)
      throw createCodedError(
        'Video maxDurationMs must be between 1 and 3600000',
        'INVALID_COMMAND_ARGS',
      )
    await browser.ensureOffscreen()
    let streamId: string
    try {
      streamId = await browser.getMediaStreamId(tab.id)
    } catch (error) {
      const rawMessage = readErrorMessage(error)
      if (!TAB_NOT_INVOKED_PATTERN.test(rawMessage)) throw error
      // 只有一个原因会走到这里：扩展没在目标标签页被真实用户调用过（activeTab 前置条件），
      // 而程序化注入 / openPopup 都不算调用。裸抛 Chromium 原文用户无从下手，换成带稳定
      // 错误码的失败 + 下一步动作（见 src/core/error-actions.ts 的 VIDEO_TAB_NOT_INVOKED）。
      // 失败点在 sendMessage('autobrowser.video.start') 之前：还没建立录制会话、没开始采集，
      // 所以这个错误可以安全重试（retryable: true），与「录制开始后结果未知绝不重放」不冲突。
      const { invokedTabId, invokedAt } = invocationFields(await readInvocation())
      throw createCodedError(
        `Chromium refused to capture this tab: the autobrowser extension has not been invoked on it yet (activeTab precondition). Click the autobrowser toolbar icon on the target tab, then retry 'video start'.`,
        'VIDEO_TAB_NOT_INVOKED',
        {
          details: {
            tabId: tab.id,
            invokedTabId,
            invokedAt,
            // 原始 Chromium 报错留在 details 里供排查，不直接作为用户可见的主错误文案。
            chromiumMessage: rawMessage,
          },
        },
      )
    }
    const sessionId = crypto.randomUUID()
    const response = await browser.sendMessage({
      type: 'autobrowser.video.start',
      tabId: tab.id,
      streamId,
      sessionId,
      maxDurationMs,
    })
    if (!response.ok)
      throw createCodedError(response.error || 'Failed to start recording', 'VIDEO_ERROR')
    const startedAt =
      typeof response.startedAt === 'string' && response.startedAt
        ? response.startedAt
        : new Date().toISOString()
    const resolvedSessionId =
      typeof response.sessionId === 'string' && response.sessionId ? response.sessionId : sessionId
    const active: ActiveVideo = {
      startedAt,
      maxDurationMs,
      chapters: [],
      sessionId: resolvedSessionId,
      timer: setTimeout(() => {
        const current = activeVideos.get(tab.id)
        if (current) void stopRecording(tab.id, current).catch(() => {})
      }, maxDurationMs),
    }
    activeVideos.set(tab.id, active)
    return { recording: true, startedAt: active.startedAt, maxDurationMs }
  }

  async function status(tabId: TabInput) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    const active = activeVideos.get(tab.id)
    return {
      recording: Boolean(active && !active.completed),
      startedAt: active?.startedAt || null,
      maxDurationMs: active?.maxDurationMs || null,
      chapterCount: active?.chapters.length || 0,
      showActions: Boolean(active?.callouts),
      // 只读诊断：用户最近一次在哪个标签页调用过扩展（null 表示本会话内还没有记录）。
      ...invocationFields(await readInvocation()),
    }
  }

  async function stop(tabId: TabInput) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    const active = activeVideos.get(tab.id)
    if (!active) throw createCodedError('Video recording has not been started', 'VIDEO_NOT_STARTED')
    const result = await stopRecording(tab.id, active)
    activeVideos.delete(tab.id)
    return result
  }

  async function chapter(
    tabId: TabInput,
    title: string,
    description?: string,
    durationMs?: number,
  ) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    const active = activeVideos.get(tab.id)
    if (!active) throw createCodedError('Video recording has not been started', 'VIDEO_NOT_STARTED')
    const chapter: VideoChapter = {
      title,
      ...(description ? { description } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      at: new Date().toISOString(),
    }
    active.chapters.push(chapter)
    return { added: true, chapter }
  }

  async function showActions(tabId: TabInput, options: ActionCalloutOptions) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    const active = activeVideos.get(tab.id)
    if (!active) throw createCodedError('Video recording has not been started', 'VIDEO_NOT_STARTED')
    active.callouts = options
    return { showActions: true, ...options }
  }

  async function hideActions(tabId: TabInput) {
    await awaitRecovery()
    const tab = await getTargetTab(tabId)
    const active = activeVideos.get(tab.id)
    if (active) active.callouts = undefined
    await evaluateInTabContext(
      tab.id,
      `document.getElementById('autobrowser-video-callout')?.remove()`,
      { frameSelector: 'top' },
    )
    return { showActions: false }
  }

  return {
    start,
    status,
    stop,
    chapter,
    showActions,
    hideActions,
    /** 内部握手：与 offscreen 对账并恢复/清理孤儿会话。 */
    recover,
    /** 显式清理入口：重试之前失败、仍被标记为不可回收的孤儿会话。 */
    cleanupOrphans,
    /** 内部诊断：握手恢复、孤儿清理、detach/关 tab 收敛事件（不改变任何对外回执字段）。 */
    diagnostics: () => ({
      lastRecoveryAt,
      recoveredCount,
      discardedOrphanCount,
      events: events.map((event) => ({ ...event })),
      orphans: [...pendingOrphans.values()].map((orphan) => ({ ...orphan })),
    }),
    async handleAction(
      command: string,
      tabId: number,
      frameSelector: FrameSelector,
      selector: string,
      ok: boolean,
    ): Promise<void> {
      const active = activeVideos.get(tabId)
      const callouts = active?.callouts
      if (!active || !callouts) return
      const resolvedSelector = selector ? resolveAgentSelector(selector) : ''
      await evaluateInTabContext(
        tabId,
        `(() => {
          document.getElementById('autobrowser-video-callout')?.remove();
          const callout = document.createElement('div');
          callout.id = 'autobrowser-video-callout';
          callout.textContent = ${JSON.stringify(`${command}${ok ? '' : ' (failed)'}`)};
          callout.style.cssText = 'position:fixed;z-index:2147483647;padding:6px 10px;background:rgba(0,0,0,.8);color:white;font:12px sans-serif;pointer-events:none;' + ${JSON.stringify(callouts.position)};
          document.documentElement.appendChild(callout);
          setTimeout(() => callout.remove(), ${callouts.durationMs});
          const selector = ${JSON.stringify(resolvedSelector)};
          const style = ${JSON.stringify(callouts.highlightStyle || '')};
          if (selector && style) {
            const node = deepQuerySelector(document, selector);
            if (node) {
              const previous = node.style.outline;
              node.style.outline = style;
              setTimeout(() => { node.style.outline = previous; }, ${callouts.durationMs});
            }
          }
        })()`,
        frameSelector ? { frameSelector } : {},
      )
    },
    handleDetach(tabId: number): void {
      const active = activeVideos.get(tabId)
      if (!active) {
        const waiter = resultWaiters.get(tabId)
        if (!waiter) return
        resultWaiters.delete(tabId)
        waiter.reject(createCodedError('Tab detached during video recording', 'VIDEO_DETACHED'))
        recordEvent('detach', tabId, waiter.sessionId ? { sessionId: waiter.sessionId } : {})
        void browser.sendMessage({ type: 'autobrowser.video.stop', tabId }).catch(() => {})
        return
      }
      clearTimeout(active.timer)
      activeVideos.delete(tabId)
      resultWaiters
        .get(tabId)
        ?.reject(createCodedError('Tab detached during video recording', 'VIDEO_DETACHED'))
      resultWaiters.delete(tabId)
      recordEvent('detach', tabId, { sessionId: active.sessionId })
      void browser.sendMessage({ type: 'autobrowser.video.stop', tabId }).catch(() => {})
    },
    /** tab 关闭路径：清理本地状态并直接丢弃 offscreen 会话，不等待结果回传。 */
    handleTabRemoved(tabId: number): void {
      const active = activeVideos.get(tabId)
      if (active) clearTimeout(active.timer)
      activeVideos.delete(tabId)
      const waiter = resultWaiters.get(tabId)
      if (waiter) {
        resultWaiters.delete(tabId)
        waiter.reject(createCodedError('Tab detached during video recording', 'VIDEO_DETACHED'))
      }
      const hadSession = Boolean(active || waiter)
      recordEvent('tab-closed', tabId, {
        ...(active ? { sessionId: active.sessionId } : {}),
        ...(active?.bytes !== undefined ? { bytes: active.bytes } : {}),
        detail: hadSession ? 'cleared local video state' : 'cleanup offscreen session',
      })
      void cleanupTabOffscreen(tabId)
    },
  }
}
