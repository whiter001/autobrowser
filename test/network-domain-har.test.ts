import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import {
  HAR_CHECKPOINT_MAX_BODY_BYTES,
  HAR_CHECKPOINT_MAX_BYTES,
} from '../extension/background/network-capture.js'
import { createExtensionState } from '../extension/background/state.js'
import { NETWORK_ENABLE_PARAMS } from '../extension/background/network-enable-params.js'
import { asDebuggerCommand, stubDebuggerCommand, stubTab } from './test-doubles.js'

interface HarEntryLike {
  request: { url: string; postData?: { text?: string; comment?: string } }
  response: {
    content: { text?: string; comment?: string; size?: number; encoding?: string }
  }
}

interface CheckpointRecordLike {
  requestId?: string
  postData?: string
  postDataTruncated?: boolean
  responseBody?: string
  responseBodyBase64?: boolean
  responseBodyTruncated?: boolean
}

describe('network domain HAR export', () => {
  test('startHar enables Network with buffer params before recording', async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = []
    const network = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: asDebuggerCommand((_tabId, method, params) => {
        calls.push(params === undefined ? { method } : { method, params })
        return {}
      }),
    })

    const started = (await network.startHar(1)) as { captureId: string }
    expect(calls.find((call) => call.method === 'Network.enable')?.params).toEqual(
      NETWORK_ENABLE_PARAMS,
    )
    await network.stopHar({ captureId: started.captureId })
  })

  test('recovers a checkpoint after the network domain is recreated', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    }
    const state = createExtensionState(57978)
    state.network.requests.push({
      id: '1:old',
      requestId: 'old',
      tabId: 1,
      url: 'https://example.com/old',
      startedAt: '2000-01-01T00:00:00.000Z',
    })
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const started = await network.startHar(1)
    const captureId = started.captureId as string
    expect(captureId).toBeString()
    expect(captureId.length).toBeGreaterThan(0)
    expect(await network.getHarStatus()).toMatchObject({
      captureId,
      captureTabId: 1,
      captureRequestCount: 0,
      requestCount: 1,
      checkpoint: { captureId, available: true, recoverable: false, requestCount: 0 },
    })
    state.network.requests.push({
      id: '1:r1',
      requestId: 'r1',
      tabId: 1,
      url: 'https://example.com/api',
      method: 'GET',
      status: 200,
      startedAt: new Date().toISOString(),
    })
    expect(await network.stopHar({ captureId })).toMatchObject({
      captureId,
      captureTabId: 1,
      checkpoint: { saved: true },
    })
    expect(await network.getHarStatus()).toMatchObject({
      recording: false,
      captureId,
      // 正常停止后顶层与 checkpoint 都是 false，不应被误判为 stale。
      checkpoint: { recording: false, stale: false },
    })

    const recreated = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    expect(await recreated.getHarStatus()).toMatchObject({
      captureId: null,
      checkpoint: {
        captureId,
        available: true,
        recoverable: true,
        captureTabId: 1,
        requestCount: 1,
        stale: false,
        recovery: {
          truncated: false,
          originalRequestCount: 1,
          storedRequestCount: 1,
          droppedRequestCount: 0,
          bodiesTruncated: 0,
        },
      },
    })
    const recovered = await recreated.recoverHar()
    expect(recovered).toMatchObject({
      captureId,
      recovered: true,
      captureTabId: 1,
      requestCount: 1,
      recovery: {
        truncated: false,
        originalRequestCount: 1,
        storedRequestCount: 1,
        droppedRequestCount: 0,
        bodiesTruncated: 0,
      },
    })
    expect(recovered.startedAt).toBeString()
    expect(recovered.har).toBeObject()
  })

  test('flags a leftover recording checkpoint as stale after the runtime is rebuilt', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    }
    const network = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const { captureId } = (await network.startHar(1)) as { captureId: string }

    // 录制进行中：实时状态与 checkpoint 一致，stale 必须为 false 且没有 stale 提示。
    const live = await network.getHarStatus()
    expect(live).toMatchObject({
      recording: true,
      checkpoint: { recording: true, stale: false },
    })
    expect(live.suggestedAction).toBeUndefined()

    // 模拟扩展运行态重建：内存里的 HAR 状态被清空，但持久化 checkpoint 仍记着录制中。
    const recreated = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const status = await recreated.getHarStatus()
    expect(status).toMatchObject({
      recording: false,
      checkpoint: {
        available: true,
        recording: true,
        stale: true,
        captureId,
      },
    })
    // 必须点明当前没有活动 capture，并给出 recover 旧检查点或 start 新捕获（会替换旧捕获）的路径。
    expect(status.suggestedAction).toContain('No HAR capture is currently active')
    expect(status.suggestedAction).toContain('network har recover')
    expect(status.suggestedAction).toContain('network har start')
  })

  test('guarded stop rejects stale IDs without changing recording and returns ordered unique URLs', async () => {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })
    const old = await network.startHar(1)
    // 同一时刻只允许一个活动 capture：先按旧 captureId 停止，才能开始新的 capture。
    await network.stopHar({ captureId: old.captureId as string })
    const { captureId } = (await network.startHar(1, { maxRequests: 3 })) as { captureId: string }
    for (const [index, url] of ['excluded', 'b', 'a', 'b'].entries()) {
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: `r${index}`,
        request: { url: `https://example.com/${url}`, method: 'GET' },
      })
    }
    await expect(network.stopHar({ captureId: old.captureId as string })).rejects.toThrow(
      'does not match',
    )
    expect(await network.getHarStatus()).toMatchObject({
      recording: true,
      captureId,
      captureRequestCount: 3,
    })
    const result = await network.stopHar({ captureId, includeUrls: true })
    expect(result).toMatchObject({
      recording: false,
      captureId,
      requestCount: 3,
      urls: ['https://example.com/b', 'https://example.com/a'],
    })
    await expect(network.stopHar({ captureId })).rejects.toThrow('not recording')
    expect((await network.stopHar()).urls).toBeUndefined()
  })

  test('second start is rejected while a capture is active and leaves the original capture intact', async () => {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })
    const first = (await network.startHar(1)) as { captureId: string }
    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'r0',
      request: { url: 'https://example.com/first', method: 'GET' },
    })

    let busy: (Error & { code?: string; details?: unknown; suggestedAction?: string }) | null = null
    try {
      await network.startHar(1, { maxRequests: 3 })
    } catch (error) {
      busy = error as typeof busy
    }
    expect(busy).not.toBeNull()
    expect(busy!.code).toBe('HAR_CAPTURE_BUSY')
    expect(busy!.details).toMatchObject({ captureId: first.captureId, captureTabId: 1 })
    expect(busy!.suggestedAction).toContain(`network har stop --capture-id ${first.captureId}`)
    expect(busy!.suggestedAction).toContain('Only if this workflow owns that capture')
    expect(busy!.suggestedAction).toContain("never stop another workflow's capture")

    // 被拒绝的 start 不能影响原 capture：仍在录制，captureId 与导出窗口都没变。
    expect(state.network.harRecording).toBe(true)
    expect(await network.getHarStatus()).toMatchObject({
      recording: true,
      captureId: first.captureId,
      captureTabId: 1,
      captureRequestCount: 1,
    })

    // 后续 stop 仍然只认原 captureId，原 capture 的请求照常导出。
    const stopped = await network.stopHar({ captureId: first.captureId })
    expect(stopped).toMatchObject({
      recording: false,
      captureId: first.captureId,
      requestCount: 1,
    })
  })

  test('concurrent starts on different tabs cannot both pass the busy check', async () => {
    const state = createExtensionState(57978)
    let enableCalls = 0
    let releaseFirstEnable!: () => void
    const firstEnable = new Promise<void>((resolve) => {
      releaseFirstEnable = resolve
    })
    const checkpointWrites: Array<Record<string, unknown>> = []
    const network = createNetworkDomain({
      state,
      getTargetTab: async (tabId) => stubTab(Number(tabId)),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: asDebuggerCommand(async () => {
        enableCalls += 1
        if (enableCalls === 1) await firstEnable
        return {}
      }),
      storageLocalSet: async (items: Record<string, unknown>) => {
        checkpointWrites.push(items)
      },
    })

    const firstStart = network.startHar(1)
    const secondStart = network.startHar(2)
    releaseFirstEnable()
    const [first, second] = await Promise.allSettled([firstStart, secondStart])

    expect(first.status).toBe('fulfilled')
    expect(second.status).toBe('rejected')
    if (first.status !== 'fulfilled' || second.status !== 'rejected') {
      throw new Error('expected exactly one successful HAR start')
    }
    const busy = second.reason as Error & {
      code?: string
      details?: unknown
      suggestedAction?: string
    }
    expect(busy.code).toBe('HAR_CAPTURE_BUSY')
    expect(busy.details).toMatchObject({ captureId: first.value.captureId, captureTabId: 1 })
    expect(enableCalls).toBe(1)
    expect(checkpointWrites).toHaveLength(1)
    expect(await network.getHarStatus()).toMatchObject({
      recording: true,
      captureId: first.value.captureId,
      captureTabId: 1,
    })
    await network.stopHar({ captureId: first.value.captureId as string })
  })

  test('a failed start releases the global lock for an already queued start', async () => {
    let targetLookups = 0
    const network = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => {
        targetLookups += 1
        if (targetLookups === 1) throw new Error('target lookup failed')
        return stubTab(2)
      },
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })

    const firstStart = network.startHar(1)
    const secondStart = network.startHar(2)
    const [first, second] = await Promise.allSettled([firstStart, secondStart])
    expect(first.status).toBe('rejected')
    expect(second.status).toBe('fulfilled')
    if (second.status !== 'fulfilled') throw new Error('queued start should succeed')
    expect(second.value).toMatchObject({ recording: true, captureTabId: 2 })
    await network.stopHar({ captureId: second.value.captureId as string })
  })

  test('start checkpoint failure still returns the live capture identity', async () => {
    const network = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      storageLocalSet: async () => {
        throw new Error('checkpoint quota exceeded')
      },
    })

    const started = (await network.startHar(1)) as {
      captureId: string
      checkpoint: { saved: boolean; error?: string }
      suggestedAction?: string
    }
    expect(started.captureId).toBeString()
    expect(started.checkpoint).toMatchObject({
      saved: false,
      error: 'checkpoint quota exceeded',
    })
    expect(started.suggestedAction).toContain('Keep the returned captureId')
    expect(await network.getHarStatus()).toMatchObject({
      recording: true,
      captureId: started.captureId,
      captureTabId: 1,
    })

    await expect(network.startHar(2)).rejects.toMatchObject({
      code: 'HAR_CAPTURE_BUSY',
      details: { captureId: started.captureId, captureTabId: 1 },
    })
    await expect(network.stopHar({ captureId: started.captureId })).resolves.toMatchObject({
      recording: false,
      captureId: started.captureId,
      checkpoint: { saved: false, error: 'checkpoint quota exceeded' },
    })
  })

  test('start is rejected for a legacy active capture without a public captureId', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })

    let busy: (Error & { code?: string; details?: unknown; suggestedAction?: string }) | null = null
    try {
      await network.startHar(1)
    } catch (error) {
      busy = error as typeof busy
    }
    expect(busy).not.toBeNull()
    expect(busy!.code).toBe('HAR_CAPTURE_BUSY')
    expect(busy!.details).toMatchObject({ captureId: null })
    expect(busy!.suggestedAction).toContain('network har stop')
    expect(busy!.suggestedAction).toContain('Only if this workflow owns that legacy capture')
    expect(busy!.suggestedAction).toContain("never stop another workflow's capture")
    expect(state.network.harRecording).toBe(true)
  })

  test('start is allowed when only a stale checkpoint remains and no capture is active', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    }
    const first = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    await first.startHar(1)

    // 模拟扩展运行态重建：内存里没有活动 capture，只剩落盘的 stale checkpoint。
    const recreated = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    expect(await recreated.getHarStatus()).toMatchObject({
      recording: false,
      checkpoint: { recording: true, stale: true },
    })

    const started = (await recreated.startHar(1)) as { captureId: string }
    expect(started.captureId).toBeString()
    expect(await recreated.getHarStatus()).toMatchObject({
      recording: true,
      captureId: started.captureId,
    })
  })

  test('unknown and legacy checkpoint capture IDs remain null', async () => {
    const network = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      storageLocalGet: async (key) => ({ [key]: { requests: [{ url: 'https://example.com/' }] } }),
    })
    expect(await network.getHarStatus()).toMatchObject({
      captureId: null,
      checkpoint: { captureId: null },
    })
    expect(await network.recoverHar()).toMatchObject({ captureId: null })
    expect(await network.stopHar()).toMatchObject({ captureId: null })
  })

  test('legacy recording state does not expose a fabricated capture ID', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    const stored: Record<string, unknown> = {}
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      storageLocalSet: async (items) => {
        Object.assign(stored, items)
      },
    })
    expect(await network.getHarStatus()).toMatchObject({ recording: true, captureId: null })
    await expect(network.stopHar({ captureId: 'unknown' })).rejects.toThrow('does not match')
    expect(state.network.harRecording).toBe(true)
    expect(await network.stopHar()).toMatchObject({ captureId: null })
    expect(stored['autobrowser.harCheckpoint']).toMatchObject({ captureId: null })
  })

  test('capture include and exclude patterns filter HAR without deleting global history', async () => {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })
    expect(
      await network.startHar(1, {
        includePattern: 'video.twimg.com',
        excludePattern: '/audio/',
      }),
    ).toMatchObject({ includePattern: 'video.twimg.com', excludePattern: '/audio/' })

    const urls = [
      'https://video.twimg.com/video/1.m4s',
      'https://video.twimg.com/audio/1.m4s',
      'https://example.com/page.js',
    ]
    for (const [index, url] of urls.entries()) {
      await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
        requestId: `r${index}`,
        request: { url, method: 'GET', headers: {} },
      })
    }

    const result = (await network.stopHar()) as {
      requestCount: number
      har: { log: { entries: Array<{ request: { url: string } }> } }
    }
    expect(result.requestCount).toBe(1)
    expect(result.har.log.entries.map((entry) => entry.request.url)).toEqual([urls[0]!])
    expect(state.network.requests.map((record) => record.url)).toEqual(urls)
    expect(network.listRequests({ allTabs: true, allEpochs: true })).toMatchObject({ total: 3 })
  })

  test('stopHar returns a complete HAR payload without extra round trips', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    state.network.harStartedAt = '2026-04-20T15:00:00.000Z'

    const beforeRecording = {
      id: '1:before',
      requestId: 'before',
      tabId: 1,
      url: 'https://example.com/before',
      method: 'GET',
      startedAt: '2026-04-20T14:59:59.000Z',
      durationMs: 4,
      status: 200,
      statusText: 'OK',
    }
    const firstRecorded = {
      id: '1:first',
      requestId: 'first',
      tabId: 1,
      url: 'https://example.com/first',
      method: 'POST',
      postData: '{"step":1}',
      requestHeaders: { 'content-type': 'application/json' },
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"ok":true}',
      responseMimeType: 'application/json',
      startedAt: '2026-04-20T15:00:00.500Z',
      durationMs: 12,
      waitMs: 8,
      receiveMs: 4,
      status: 201,
      statusText: 'Created',
    }
    const secondRecorded = {
      id: '1:second',
      requestId: 'second',
      tabId: 1,
      url: 'https://example.com/second',
      method: 'GET',
      startedAt: '2026-04-20T15:00:01.000Z',
      durationMs: 5,
      status: 204,
      statusText: 'No Content',
    }

    state.network.requests = [secondRecorded, beforeRecording, firstRecorded]
    state.network.requestMap = new Map(
      [beforeRecording, firstRecorded, secondRecorded].map((record) => [record.id, record]),
    )
    const emptyDebuggerCommand = async <TResult = unknown>(): Promise<TResult> => ({}) as TResult

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => {
        throw new Error('not used in this test')
      },
      sendRawDebuggerCommand: emptyDebuggerCommand,
      sendDebuggerCommand: emptyDebuggerCommand,
    })

    const result = (await network.stopHar()) as {
      recording: boolean
      startedAt: string | null
      stoppedAt: string
      requestCount: number
      har: {
        log: {
          version: string
          creator: { name: string; version: string }
          entries: Array<{
            request: { url: string; method: string }
            response: { status: number; content: { text?: string } }
          }>
        }
      }
    }

    expect(result.recording).toBe(false)
    expect(result.startedAt).toBe('2026-04-20T15:00:00.000Z')
    expect(result.stoppedAt.length).toBeGreaterThan(0)
    expect(result.requestCount).toBe(2)
    expect(result.har.log.version).toBe('1.2')
    expect(result.har.log.creator).toEqual({
      name: 'autobrowser',
      version: '0.1.0',
    })
    expect(result.har.log.entries).toHaveLength(2)
    expect(result.har.log.entries.map((entry) => entry.request.url)).toEqual([
      'https://example.com/first',
      'https://example.com/second',
    ])
    expect(result.har.log.entries[0]).toMatchObject({
      request: {
        method: 'POST',
        url: 'https://example.com/first',
      },
      response: {
        status: 201,
        content: {
          text: '{"ok":true}',
        },
      },
    })
    expect(state.network.harRecording).toBe(false)
    expect(state.network.harStartedAt).toBeNull()
  })

  test('stopHar waits for in-flight response body fetches before exporting', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    state.network.harStartedAt = '2026-04-20T15:00:00.000Z'

    let resolveBody: ((value: { body: string; base64Encoded: boolean }) => void) | null = null
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      // getResponseBody 挂起直到测试手动放行，模拟 stop 时 body 抓取仍在飞行中
      sendRawDebuggerCommand: async <TResult = unknown>(
        _tabId: number,
        method: string,
      ): Promise<TResult> => {
        if (method === 'Network.getResponseBody') {
          return (await new Promise<{ body: string; base64Encoded: boolean }>((resolve) => {
            resolveBody = resolve
          })) as TResult
        }
        return {} as TResult
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { url: 'https://example.com/slow', method: 'GET', headers: {} },
      type: 'XHR',
      timestamp: 100,
      wallTime: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: 101,
      encodedDataLength: 10,
    })

    const stopPromise = network.stopHar() as Promise<{
      har: { log: { entries: Array<{ response: { content: { text?: string } } }> } }
    }>
    // body 未放行前 stopHar 必须保持等待
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state.network.pendingBodyFetches.size).toBe(1)

    resolveBody!({ body: '{"slow":true}', base64Encoded: false })
    const result = await stopPromise
    expect(result.har.log.entries[0]?.response.content.text).toBe('{"slow":true}')
    expect(state.network.pendingBodyFetches.size).toBe(0)
  })

  test('stopHar checkpoints active capture limits before resetting them', async () => {
    const stored: Record<string, unknown> = {}
    const state = createExtensionState(57978)
    state.network.harRecording = true
    state.network.harStartedAt = '2026-04-20T15:00:00.000Z'
    state.network.harMaxRequests = null
    state.network.harMaxBodyBytes = null

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    })

    await network.stopHar()

    const checkpoint = stored['autobrowser.harCheckpoint'] as {
      recording: boolean
      maxRequests: number | null
      maxBodyBytes: number | null
    }
    expect(checkpoint).toMatchObject({
      recording: false,
      maxRequests: null,
      maxBodyBytes: null,
    })
    expect(state.network.harMaxRequests as number | null).toBe(1000)
    expect(state.network.harMaxBodyBytes as number | null).toBe(256 * 1024)
  })

  test('stopHar still exports HAR when checkpoint storage fails', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    state.network.harStartedAt = '2026-04-20T15:00:00.000Z'
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      storageLocalSet: async () => {
        throw new Error('Resource::kQuotaBytes quota exceeded')
      },
    })

    const result = (await network.stopHar()) as {
      har?: unknown
      checkpoint?: { saved?: boolean; error?: string }
      suggestedAction?: string
    }

    expect(result.har).toBeTruthy()
    expect(result.checkpoint).toMatchObject({
      saved: false,
      error: 'Resource::kQuotaBytes quota exceeded',
    })
    expect(result.suggestedAction).toContain('HAR export succeeded')
    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: { degraded: false, reason: null },
      checkpoint: {
        available: false,
        recoverable: false,
        error: 'Resource::kQuotaBytes quota exceeded',
      },
    })
    expect(state.network.harRecording).toBe(false)
    expect(state.network.harMaxRequests).toBe(1000)
    expect(state.network.harMaxBodyBytes).toBe(256 * 1024)
  })

  test('stopHar exports HAR with a body error comment when CDP body fetch exceeds quota', async () => {
    const state = createExtensionState(57978)
    state.network.harRecording = true
    state.network.harStartedAt = '2026-04-20T15:00:00.000Z'

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(
        _tabId: number,
        method: string,
      ): Promise<TResult> => {
        if (method === 'Network.getResponseBody') {
          throw new Error('Resource::kQuotaBytes quota exceeded')
        }
        return {} as TResult
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-quota',
      request: { url: 'https://example.com/big.js', method: 'GET', headers: {} },
      type: 'Script',
      timestamp: 100,
      wallTime: 100,
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-quota',
      timestamp: 101,
      encodedDataLength: 300000,
    })

    const result = (await network.stopHar()) as {
      har: { log: { entries: Array<{ response: { content: { comment?: string } } }> } }
    }

    expect(result.har.log.entries[0]?.response.content.comment).toContain(
      'Resource::kQuotaBytes quota exceeded',
    )
  })

  test('respects unlimited HAR limits during capture', async () => {
    const state = createExtensionState(57978)
    const bigText = 'x'.repeat(300_000)

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    await network.startHar(1, { maxRequests: null, maxBodyBytes: null })

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-1',
      request: {
        url: 'https://example.com/big',
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        postData: bigText,
      },
      type: 'Document',
      timestamp: 100,
      wallTime: 100,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-1',
      response: {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
      timestamp: 101,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: 102,
      encodedDataLength: bigText.length,
    })

    const detail = (await network.getRequestDetail('1:req-1')) as {
      request: {
        postData?: string
        postDataTruncated?: boolean
        responseBodyTruncated?: boolean
      }
    }

    expect(state.network.harMaxRequests).toBeNull()
    expect(state.network.harMaxBodyBytes).toBeNull()
    expect(detail.request.postDataTruncated).toBeFalse()
    expect(detail.request.responseBodyTruncated).toBeFalse()
    expect(detail.request.postData).toBe(bigText)
  })

  test('truncates large request and response bodies before storing them', async () => {
    const state = createExtensionState(57978)
    const bigText = 'x'.repeat(300_000)
    const sendCalls: Array<{ tabId: number; method: string; params?: Record<string, unknown> }> = []

    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: async <TResult = unknown>(
        tabId: number,
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<TResult> => {
        sendCalls.push({ tabId, method, params })

        if (method === 'Network.getResponseBody') {
          return { body: bigText, base64Encoded: false } as TResult
        }

        return {} as TResult
      },
      sendDebuggerCommand: async <TResult = unknown>(): Promise<TResult> => ({}) as TResult,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'req-1',
      request: {
        url: 'https://example.com/big',
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        postData: bigText,
      },
      type: 'Document',
      timestamp: 100,
      wallTime: 100,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.responseReceived', {
      requestId: 'req-1',
      response: {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
      timestamp: 101,
    })

    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: 102,
      encodedDataLength: bigText.length,
    })

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(sendCalls.some((call) => call.method === 'Network.getResponseBody')).toBeFalse()

    const detail = (await network.getRequestDetail('1:req-1')) as {
      request: {
        postData?: string
        postDataTruncated?: boolean
        postDataBytes?: number
        responseBody?: string
        responseBodyTruncated?: boolean
        responseBodyBytes?: number
      }
      summary: { requestBodyTruncated?: boolean; responseBodyTruncated?: boolean }
      harEntry: {
        request: { postData?: { text?: string; comment?: string } }
        response: { content: { text?: string; comment?: string } }
      }
    }

    expect(detail.request.postDataTruncated).toBeTrue()
    expect(detail.request.responseBodyTruncated).toBeTrue()
    expect(detail.request.postDataBytes).toBeGreaterThan(detail.request.postData?.length || 0)
    expect(detail.request.responseBodyBytes).toBeGreaterThan(
      detail.request.responseBody?.length || 0,
    )
    expect(detail.summary.requestBodyTruncated).toBeTrue()
    expect(detail.summary.responseBodyTruncated).toBeTrue()
    expect(detail.harEntry.request.postData?.comment).toContain('truncated by autobrowser')
    expect(detail.harEntry.response.content.comment).toContain('truncated by autobrowser')
    expect(detail.harEntry.response.content.text?.length || 0).toBeLessThan(bigText.length)
  })

  test('bounds the recovery checkpoint to 4MiB, keeps newest requests and still exports the full HAR', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    }
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const started = (await network.startHar(1)) as {
      captureId: string
      checkpoint: { saved: boolean; recovery?: Record<string, unknown> }
    }
    // 空 capture 的恢复副本没有裁剪。
    expect(started.checkpoint).toMatchObject({
      saved: true,
      recovery: {
        truncated: false,
        originalRequestCount: 0,
        storedRequestCount: 0,
        droppedRequestCount: 0,
        bodiesTruncated: 0,
        maxBytes: HAR_CHECKPOINT_MAX_BYTES,
        maxBodyBytes: HAR_CHECKPOINT_MAX_BODY_BYTES,
      },
    })

    const responseBody = 'y'.repeat(20_000)
    const postData = 'x'.repeat(2_000)
    const baseTime = Date.now() + 1000
    for (let index = 0; index < 1000; index += 1) {
      state.network.requests.push({
        id: `1:r${index}`,
        requestId: `r${index}`,
        tabId: 1,
        url: `https://example.com/item/${index}`,
        method: 'POST',
        status: 200,
        postData,
        responseBody,
        responseMimeType: 'application/json',
        startedAt: new Date(baseTime + index).toISOString(),
      })
    }

    const stopped = (await network.stopHar({ captureId: started.captureId })) as {
      requestCount: number
      checkpoint: { saved: boolean; recovery?: Record<string, unknown> }
      har: { log: { entries: HarEntryLike[] } }
    }
    // 正常 stop 的 HAR 与 requestCount 基于完整 retained，不受恢复副本裁剪影响。
    expect(stopped.requestCount).toBe(1000)
    expect(stopped.har.log.entries).toHaveLength(1000)
    const fullEntry = stopped.har.log.entries.at(-1)!
    expect(fullEntry.request.url).toBe('https://example.com/item/999')
    expect(fullEntry.response.content.text).toBe(responseBody)
    expect(fullEntry.response.content.comment).toBeUndefined()

    const checkpoint = stored['autobrowser.harCheckpoint'] as {
      requests: CheckpointRecordLike[]
      recovery: Record<string, unknown>
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(checkpoint)).length
    expect(serializedBytes).toBeLessThanOrEqual(HAR_CHECKPOINT_MAX_BYTES)

    const storedCount = checkpoint.requests.length
    expect(storedCount).toBeGreaterThan(0)
    expect(storedCount).toBeLessThan(1000)
    // 超过总上限时保留最新、丢弃最老，并把裁剪量写进 recovery。
    expect(checkpoint.requests.at(-1)?.requestId).toBe('r999')
    expect(checkpoint.requests[0]?.requestId).not.toBe('r0')
    expect(checkpoint.recovery).toMatchObject({
      truncated: true,
      originalRequestCount: 1000,
      storedRequestCount: storedCount,
      droppedRequestCount: 1000 - storedCount,
      bodiesTruncated: storedCount,
      maxBytes: HAR_CHECKPOINT_MAX_BYTES,
      maxBodyBytes: HAR_CHECKPOINT_MAX_BODY_BYTES,
    })
    for (const record of checkpoint.requests) {
      expect(record.responseBody).toHaveLength(HAR_CHECKPOINT_MAX_BODY_BYTES)
      expect(record.responseBodyTruncated).toBeTrue()
      expect(record.postData).toBe(postData)
    }

    // 原记录只读：截断只发生在 clone 出来的恢复副本里。
    expect(state.network.requests[0]?.responseBody).toBe(responseBody)
    expect(state.network.requests[0]?.responseBodyTruncated).toBeUndefined()
    expect(state.network.requests[999]?.responseBody).toBe(responseBody)

    const liveStatus = (await network.getHarStatus()) as {
      checkpoint: { requestCount: number; recovery?: Record<string, unknown> }
    }
    expect(liveStatus.checkpoint.requestCount).toBe(storedCount)
    expect(liveStatus.checkpoint.recovery).toMatchObject({
      truncated: true,
      originalRequestCount: 1000,
      storedRequestCount: storedCount,
      droppedRequestCount: 1000 - storedCount,
      bodiesTruncated: storedCount,
    })

    const recreated = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    expect(
      ((await recreated.getHarStatus()) as { checkpoint: { recovery?: unknown } }).checkpoint
        .recovery,
    ).toMatchObject({
      truncated: true,
      originalRequestCount: 1000,
      storedRequestCount: storedCount,
      droppedRequestCount: 1000 - storedCount,
    })
    const recovered = (await recreated.recoverHar()) as {
      requestCount: number
      recovery?: Record<string, unknown>
      har: { log: { entries: HarEntryLike[] } }
    }
    expect(recovered.requestCount).toBe(storedCount)
    expect(recovered.recovery).toMatchObject({
      truncated: true,
      originalRequestCount: 1000,
      storedRequestCount: storedCount,
      droppedRequestCount: 1000 - storedCount,
      bodiesTruncated: storedCount,
    })
    expect(recovered.har.log.entries).toHaveLength(storedCount)
    const recoveredEntry = recovered.har.log.entries.at(-1)!
    expect(recoveredEntry.request.url).toBe('https://example.com/item/999')
    expect(recoveredEntry.response.content.text).toHaveLength(HAR_CHECKPOINT_MAX_BODY_BYTES)
    // 恢复 entry 自带已有 comment，裁剪不是静默的。
    expect(recoveredEntry.response.content.comment).toBe('body truncated by autobrowser')
  })

  test('truncates base64 and text bodies in the recovery copy with explicit HAR comments', async () => {
    const stored: Record<string, unknown> = {}
    const storage = {
      storageLocalSet: async (items: Record<string, unknown>) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key: string) => ({ [key]: stored[key] }),
    }
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const started = (await network.startHar(1)) as { captureId: string }
    const base64Body = 'A'.repeat(40_000)
    const textBody = 'p'.repeat(20_000)
    const startedAt = new Date(Date.now() + 1000).toISOString()
    state.network.requests.push(
      {
        id: '1:b64',
        requestId: 'b64',
        tabId: 1,
        url: 'https://example.com/blob',
        method: 'GET',
        status: 200,
        responseBody: base64Body,
        responseBodyBase64: true,
        responseBodyBytes: 40_000,
        responseMimeType: 'application/octet-stream',
        startedAt,
      },
      {
        id: '1:txt',
        requestId: 'txt',
        tabId: 1,
        url: 'https://example.com/text',
        method: 'POST',
        status: 200,
        postData: textBody,
        postDataBytes: 20_000,
        startedAt,
      },
    )

    const stopped = (await network.stopHar({ captureId: started.captureId })) as {
      har: { log: { entries: HarEntryLike[] } }
    }
    // 正常导出仍是完整 body，base64 语义不变。
    const fullBase64 = stopped.har.log.entries.find((entry) => entry.request.url.endsWith('/blob'))!
    expect(fullBase64.response.content.text).toBe(base64Body)
    expect(fullBase64.response.content.encoding).toBe('base64')

    const checkpoint = stored['autobrowser.harCheckpoint'] as {
      requests: CheckpointRecordLike[]
      recovery: Record<string, unknown>
    }
    const storedBase64 = checkpoint.requests.find((record) => record.requestId === 'b64')!
    // base64 体沿用“空 body + truncated”语义，原编码标记保留。
    expect(storedBase64.responseBody).toBe('')
    expect(storedBase64.responseBodyTruncated).toBeTrue()
    expect(storedBase64.responseBodyBase64).toBeTrue()
    const storedText = checkpoint.requests.find((record) => record.requestId === 'txt')!
    expect(storedText.postData).toHaveLength(HAR_CHECKPOINT_MAX_BODY_BYTES)
    expect(storedText.postDataTruncated).toBeTrue()
    expect(checkpoint.recovery).toMatchObject({
      truncated: true,
      originalRequestCount: 2,
      storedRequestCount: 2,
      droppedRequestCount: 0,
      bodiesTruncated: 2,
    })

    const recreated = createNetworkDomain({
      state: createExtensionState(57978),
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
      ...storage,
    })
    const recovered = (await recreated.recoverHar()) as {
      har: { log: { entries: HarEntryLike[] } }
    }
    const recoveredBase64 = recovered.har.log.entries.find((entry) =>
      entry.request.url.endsWith('/blob'),
    )!
    expect(recoveredBase64.response.content.text).toBeUndefined()
    expect(recoveredBase64.response.content.comment).toBe('body truncated by autobrowser')
    const recoveredText = recovered.har.log.entries.find((entry) =>
      entry.request.url.endsWith('/text'),
    )!
    expect(recoveredText.request.postData?.text).toHaveLength(HAR_CHECKPOINT_MAX_BODY_BYTES)
    expect(recoveredText.request.postData?.comment).toBe('body truncated by autobrowser')
  })
})
