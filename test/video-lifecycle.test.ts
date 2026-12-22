import { describe, expect, test } from 'bun:test'
import { createVideoDomain } from '../extension/background/video.js'
import {
  VIDEO_TRANSFER_CHUNK,
  VIDEO_TRANSFER_CHUNK_BYTES,
  VIDEO_TRANSFER_START,
  type VideoTransferAck,
} from '../extension/background/video-transfer.js'
import { createOffscreenRecorder, type OffscreenRecorder } from '../extension/offscreen-recorder.js'
import { stub, stubTab } from './test-doubles.js'

interface FakeRecorderHandle {
  mimeType: string
  state: string
  ondataavailable: ((event: { data: Blob }) => void) | null
  onerror: (() => void) | null
  onstop: (() => void) | null
  start: () => void
  stop: () => void
}

type BackgroundResponse = {
  ok: boolean
  error?: string
  code?: string
  sessions?: unknown
  [key: string]: unknown
}

type OffscreenSendHook = (message: Record<string, unknown>) => Promise<VideoTransferAck> | undefined
type BackgroundSendHook = (message: Record<string, unknown>) => BackgroundResponse | undefined

function patternBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length))
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 17 + 3) % 256
  return bytes
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function createHarness(
  options: {
    tabIds?: number[]
    safetyGraceMs?: number
    completedTtlMs?: number
    isTypeSupported?: (mimeType: string) => boolean
  } = {},
) {
  const tabs = new Set(options.tabIds ?? [1])
  const tracksStopped: number[] = []
  const recorders: FakeRecorderHandle[] = []
  const first = patternBytes(1_000)
  const rest = patternBytes(299_000)
  const expected = new Uint8Array(first.length + rest.length)
  expected.set(first)
  expected.set(rest, first.length)
  let offscreenExists = true
  let transferHandler:
    | ((message: Record<string, unknown>) => Promise<Record<string, unknown>>)
    | null = null
  let offscreenSendHook: OffscreenSendHook | null = null
  let backgroundSendHook: BackgroundSendHook | null = null
  let offscreen!: OffscreenRecorder
  const domains: Array<ReturnType<typeof createVideoDomain>> = []

  function sendToOffscreen(message: Record<string, unknown>): Promise<BackgroundResponse> {
    const hooked = backgroundSendHook?.(message)
    if (hooked) return Promise.resolve(hooked)
    return new Promise((resolve) => {
      offscreen.handleMessage(message, (response) => resolve(response as BackgroundResponse))
    })
  }

  async function offscreenSend(message: Record<string, unknown>): Promise<VideoTransferAck> {
    const hooked = offscreenSendHook?.(message)
    if (hooked) return await hooked
    if (!transferHandler) throw new Error('no background receiver')
    return (await transferHandler(message)) as VideoTransferAck
  }

  const stream = stub<MediaStream>({
    getTracks: () =>
      [
        {
          stop: () => {
            tracksStopped.push(1)
          },
        },
        {
          stop: () => {
            tracksStopped.push(2)
          },
        },
      ] as unknown as MediaStreamTrack[],
  })

  offscreen = createOffscreenRecorder(
    {
      getUserMedia: async () => stream,
      createRecorder: (_stream, recorderOptions) => {
        const handle: FakeRecorderHandle = {
          mimeType: recorderOptions.mimeType || 'video/webm',
          state: 'inactive',
          ondataavailable: null,
          onerror: null,
          onstop: null,
          start() {
            this.state = 'recording'
            this.ondataavailable?.({ data: new Blob([first], { type: this.mimeType }) })
          },
          stop() {
            this.state = 'inactive'
            this.ondataavailable?.({ data: new Blob([rest], { type: this.mimeType }) })
            this.onstop?.()
          },
        }
        recorders.push(handle)
        return handle as unknown as MediaRecorder
      },
      isTypeSupported: options.isTypeSupported ?? (() => true),
      sendMessage: offscreenSend,
    },
    {
      ...(options.safetyGraceMs !== undefined ? { safetyGraceMs: options.safetyGraceMs } : {}),
      ...(options.completedTtlMs !== undefined ? { completedTtlMs: options.completedTtlMs } : {}),
    },
  )

  function createDomain() {
    const domain = createVideoDomain({
      getTargetTab: async (tabId) => {
        const id = typeof tabId === 'number' ? tabId : Number(String(tabId ?? 1))
        if (!tabs.has(id)) throw new Error('tab closed')
        return stubTab(id)
      },
      tabExists: async (tabId) => tabs.has(tabId),
      evaluateInTabContext: stub<Parameters<typeof createVideoDomain>[0]['evaluateInTabContext']>(
        async () => ({ value: undefined }),
      ),
      browser: {
        getMediaStreamId: async () => 'stream-id',
        ensureOffscreen: async () => {
          offscreenExists = true
        },
        sendMessage: sendToOffscreen,
        hasOffscreen: async () => offscreenExists,
        addTransferMessageHandler: (handler) => {
          transferHandler = handler
        },
      },
    })
    domains.push(domain)
    return domain
  }

  async function dispatchTransfer(
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!transferHandler) throw new Error('no transfer handler registered')
    return await transferHandler(message)
  }

  async function cleanup(): Promise<void> {
    for (const domain of domains) {
      for (const tabId of [1, 2, 3]) domain.handleTabRemoved(tabId)
    }
    offscreen.dispose()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  return {
    tabs,
    tracksStopped,
    recorders,
    first,
    rest,
    expected,
    offscreen,
    createDomain,
    dispatchTransfer,
    cleanup,
    setOffscreenSendHook: (hook: OffscreenSendHook | null) => {
      offscreenSendHook = hook
    },
    setBackgroundSendHook: (hook: BackgroundSendHook | null) => {
      backgroundSendHook = hook
    },
  }
}

describe('video offscreen lifecycle and handshake', () => {
  test('prefers vp8 when both vp8 and vp9 are supported, with vp9/webm fallbacks', async () => {
    const preferred = createHarness({
      tabIds: [1],
      isTypeSupported: (mimeType) =>
        mimeType === 'video/webm;codecs=vp8' || mimeType === 'video/webm;codecs=vp9',
    })
    try {
      await preferred.offscreen.startRecording({ tabId: 1, streamId: 'stream-id' })
      expect(preferred.recorders[0]?.mimeType).toBe('video/webm;codecs=vp8')
      expect(preferred.offscreen.listSessions()[0]?.mimeType).toBe('video/webm;codecs=vp8')
    } finally {
      await preferred.cleanup()
    }

    const vp9Fallback = createHarness({
      tabIds: [1],
      isTypeSupported: (mimeType) =>
        mimeType === 'video/webm;codecs=vp9' || mimeType === 'video/webm',
    })
    try {
      await vp9Fallback.offscreen.startRecording({ tabId: 1, streamId: 'stream-id' })
      expect(vp9Fallback.recorders[0]?.mimeType).toBe('video/webm;codecs=vp9')
    } finally {
      await vp9Fallback.cleanup()
    }

    const webmFallback = createHarness({
      tabIds: [1],
      isTypeSupported: (mimeType) => mimeType === 'video/webm',
    })
    try {
      await webmFallback.offscreen.startRecording({ tabId: 1, streamId: 'stream-id' })
      expect(webmFallback.recorders[0]?.mimeType).toBe('video/webm')
    } finally {
      await webmFallback.cleanup()
    }
  })

  test('SW restart handshake recovers a live offscreen recording and stop transfers it in segments', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      // 模拟上一个 SW 启动的录制：offscreen document 仍存活，会话仍在 recording。
      const started = await h.offscreen.startRecording({
        tabId: 1,
        streamId: 'stream-id',
        sessionId: 'session-restart',
        maxDurationMs: 600_000,
      })
      const before = h.offscreen.listSessions()
      expect(before).toEqual([
        {
          tabId: 1,
          sessionId: 'session-restart',
          startedAt: started.startedAt,
          maxDurationMs: 600_000,
          bytes: 1_000,
          mimeType: 'video/webm;codecs=vp8',
          state: 'recording',
        },
      ])

      // 模拟 SW 重启：新的 background 域没有任何本地状态，靠启动握手恢复。
      const domain = h.createDomain()
      await domain.recover()
      expect(await domain.status(1)).toEqual({
        recording: true,
        startedAt: started.startedAt,
        maxDurationMs: 600_000,
        chapterCount: 0,
        showActions: false,
        // 只读诊断字段：该测试替身没注入调用记录，按无记录返回 null。
        invokedTabId: null,
        invokedAt: null,
      })
      const diagnostics = domain.diagnostics()
      expect(diagnostics.lastRecoveryAt).toBeString()
      expect(diagnostics.recoveredCount).toBe(1)
      expect(diagnostics.events).toContainEqual(
        expect.objectContaining({
          kind: 'recovered',
          tabId: 1,
          sessionId: 'session-restart',
          bytes: 1_000,
        }),
      )

      const result = (await domain.stop(1)) as Record<string, unknown>
      expect(result).toMatchObject({
        recording: false,
        startedAt: started.startedAt,
        stoppedAt: expect.any(String),
        chapters: [],
        bytes: 300_000,
        mimeType: 'video/webm;codecs=vp8',
      })
      expect(Buffer.from(String(result.data), 'base64')).toEqual(Buffer.from(h.expected))
      expect(h.offscreen.listSessions()).toEqual([])
      expect(h.tracksStopped.length).toBeGreaterThanOrEqual(2)
    } finally {
      await h.cleanup()
    }
  })

  test('handshake discards orphan sessions whose tab closed and adopts live ones', async () => {
    const h = createHarness({ tabIds: [1, 2] })
    try {
      await h.offscreen.startRecording({
        tabId: 1,
        streamId: 'stream-id',
        sessionId: 'live-1',
        maxDurationMs: 600_000,
      })
      await h.offscreen.startRecording({
        tabId: 2,
        streamId: 'stream-id',
        sessionId: 'orphan-closed',
        maxDurationMs: 600_000,
      })
      h.tabs.delete(2)

      const domain = h.createDomain()
      await domain.recover()

      expect(await domain.status(1)).toMatchObject({ recording: true })
      expect(h.offscreen.listSessions().map((session) => session.tabId)).toEqual([1])
      const diagnostics = domain.diagnostics()
      expect(diagnostics.recoveredCount).toBe(1)
      expect(diagnostics.discardedOrphanCount).toBe(1)
      expect(diagnostics.orphans).toEqual([])
      expect(diagnostics.events).toContainEqual(
        expect.objectContaining({
          kind: 'orphan-discarded',
          tabId: 2,
          sessionId: 'orphan-closed',
          detail: 'tab no longer exists',
        }),
      )
    } finally {
      await h.cleanup()
    }
  })

  test('safety timer stops a recording whose background timer is gone; handshake or TTL releases it', async () => {
    const h = createHarness({ tabIds: [1], safetyGraceMs: 5, completedTtlMs: 30 })
    try {
      await h.offscreen.startRecording({
        tabId: 1,
        streamId: 'stream-id',
        sessionId: 'done-1',
        maxDurationMs: 5,
      })
      await waitFor(() => h.offscreen.listSessions()[0]?.state === 'completed')
      expect(h.offscreen.listSessions()[0]).toMatchObject({
        sessionId: 'done-1',
        state: 'completed',
        bytes: 300_000,
      })

      const domain = h.createDomain()
      await domain.recover()
      expect(h.offscreen.listSessions()).toEqual([])
      const diagnostics = domain.diagnostics()
      expect(diagnostics.discardedOrphanCount).toBe(1)
      expect(diagnostics.events).toContainEqual(
        expect.objectContaining({
          kind: 'orphan-discarded',
          tabId: 1,
          sessionId: 'done-1',
          detail: 'session is completed without a result waiter',
        }),
      )

      // 没有任何 background 认领时，completed 会话也会在 TTL 后自行释放。
      await h.offscreen.startRecording({
        tabId: 1,
        streamId: 'stream-id',
        sessionId: 'ttl-1',
        maxDurationMs: 5,
      })
      await waitFor(() => h.offscreen.listSessions().length === 0)
    } finally {
      await h.cleanup()
    }
  })

  test('failed orphan discard is marked unrecoverable and explicit cleanupOrphans retries it', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      await h.offscreen.startRecording({
        tabId: 1,
        streamId: 'stream-id',
        sessionId: 'orphan-1',
        maxDurationMs: 600_000,
      })
      h.tabs.delete(1)
      let failDiscard = true
      h.setBackgroundSendHook((message) => {
        if (message.type === 'autobrowser.video.discard' && failDiscard) {
          return { ok: false, error: 'discard failed' }
        }
        return undefined
      })

      const domain = h.createDomain()
      await domain.recover()
      let diagnostics = domain.diagnostics()
      expect(diagnostics.discardedOrphanCount).toBe(0)
      expect(diagnostics.orphans).toEqual([
        expect.objectContaining({
          tabId: 1,
          sessionId: 'orphan-1',
          error: 'discard failed',
          reason: 'tab no longer exists',
        }),
      ])
      expect(diagnostics.events).toContainEqual(
        expect.objectContaining({ kind: 'orphan-pending', tabId: 1, sessionId: 'orphan-1' }),
      )
      expect(h.offscreen.listSessions()).toHaveLength(1)

      failDiscard = false
      expect(await domain.cleanupOrphans()).toEqual({ attempted: 1, discarded: 1, remaining: 0 })
      diagnostics = domain.diagnostics()
      expect(diagnostics.orphans).toEqual([])
      expect(diagnostics.discardedOrphanCount).toBe(1)
      expect(diagnostics.events).toContainEqual(
        expect.objectContaining({ kind: 'orphan-discarded', tabId: 1, sessionId: 'orphan-1' }),
      )
      expect(h.offscreen.listSessions()).toEqual([])
    } finally {
      await h.cleanup()
    }
  })

  test('local active recording whose offscreen session disappeared is cleaned during handshake', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      const domain = h.createDomain()
      await domain.start(1)
      const sessionId = h.offscreen.listSessions()[0]!.sessionId
      expect(h.offscreen.discardSession(1)).toBe(true)
      expect(h.offscreen.listSessions()).toEqual([])

      await domain.recover()
      expect(await domain.status(1)).toMatchObject({ recording: false })
      expect(domain.diagnostics().events).toContainEqual(
        expect.objectContaining({
          kind: 'stale-local',
          tabId: 1,
          sessionId,
          detail: 'offscreen session missing',
        }),
      )
    } finally {
      await h.cleanup()
    }
  })

  test('tab close and detach paths both converge to no residual recording', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      const domain = h.createDomain()
      await domain.start(1)
      const sessionId = h.offscreen.listSessions()[0]!.sessionId
      domain.handleTabRemoved(1)
      expect(await domain.status(1)).toMatchObject({ recording: false })
      await waitFor(() => h.offscreen.listSessions().length === 0)
      expect(domain.diagnostics().events).toContainEqual(
        expect.objectContaining({ kind: 'tab-closed', tabId: 1, sessionId }),
      )

      await domain.start(1)
      expect(h.offscreen.listSessions()).toHaveLength(1)
      domain.handleDetach(1)
      expect(await domain.status(1)).toMatchObject({ recording: false })
      await waitFor(() => h.offscreen.listSessions().length === 0)
      expect(domain.diagnostics().events).toContainEqual(
        expect.objectContaining({ kind: 'detach', tabId: 1 }),
      )
    } finally {
      await h.cleanup()
    }
  })

  test('incomplete segmented transfer rejects stop instead of producing a half video', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      const domain = h.createDomain()
      await domain.start(1)
      let dropped = 0
      h.setOffscreenSendHook((message) => {
        if (message.type === VIDEO_TRANSFER_CHUNK && message.sequence === 0) {
          dropped += 1
          return Promise.resolve({ ok: true })
        }
        return undefined
      })

      await expect(domain.stop(1)).rejects.toMatchObject({ code: 'VIDEO_ERROR' })
      expect(dropped).toBe(1)
      expect(h.offscreen.listSessions()).toEqual([])
    } finally {
      await h.cleanup()
    }
  })

  test('start triggers handshake and discards orphan recordings before starting', async () => {
    const h = createHarness({ tabIds: [1, 2] })
    try {
      await h.offscreen.startRecording({
        tabId: 2,
        streamId: 'stream-id',
        sessionId: 'orphan-start',
        maxDurationMs: 600_000,
      })
      h.tabs.delete(2)

      const domain = h.createDomain()
      await domain.start(1)
      expect(domain.diagnostics().events).toContainEqual(
        expect.objectContaining({
          kind: 'orphan-discarded',
          tabId: 2,
          sessionId: 'orphan-start',
        }),
      )
      expect(h.offscreen.listSessions().map((session) => session.tabId)).toEqual([1])

      const result = (await domain.stop(1)) as Record<string, unknown>
      expect(result).toMatchObject({ recording: false, bytes: 300_000 })
      expect(Buffer.from(String(result.data), 'base64')).toEqual(Buffer.from(h.expected))
    } finally {
      await h.cleanup()
    }
  })

  test('segmented transfer frames without a waiter are rejected and never buffered', async () => {
    const h = createHarness({ tabIds: [1] })
    try {
      const domain = h.createDomain()
      const response = await h.dispatchTransfer({
        type: VIDEO_TRANSFER_START,
        transferId: 'no-waiter',
        sessionId: 'session-x',
        tabId: 1,
        sequence: 0,
        totalChunks: 0,
        totalBytes: 0,
        totalChars: 0,
        chunkBytes: VIDEO_TRANSFER_CHUNK_BYTES,
        mimeType: 'video/webm',
        sha256: 'a'.repeat(64),
      })
      expect(response).toMatchObject({
        ok: false,
        code: 'VIDEO_ERROR',
        error: 'No active video result waiter',
      })
      expect(domain.diagnostics().events).toEqual([])
    } finally {
      await h.cleanup()
    }
  })
})
