import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import path from 'node:path'
import { createLiveSmokeHarness, liveLayerEnabled, harBody, waitFor } from './harness.js'
import type { Snapshot } from './harness.js'

/**
 * 真实浏览器冒烟测试深层：长耗时/大资源用例（35s eval 预算、16MiB 回环、65×256KiB 响应、2000 div 采样等）。
 * 触发方式见 ./harness.js 顶部注释；深层只在 AUTOBROWSER_LIVE_FULL=1 下注册运行。
 */
const suite = liveLayerEnabled('deep') ? describe : describe.skip
const h = createLiveSmokeHarness()
const { state } = h
const {
  setupLive,
  teardownLive,
  command,
  checkedCommand,
  loadSmokePage,
  openExtraTab,
  smokeTabHandle,
  closeExtraTab,
  logExtensionDiagnostics,
} = h

suite('live browser smoke test', () => {
  beforeAll(() => setupLive(), 180_000)
  afterAll(() => teardownLive(), 30_000)

  test('click translates bordered iframe coordinates and honors explicit/default/top frames', async () => {
    await loadSmokePage()
    try {
      await checkedCommand('wait', {
        type: 'selector',
        selector: '#regression-click',
        frame: '#offset-frame',
        timeout: 15_000,
      })
      const geometry = await checkedCommand<{ left: number; top: number; border: number }>('eval', {
        frame: 'top',
        script: `(() => {
          const frame = document.getElementById('offset-frame');
          const rect = frame.getBoundingClientRect();
          return { left: rect.left, top: rect.top, border: frame.clientLeft };
        })()`,
      })
      expect(geometry.left).toBeGreaterThan(150)
      expect(geometry.top).toBeGreaterThan(100)
      expect(geometry.border).toBe(13)

      await checkedCommand('click', { selector: '#regression-click', frame: '#offset-frame' })
      expect(
        await checkedCommand<string>('eval', {
          frame: '#offset-frame',
          script: 'document.getElementById("regression-click").dataset.clicks',
        }),
      ).toBe('1')

      await checkedCommand('frame', { selector: '#offset-frame' })
      await checkedCommand('click', { selector: '#regression-click' })
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("regression-click").dataset.clicks',
        }),
      ).toBe('2')

      // 两层使用相同 selector，确保显式 top 覆盖默认 frame，而非仅返回 found。
      await checkedCommand('click', { selector: '#regression-click', frame: 'top' })
      expect(
        await checkedCommand<string>('eval', {
          frame: 'top',
          script: 'document.getElementById("regression-click").dataset.clicks',
        }),
      ).toBe('1')
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("regression-click").dataset.clicks',
        }),
      ).toBe('2')

      await checkedCommand('frame', { selector: 'top' })
      await checkedCommand('click', { selector: '#regression-click' })
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("regression-click").dataset.clicks',
        }),
      ).toBe('2')
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('fill and fillform write contenteditable as plain text and dispatch input after mutation', async () => {
    await loadSmokePage()
    const readEditable = () =>
      checkedCommand('eval', {
        script: `(() => {
        const node = document.getElementById('editable');
        return { text: node.textContent, children: node.childElementCount,
          inputs: Number(node.dataset.inputs), lastInputText: node.dataset.lastInputText,
          formValue: document.getElementById('form-input').value };
      })()`,
      })
    try {
      const first = '<b data-synthetic="true">not markup</b> & <img src="synthetic">'
      await checkedCommand('fill', { selector: '#editable', value: first })
      expect(await readEditable()).toEqual({
        text: first,
        children: 0,
        inputs: 1,
        lastInputText: first,
        formValue: '',
      })
      const second = '<em>batch plain text</em> & replacement'
      const batch = await checkedCommand('fillform', {
        fields: [
          { selector: '#editable', value: second },
          { selector: '#form-input', value: 'synthetic batch input' },
        ],
      })
      expect(batch).toEqual({
        succeeded: 2,
        failed: 0,
        results: [
          { selector: '#editable', ok: true },
          { selector: '#form-input', ok: true },
        ],
      })
      expect(await readEditable()).toEqual({
        text: second,
        children: 0,
        inputs: 2,
        lastInputText: second,
        formValue: 'synthetic batch input',
      })
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('state save/load restores synthetic host-only and domain cookie attributes on a random port', async () => {
    interface Cookie {
      name: string
      value: string
      domain: string
      path: string
      httpOnly: boolean
      secure: boolean
      sameSite: string
      session: boolean
      expires: number
      sourceScheme: string
      sourcePort: number
    }
    const expires = Math.floor(Date.now() / 1000) + 3600
    const port = Number(new URL(state.pageUrl).port)
    // IP 和单段 localhost 域名会被 Chrome 归一化；*.localhost 始终解析至本机回环。
    const scopes = [
      { url: state.pageUrl, domain: '127.0.0.1', prefix: 'synthetic_host', domainCookie: false },
      {
        url: state.pageUrl.replace('127.0.0.1', 'smoke.localhost'),
        domain: '.smoke.localhost',
        prefix: 'synthetic_domain',
        domainCookie: true,
      },
    ]
    try {
      for (const scope of scopes) {
        await loadSmokePage(scope.url)
        const cookies = [
          {
            name: `${scope.prefix}_persistent`,
            value: 'synthetic-persistent',
            httpOnly: true,
            sameSite: 'Strict',
            expires,
          },
          {
            name: `${scope.prefix}_session`,
            value: 'synthetic-session',
            httpOnly: false,
            sameSite: 'Lax',
          },
        ].map((cookie) => ({
          ...cookie,
          url: scope.url,
          ...(scope.domainCookie ? { domain: scope.domain } : {}),
          path: '/',
          secure: false,
          sourceScheme: 'NonSecure',
          sourcePort: port,
        }))
        await state.cdp!.send('Storage.setCookies', { cookies })
        const name = `${scope.prefix}_state`
        const saved = await checkedCommand<{ saved: boolean; cookies: Cookie[] }>('state', {
          action: 'save',
          name,
        })
        expect(saved.saved).toBe(true)
        const synthetic = saved.cookies.filter((cookie) => cookie.name.startsWith(scope.prefix))
        expect(synthetic).toHaveLength(2)
        for (const cookie of synthetic) {
          const persistent = cookie.name.endsWith('_persistent')
          expect(cookie).toMatchObject({
            value: persistent ? 'synthetic-persistent' : 'synthetic-session',
            domain: scope.domain,
            path: '/',
            secure: false,
            httpOnly: persistent,
            sameSite: persistent ? 'Strict' : 'Lax',
            session: !persistent,
            sourceScheme: 'NonSecure',
            sourcePort: port,
          })
          expect(cookie.expires).toBe(persistent ? expires : -1)
          const deleted = await checkedCommand<{ deleted: number }>('cookies', {
            action: 'delete',
            name: cookie.name,
          })
          expect(deleted.deleted).toBe(1)
        }
        const empty = await checkedCommand<{ cookies: Cookie[] }>('cookies', { action: 'get' })
        expect(empty.cookies.filter((cookie) => cookie.name.startsWith(scope.prefix))).toHaveLength(
          0,
        )
        expect(await checkedCommand('state', { action: 'load', name })).toMatchObject({
          loaded: true,
          name,
        })
        const restored = await checkedCommand<{ cookies: Cookie[] }>('cookies', { action: 'get' })
        const roundtrip = restored.cookies.filter((cookie) => cookie.name.startsWith(scope.prefix))
        expect(roundtrip).toHaveLength(2)
        for (const cookie of synthetic) {
          expect(roundtrip.find((candidate) => candidate.name === cookie.name)).toEqual(cookie)
        }
        const visible = await checkedCommand<string>('eval', { script: 'document.cookie' })
        expect(visible).toContain(`${scope.prefix}_session=synthetic-session`)
        expect(visible).not.toContain(`${scope.prefix}_persistent=`)
        for (const cookie of synthetic) {
          await checkedCommand('cookies', { action: 'delete', name: cookie.name })
        }
      }
    } finally {
      // 仅删除测试创建的 cookie；无论断言在哪一步失败都恢复原始页面和 top。
      for (const scope of scopes) {
        await loadSmokePage(scope.url)
        for (const suffix of ['persistent', 'session']) {
          await checkedCommand('cookies', { action: 'delete', name: `${scope.prefix}_${suffix}` })
        }
      }
      await loadSmokePage()
    }
  }, 90_000)

  test('snapshot and find never recycle removed highest or all element/frame refs', async () => {
    await loadSmokePage()
    const index = (ref: string) => Number(ref.match(/[ef](\d+)/)![1])
    const locate = () =>
      checkedCommand<{ match: { ref: string } }>('find', {
        strategy: 'role',
        role: 'button',
        name: 'Fresh',
        exact: true,
      })
    try {
      await checkedCommand('eval', {
        script: `document.body.innerHTML = '<button>Keep</button><button id="highest">Highest</button><iframe src="/regression-frame"></iframe><iframe id="highest-frame" src="/regression-frame"></iframe>'; true`,
      })
      const first = await checkedCommand<Snapshot>('snapshot')
      expect(first.elements).toHaveLength(2)
      expect(first.frames).toHaveLength(2)
      const oldElement = first.elements.reduce((a, b) => (index(a.ref) > index(b.ref) ? a : b)).ref
      const oldFrame = first.frames.reduce((a, b) => (index(a.ref) > index(b.ref) ? a : b)).ref
      await checkedCommand('eval', {
        script: `document.getElementById('highest').remove(); document.getElementById('highest-frame').remove(); document.body.insertAdjacentHTML('beforeend', '<button id="fresh" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Fresh</button><iframe src="/regression-frame"></iframe>'); true`,
      })
      const fresh = await locate()
      expect(index(fresh.match.ref)).toBeGreaterThan(index(oldElement))
      const second = await checkedCommand<Snapshot>('snapshot')
      expect(second.elements.find((item) => item.name === 'Fresh')?.ref).toBe(fresh.match.ref)
      expect(Math.max(...second.frames.map((item) => index(item.ref)))).toBeGreaterThan(
        index(oldFrame),
      )
      const staleClick = await command('click', { selector: oldElement })
      expect(staleClick.ok).toBe(false)
      expect(staleClick.error?.code).toBe('STALE_REFERENCE')
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("fresh").dataset.clicks || "0"',
        }),
      ).toBe('0')
      expect((await command('frame', { selector: oldFrame })).ok).toBe(false)
      await checkedCommand('frame', { selector: 'top' })

      // 保留同一个 document，只删除全部 ref 节点，不能靠导航 epoch 避免复用。
      await checkedCommand('eval', {
        script: `document.body.innerHTML = '<button id="fresh" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Fresh</button><iframe src="/regression-frame"></iframe>'; true`,
      })
      const third = await checkedCommand<Snapshot>('snapshot')
      expect(index(third.elements[0]!.ref)).toBeGreaterThan(
        Math.max(...second.elements.map((item) => index(item.ref))),
      )
      expect(index(third.frames[0]!.ref)).toBeGreaterThan(
        Math.max(...second.frames.map((item) => index(item.ref))),
      )
      expect((await locate()).match.ref).toBe(third.elements[0]!.ref)
      expect((await command('click', { selector: fresh.match.ref })).error?.code).toBe(
        'STALE_REFERENCE',
      )
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("fresh").dataset.clicks || "0"',
        }),
      ).toBe('0')
      expect((await command('frame', { selector: second.frames.at(-1)!.ref })).ok).toBe(false)
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('identical iframe snapshots isolate explicit/selected baselines and reset on document navigation', async () => {
    await loadSmokePage()
    try {
      await checkedCommand('eval', {
        script: `document.body.innerHTML = '<iframe id="one" src="/regression-frame?one"></iframe><iframe id="two" src="/regression-frame?two"></iframe>'; true`,
      })
      for (const frame of ['#one', '#two']) {
        await checkedCommand('wait', { selector: '#same', frame, timeout: 15_000 })
        const full = await checkedCommand<Snapshot>('snapshot', { frame, changed: true })
        expect(full.full).toBe(true)
        expect(full.elements).toHaveLength(1)
        expect(full.elements[0]!.name).toBe('Same frame button')
        expect(
          (await checkedCommand<Snapshot>('snapshot', { frame, changed: true })).elements,
        ).toHaveLength(0)
      }
      await checkedCommand('frame', { selector: '#one' })
      expect((await checkedCommand<Snapshot>('snapshot', { changed: true })).elements).toHaveLength(
        0,
      )
      await checkedCommand('eval', { script: 'document.getElementById("same").disabled = true' })
      await checkedCommand('frame', { selector: '#two' })
      expect((await checkedCommand<Snapshot>('snapshot', { changed: true })).elements).toHaveLength(
        0,
      )
      const changedOne = await checkedCommand<Snapshot>('snapshot', {
        frame: '#one',
        changed: true,
      })
      expect(changedOne.elements).toHaveLength(1)
      expect(changedOne.elements[0]!.disabled).toBe(true)
      await checkedCommand('eval', {
        frame: 'top',
        script: 'document.getElementById("one").src = "/regression-frame?navigated"; true',
      })
      await checkedCommand('wait', {
        frame: '#one',
        fn: 'location.search === "?navigated" && document.readyState === "complete"',
        timeout: 15_000,
      })
      const navigated = await checkedCommand<Snapshot>('snapshot', { frame: '#one', changed: true })
      expect(navigated.full).toBe(true)
      expect(navigated.elements).toHaveLength(1)
      expect(navigated.elements[0]!.disabled).toBe(false)
      expect(navigated.removedRefs).toEqual([])
      expect((await checkedCommand<Snapshot>('snapshot', { changed: true })).elements).toHaveLength(
        0,
      )
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('search paginates 10000 consecutive UTF-8 matches without gaps within line/byte budgets', async () => {
    await loadSmokePage()
    interface SearchResult {
      totalMatches: number
      truncated: boolean
      nextStartLine?: number
      windows: Array<{ lines: Array<{ line: number; text: string; matched: boolean }> }>
    }
    try {
      await checkedCommand('eval', {
        script: `document.body.innerHTML = '<pre id="lines"></pre>'; document.getElementById('lines').textContent = Array.from({ length: 10000 }, (_, i) => '命中-' + String(i + 1).padStart(5, '0') + '-' + '界'.repeat(220)).join('\\n'); true`,
      })
      let startLine = 1
      let count = 0
      let pages = 0
      while (true) {
        const result = await checkedCommand<SearchResult>('search', {
          query: '/命中/g',
          context: 50,
          limit: 200,
          startLine,
          responseFormat: 'detailed',
        })
        const lines = result.windows.flatMap((window) => window.lines)
        expect(result.totalMatches).toBe(10000)
        expect(lines.length).toBeGreaterThan(0)
        expect(lines.length).toBeLessThanOrEqual(200)
        expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(100_000)
        for (const [offset, line] of lines.entries()) {
          expect(line.line).toBe(startLine + offset)
          expect(line.text).toBe(
            `命中-${String(count + offset + 1).padStart(5, '0')}-${'界'.repeat(220)}`,
          )
          expect(line.matched).toBe(true)
        }
        count += lines.length
        pages++
        if (result.nextStartLine === undefined) break
        expect(result.truncated).toBe(true)
        expect(result.nextStartLine).toBe(startLine + lines.length)
        startLine = result.nextStartLine
        expect(pages).toBeLessThan(200)
      }
      expect(count).toBe(10000)
      expect(pages).toBeGreaterThan(50)
      console.info(`[live-smoke] search read all ${count} UTF-8 lines in ${pages} pages`)
    } finally {
      await loadSmokePage()
    }
  }, 90_000)

  test('greater-than-16MiB eval strings, objects and HAR-shaped results round-trip intact', async () => {
    await loadSmokePage()
    const bytes = 17 * 1024 * 1024
    try {
      const text = await checkedCommand<string>('eval', {
        script: `'begin:' + 'x'.repeat(${bytes}) + ':end'`,
        responseFormat: 'detailed',
      })
      expect(text).toBe(`begin:${'x'.repeat(bytes)}:end`)
      const object = await checkedCommand<{ payload: string; nested: { tail: string } }>('eval', {
        script: `({ payload: '界'.repeat(${6 * 1024 * 1024}), nested: { tail: 'synthetic-object-end' } })`,
        responseFormat: 'detailed',
      })
      expect(new TextEncoder().encode(JSON.stringify(object)).length).toBeGreaterThan(
        16 * 1024 * 1024,
      )
      expect(object).toEqual({
        payload: '界'.repeat(6 * 1024 * 1024),
        nested: { tail: 'synthetic-object-end' },
      })
      const shaped = await checkedCommand<{
        har: { log: { entries: Array<{ response: { content: { text: string } } }> } }
      }>('eval', {
        script: `({ har: { log: { entries: Array.from({ length: 65 }, (_, i) => ({ response: { content: { text: String(i).padStart(3, '0') + 'h'.repeat(256 * 1024) } } })) } } })`,
        responseFormat: 'detailed',
      })
      expect(new TextEncoder().encode(JSON.stringify(shaped)).length).toBeGreaterThan(
        16 * 1024 * 1024,
      )
      expect(shaped.har.log.entries).toHaveLength(65)
      for (const [i, entry] of shaped.har.log.entries.entries()) {
        expect(entry.response.content.text).toBe(
          `${String(i).padStart(3, '0')}${'h'.repeat(256 * 1024)}`,
        )
      }
      expect(
        await checkedCommand<string>('eval', { script: '"healthy after chunked transfers"' }),
      ).toBe('healthy after chunked transfers')
    } finally {
      await loadSmokePage()
    }
  }, 90_000)

  test('HAR exports bodies for 65 real local 256KiB responses and keeps the connection usable', async () => {
    await loadSmokePage()
    let recording = false
    try {
      await checkedCommand('network', {
        action: 'har',
        subaction: 'start',
        maxRequests: 100,
        maxBodyBytes: 1024 * 1024,
      })
      recording = true
      const fetched = await checkedCommand<number[]>('eval', {
        timeoutMs: 60_000,
        script: `(async () => { const lengths = []; for (let i = 0; i < 65; i++) { const response = await fetch('/har-body/' + i, { cache: 'no-store' }); lengths.push((await response.text()).length); await new Promise(resolve => setTimeout(resolve, 25)); } return lengths; })()`,
      })
      expect(fetched).toEqual(Array(65).fill(harBody.length))
      const stopped = await checkedCommand<{
        requestCount: number
        har: {
          log: {
            entries: Array<{
              request: { url: string }
              response: { status: number; content: { text?: string; comment?: string } }
            }>
          }
        }
      }>('network', { action: 'har', subaction: 'stop' })
      recording = false
      const entries = stopped.har.log.entries.filter((entry) =>
        new URL(entry.request.url).pathname.startsWith('/har-body/'),
      )
      expect(entries).toHaveLength(65)
      expect(stopped.requestCount).toBeGreaterThanOrEqual(65)
      for (const [i, entry] of entries.entries()) {
        expect(new URL(entry.request.url).pathname).toBe(`/har-body/${i}`)
        expect(entry.response.status).toBe(200)
        expect(entry.response.content.comment).toBeUndefined()
        expect(entry.response.content.text).toBe(harBody)
      }
      expect(new TextEncoder().encode(JSON.stringify(stopped)).length).toBeGreaterThan(
        16 * 1024 * 1024,
      )
      expect(await checkedCommand<number>('eval', { script: '65' })).toBe(65)
    } catch (error) {
      await logExtensionDiagnostics()
      throw error
    } finally {
      if (recording) await checkedCommand('network', { action: 'har', subaction: 'stop' })
      await loadSmokePage()
    }
  }, 90_000)

  test('eval honors an explicit 60s budget for a real 35s promise', async () => {
    await loadSmokePage()
    try {
      const started = performance.now()
      expect(
        await checkedCommand<string>('eval', {
          timeoutMs: 60_000,
          script: 'new Promise(resolve => setTimeout(() => resolve("35s complete"), 35000))',
        }),
      ).toBe('35s complete')
      expect(performance.now() - started).toBeGreaterThanOrEqual(35_000)
      expect(await checkedCommand<string>('eval', { script: '"healthy after long eval"' })).toBe(
        'healthy after long eval',
      )
    } finally {
      await loadSmokePage()
    }
  }, 90_000)

  test('reports actual find/snapshot timing on 100 controls plus 2000 divs', async () => {
    // 每轮都使用独立标签页，避免大 DOM 的累积状态影响下一组性能样本。
    await teardownLive()
    await setupLive()
    const findMs: number[] = []
    const snapshotMs: number[] = []
    for (let i = 0; i < 3; i++) {
      const { handle } = await openExtraTab()
      try {
        expect(
          await checkedCommand<{ divs: number; inputs: number }>('eval', {
            script: `document.body.innerHTML = Array.from({ length: 2000 }, (_, i) => '<div id="decoration-' + i + '">synthetic div ' + i + '</div>').join('') + Array.from({ length: 100 }, (_, i) => '<label for="control-' + i + '">Control ' + i + '</label><input id="control-' + i + '">').join(''); ({ divs: document.querySelectorAll('div').length, inputs: document.querySelectorAll('input').length })`,
          }),
        ).toEqual({ divs: 2000, inputs: 100 })
        const snapshotStart = performance.now()
        const snapshot = await checkedCommand<Snapshot>('snapshot')
        snapshotMs.push(Number((performance.now() - snapshotStart).toFixed(2)))
        expect(snapshot.elements).toHaveLength(50)
        const findStart = performance.now()
        const response = await command('find', {
          strategy: 'role',
          role: 'textbox',
          name: 'Control 49',
          exact: true,
        })
        findMs.push(Number((performance.now() - findStart).toFixed(2)))
        console.info(
          `[live-smoke] large DOM sample ${i + 1}: snapshot=${snapshotMs.at(-1)}ms, find=${findMs.at(-1)}ms, find.ok=${response.ok}`,
        )
        expect(response.error).toBeUndefined()
        expect(response.ok).toBe(true)
        const found = response.result as { match: { name: string; ref: string } }
        expect(found.match.name).toBe('Control 49')
        expect(snapshot.elements.find((item) => item.name === 'Control 49')?.ref).toBe(
          found.match.ref,
        )
      } finally {
        await command('tab.close', { handle })
      }
    }
    console.info(
      `[live-smoke] 2000 divs + 100 controls, wall-clock ms: find=${JSON.stringify(findMs)}, snapshot=${JSON.stringify(snapshotMs)} (no baseline comparison)`,
    )
  }, 90_000)

  test('explicit handle different from the current target acts on and reports that tab', async () => {
    interface CommandMeta {
      tabHandle?: string | null
      tabId?: number | null
      frame?: string | null
      url?: string | null
      target?: { tabId?: number; handle?: string | null; explicit?: boolean; note?: string }
    }
    await loadSmokePage()
    let home: string | null = null
    let extra: { handle: string; tabId: number } | null = null
    try {
      home = await smokeTabHandle()
      extra = await openExtraTab()
      expect(extra.handle).not.toBe(home)
      // tab.new 会把默认目标改成新 tab，先切回冒烟页，确保后续默认值与显式 handle 真的不同
      await checkedCommand('tab.select', { handle: home })

      const clickResponse = await command('click', { selector: '#increment', handle: extra.handle })
      expect(clickResponse.error).toBeUndefined()
      expect(clickResponse.ok).toBe(true)
      const meta = (clickResponse.result as { meta?: CommandMeta }).meta
      expect(meta).toMatchObject({
        tabHandle: extra.handle,
        tabId: extra.tabId,
        frame: null,
        url: state.pageUrl,
      })
      expect(meta?.target).toMatchObject({
        tabId: extra.tabId,
        handle: extra.handle,
        explicit: true,
      })
      // 显式指定了 handle，不应出现“兜底到非活动 tab”的提示
      expect(meta?.target?.note).toBeUndefined()

      // 动作真的发生在显式 handle 的 tab 上，默认目标 tab 不受影响
      expect(
        await checkedCommand<string>('eval', {
          handle: extra.handle,
          script: 'document.getElementById("counter").textContent',
        }),
      ).toBe('1')
      expect(
        await checkedCommand<string>('eval', {
          handle: home,
          script: 'document.getElementById("counter").textContent',
        }),
      ).toBe('0')

      const snapshotResponse = await command('snapshot', { handle: extra.handle })
      expect(snapshotResponse.ok).toBe(true)
      const snapshot = snapshotResponse.result as { url?: string; meta?: CommandMeta }
      expect(snapshot.url).toBe(state.pageUrl)
      expect(snapshot.meta?.tabHandle).toBe(extra.handle)
      expect(snapshot.meta?.tabId).toBe(extra.tabId)

      // 显式 handle 命中后默认目标跟随该 tab，与 meta 回显一致
      expect(
        await checkedCommand<{ targetTabId: number | null }>('target', { action: 'show' }),
      ).toMatchObject({ targetTabId: extra.tabId })
    } finally {
      await closeExtraTab(extra, home)
      await loadSmokePage()
    }
  }, 90_000)

  test('same ids in two shadow roots keep their own label for and aria-labelledby names', async () => {
    interface ShadowClicks {
      saveLabel: string
      deleteLabel: string
      saveHint: string
      deleteHint: string
    }
    const readClicks = () =>
      checkedCommand<ShadowClicks>('eval', {
        script: `(() => {
          const clicks = (hostId, index) => {
            const host = document.getElementById(hostId);
            return host.shadowRoot.querySelectorAll('input')[index].dataset.clicks || '0';
          };
          return {
            saveLabel: clicks('save-host', 0),
            deleteLabel: clicks('delete-host', 0),
            saveHint: clicks('save-host', 1),
            deleteHint: clicks('delete-host', 1),
          };
        })()`,
      })
    try {
      await loadSmokePage()
      // 两个 shadow root 复用同样的 id，只有 name index 按 tree scope 分桶才不会串名
      await checkedCommand('eval', {
        script: `(() => {
          document.body.innerHTML = '';
          const build = (hostId, labelText, hintText) => {
            const host = document.createElement('div');
            host.id = hostId;
            const root = host.attachShadow({ mode: 'open' });
            root.innerHTML = '<label for="field">' + labelText + '</label><input id="field"><span id="hint">' + hintText + '</span><input aria-labelledby="hint">';
            for (const input of root.querySelectorAll('input')) {
              input.addEventListener('click', () => {
                input.dataset.clicks = String(Number(input.dataset.clicks || 0) + 1);
              });
            }
            document.body.appendChild(host);
          };
          build('save-host', 'Save', 'Save note');
          build('delete-host', 'Delete', 'Delete note');
          return true;
        })()`,
      })

      const snapshot = await checkedCommand<Snapshot>('snapshot')
      const textboxes = snapshot.elements.filter((element) => element.role === 'textbox')
      expect(textboxes.map((element) => element.name).sort()).toEqual([
        'Delete',
        'Delete note',
        'Save',
        'Save note',
      ])
      expect(await readClicks()).toEqual({
        saveLabel: '0',
        deleteLabel: '0',
        saveHint: '0',
        deleteHint: '0',
      })

      // label for 与 aria-labelledby 各自命中本 shadow root 的控件
      await checkedCommand('find', {
        strategy: 'role',
        role: 'textbox',
        name: 'Save',
        exact: true,
        action: 'click',
      })
      await checkedCommand('find', {
        strategy: 'role',
        role: 'textbox',
        name: 'Delete note',
        exact: true,
        action: 'click',
      })
      expect(await readClicks()).toEqual({
        saveLabel: '1',
        deleteLabel: '0',
        saveHint: '0',
        deleteHint: '1',
      })

      const located = await checkedCommand<{ match: { ref: string; name: string } }>('find', {
        strategy: 'role',
        role: 'textbox',
        name: 'Delete',
        exact: true,
      })
      expect(located.match.name).toBe('Delete')
      const deleteRef = located.match.ref
      await checkedCommand('find', {
        strategy: 'role',
        role: 'textbox',
        name: 'Save note',
        exact: true,
        action: 'click',
      })
      expect(await readClicks()).toEqual({
        saveLabel: '1',
        deleteLabel: '0',
        saveHint: '1',
        deleteHint: '1',
      })
      // find 返回的 ref 与 snapshot 的 ref 同源，按 ref 点击仍然命中另一个 shadow root 的控件
      const snapshotted = await checkedCommand<Snapshot>('snapshot')
      expect(snapshotted.elements.find((element) => element.name === 'Delete')?.ref).toBe(deleteRef)
      expect(await checkedCommand('click', { selector: deleteRef })).toMatchObject({ found: true })
      expect((await readClicks()).deleteLabel).toBe('1')
    } finally {
      await loadSmokePage()
    }
  }, 90_000)

  test('routed fetch yields one HAR entry with millisecond timings, and unroute without url clears all', async () => {
    interface HarEntry {
      startedDateTime?: string
      time?: number
      request: { url: string }
      response: { status: number; content: { text?: string } }
      timings: Record<string, number>
    }
    await loadSmokePage()
    let recording = false
    const pattern = (suffix: string) => `/routed-probe-${suffix}`
    try {
      // 两条独立 mock 路由：省略 url 的 unroute 必须一次清空全部
      const routed = await checkedCommand<{ route: { pattern?: string }; routes: unknown[] }>(
        'network',
        {
          action: 'route',
          url: pattern('a'),
          body: '{"mocked":"a"}',
          status: 200,
          contentType: 'application/json',
        },
      )
      expect(routed.route.pattern).toBe(pattern('a'))
      await checkedCommand('network', {
        action: 'route',
        url: pattern('b'),
        body: '{"mocked":"b"}',
        status: 201,
      })
      expect(
        await checkedCommand<{ routes: unknown[] }>('network', {
          action: 'route',
          subaction: 'list',
        }),
      ).toMatchObject({ routes: [{ pattern: pattern('a') }, { pattern: pattern('b') }] })

      await checkedCommand('network', { action: 'har', subaction: 'start' })
      recording = true
      expect(
        await checkedCommand<{ status: number; body: string; type: string | null }>('eval', {
          script: `(async () => { const response = await fetch('${pattern('a')}', { cache: 'no-store' }); return { status: response.status, body: await response.text(), type: response.headers.get('content-type') }; })()`,
        }),
      ).toEqual({ status: 200, body: '{"mocked":"a"}', type: 'application/json' })

      const stopped = await checkedCommand<{
        har: { log: { entries: HarEntry[] } }
      }>('network', { action: 'har', subaction: 'stop' })
      recording = false
      // Fetch 拦截与 Network 事件必须合并成同一条记录，不能出现重复 entry
      const entries = stopped.har.log.entries.filter(
        (entry) => new URL(entry.request.url).pathname === pattern('a'),
      )
      expect(entries).toHaveLength(1)
      const entry = entries[0]!
      expect(entry.response.status).toBe(200)
      expect(entry.response.content.text).toBe('{"mocked":"a"}')
      expect(Number.isNaN(Date.parse(String(entry.startedDateTime)))).toBe(false)

      // 耗时单位必须是毫秒：既不为负、也不会因为秒/毫秒混用放大 1000 倍
      expect(typeof entry.time).toBe('number')
      expect(entry.time).toBeGreaterThanOrEqual(0)
      expect(entry.time).toBeLessThan(30_000)
      const timingValues = Object.values(entry.timings)
      expect(timingValues.length).toBeGreaterThan(0)
      for (const value of timingValues) {
        expect(value).toBeGreaterThanOrEqual(-1)
        expect(value).toBeLessThan(30_000)
      }
      console.info(
        `[live-smoke] routed fetch HAR entry time=${entry.time}ms timings=${JSON.stringify(entry.timings)}`,
      )

      const requests = await checkedCommand<{
        requests: Array<{ url?: string }>
      }>('network', { action: 'requests', filter: pattern('a') })
      expect(
        (requests.requests || []).filter(
          (request) => new URL(String(request.url)).pathname === pattern('a'),
        ),
      ).toHaveLength(1)

      // 省略 url 的 unroute 清空全部路由，两个 URL 都应回到真实响应
      expect(
        await checkedCommand<{ routes: unknown[] }>('network', { action: 'unroute' }),
      ).toMatchObject({ routes: [] })
      for (const suffix of ['a', 'b']) {
        expect(
          await checkedCommand<string>('eval', {
            script: `fetch('${pattern(suffix)}', { cache: 'no-store' }).then(response => response.text())`,
          }),
        ).toBe(`real-probe-body:${suffix}`)
      }
      expect(
        await checkedCommand<{ routes: unknown[] }>('network', {
          action: 'route',
          subaction: 'list',
        }),
      ).toMatchObject({ routes: [] })
    } finally {
      if (recording) await command('network', { action: 'har', subaction: 'stop' })
      await command('network', { action: 'unroute' })
      await loadSmokePage()
    }
  }, 90_000)

  test('continued slow HTTP route has real CDP HAR phases on the wall-clock millisecond scale', async () => {
    await loadSmokePage()
    let recording = false
    try {
      await checkedCommand('network', { action: 'route', url: '/routed-probe-slow' })
      await checkedCommand('network', { action: 'har', subaction: 'start' })
      recording = true
      const fetched = await checkedCommand<{ status: number; body: string; elapsedMs: number }>(
        'eval',
        {
          script: `(async () => {
            const started = performance.now();
            const response = await fetch('/routed-probe-slow', { cache: 'no-store' });
            const body = await response.text();
            return { status: response.status, body, elapsedMs: performance.now() - started };
          })()`,
        },
      )
      expect(fetched).toMatchObject({ status: 200, body: 'slow-probe-body' })
      expect(fetched.elapsedMs).toBeGreaterThanOrEqual(650)
      const stopped = await checkedCommand<{
        har: {
          log: {
            entries: Array<{
              time: number
              request: { url: string }
              response: { status: number; content: { text: string } }
              timings: Record<string, number>
            }>
          }
        }
      }>('network', { action: 'har', subaction: 'stop' })
      recording = false
      const entries = stopped.har.log.entries.filter(
        (entry) => new URL(entry.request.url).pathname === '/routed-probe-slow',
      )
      expect(entries).toHaveLength(1)
      const entry = entries[0]!
      expect(entry.response).toMatchObject({ status: 200, content: { text: 'slow-probe-body' } })
      // 验证 CDP ResourceTiming 阶段字段，而不只检查总耗时或 mock 的 fallback。
      expect(Object.keys(entry.timings).sort()).toEqual([
        'blocked',
        'connect',
        'dns',
        'receive',
        'send',
        'ssl',
        'wait',
      ])
      expect(entry.timings.wait).toBeGreaterThanOrEqual(200)
      expect(entry.timings.receive).toBeGreaterThanOrEqual(150)
      expect(entry.time / fetched.elapsedMs).toBeGreaterThan(0.5)
      expect(entry.time / fetched.elapsedMs).toBeLessThan(2)
      for (const value of Object.values(entry.timings)) {
        expect(Number.isFinite(value)).toBe(true)
        expect(value).toBeGreaterThanOrEqual(-1)
        expect(value).toBeLessThan(fetched.elapsedMs * 2)
      }
      // ssl 包含在 connect 中，不重复求和；宽松比例容纳事件派发误差，却不能容忍千倍单位错误。
      const phaseTotal = Object.entries(entry.timings)
        .filter(([phase]) => phase !== 'ssl')
        .reduce((sum, [, value]) => sum + Math.max(0, value), 0)
      expect(phaseTotal / fetched.elapsedMs).toBeGreaterThan(0.5)
      expect(phaseTotal / fetched.elapsedMs).toBeLessThan(2)
      const recorded = await checkedCommand<{
        requests: Array<{ url: string; routeAction?: string }>
      }>('network', { action: 'requests', filter: '/routed-probe-slow' })
      expect(recorded.requests).toHaveLength(1)
      expect(recorded.requests[0]?.routeAction).toBe('continue')
      console.info(
        `[live-smoke] continued slow fetch wall=${fetched.elapsedMs}ms HAR=${entry.time}ms timings=${JSON.stringify(entry.timings)}`,
      )
    } finally {
      if (recording) await command('network', { action: 'har', subaction: 'stop' })
      await command('network', { action: 'unroute' })
      await loadSmokePage()
    }
  }, 60_000)

  test('times out a stuck eval and keeps the tab responsive', async () => {
    await loadSmokePage()
    const timedOut = await command('eval', { script: 'while (true) {}', timeoutMs: 1_000 })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.error).toMatchObject({ code: 'EVALUATION_TIMEOUT' })

    const startedAt = Date.now()
    expect(await checkedCommand<string>('eval', { script: 'document.title' })).toContain(
      'autobrowser',
    )
    expect(Date.now() - startedAt).toBeLessThan(5_000)
  }, 15_000)

  test('bounds eval results and filters HAR without trimming global request history', async () => {
    await loadSmokePage()
    const tooLarge = await command('eval', { script: '"1234567890"', maxResultBytes: 5 })
    expect(tooLarge.ok).toBe(false)
    expect(tooLarge.error).toMatchObject({
      code: 'EVAL_RESULT_TOO_LARGE',
      details: { bytes: 12, maxResultBytes: 5 },
    })
    expect(await checkedCommand('eval', { script: '"1234567890"', maxResultBytes: 12 })).toBe(
      '1234567890',
    )

    const before = await checkedCommand<{ total: number }>('network', {
      action: 'requests',
      allTabs: true,
      allEpochs: true,
    })
    await checkedCommand('network', {
      action: 'har',
      subaction: 'start',
      maxRequests: 1,
      includePattern: '/',
      excludePattern: 'slow',
    })
    await checkedCommand('eval', {
      script: `(async () => {
        await Promise.all([
          fetch('/routed-probe-slow').then((response) => response.text()),
          fetch('/download-probe').then((response) => response.text()),
        ]);
        return true;
      })()`,
    })
    const stopped = await checkedCommand<{
      captureTabId: number
      requestCount: number
      checkpoint: { saved: boolean }
      har: { log: { entries: Array<{ request: { url: string } }> } }
    }>('network', { action: 'har', subaction: 'stop' })
    expect(stopped.captureTabId).toBeGreaterThan(0)
    expect(stopped.requestCount).toBe(1)
    expect(stopped.checkpoint.saved).toBe(true)
    expect(stopped.har.log.entries).toHaveLength(1)
    expect(stopped.har.log.entries[0]?.request.url).toContain('/download-probe')

    let after = { total: 0, requests: [] as Array<{ url: string }> }
    await waitFor(
      'both captured requests to reach global network history',
      async () => {
        after = await checkedCommand<{
          total: number
          requests: Array<{ url: string }>
        }>('network', {
          action: 'requests',
          allTabs: true,
          allEpochs: true,
          sort: 'newest',
        })
        return (
          after.total >= before.total + 2 &&
          after.requests.some((request) => request.url.includes('/routed-probe-slow')) &&
          after.requests.some((request) => request.url.includes('/download-probe'))
        )
      },
      5000,
    )
    expect(after.total).toBeGreaterThanOrEqual(before.total + 2)
    expect(after.requests.some((request) => request.url.includes('/routed-probe-slow'))).toBe(true)
    expect(after.requests.some((request) => request.url.includes('/download-probe'))).toBe(true)

    const status = await checkedCommand<{
      captureRequestCount: number
      checkpoint: { recoverable: boolean }
    }>('network', { action: 'har', subaction: 'status' })
    expect(status.captureRequestCount).toBe(1)
    expect(status.checkpoint.recoverable).toBe(true)
    const recovered = await checkedCommand<{
      requestCount: number
      har: { log: { entries: unknown[] } }
    }>('network', { action: 'har', subaction: 'recover' })
    expect(recovered.requestCount).toBe(1)
    expect(recovered.har.log.entries).toHaveLength(1)
  }, 30_000)

  test('completed local download refreshes terminal byte counts and end time', async () => {
    await loadSmokePage()
    // 下载仅写入 harness 的临时目录，afterAll 先关闭隔离 Chrome 再删除，失败时也不会留下用户文件。
    const downloadPath = await mkdtemp(path.join(state.homeDir, 'downloads-'))
    const downloadUrl = new URL('/download-probe', state.pageUrl).href
    try {
      await state.cdp!.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath })
      await checkedCommand('eval', {
        script: `(() => {
          const anchor = document.createElement('a');
          anchor.href = ${JSON.stringify(downloadUrl)};
          anchor.download = 'live-probe.txt';
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
          return true;
        })()`,
      })
      interface Download {
        url: string
        filename: string
        state: string
        bytesReceived: number
        totalBytes: number
        endTime?: string | null
      }
      let completed: Download | undefined
      await waitFor(
        'the local download terminal snapshot',
        async () => {
          const listed = await checkedCommand<{ downloads: Download[] }>('downloads')
          completed = listed.downloads.find((item) => item.url === downloadUrl)
          return (
            completed?.state === 'complete' &&
            Boolean(completed.endTime) &&
            completed.bytesReceived === Buffer.byteLength(harBody)
          )
        },
        15_000,
      )
      expect(completed).toMatchObject({
        state: 'complete',
        bytesReceived: Buffer.byteLength(harBody),
        totalBytes: Buffer.byteLength(harBody),
      })
      expect(Number.isFinite(Date.parse(completed!.endTime!))).toBe(true)
      expect(completed!.filename).toBe(path.join(downloadPath, 'live-probe.txt'))
      expect(await readFile(path.join(downloadPath, 'live-probe.txt'), 'utf8')).toBe(harBody)
    } finally {
      await state.cdp!.send('Browser.setDownloadBehavior', { behavior: 'deny' })
      await loadSmokePage()
    }
  }, 60_000)
})
