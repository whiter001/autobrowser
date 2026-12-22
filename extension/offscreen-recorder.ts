import {
  VIDEO_DEFAULT_MAX_DURATION_MS,
  VIDEO_OFFSCREEN_COMPLETED_TTL_MS,
  VIDEO_OFFSCREEN_SAFETY_GRACE_MS,
} from '../src/core/timeouts.js'
import {
  sendVideoTransfer,
  type VideoSessionInfo,
  type VideoTransferAck,
} from './background/video-transfer.js'

/** Chrome 的 tab 采集走 mandatory 约束，lib.dom 的 MediaTrackConstraints 没有这个成员。 */
interface TabCaptureVideoConstraints extends MediaTrackConstraints {
  mandatory?: { chromeMediaSource?: string; chromeMediaSourceId?: string }
}

export interface OffscreenRecorderDependencies {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  createRecorder: (stream: MediaStream, options: MediaRecorderOptions) => MediaRecorder
  isTypeSupported: (mimeType: string) => boolean
  sendMessage: (message: Record<string, unknown>) => Promise<VideoTransferAck>
  randomId?: () => string
}

export interface OffscreenRecorderOptions {
  /** 后台计时器失效（例如 SW 被回收）时，在 maxDurationMs 之后多久自动停录。 */
  safetyGraceMs?: number
  /** 已停录但等不到 stop/握手清理的会话最多保留多久，避免长时间占用内存。 */
  completedTtlMs?: number
}

interface OffscreenRecorderSession {
  tabId: number
  sessionId: string
  startedAt: string
  maxDurationMs: number
  stream: MediaStream
  recorder: MediaRecorder
  chunks: Blob[]
  bytes: number
  mimeType: string
  phase: 'recording' | 'stopping' | 'completed'
  finishTask: Promise<Uint8Array<ArrayBuffer>> | null
  stopTask: Promise<void> | null
  safetyTimer: ReturnType<typeof setTimeout> | null
  completedTimer: ReturnType<typeof setTimeout> | null
  abortController: AbortController
}

export interface OffscreenRecorder {
  startRecording: (input: {
    tabId: number
    streamId: string
    sessionId?: string
    maxDurationMs?: number
  }) => Promise<{ sessionId: string; startedAt: string; maxDurationMs: number }>
  stopRecording: (tabId: number) => Promise<void>
  discardSession: (tabId: number, sessionId?: string) => boolean
  listSessions: () => VideoSessionInfo[]
  handleMessage: (
    message: Record<string, unknown>,
    sendResponse: (response: Record<string, unknown>) => void,
  ) => boolean
  dispose: () => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
  }
  return undefined
}

/**
 * 创建 offscreen 侧录制会话管理器。
 *
 * offscreen document 在 SW 重启期间仍存活，因此会话必须保留 tabId / sessionId / startedAt /
 * maxDurationMs / 已产出字节等握手信息：SW 重启后 background 靠 list 握手发现并恢复或清理会话。
 */
export function createOffscreenRecorder(
  deps: OffscreenRecorderDependencies,
  options: OffscreenRecorderOptions = {},
): OffscreenRecorder {
  const sessions = new Map<number, OffscreenRecorderSession>()
  const safetyGraceMs = options.safetyGraceMs ?? VIDEO_OFFSCREEN_SAFETY_GRACE_MS
  const completedTtlMs = options.completedTtlMs ?? VIDEO_OFFSCREEN_COMPLETED_TTL_MS
  const randomId = deps.randomId ?? (() => crypto.randomUUID())

  function clearTimers(session: OffscreenRecorderSession): void {
    if (session.safetyTimer !== null) {
      clearTimeout(session.safetyTimer)
      session.safetyTimer = null
    }
    if (session.completedTimer !== null) {
      clearTimeout(session.completedTimer)
      session.completedTimer = null
    }
  }

  function stopTracks(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // 已停止的轨道无需再次处理。
      }
    }
  }

  function stopRecorder(session: OffscreenRecorderSession): Promise<void> {
    const recorder = session.recorder
    if (recorder.state === 'inactive') return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      recorder.onerror = () => reject(new Error('MediaRecorder failed'))
      recorder.onstop = () => resolve()
      try {
        recorder.stop()
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 停录并读出完整字节；重复调用复用同一个 finishTask，避免重复 stop。 */
  function finishRecorder(session: OffscreenRecorderSession): Promise<Uint8Array<ArrayBuffer>> {
    if (session.finishTask) return session.finishTask
    session.finishTask = (async () => {
      try {
        await stopRecorder(session)
      } finally {
        stopTracks(session.stream)
      }
      const blob = new Blob(session.chunks, { type: session.mimeType })
      const buffer = await blob.arrayBuffer()
      const bytes = new Uint8Array(buffer)
      session.bytes = bytes.byteLength
      return bytes
    })()
    return session.finishTask
  }

  /**
   * 安全兜底：background 的 maxDurationMs 计时器随 SW 消失时，这里自行停录并保留结果，
   * 等待后续 stop 或握手清理；保留超过 completedTtlMs 仍无人认领则直接释放。
   */
  function handleSafetyTimeout(tabId: number): void {
    const session = sessions.get(tabId)
    if (!session || session.phase !== 'recording') return
    session.safetyTimer = null
    void finishRecorder(session).then(
      (bytes) => {
        if (sessions.get(tabId) !== session || session.phase !== 'recording') return
        session.phase = 'completed'
        session.bytes = bytes.byteLength
        session.completedTimer = setTimeout(() => {
          if (sessions.get(tabId) !== session) return
          sessions.delete(tabId)
          clearTimers(session)
        }, completedTtlMs)
      },
      () => {
        if (sessions.get(tabId) === session) {
          sessions.delete(tabId)
          clearTimers(session)
        }
      },
    )
  }

  async function startRecording(input: {
    tabId: number
    streamId: string
    sessionId?: string
    maxDurationMs?: number
  }): Promise<{ sessionId: string; startedAt: string; maxDurationMs: number }> {
    const { tabId, streamId } = input
    if (!Number.isSafeInteger(tabId) || tabId <= 0) throw new Error('Invalid tab id')
    if (!streamId) throw new Error('Invalid stream id')
    if (sessions.has(tabId)) throw new Error('Recording is already active')
    const maxDurationMs =
      typeof input.maxDurationMs === 'number' &&
      Number.isFinite(input.maxDurationMs) &&
      input.maxDurationMs > 0
        ? Math.floor(input.maxDurationMs)
        : VIDEO_DEFAULT_MAX_DURATION_MS
    const sessionId = input.sessionId || randomId()
    const videoConstraints: TabCaptureVideoConstraints = {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    }
    const stream = await deps.getUserMedia({
      video: videoConstraints,
      audio: false,
    })
    // 编码偏好按用户授权改为 vp8 优先：vp8 + 下面的 250ms timeslice 首帧延迟更短，短录制也能拿到
    // 非空 WebM（本机实测 5s 录制已有数据；4s 边界及更短录制仍可能受采集/合成器启动延迟波动影响）。
    // vp9 / 通用 webm 保留为不同平台与 Chromium 版本的兼容回退。
    const mimeType = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'].find((type) =>
      deps.isTypeSupported(type),
    )
    if (!mimeType) {
      stopTracks(stream)
      throw new Error('MediaRecorder does not support WebM')
    }
    let recorder: MediaRecorder
    try {
      recorder = deps.createRecorder(stream, { mimeType })
    } catch (error) {
      stopTracks(stream)
      throw error
    }
    const startedAt = new Date().toISOString()
    const session: OffscreenRecorderSession = {
      tabId,
      sessionId,
      startedAt,
      maxDurationMs,
      stream,
      recorder,
      chunks: [],
      bytes: 0,
      mimeType: recorder.mimeType || mimeType,
      phase: 'recording',
      finishTask: null,
      stopTask: null,
      safetyTimer: null,
      completedTimer: null,
      abortController: new AbortController(),
    }
    sessions.set(tabId, session)
    recorder.ondataavailable = (event) => {
      if (event.data.size) {
        session.chunks.push(event.data)
        session.bytes += event.data.size
      }
    }
    // 编码诊断（Chrome for Testing 153，配合下面保持不变的 250ms timeslice；这是用户授权的选择）：
    // - 旧的默认 vp9 + timeslice 首个非空 ondataavailable 分片要约 7.5s 才出现；录制不足约 8s
    //   就 stop 时 chunks 总量为 0，video stop 会返回 bytes:0 / 空 data（命令本身成功，不是失败）；
    //   本机复测 vp9 在 4s / 4.5s / 5s / 6s 短录仍是 0，vp8 5s 可稳定拿到非空数据；
    // - vp8 的首帧输出更早，因此把默认偏好从 vp9 改为 vp8；vp9 / 通用 webm 作为不同平台/
    //   版本不支持 vp8 时的回退。
    // timeslice 仍为 250ms，分段传输协议不变；极短录制（例如 1.5s，采集/合成器启动延迟尚未
    // 结束时）仍可能没有帧，遇到空数据可适当延长录制再试。
    try {
      recorder.start(250)
    } catch (error) {
      sessions.delete(tabId)
      stopTracks(stream)
      throw error
    }
    session.safetyTimer = setTimeout(
      () => handleSafetyTimeout(tabId),
      maxDurationMs + safetyGraceMs,
    )
    return { sessionId, startedAt, maxDurationMs }
  }

  async function stopRecording(tabId: number): Promise<void> {
    const session = sessions.get(tabId)
    if (!session) throw new Error('Recording has not been started')
    if (session.stopTask) return await session.stopTask
    session.phase = 'stopping'
    clearTimers(session)
    session.stopTask = (async () => {
      try {
        const bytes = await finishRecorder(session)
        session.bytes = bytes.byteLength
        await sendVideoTransfer({
          transferId: randomId(),
          sessionId: session.sessionId,
          tabId: session.tabId,
          mimeType: session.mimeType,
          bytes,
          signal: session.abortController.signal,
          sendFrame: deps.sendMessage,
        })
        if (sessions.get(tabId) === session) sessions.delete(tabId)
      } catch (error) {
        // 停录或分段回传失败必须释放会话与轨道，不能留下看似仍在录的残留会话。
        if (sessions.get(tabId) === session) sessions.delete(tabId)
        clearTimers(session)
        throw error
      }
    })()
    return await session.stopTask
  }

  function discardSession(tabId: number, sessionId?: string): boolean {
    const session = sessions.get(tabId)
    if (!session) return false
    if (sessionId !== undefined && session.sessionId !== sessionId) return false
    session.abortController.abort()
    clearTimers(session)
    sessions.delete(tabId)
    // 直接停止 recorder 与轨道，不触发结果回传；in-flight stopTask 会因 abort/ack 失败退出。
    if (session.recorder.state !== 'inactive') {
      try {
        session.recorder.stop()
      } catch {
        // 已停止
      }
    }
    stopTracks(session.stream)
    return true
  }

  function listSessions(): VideoSessionInfo[] {
    return [...sessions.values()].map((session) => ({
      tabId: session.tabId,
      sessionId: session.sessionId,
      startedAt: session.startedAt,
      maxDurationMs: session.maxDurationMs,
      bytes: session.bytes,
      mimeType: session.mimeType,
      state: session.phase,
    }))
  }

  function handleMessage(
    message: Record<string, unknown>,
    sendResponse: (response: Record<string, unknown>) => void,
  ): boolean {
    const type = message?.type
    if (type === 'autobrowser.video.start') {
      void startRecording({
        tabId: Number(message.tabId),
        streamId: typeof message.streamId === 'string' ? message.streamId : '',
        ...(typeof message.sessionId === 'string' && message.sessionId
          ? { sessionId: message.sessionId }
          : {}),
        ...(typeof message.maxDurationMs === 'number'
          ? { maxDurationMs: message.maxDurationMs }
          : {}),
      }).then(
        (info) => sendResponse({ ok: true, ...info }),
        (error: unknown) => sendResponse({ ok: false, error: errorMessage(error) }),
      )
      return true
    }
    if (type === 'autobrowser.video.stop') {
      void stopRecording(Number(message.tabId)).then(
        () => sendResponse({ ok: true }),
        (error: unknown) => {
          const code = errorCode(error)
          sendResponse({ ok: false, error: errorMessage(error), ...(code ? { code } : {}) })
        },
      )
      return true
    }
    if (type === 'autobrowser.video.list') {
      sendResponse({ ok: true, sessions: listSessions() })
      return false
    }
    if (type === 'autobrowser.video.discard') {
      const tabId = Number(message.tabId)
      const sessionId =
        typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : undefined
      const discarded = discardSession(tabId, sessionId)
      sendResponse({ ok: true, discarded })
      return false
    }
    return false
  }

  function dispose(): void {
    for (const tabId of sessions.keys()) discardSession(tabId)
  }

  return {
    startRecording,
    stopRecording,
    discardSession,
    listSessions,
    handleMessage,
    dispose,
  }
}

function installOffscreenRecorder(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.onMessage?.addListener) return
  const recorder = createOffscreenRecorder({
    getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
    createRecorder: (stream, options) => new MediaRecorder(stream, options),
    isTypeSupported: (mimeType) => MediaRecorder.isTypeSupported(mimeType),
    sendMessage: (message) => chrome.runtime.sendMessage(message),
  })
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false
    return recorder.handleMessage(message as Record<string, unknown>, (response) =>
      sendResponse(response),
    )
  })
}

installOffscreenRecorder()
