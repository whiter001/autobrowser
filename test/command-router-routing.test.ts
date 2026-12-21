import { describe, expect, test } from 'bun:test'
import { isRecord } from '../src/core/record.js'
import {
  createMinimalRouter,
  EMPTY_META,
  explicitTabMeta,
  fallbackTabMeta,
} from './fixtures/minimal-router.js'

describe('command router media readiness', () => {
  test('rejects a stale media epoch before re-listing', async () => {
    let listed = false
    const { router } = createMinimalRouter({
      mediaList: async () => {
        listed = true
        return { media: [] }
      },
    })
    await expect(
      router.handleCommand({ command: 'media', args: { action: 'list', mediaEpoch: 2 } }),
    ).rejects.toMatchObject({ code: 'STALE_MEDIA_STATE' })
    expect(listed).toBe(false)
  })
  for (const frame of ['#original', 'top']) {
    for (const removed of [false, true]) {
      test(`implicit media frame stays fixed after wait clears selection, frame=${frame}, removed=${removed}`, async () => {
        const calls: unknown[][] = []
        const { router, state } = createMinimalRouter({
          waitSelector: async (tabId, executionFrame) => {
            calls.push(['wait', tabId, executionFrame])
            state.targeting.selectedFrames.delete(1)
            if (frame === 'top') state.targeting.selectedFrames.set(1, '#different')
          },
          mediaList: async (tabId, executionFrame) => {
            calls.push(['list', tabId, executionFrame])
            if (removed) throw new Error(`frame not found: ${executionFrame}`)
            return { media: [] }
          },
        })
        state.targeting.targetTabId = 1
        if (frame !== 'top') state.targeting.selectedFrames.set(1, frame)
        const request = router.handleCommand({
          command: 'media',
          args: { action: 'list', waitFor: 'article', selector: 'article' },
        })
        if (removed) await expect(request).rejects.toThrow(`frame not found: ${frame}`)
        else expect(await request).toMatchObject({ wait: { completed: true, selector: 'article' } })
        expect(calls).toEqual([
          ['wait', 1, frame],
          ['list', 1, frame],
        ])
      })
    }
  }
  for (const fail of [false, true]) {
    test(`wait and list stay on the resolved tab/frame despite ambient drift, failure=${fail}`, async () => {
      const calls: unknown[][] = []
      const { router, state } = createMinimalRouter({
        waitSelector: async (tabId, frame) => {
          calls.push(['wait', tabId, frame])
          state.targeting.targetTabId = 2
          state.targeting.selectedFrames.set(1, '#different')
          if (fail) throw new Error('wait timeout')
        },
        mediaList: async (tabId, frame, options) => {
          calls.push(['list', tabId, frame, options])
          return { media: [] }
        },
      })
      state.targeting.targetTabId = 1
      state.targeting.selectedFrames.set(1, '#original')
      const request = router.handleCommand({
        command: 'media',
        args: {
          action: 'list',
          waitFor: 'article',
          timeoutMs: 45000,
          selector: 'article',
          frame: '#original',
        },
      })
      if (fail) await expect(request).rejects.toThrow('wait timeout')
      else expect(await request).toMatchObject({ wait: { completed: true, selector: 'article' } })
      expect(calls).toEqual(
        fail
          ? [['wait', 1, '#original']]
          : [
              ['wait', 1, '#original'],
              [
                'list',
                1,
                '#original',
                { resolve: false, selector: 'article', includeBackground: false },
              ],
            ],
      )
    })
  }
})

describe('command router network/session extensions', () => {
  test('forwards guarded HAR stop options and validates direct callers', async () => {
    const calls: unknown[] = []
    const { router } = createMinimalRouter({
      stopHar: async (options) => {
        calls.push(options)
        return { captureId: 'capture-1' }
      },
    })
    expect(
      await router.handleCommand({
        command: 'network',
        args: { action: 'har', subaction: 'stop', captureId: 'capture-1', includeUrls: true },
      }),
    ).toMatchObject({ captureId: 'capture-1' })
    expect(calls).toEqual([{ captureId: 'capture-1', includeUrls: true }])
    for (const invalid of [{ captureId: '' }, { captureId: null }, { includeUrls: 'true' }]) {
      await expect(
        router.handleCommand({
          command: 'network',
          args: { action: 'har', subaction: 'stop', ...invalid },
        }),
      ).rejects.toThrow()
    }
    expect(calls).toHaveLength(1)
  })

  test('routes network route list to the network domain', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'network',
      args: { action: 'route', subaction: 'list' },
    })

    expect(result).toEqual({
      routes: [{ id: 'route_1', pattern: '**/api/*', abort: true }],
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('passes route mock options through to the network domain', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'network',
      args: {
        action: 'route',
        url: '**/api/user',
        status: 404,
        contentType: 'text/plain',
        headers: { 'x-mock': 'yes' },
        removeHeaders: ['authorization'],
      },
    })) as { route: Record<string, unknown> }

    expect(result.route).toMatchObject({
      pattern: '**/api/user',
      abort: false,
      status: 404,
      contentType: 'text/plain',
      headers: { 'x-mock': 'yes' },
      removeHeaders: ['authorization'],
    })
  })

  test('rejects route mock options outside the 100-599 status range', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'network',
        args: { action: 'route', url: '**/api/*', status: 99 },
      }),
    ).rejects.toThrow('status must be an integer 100-599')
  })

  test('routes cookies delete with a required name', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'cookies',
      args: { action: 'delete', name: 'session' },
    })
    expect(result).toEqual({
      deleted: 1,
      name: 'session',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'cookies', args: { action: 'delete' } }),
    ).rejects.toThrow('cookies delete requires a cookie name')
  })

  test('routes cookies list as a get alias', async () => {
    const { router, cookieGetCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'cookies',
      args: { action: 'list', domain: 'example.com' },
    })

    // 未显式指定 tab 时命令已固定到回落的 tab 1（getTargetTab 的兜底选择结果）
    expect(cookieGetCalls).toEqual([
      { tabId: 1, filters: { domain: 'example.com', path: undefined } },
    ])
  })

  test('routes storage delete with the session flag', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'storage',
      args: { action: 'delete', key: 'draft', session: true },
    })

    expect(result).toEqual({
      key: 'draft',
      deleted: true,
      session: true,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('routes set permission/ua/timezone/locale to the session domain', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'set',
        args: { type: 'permission', name: 'geolocation' },
      }),
    ).resolves.toEqual({
      permission: 'geolocation',
      setting: 'granted',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({
        command: 'set',
        args: { type: 'permission', name: 'geolocation', reset: true },
      }),
    ).resolves.toEqual({
      permission: 'geolocation',
      setting: 'default',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'ua', value: 'My Agent 1.0' } }),
    ).resolves.toEqual({
      userAgent: 'My Agent 1.0',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'timezone', value: 'Asia/Shanghai' } }),
    ).resolves.toEqual({
      timezone: 'Asia/Shanghai',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })

    await expect(
      router.handleCommand({ command: 'set', args: { type: 'locale', value: '' } }),
    ).resolves.toEqual({
      locale: null,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })
})

describe('command router script management', () => {
  test('routes script add to the init script domain', async () => {
    const { router, addScriptCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true' },
    })

    // script add 绑定具体目标 tab，meta 与其它 tab 命令一样携带真实 tabId/tabHandle
    expect(result).toMatchObject({
      script: { id: 'script_1', preview: 'window.__injected = true' },
      scripts: [{ id: 'script_1', preview: 'window.__injected = true' }],
      meta: { tabId: 1, tabHandle: 't1' },
    })
    const resultMeta = isRecord(result) && isRecord(result.meta) ? result.meta : {}
    expect(resultMeta.tabId).toBe(1)
    expect(typeof resultMeta.tabHandle).toBe('string')
    expect(resultMeta.tabHandle).not.toBe('')
    // createMinimalRouter 的 targetTabId 初值为 null，未显式指定目标会记录兜底解析：
    // 解析出的 tab 1 与命令前目标不同，因此确定性地出现 targetFallback
    expect(isRecord(result) ? result.targetFallback : undefined).toBe(
      'fell back to last non-active tab',
    )
    // 默认作用域是命令解析后的当前 tab，不是全部已附加 tab
    expect(addScriptCalls).toEqual([
      { source: 'window.__injected = true', options: { targetTabId: 1 } },
    ])
  })

  test('routes script add --global with target-less meta', async () => {
    const { router, addScriptCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', global: true },
    })

    expect(addScriptCalls).toEqual([
      { source: 'window.__injected = true', options: { global: true } },
    ])
    expect(result).toEqual({
      script: { id: 'script_1', preview: 'window.__injected = true' },
      scripts: [{ id: 'script_1', preview: 'window.__injected = true' }],
      meta: EMPTY_META,
    })
    expect(isRecord(result)).toBe(true)
    expect(isRecord(result) && 'targetFallback' in result).toBe(false)
  })

  test('resolves the explicit tab before registering a scoped script', async () => {
    const resolved: unknown[] = []
    const { router, addScriptCalls } = createMinimalRouter({
      getTargetTab: async (tabId?: unknown) => {
        resolved.push(tabId)
        return { id: 7 }
      },
    })

    await router.handleCommand({
      command: 'script',
      args: { action: 'add', source: 'window.__injected = true', handle: 't9' },
    })

    // tN 句柄解析为 tabId（9）：第一次 getTargetTab 是注册脚本查目标 tab，第二次是构建 meta 读 tab 摘要（与其它 tab 命令一致）
    expect(resolved).toEqual([9, 9])
    expect(addScriptCalls[0]!.options).toEqual({ targetTabId: 7 })
  })

  test('keeps script list and remove target-less', async () => {
    let targetCalls = 0
    const { router } = createMinimalRouter({
      getTargetTab: async () => {
        targetCalls += 1
        return { id: 1 }
      },
    })

    await router.handleCommand({ command: 'script', args: { action: 'list' } })
    await router.handleCommand({ command: 'script', args: { action: 'remove', id: 'script_1' } })
    await router.handleCommand({ command: 'script', args: { action: 'remove', all: true } })

    // list/remove 是控制面命令：不解析目标、不触发 attach
    expect(targetCalls).toBe(0)
  })

  test('routes script list to the init script domain', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'script',
      args: { action: 'list' },
    })

    expect(result).toEqual({
      scripts: [{ id: 'script_1', preview: 'window.x = 1' }],
      meta: EMPTY_META,
    })
  })

  test('routes script remove by id and --all to the init script domain', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove', id: 'script_1' } }),
    ).resolves.toEqual({ removed: 'script_1', scripts: [], meta: EMPTY_META })

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove', all: true } }),
    ).resolves.toEqual({ removed: ['script_1'], scripts: [], meta: EMPTY_META })

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'remove' } }),
    ).rejects.toThrow('script remove requires an id or --all')
  })

  test('rejects script add without source', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'script', args: { action: 'add' } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })
})

describe('command router playwright parity commands', () => {
  test('routes snapshot subtree targets to the page observer', async () => {
    const { router, snapshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'snapshot',
      args: { selector: '#panel' },
    })

    expect(snapshotCalls).toHaveLength(1)
    expect(snapshotCalls[0]).toMatchObject({ frameSelector: null, options: { selector: '#panel' } })
  })

  test('routes element screenshot options to the page observer', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'screenshot',
      args: { element: '#card' },
    })

    expect(screenshotCalls).toHaveLength(1)
    expect(screenshotCalls[0]!.options).toMatchObject({
      full: false,
      annotate: false,
      element: '#card',
    })
  })

  test('preserves zero quality for jpeg screenshots', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await router.handleCommand({
      command: 'screenshot',
      args: { format: 'jpeg', quality: 0 },
    })

    expect(screenshotCalls).toHaveLength(1)
    const options = screenshotCalls[0]!.options as Record<string, unknown>
    expect('quality' in options).toBe(true)
    expect(options).toHaveProperty('quality', 0)
    expect(options).toMatchObject({
      full: false,
      annotate: false,
      format: 'jpeg',
      quality: 0,
    })
  })

  test('routes search queries with default context and limit', async () => {
    const { router, searchCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'search',
      args: { tabId: 1, query: 'Sign in' },
    })

    expect(searchCalls).toEqual([
      {
        tabId: 1,
        options: { query: 'Sign in', context: 3, limit: 10, responseFormat: 'concise' },
        frameSelector: null,
      },
    ])
    expect(result).toEqual(
      expect.objectContaining({
        readyState: 'complete',
        meta: explicitTabMeta(),
      }),
    )
  })

  test('rejects search queries with invalid arguments', async () => {
    const { router, searchCalls } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'search', args: { tabId: 1 } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({ command: 'search', args: { tabId: 1, query: '/foo[/' } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(searchCalls).toHaveLength(0)
  })

  test('rejects element screenshots combined with full page capture', async () => {
    const { router, screenshotCalls } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'screenshot',
        args: { element: '#card', full: true },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    expect(screenshotCalls).toHaveLength(0)
  })

  test('routes text-gone waits to the page observer', async () => {
    const { router, waitTextCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'wait',
      args: { type: 'text', text: 'Loading', gone: true },
    })

    expect(waitTextCalls).toEqual([{ text: 'Loading', gone: true }])
    expect(result).toEqual({
      waited: true,
      condition: 'text-gone',
      text: 'Loading',
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('rejects --gone for non-text waits', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({
        command: 'wait',
        args: { selector: '#spinner', gone: true },
      }),
    ).rejects.toThrow('wait --gone requires --text')
  })

  test('routes type submit to the page input domain', async () => {
    const { router, typeCalls } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'type',
      args: { selector: '#q', value: 'hello', submit: true },
    })

    expect(typeCalls).toEqual([{ tabId: 1, selector: '#q', value: 'hello', submit: true }])
    expect(result).toMatchObject({ typed: true, submitted: true })
  })

  test('routes fillform fields to the page input batch fill with statistics', async () => {
    const { router } = createMinimalRouter()

    const result = await router.handleCommand({
      command: 'fillform',
      args: {
        fields: [
          { selector: '#name', value: 'Ada' },
          { selector: '#age', value: '36' },
        ],
      },
    })

    expect(result).toEqual({
      results: [
        { selector: '#name', ok: true },
        { selector: '#age', ok: true },
      ],
      succeeded: 2,
      failed: 0,
      targetFallback: 'fell back to last non-active tab',
      meta: fallbackTabMeta(),
    })
  })

  test('rejects fillform with invalid fields', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'fillform', args: { fields: [] } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({ command: 'fillform', args: { fields: [{ selector: '#a' }] } }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    await expect(
      router.handleCommand({
        command: 'fillform',
        args: { fields: [{ selector: ' ', value: 'x' }] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
  })
})

describe('command router window/downloads/dialog-auto routing', () => {
  function defineGlobalValue(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    })
  }

  test('window new remembers the new tab as the command target', async () => {
    const originalChrome = globalThis.chrome
    defineGlobalValue('chrome', {
      runtime: { lastError: undefined },
      windows: {
        // chrome.js 的 runChromeCallback 通过回调收结果，mock 必须显式调用 callback
        create: (_createData: unknown, callback: (window: unknown) => void) => {
          callback({ id: 10, tabs: [{ id: 5 }] })
        },
      },
    })

    try {
      const { router, state } = createMinimalRouter()
      const result = (await router.handleCommand({
        command: 'window',
        args: { action: 'new' },
      })) as { windowId: number; tabId: number }

      expect(result).toMatchObject({ windowId: 10, tabId: 5 })
      // 新窗口的第一个 tab 成为后续命令的默认目标
      expect(state.targeting.targetTabId).toBe(5)
    } finally {
      defineGlobalValue('chrome', originalChrome)
    }
  })

  test('validates and forwards download retry options with the original deadline', async () => {
    const calls: Record<string, unknown>[] = []
    const { router } = createMinimalRouter({
      download: async (args) => {
        calls.push(args)
        return {}
      },
    })
    const deadlineAt = new Date(Date.now() + 10_000).toISOString()
    for (const retries of [0, 5]) {
      await router.handleCommand({
        command: 'download',
        id: `retry_${retries}`,
        deadlineAt,
        args: {
          url: 'https://example.com/file',
          outputPath: '/tmp/file',
          retries,
          retryDelayMs: 17,
        },
      })
      expect(calls.at(-1)).toMatchObject({
        url: 'https://example.com/file',
        retries,
        retryDelayMs: 17,
        requestId: `retry_${retries}`,
        deadlineAt,
      })
      expect(calls.at(-1)!.context).toBeDefined()
    }
    for (const args of [{ retries: 6 }, { retryDelayMs: 60_001 }, { retries: 1.5 }]) {
      await expect(
        router.handleCommand({
          command: 'download',
          args: { url: 'https://example.com/file', outputPath: '/tmp/file', ...args },
        }),
      ).rejects.toThrow()
    }
    expect(calls).toHaveLength(2)
  })

  test('downloads list defaults to the first page and passes pagination through', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'downloads',
      args: { action: 'list', pageIdx: 2, pageSize: 10 },
    })) as { downloads: unknown[]; total: number }

    expect(result).toMatchObject({ downloads: [], total: 0 })
    expect(downloadsCalls).toContainEqual({ method: 'list', args: [2, 10] })
  })

  test('downloads without an action falls back to list', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    await router.handleCommand({ command: 'downloads', args: {} })

    expect(downloadsCalls.some((call) => call.method === 'list')).toBe(true)
  })

  test('downloads clear empties the buffer through the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'downloads',
      args: { action: 'clear' },
    })) as { cleared: number }

    expect(result).toMatchObject({ cleared: 0 })
    expect(downloadsCalls).toContainEqual({ method: 'clear', args: [] })
  })

  test('downloads control actions forward the positive integer id to the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      const result = (await router.handleCommand({
        command: 'downloads',
        args: { action, id: 7 },
      })) as { id: number; action: string }
      expect(result).toMatchObject({ id: 7, action })
    }

    expect(downloadsCalls).toEqual([
      { method: 'pause', args: [7] },
      { method: 'resume', args: [7] },
      { method: 'cancel', args: [7] },
      { method: 'remove-file', args: [7] },
    ])
  })

  test('downloads control actions reject missing or invalid ids before reaching the domain', async () => {
    const { router, downloadsCalls } = createMinimalRouter()

    for (const args of [
      { action: 'pause' },
      { action: 'resume', id: 0 },
      { action: 'cancel', id: -1 },
      { action: 'remove-file', id: 1.5 },
    ]) {
      await expect(router.handleCommand({ command: 'downloads', args })).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }

    expect(downloadsCalls).toHaveLength(0)
  })

  test('dialog auto without enabled queries the current flag', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'dialog',
      args: { action: 'auto' },
    })) as { autoAccept: boolean }

    expect(result).toMatchObject({ autoAccept: true })
  })

  test('dialog auto with enabled updates the runtime flag', async () => {
    const { router } = createMinimalRouter()

    const result = (await router.handleCommand({
      command: 'dialog',
      args: { action: 'auto', enabled: false },
    })) as { autoAccept: boolean }

    expect(result).toMatchObject({ autoAccept: false })
  })
})

describe('observer and asynchronous network routing', () => {
  test('passes search continuation to the domain', async () => {
    const { router, searchCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'search', args: { query: 'x', startLine: 201 } })
    expect(searchCalls[0]?.options).toMatchObject({ startLine: 201 })
  })

  test('requires uniqueness only for actions without an explicit position', async () => {
    const options: unknown[] = []
    const { router } = createMinimalRouter({
      findSemanticTarget: async (_tab, opts) => {
        options.push(opts)
        return { match: { ref: '@e1' } }
      },
    })
    for (const args of [
      { action: 'locate' },
      { action: 'text' },
      { action: 'click' },
      { action: 'click', position: 'first' },
    ]) {
      await router.handleCommand({
        command: 'find',
        args: { strategy: 'text', query: 'x', ...args },
      })
    }
    expect(options.map((option) => (option as { requireUnique: boolean }).requireUnique)).toEqual([
      false,
      false,
      true,
      false,
    ])
  })

  test('awaits asynchronous request details and preserves errors and result metadata', async () => {
    const { router } = createMinimalRouter({
      getRequestDetail: async () => {
        await Bun.sleep(1)
        return { requestId: 'r1', body: 'loaded' }
      },
    })
    await expect(
      router.handleCommand({ command: 'network', args: { action: 'request', requestId: 'r1' } }),
    ).resolves.toMatchObject({ body: 'loaded', meta: expect.any(Object) })
    const failing = createMinimalRouter({
      getRequestDetail: async () => {
        throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' })
      },
    })
    await expect(
      failing.router.handleCommand({
        command: 'network',
        args: { action: 'request', requestId: 'r1' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('raw CDP command', () => {
  test('forwards tab-scoped methods, params and results', async () => {
    const { router, cdpCalls } = createMinimalRouter({
      getTargetTab: async () => ({ id: 7 }),
      sendDebuggerCommand: async () => ({ value: 42 }),
    })
    const result = await router.handleCommand({
      command: 'cdp',
      args: {
        tabId: 7,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7', returnByValue: true },
      },
    })
    expect(cdpCalls).toEqual([
      {
        tabId: 7,
        method: 'Runtime.evaluate',
        params: { expression: '6 * 7', returnByValue: true },
      },
    ])
    expect(result).toMatchObject({ method: 'Runtime.evaluate', result: { value: 42 } })
  })

  test('propagates debugger failures', async () => {
    const failure = Object.assign(new Error('CDP failed'), { code: 'CDP_ERROR' })
    const { router } = createMinimalRouter({
      sendDebuggerCommand: async () => {
        throw failure
      },
    })
    await expect(
      router.handleCommand({ command: 'cdp', args: { method: 'Runtime.enable' } }),
    ).rejects.toBe(failure)
  })
})

describe('coordinate mouse and drop routing', () => {
  test('forwards drop data and frame targets', async () => {
    const { router, dropCalls } = createMinimalRouter()
    await router.handleCommand({
      command: 'drop',
      args: {
        selector: '#drop',
        frame: '@f1',
        data: { 'text/plain': 'hello' },
        files: [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      },
    })
    expect(dropCalls[0]!.args.slice(0, 5)).toEqual([
      1,
      '#drop',
      { 'text/plain': 'hello' },
      [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      '@f1',
    ])
  })

  test('forwards coordinates, button and wheel deltas', async () => {
    const { router, mouseCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'mousemove', args: { x: 10, y: 20 } })
    await router.handleCommand({ command: 'mousedown', args: { button: 'right' } })
    await router.handleCommand({ command: 'mousewheel', args: { deltaX: 0, deltaY: 100 } })
    await router.handleCommand({ command: 'mouseup', args: {} })
    expect(mouseCalls.map((call) => call.method)).toEqual(['move', 'button', 'wheel', 'button'])
    expect(mouseCalls[0]!.args.slice(1, 3)).toEqual([10, 20])
    expect(mouseCalls[1]!.args.slice(1, 3)).toEqual([true, 'right'])
    expect(mouseCalls[2]!.args.slice(1, 3)).toEqual([0, 100])
    expect(mouseCalls[3]!.args.slice(1, 3)).toEqual([false, 'left'])
  })
})

describe('element tooling routing', () => {
  test('forwards locator and highlight targets', async () => {
    const { router, elementToolCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'locator', args: { selector: '@e1', frame: '@f1' } })
    await router.handleCommand({
      command: 'highlight',
      args: { selector: '@e1', style: '2px solid red', frame: '@f1' },
    })
    expect(elementToolCalls[0]).toMatchObject({ method: 'locator' })
    expect(elementToolCalls[0]!.args.slice(1, 3)).toEqual(['@e1', '@f1'])
    expect(elementToolCalls[1]).toMatchObject({ method: 'highlight' })
    expect(elementToolCalls[1]!.args.slice(1, 5)).toEqual(['@e1', '2px solid red', false, '@f1'])
  })
})

describe('command router snapshot limits', () => {
  test('forwards the requested element limit to the page observer', async () => {
    const { router, snapshotCalls } = createMinimalRouter()
    await router.handleCommand({ command: 'snapshot', args: { limit: 60 } })

    expect(snapshotCalls).toHaveLength(1)
    expect(snapshotCalls[0]?.options).toMatchObject({ limit: 60, responseFormat: 'concise' })
  })
})

describe('workspace tab group display control', () => {
  test('reports group status without requiring a workspace', async () => {
    const { router } = createMinimalRouter()

    // groups 是 profile 级开关：没有 workspace 上下文（--no-workspace）时也必须可查询
    const result = await router.handleCommand({
      command: 'workspace',
      args: { action: 'groups' },
    })

    expect(result).toMatchObject({ enabled: false, available: false, groups: [] })
  })

  test('keeps requiring a workspace for the ownership actions', async () => {
    const { router } = createMinimalRouter()

    await expect(
      router.handleCommand({ command: 'workspace', args: { action: 'current' } }),
    ).rejects.toThrow('requires a workspace')
  })
})
