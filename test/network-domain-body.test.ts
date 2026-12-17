import { describe, expect, spyOn, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import { createExtensionState } from '../extension/background/state.js'
import { stubDebuggerCommand, stubTab } from './test-doubles.js'

describe('network body scheduler', () => {
  function harness() {
    const state = createExtensionState(57978)
    const calls: Array<{
      tabId: number
      requestId: string
      resolve: (body: { body: string }) => void
      reject: (error: Error) => void
    }> = []
    const stored: Record<string, unknown> = {}
    const network = createNetworkDomain({
      state,
      getTargetTab: async (tabId) => stubTab(Number(tabId || 1)),
      sendDebuggerCommand: stubDebuggerCommand({}),
      sendRawDebuggerCommand: async <TResult = unknown>(
        tabId: number,
        method: string,
        params?: Record<string, unknown>,
      ): Promise<TResult> => {
        expect(method).toBe('Network.getResponseBody')
        return (await new Promise<{ body: string }>((resolve, reject) => {
          calls.push({ tabId, requestId: String(params?.requestId), resolve, reject })
        })) as TResult
      },
      storageLocalSet: async (items) => {
        Object.assign(stored, items)
      },
      storageLocalGet: async (key) => ({ [key]: stored[key] }),
    })
    const request = async (requestId: string, tabId = 1, finish = true) => {
      await network.handleEvent({ tabId }, 'Network.requestWillBeSent', {
        requestId,
        request: { url: `https://example.com/${requestId}` },
      })
      if (finish) await network.handleEvent({ tabId }, 'Network.loadingFinished', { requestId })
    }
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    }
    return { state, network, calls, stored, request, flush }
  }

  test('har maxRequests 不裁剪跨 tab 历史，stop 只导出窗口内最新 N 条且历史仍可查', async () => {
    const { state, network, calls, request, flush } = harness()
    // 已有多个 tab 的历史：capture 之前产生
    await request('t1-old-1', 1)
    await request('t1-old-2', 1)
    await request('t2-old-1', 2)
    const historyBefore = state.network.requests.map((record) => record.id)
    expect(historyBefore).toHaveLength(3)

    await network.startHar(1, { maxRequests: 2 })
    await request('t1-new-1', 1)
    await request('t2-new-1', 2)
    await request('t1-new-2', 1)
    await request('t1-new-3', 1)

    // 新请求只追加：全局历史一条不丢，窗口上限不参与缓冲裁剪
    expect(state.network.requests.map((record) => record.id)).toEqual([
      ...historyBefore,
      '1:t1-new-1',
      '2:t2-new-1',
      '1:t1-new-2',
      '1:t1-new-3',
    ])
    expect(network.listRequests({ allTabs: true, allEpochs: true })).toMatchObject({ total: 7 })

    // 放行所有 body 抓取，避免 stop 等待；每轮释放后可能继续 pump 出新任务
    let resolvedCalls = 0
    for (let round = 0; round < 10 && state.network.pendingBodyFetches.size > 0; round += 1) {
      for (const call of calls.slice(resolvedCalls)) call.resolve({ body: 'body' })
      resolvedCalls = calls.length
      await flush()
    }
    expect(state.network.pendingBodyFetches.size).toBe(0)

    const result = (await network.stopHar()) as {
      requestCount: number
      har: { log: { entries: Array<{ request: { url: string } }> } }
    }
    // capture 绑定 tab 1：只导出该 tab 窗口内最新 2 条
    expect(result.requestCount).toBe(2)
    expect(result.har.log.entries.map((entry) => entry.request.url).sort()).toEqual([
      'https://example.com/t1-new-2',
      'https://example.com/t1-new-3',
    ])

    // stop 之后跨 tab 历史仍完整可查
    expect(state.network.requests).toHaveLength(7)
    expect(state.network.requestMap.size).toBe(7)
    expect(network.listRequests({ allTabs: true, allEpochs: true })).toMatchObject({ total: 7 })
    expect(state.network.requestMap.get('1:t1-old-1')).toMatchObject({ id: '1:t1-old-1' })
    expect(state.network.requestMap.get('2:t2-old-1')).toMatchObject({ id: '2:t2-old-1' })
  })

  test('quota exhaustion opens the body circuit, drains queued work and resets on a new capture', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1)
    for (let index = 0; index < 8; index += 1) await request(`quota-${index}`)
    expect(calls).toHaveLength(4)

    calls[0]!.reject(new Error('Resource::kQuotaBytes quota exceeded'))
    await flush()
    expect(calls).toHaveLength(4)
    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: {
        degraded: true,
        reason: 'Resource::kQuotaBytes quota exceeded',
        droppedQueued: 4,
        active: 3,
        queued: 0,
      },
    })

    for (const call of calls.slice(1)) call.resolve({ body: 'remaining' })
    await flush()
    expect(state.network.pendingBodyFetches.size).toBe(0)
    const stopped = await network.stopHar()
    expect(stopped).toMatchObject({ bodyCapture: { degraded: true, droppedQueued: 4 } })

    await network.startHar(1)
    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: { degraded: false, reason: null, droppedQueued: 0 },
    })
  })

  test('a late quota error from an old capture does not poison its replacement', async () => {
    const { network, calls, request, flush } = harness()
    await network.startHar(1)
    await request('old-capture')
    // 同一时刻只允许一个活动 capture：先停止旧 capture，新 capture 才能开始。
    // 旧 capture 的 body 抓取仍在飞行中，stop 只在它落地后收尾。
    const oldStop = network.stopHar()
    await network.startHar(1)
    calls[0]!.reject(new Error('Resource::kQuotaBytes quota exceeded'))
    await flush()
    await oldStop

    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: { degraded: false, reason: null },
    })
  })

  test('ordinary body failures do not open the circuit', async () => {
    const { network, calls, request, flush } = harness()
    await network.startHar(1)
    await request('ordinary-error')
    calls[0]!.reject(new Error('ordinary CDP failure'))
    await flush()

    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: { degraded: false, reason: null },
    })
  })

  test('capture limits evict queued body work before it consumes another CDP slot', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: 1 })
    for (let index = 0; index < 4; index += 1) await request(`active-${index}`)
    await request('outside-window')
    await request('latest')

    expect(calls).toHaveLength(4)
    expect(state.network.requestMap.get('1:outside-window')).toMatchObject({
      responseBodyError: expect.stringContaining('outside the HAR capture request window'),
    })
    for (const call of calls.slice()) call.resolve({ body: 'active' })
    await flush()
    expect(calls.map((call) => call.requestId)).toEqual([
      'active-0',
      'active-1',
      'active-2',
      'active-3',
      'latest',
    ])
  })

  test('metadata remains automatic without HAR; detail lazily fetches and deduplicates body', async () => {
    const { state, network, calls, request } = harness()
    await request('lazy')
    expect(calls).toHaveLength(0)
    expect(network.listRequests()).toMatchObject({ total: 1 })
    expect(state.network.inFlightByTab.get(1)?.size).toBe(0)
    const first = network.getRequestDetail('lazy')
    const second = network.getRequestDetail('lazy')
    expect(calls).toHaveLength(1)
    calls[0]!.resolve({ body: 'on demand' })
    expect((await first).request).toMatchObject({ responseBody: 'on demand' })
    expect((await second).request).toMatchObject({ responseBody: 'on demand' })
    await network.getRequestDetail('lazy')
    expect(calls).toHaveLength(1)
  })

  test('SPA epoch changes do not drop a still-live body; CDP decides availability', async () => {
    const { state, network, calls, request } = harness()
    await request('old')
    // 页面 epoch 前进了，但 requestMap 里的请求身份仍然存活，不能预拒绝
    state.targeting.pageEpochs.set(1, 2)

    const detail = network.getRequestDetail('old')
    expect(calls).toHaveLength(1)
    calls[0]!.resolve({ body: 'still live' })

    const stored = (await detail).request as { responseBody?: string; responseBodyError?: string }
    expect(stored).toMatchObject({ responseBody: 'still live' })
    expect(stored.responseBodyError).toBeUndefined()
  })

  test('a queued body fetch still runs after the epoch advances', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: null })
    for (let index = 0; index < 6; index += 1) await request(`queued-${index}`)
    // 4 个已占用 CDP 槽，后 2 个在队列里；此时发生 SPA epoch 跳变
    expect(calls.map((call) => call.requestId)).toEqual([
      'queued-0',
      'queued-1',
      'queued-2',
      'queued-3',
    ])
    state.targeting.pageEpochs.set(1, 2)

    for (let round = 0; round < 4; round += 1) {
      for (const call of calls) call.resolve({ body: 'body' })
      await flush()
    }

    expect(calls.map((call) => call.requestId)).toEqual([
      'queued-0',
      'queued-1',
      'queued-2',
      'queued-3',
      'queued-4',
      'queued-5',
    ])
    expect(state.network.requestMap.get('1:queued-4')?.responseBody).toBe('body')
    expect(state.network.requestMap.get('1:queued-5')?.responseBody).toBe('body')
    expect(await network.stopHar()).toMatchObject({ requestCount: 6 })
  })

  test('unfinished requests and real CDP failures still explain missing bodies', async () => {
    const { network, calls, request } = harness()
    await request('loading', 1, false)
    expect((await network.getRequestDetail('loading')).request).toMatchObject({
      responseBodyError: expect.stringContaining('not finished'),
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', { requestId: 'loading' })
    const detail = network.getRequestDetail('loading')
    calls[0]!.reject(new Error('No resource with given identifier found'))
    const result = await detail
    expect(result.request).toMatchObject({
      responseBodyError: 'No resource with given identifier found',
    })
    expect(result.harEntry).toMatchObject({
      response: { content: { comment: expect.stringContaining('body unavailable') } },
    })
  })

  test('HAR and detail share four real CDP slots and release them only on settle', async () => {
    const { network, calls, request, flush } = harness()
    await network.startHar(1)
    for (let i = 0; i < 6; i += 1) await request(`r${i}`)
    await request('detail', 2)
    const detail = network.getRequestDetail('detail', 2)
    expect(calls).toHaveLength(4)
    calls[0]!.resolve({ body: 'zero' })
    await flush()
    expect(calls).toHaveLength(5)
    calls[1]!.reject(new Error('one failed'))
    await flush()
    expect(calls).toHaveLength(6)
    calls[2]!.resolve({ body: 'two' })
    await flush()
    expect(calls).toHaveLength(7)
    for (const call of calls.slice(3)) call.resolve({ body: 'rest' })
    await detail
    expect(await network.stopHar()).toMatchObject({ requestCount: 6 })
  })

  test('stop waits only its capture and excludes unrelated tab detail and post-stop metadata', async () => {
    const { network, calls, request } = harness()
    await network.startHar(1)
    await request('own')
    await request('other', 2)
    expect(calls).toHaveLength(1)
    const detail = network.getRequestDetail('other', 2)
    const stopped = network.stopHar()
    await request('after-stop')
    expect(calls).toHaveLength(2)
    calls[0]!.resolve({ body: 'own body' })
    const result = await stopped
    expect(result).toMatchObject({ requestCount: 1 })
    expect(result.har).toMatchObject({
      log: { entries: [{ response: { content: { text: 'own body' } } }] },
    })
    calls[1]!.resolve({ body: 'other body' })
    await detail
  })

  test('old stop keeps its records and limits; same-key new capture and checkpoint stay isolated', async () => {
    const { state, network, calls, request, stored } = harness()
    const oldCapture = await network.startHar(1, { maxRequests: 10, maxBodyBytes: 3 })
    await request('same')
    const oldRecord = state.network.requestMap.get('1:same')!
    const oldStop = network.stopHar({ captureId: oldCapture.captureId as string })
    const newCapture = await network.startHar(1, { maxRequests: 20, maxBodyBytes: 8 })
    await request('same')
    calls[0]!.resolve({ body: 'old content' })
    const oldResult = await oldStop
    expect(oldResult.captureId).toBe(oldCapture.captureId)
    expect(oldRecord.responseBody).toBe('old')
    expect(oldResult.har).toMatchObject({
      log: { entries: [{ response: { content: { text: 'old' } } }] },
    })
    expect(state.network.harRecording).toBe(true)
    expect(state.network.harMaxBodyBytes).toBe(8)
    expect(state.network.requestMap.get('1:same')?.responseBody).toBeUndefined()
    expect(stored['autobrowser.harCheckpoint']).toMatchObject({
      recording: true,
      captureId: newCapture.captureId,
      maxBodyBytes: 8,
    })
    calls[1]!.resolve({ body: 'new content' })
    const newResult = await network.stopHar({ captureId: newCapture.captureId as string })
    expect(newResult).toMatchObject({ captureId: newCapture.captureId, requestCount: 1 })
    expect(newResult.har).toMatchObject({
      log: { entries: [{ response: { content: { text: 'new cont' } } }] },
    })
  })

  test('a new capture after stop excludes old pending work and late loadingFinished', async () => {
    const { state, network, calls, request } = harness()
    await request('before-capture', 1, false)
    await network.startHar(1, { maxBodyBytes: 2 })
    await request('old')
    await request('old-unfinished', 1, false)
    const oldRecord = state.network.requestMap.get('1:old')!
    // 同一时刻只允许一个活动 capture：活动期间再次 start 会被拒绝，原 capture 不受影响。
    await expect(network.startHar(2, { maxBodyBytes: 7 })).rejects.toThrow('already active')
    expect(state.network.harRecording).toBe(true)
    // 停止旧 capture 后才能开始新 capture；旧 capture 的 pending body 工作仍在飞行中。
    const oldStop = network.stopHar()
    await network.startHar(2, { maxBodyBytes: 7 })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'old-unfinished',
    })
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', {
      requestId: 'before-capture',
    })
    await request('new', 2)
    expect(calls).toHaveLength(2)
    calls[1]!.resolve({ body: 'new content' })
    const result = await network.stopHar()
    expect(result).toMatchObject({ requestCount: 1 })
    expect(result.har).toMatchObject({
      log: { entries: [{ response: { content: { text: 'new con' } } }] },
    })
    expect(state.network.pendingBodyFetches.size).toBe(1)
    calls[0]!.resolve({ body: 'old content' })
    await Promise.all(state.network.pendingBodyFetches)
    await oldStop
    expect(oldRecord.responseBody).toBe('ol')
  })

  test('maxRequests only narrows the export window; queued body fetches keep running', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: 5 })
    for (let i = 0; i < 10; i += 1) await request(`r${i}`)
    expect(calls).toHaveLength(4)
    for (const call of calls.slice()) call.resolve({ body: 'body' })
    await flush()
    await flush()
    // 滑出窗口的排队任务直接结束，不再消耗后续 CDP 槽位。
    expect(calls.map((call) => call.requestId)).toEqual([
      'r0',
      'r1',
      'r2',
      'r3',
      'r5',
      'r6',
      'r7',
      'r8',
    ])
    for (const call of calls.slice(4)) call.resolve({ body: 'body' })
    await flush()
    await flush()
    expect(calls).toHaveLength(9)
    for (const call of calls.slice(8)) call.resolve({ body: 'body' })
    await flush()
    const result = (await network.stopHar()) as {
      requestCount: number
      har: { log: { entries: unknown[] } }
    }
    // 全局保留 10 条元数据；窗口外 body 只记录缺失原因，不再实际抓取。
    expect(state.network.requests).toHaveLength(10)
    expect(
      state.network.requests.every(
        (record) => record.responseBody === 'body' || typeof record.responseBodyError === 'string',
      ),
    ).toBe(true)
    expect(result.requestCount).toBe(5)
    expect(result.har.log.entries).toHaveLength(5)
  })

  test('redirect archives never fetch the next hop body, including queued stale work', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1)
    for (let i = 0; i < 4; i += 1) await request(`busy${i}`)
    await request('chain')
    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'chain',
      request: { url: 'https://example.com/next' },
      redirectResponse: { status: 302, headers: { location: '/next' } },
    })
    const archived = state.network.requests.find((record) => record.redirectArchived)!
    expect((await network.getRequestDetail(archived.id!)).request).toMatchObject({
      responseBodyError: expect.stringContaining('redirect hop'),
    })
    for (const call of calls) call.resolve({ body: 'busy' })
    await flush()
    expect(calls).toHaveLength(4)
    await network.handleEvent({ tabId: 1 }, 'Network.loadingFinished', { requestId: 'chain' })
    expect(calls).toHaveLength(5)
    calls[4]!.resolve({ body: 'next hop' })
    await network.stopHar()
    expect(archived.responseBody).toBeUndefined()
    expect(state.network.requestMap.get('1:chain')?.responseBody).toBe('next hop')
  })

  test('queue is capped at 1000; logical timeouts free slots and invalidate the body cache', async () => {
    const timers: Array<() => void> = []
    const original = globalThis.setTimeout
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      if (delay === 30_000) {
        timers.push(callback)
        return original(() => {}, 60_000)
      }
      return original(callback, delay)
    }) as typeof setTimeout)
    try {
      const { state, network, calls, request, flush } = harness()
      await network.startHar(1, { maxRequests: null })
      for (let i = 0; i < 1005; i += 1) await request(`r${i}`)
      expect(calls).toHaveLength(4)
      expect(state.network.pendingBodyFetches.size).toBe(1004)
      expect(state.network.requestMap.get('1:r1004')?.responseBodyError).toContain('queue is full')
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 4, queued: 1000 },
      })
      const stopped = network.stopHar()
      // 先让排队任务超时，再让活动任务超时，避免归还槽位后又把已排队的旧任务启动起来。
      for (const timeout of timers.slice().reverse()) timeout()
      expect((await stopped).requestCount).toBe(1005)
      expect(state.network.pendingBodyFetches.size).toBe(0)
      expect(calls).toHaveLength(4)
      // 超时归还本地槽位后，活动/排队计数归零；停掉的 capture 不会重新启动排队工作。
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 0, queued: 0 },
      })
      expect(state.network.requestMap.get('1:r0')?.responseBodyError).toContain('timed out')
      await network.startHar(1, { maxRequests: null })
      await request('new')
      // 旧超时任务不再占槽，新 capture 的 body 立刻拿到 CDP。
      expect(calls).toHaveLength(5)
      expect(calls[4]?.requestId).toBe('new')
      const detail = network.getRequestDetail('r0')
      // 超时任务已从 record 缓存失效，detail 会真正重发 Network.getResponseBody。
      expect(calls).toHaveLength(6)
      expect(calls[5]?.requestId).toBe('r0')
      calls[0]!.resolve({ body: 'late discarded' })
      await flush()
      expect(state.network.requestMap.get('1:r0')?.responseBody).toBeUndefined()
      expect(calls).toHaveLength(6)
      calls[5]!.resolve({ body: 'retried body' })
      expect((await detail).request).toMatchObject({ responseBody: 'retried body' })
      for (const call of calls.slice(1)) call.resolve({ body: 'done' })
      await network.stopHar()
    } finally {
      timerSpy.mockRestore()
    }
  })

  test('a timed-out fetch frees its slot and late success cannot overwrite the retry', async () => {
    const timers: Array<() => void> = []
    const original = globalThis.setTimeout
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      if (delay === 30_000) {
        timers.push(callback)
        return original(() => {}, 60_000)
      }
      return original(callback, delay)
    }) as typeof setTimeout)
    try {
      const { state, network, calls, request, flush } = harness()
      await network.startHar(1, { maxRequests: null })
      for (let i = 0; i < 5; i += 1) await request(`r${i}`)
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { degraded: false, active: 4, queued: 1 },
      })

      timers[0]!()
      expect(state.network.requestMap.get('1:r0')?.responseBodyError).toContain('timed out')
      // 超时只在本地归还槽位：底层 CDP 仍挂起，排队的 r4 立即开始。
      expect(calls.map((call) => call.requestId)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 4, queued: 0 },
      })

      const detail = network.getRequestDetail('r0')
      // 四个槽位已满，重试排入队列而不是突破并发上限。
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 4, queued: 1 },
      })
      expect(calls).toHaveLength(5)

      calls[1]!.resolve({ body: 'one' })
      await flush()
      expect(calls).toHaveLength(6)
      expect(calls[5]?.requestId).toBe('r0')
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 4, queued: 0 },
      })

      // 第一次请求的迟到成功不得覆盖第二次结果。
      calls[0]!.resolve({ body: 'late first' })
      await flush()
      expect(state.network.requestMap.get('1:r0')?.responseBody).toBeUndefined()
      expect(state.network.requestMap.get('1:r0')?.responseBodyError).toContain('timed out')

      calls[5]!.resolve({ body: 'retry body' })
      expect((await detail).request).toMatchObject({
        responseBody: 'retry body',
        responseBodyError: undefined,
      })
      // 底层第一次请求落地时不再重复减并发计数。
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { active: 3, queued: 0 },
      })
      for (const call of calls.slice(2)) call.resolve({ body: 'rest' })
      await flush()
      await network.stopHar()
    } finally {
      timerSpy.mockRestore()
    }
  })

  test('a late quota error from a timed-out attempt neither trips the circuit nor overwrites the retry', async () => {
    const timers: Array<() => void> = []
    const original = globalThis.setTimeout
    const timerSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      if (delay === 30_000) {
        timers.push(callback)
        return original(() => {}, 60_000)
      }
      return original(callback, delay)
    }) as typeof setTimeout)
    try {
      const { state, network, calls, request, flush } = harness()
      await network.startHar(1, { maxRequests: null })
      for (let i = 0; i < 5; i += 1) await request(`r${i}`)
      timers[0]!()
      const detail = network.getRequestDetail('r0')
      calls[1]!.resolve({ body: 'one' })
      await flush()
      expect(calls).toHaveLength(6)
      expect(calls[5]?.requestId).toBe('r0')

      calls[0]!.reject(new Error('Resource::kQuotaBytes quota exceeded'))
      await flush()
      expect(await network.getHarStatus()).toMatchObject({
        bodyCapture: { degraded: false, reason: null, active: 4, queued: 0 },
      })
      expect(state.network.requestMap.get('1:r0')?.responseBodyError).toContain('timed out')

      calls[5]!.resolve({ body: 'retry body' })
      expect((await detail).request).toMatchObject({
        responseBody: 'retry body',
        responseBodyError: undefined,
      })
      for (const call of calls.slice(2)) call.resolve({ body: 'rest' })
      await flush()
      await network.stopHar()
    } finally {
      timerSpy.mockRestore()
    }
  })

  test('stop drains queued response bodies beyond the four active slots', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: null })
    for (let i = 0; i < 6; i += 1) await request(`r${i}`)
    expect(calls).toHaveLength(4)
    expect(state.network.pendingBodyFetches.size).toBe(6)
    const stopped = network.stopHar()
    // stopHar 先把 recording 置为 false；当前 capture 的排队任务仍须继续 drain，stop 等全部 body。
    calls[0]!.resolve({ body: 'zero' })
    await flush()
    expect(calls).toHaveLength(5)
    expect(calls[4]?.requestId).toBe('r4')
    calls[1]!.resolve({ body: 'one' })
    await flush()
    expect(calls).toHaveLength(6)
    expect(calls[5]?.requestId).toBe('r5')
    calls[2]!.resolve({ body: 'two' })
    calls[3]!.resolve({ body: 'three' })
    calls[4]!.resolve({ body: 'four' })
    calls[5]!.resolve({ body: 'five' })
    const result = (await stopped) as {
      requestCount: number
      har: { log: { entries: Array<{ response: { content: { text?: string } } }> } }
    }
    expect(result.requestCount).toBe(6)
    expect(result.har.log.entries.map((entry) => entry.response.content.text).sort()).toEqual([
      'five',
      'four',
      'one',
      'three',
      'two',
      'zero',
    ])
    expect(state.network.pendingBodyFetches.size).toBe(0)
  })

  test('an ordinary body failure can be retried by explicit detail while success still dedupes', async () => {
    const { state, network, calls, request } = harness()
    await request('retry-failure')
    const first = network.getRequestDetail('retry-failure')
    expect(calls).toHaveLength(1)
    calls[0]!.reject(new Error('temporary CDP failure'))
    expect((await first).request).toMatchObject({
      responseBodyError: 'temporary CDP failure',
    })

    const second = network.getRequestDetail('retry-failure')
    expect(calls).toHaveLength(2)
    expect(calls[1]?.requestId).toBe('retry-failure')
    calls[1]!.resolve({ body: 'recovered' })
    expect((await second).request).toMatchObject({
      responseBody: 'recovered',
      responseBodyError: undefined,
    })
    expect(state.network.pendingBodyFetches.size).toBe(0)

    await network.getRequestDetail('retry-failure')
    expect(calls).toHaveLength(2)
  })

  test('a queued body rejected by the capture window can be backfilled by detail', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: 4 })
    for (let i = 0; i < 9; i += 1) await request(`r${i}`)
    expect(calls).toHaveLength(4)
    calls[0]!.resolve({ body: 'zero' })
    await flush()
    expect(calls).toHaveLength(5)
    expect(calls[4]?.requestId).toBe('r5')
    expect(state.network.requestMap.get('1:r4')?.responseBodyError).toContain(
      'outside the HAR capture request window',
    )
    for (let round = 0; round < 10 && state.network.pendingBodyFetches.size > 0; round += 1) {
      for (const call of calls.slice()) call.resolve({ body: 'body' })
      await flush()
    }
    expect(state.network.pendingBodyFetches.size).toBe(0)
    await network.stopHar()
    const detail = network.getRequestDetail('1:r4')
    expect(calls).toHaveLength(9)
    expect(calls[8]?.requestId).toBe('r4')
    calls[8]!.resolve({ body: 'refetched' })
    expect((await detail).request).toMatchObject({
      responseBody: 'refetched',
      responseBodyError: undefined,
    })
  })

  test('queued bodies dropped by the quota circuit can be backfilled by detail', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1)
    for (let i = 0; i < 6; i += 1) await request(`r${i}`)
    expect(calls).toHaveLength(4)
    calls[0]!.reject(new Error('Resource::kQuotaBytes quota exceeded'))
    await flush()
    expect(await network.getHarStatus()).toMatchObject({
      bodyCapture: { degraded: true, droppedQueued: 2, active: 3, queued: 0 },
    })
    expect(state.network.requestMap.get('1:r4')?.responseBodyError).toContain(
      'body capture unavailable after',
    )
    for (const call of calls.slice(1)) call.resolve({ body: 'active' })
    await flush()
    await network.stopHar()

    await network.startHar(1)
    const detail = network.getRequestDetail('1:r4')
    expect(calls).toHaveLength(5)
    expect(calls[4]?.requestId).toBe('r4')
    calls[4]!.resolve({ body: 'backfilled' })
    expect((await detail).request).toMatchObject({
      responseBody: 'backfilled',
      responseBodyError: undefined,
    })
    await network.stopHar()
  })

  test('queued work from an old capture is rejected after a new capture starts', async () => {
    const { state, network, calls, request, flush } = harness()
    await network.startHar(1, { maxRequests: null })
    for (let i = 0; i < 5; i += 1) await request(`r${i}`)
    expect(calls).toHaveLength(4)
    const oldStop = network.stopHar()
    await network.startHar(2, { maxRequests: null })
    for (const call of calls.slice()) call.resolve({ body: 'old active' })
    await flush()
    expect(calls).toHaveLength(4)
    expect(state.network.requestMap.get('1:r4')?.responseBodyError).toBe(
      'HAR capture was stopped before body retrieval',
    )
    expect(state.network.requestMap.get('1:r4')?.responseBody).toBeUndefined()
    expect(await oldStop).toMatchObject({ captureTabId: 1, requestCount: 5 })
    await network.stopHar()
  })
})
