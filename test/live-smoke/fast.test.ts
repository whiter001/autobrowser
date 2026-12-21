import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getStatus, type CommandResponse } from '../../src/cli/client.js'
import { createLiveSmokeHarness, liveLayerEnabled, waitFor } from './harness.js'
import type { Snapshot } from './harness.js'

/**
 * 真实浏览器冒烟测试快层：覆盖主链路的短用例（导航 / snapshot / find / fill / batch / 命令队列）。
 * 触发方式见 ./harness.js 顶部注释；深层只在 AUTOBROWSER_LIVE_FULL=1 下注册运行。
 */
const suite = liveLayerEnabled('fast') ? describe : describe.skip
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
} = h

suite('live browser smoke test', () => {
  beforeAll(() => setupLive(), 180_000)
  afterAll(() => teardownLive(), 30_000)

  test('goto loads the local smoke page', async () => {
    const response = await command('goto', { url: state.pageUrl })
    expect(response.ok).toBe(true)
    expect(response.error).toBeUndefined()
    const result = response.result as { tabId?: number; url?: string }
    expect(typeof result.tabId).toBe('number')
    expect(result.url).toBe(state.pageUrl)

    // Page.navigate 不等待加载完成，先等关键元素可见再继续
    const waitResponse = await command('wait', {
      type: 'selector',
      selector: '#increment',
      timeout: 15_000,
    })
    expect(waitResponse.ok).toBe(true)
  }, 30_000)

  test('snapshot exposes element refs and page state', async () => {
    // 默认 concise 响应省略整页 text，需显式 includeText 才能拿到，投影逻辑见 extension/background/page-observe-snapshot.ts。
    const response = await command('snapshot', { includeText: true })
    expect(response.ok).toBe(true)
    const result = response.result as {
      url?: string
      pageEpoch?: number
      title?: string | null
      text?: string
      elements?: Array<{ ref?: string }>
    }
    expect(result.url).toBe(state.pageUrl)
    expect(typeof result.pageEpoch).toBe('number')
    expect(result.title).toBe('autobrowser live smoke')
    expect(result.text).toContain('Live Smoke Test')
    const elements = result.elements || []
    expect(elements.length).toBeGreaterThan(0)
    expect(elements.some((element) => String(element.ref || '').startsWith('@e'))).toBe(true)

    // 钉住默认响应的契约：concise 省略整页 text，但仍返回元素。
    const concise = await command('snapshot')
    expect(concise.ok).toBe(true)
    const conciseResult = concise.result as Record<string, unknown>
    // modal 阻塞分支在投影之前就返回、仍会带 text，先确认没走到该分支再断言无 text。
    expect(typeof conciseResult.readyState).toBe('string')
    expect(conciseResult.readyState).not.toBe('blocked')
    expect(conciseResult).not.toHaveProperty('text')
    expect(Array.isArray(conciseResult.elements)).toBe(true)
    expect((conciseResult.elements as unknown[]).length).toBeGreaterThan(0)
  }, 30_000)

  test('search finds visible page text', async () => {
    const response = await command('search', { query: 'Increment', context: 3, limit: 10 })
    expect(response.ok).toBe(true)
    const result = response.result as { totalMatches?: number; windows?: Array<unknown> }
    expect(typeof result.totalMatches).toBe('number')
    expect(result.totalMatches || 0).toBeGreaterThan(0)
    expect(Array.isArray(result.windows)).toBe(true)
    expect((result.windows || []).length).toBeGreaterThan(0)
  }, 30_000)

  test('click and eval mutate the page state', async () => {
    const clickResponse = await command('click', { selector: '#increment' })
    expect(clickResponse.ok).toBe(true)
    const clickResult = clickResponse.result as { found?: boolean }
    expect(clickResult.found).toBe(true)

    const evalResponse = await command('eval', {
      script: 'document.getElementById("counter").textContent',
    })
    expect(evalResponse.ok).toBe(true)
    expect(evalResponse.result).toBe('1')
  }, 30_000)

  test('repeated eval scripts keep top-level declarations isolated', async () => {
    const script =
      'const liveScoped = document.title; var liveHelper = liveScoped.length; liveHelper > 0'
    await expect(checkedCommand('eval', { script })).resolves.toBe(true)
    // 第二次原样执行同一脚本：声明不能落到页面全局，否则这里会报 already declared
    await expect(checkedCommand('eval', { script })).resolves.toBe(true)
    await expect(checkedCommand('eval', { script: 'typeof liveScoped' })).resolves.toBe('undefined')
    await expect(checkedCommand('eval', { script: 'typeof liveHelper' })).resolves.toBe('undefined')
  }, 30_000)

  test('workspace open creates a new tab and reuses only its own target', async () => {
    await loadSmokePage()
    const workspace = 'live-open-safe'
    let createdId: number | null = null
    const homeHandle = await smokeTabHandle()
    const homeId = Number(homeHandle.slice(1))
    try {
      const first = await checkedCommand<{ tabId: number }>('open', {
        workspace,
        url: state.pageUrl,
        waitUntil: 'none',
      })
      createdId = first.tabId
      expect(typeof createdId).toBe('number')
      expect(createdId).not.toBe(homeId)

      const second = await checkedCommand<{ tabId: number }>('open', {
        workspace,
        url: `${state.pageUrl}?second-open`,
        waitUntil: 'none',
      })
      expect(second.tabId).toBe(createdId)
    } finally {
      if (createdId !== null) {
        await command('tab.close', { workspace, handle: `t${createdId}` })
      }
      await command('workspace', { action: 'release', workspaceId: workspace })
      await loadSmokePage()
    }
  }, 30_000)

  test('batch CLI writes a real screenshot to args.path', async () => {
    await loadSmokePage()
    const outputPath = path.join(state.homeDir, 'batch-live.png')
    const inputPath = path.join(state.homeDir, 'batch-screenshot.json')
    await writeFile(
      inputPath,
      JSON.stringify([{ command: 'screenshot', args: { path: outputPath } }]),
    )
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            path.resolve(import.meta.dir, '../..', 'src/cli.ts'),
            '--server',
            state.baseUrl,
            'batch',
            '--file',
            inputPath,
          ],
          {
            cwd: path.resolve(import.meta.dir, '../..'),
            env: {
              ...process.env,
              AUTOBROWSER_HOME: state.homeDir,
              AUTOBROWSER_WORKSPACE: 'off',
              AUTOBROWSER_DISABLE_BROWSER: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => (stdout += String(chunk)))
        child.stderr.on('data', (chunk) => (stderr += String(chunk)))
        const timer = setTimeout(() => {
          child.kill()
          reject(new Error('batch screenshot CLI timed out'))
        }, 20000)
        child.once('error', reject)
        child.once('exit', (code) => {
          clearTimeout(timer)
          resolve({ code, stdout, stderr })
        })
      },
    )
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    const receipt = JSON.parse(result.stdout)
    const screenshot = receipt.result.steps[0].response.result
    expect(screenshot.path).toBe(outputPath)
    expect(screenshot).not.toHaveProperty('data')
    expect(screenshot).not.toHaveProperty('dataUrl')
    expect(result.stdout).not.toContain('data:image/png;base64')
    expect(
      Buffer.from(await readFile(outputPath))
        .subarray(0, 8)
        .toString('hex'),
    ).toBe('89504e470d0a1a0a')
  }, 30_000)

  test('find, snapshot and text waits reach nested open shadow roots', async () => {
    await loadSmokePage()
    await checkedCommand('eval', {
      script: `(() => {
        const outer = document.createElement('div');
        outer.id = 'live-outer-shadow';
        document.body.appendChild(outer);
        const outerRoot = outer.attachShadow({ mode: 'open' });
        outerRoot.innerHTML = '<style>.action::before { content: "Style only" }</style><div id="live-inner-shadow"></div>';
        const inner = outerRoot.getElementById('live-inner-shadow');
        const innerRoot = inner.attachShadow({ mode: 'open' });
        innerRoot.innerHTML = '<button role="radio" aria-label="Deep action">Deep action</button>';
        return true;
      })()`,
    })

    const snapshot = await checkedCommand<{
      elements: Array<{ name?: string }>
      shadowRootsVisited?: number
    }>('snapshot')
    expect(snapshot.elements.some((element) => element.name === 'Deep action')).toBe(true)
    expect(snapshot.shadowRootsVisited).toBeGreaterThanOrEqual(2)

    const found = await checkedCommand<{
      match: { role?: string; name?: string }
      shadowRootsVisited?: number
    }>('find', { strategy: 'role', role: 'radio', name: 'Deep action', exact: true })
    expect(found.match).toMatchObject({ role: 'radio', name: 'Deep action' })
    expect(found.shadowRootsVisited).toBeGreaterThanOrEqual(2)
    await expect(
      checkedCommand('wait', { type: 'text', text: 'Deep action', timeout: 1000 }),
    ).resolves.toMatchObject({ waited: true, condition: 'text' })
    const styleWait = await command('wait', {
      type: 'text',
      text: 'Style only',
      timeout: 50,
    })
    expect(styleWait.ok).toBe(false)
    expect(styleWait.error).toMatchObject({ code: 'WAIT_NOT_CONFIRMED' })

    await expect(
      checkedCommand('eval', {
        script:
          'const result = await new Promise(resolve => setTimeout(() => resolve("async-ok"), 100)); result',
      }),
    ).resolves.toBe('async-ok')
  }, 30_000)

  test('run exposes a real Playwright Page and releases exclusive tab access', async () => {
    await loadSmokePage()
    const running = command('run', {
      source: `async (page) => {
        await page.locator('#name-input').fill('from-playwright');
        await page.getByRole('button', { name: 'Increment', exact: true }).click();
        await new Promise(resolve => setTimeout(resolve, 300));
        return {
          title: await page.title(),
          value: await page.locator('#name-input').inputValue(),
          counter: await page.locator('#counter').textContent(),
        };
      }`,
      timeoutMs: 20000,
    })
    await Bun.sleep(50)
    const locked = await command('eval', { script: 'document.title' })
    expect(locked.ok).toBe(false)
    expect(locked.error).toMatchObject({ code: 'PAGE_SCRIPT_ACTIVE' })

    const response = await running
    expect(response.ok).toBe(true)
    expect(response.result).toMatchObject({
      value: {
        title: 'autobrowser live smoke',
        value: 'from-playwright',
        counter: '1',
      },
    })
    const after = await command('eval', {
      script: 'document.getElementById("name-input").value',
    })
    expect(after.ok).toBe(true)
    expect(after.result).toBe('from-playwright')
  }, 30_000)

  test('run CLI executes a script file against the live browser', async () => {
    await loadSmokePage()
    const scriptPath = path.join(state.homeDir, 'live-run.js')
    await writeFile(
      scriptPath,
      "async (page) => { await page.locator('#name-input').fill('from-cli'); return await page.locator('#name-input').inputValue(); }",
    )
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            path.resolve(import.meta.dir, '../..', 'src/cli.ts'),
            '--server',
            state.baseUrl,
            'run',
            scriptPath,
          ],
          {
            cwd: path.resolve(import.meta.dir, '../..'),
            env: { ...process.env, AUTOBROWSER_HOME: state.homeDir },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => (stdout += String(chunk)))
        child.stderr.on('data', (chunk) => (stderr += String(chunk)))
        const timer = setTimeout(() => {
          child.kill()
          reject(new Error('run CLI timed out'))
        }, 20000)
        child.once('error', reject)
        child.once('exit', (code) => {
          clearTimeout(timer)
          resolve({ code, stdout, stderr })
        })
      },
    )
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      result: { value: 'from-cli' },
    })
  }, 30_000)

  test('eval CLI writes large results to --output instead of stdout', async () => {
    await loadSmokePage()
    const outputPath = path.join(state.homeDir, 'live-eval-output.json')
    // 70KB 字符串超过 concise 的 32KiB 上限，只有 --output 默认 detailed 才能原样落盘
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            path.resolve(import.meta.dir, '../..', 'src/cli.ts'),
            '--server',
            state.baseUrl,
            'eval',
            '--expr',
            "'x'.repeat(70000)",
            '--output',
            outputPath,
          ],
          {
            cwd: path.resolve(import.meta.dir, '../..'),
            env: { ...process.env, AUTOBROWSER_HOME: state.homeDir },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => (stdout += String(chunk)))
        child.stderr.on('data', (chunk) => (stderr += String(chunk)))
        const timer = setTimeout(() => {
          child.kill()
          reject(new Error('eval CLI timed out'))
        }, 20000)
        child.once('error', reject)
        child.once('exit', (code) => {
          clearTimeout(timer)
          resolve({ code, stdout, stderr })
        })
      },
    )
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)

    const content = await readFile(outputPath, 'utf8')
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(32 * 1024)
    expect(JSON.parse(content)).toBe('x'.repeat(70000))

    const payload = JSON.parse(result.stdout) as {
      ok: boolean
      result: { path: string; format: string; bytes: number }
    }
    expect(payload.ok).toBe(true)
    expect(payload.result).toMatchObject({ path: outputPath, format: 'json' })
    expect(payload.result.bytes).toBe(Buffer.byteLength(content, 'utf8'))
    // 大正文只落盘，stdout 不应再出现结果内容
    expect(result.stdout).not.toContain('xxxxxxxxxx')
  }, 30_000)

  test('run evaluates JavaScript through Playwright', async () => {
    await loadSmokePage()
    const result = await checkedCommand<{ value: number }>('run', {
      source: 'async (page) => await page.evaluate(() => 6 * 7)',
      timeoutMs: 10000,
    })
    expect(result.value).toBe(42)
  }, 20_000)

  test('run locks only its target tab', async () => {
    await loadSmokePage()
    const home = await smokeTabHandle()
    const extra = await openExtraTab()
    try {
      const running = command('run', {
        tabId: home,
        source: `async (page) => {
          await new Promise(resolve => setTimeout(resolve, 300));
          return await page.title();
        }`,
        timeoutMs: 10000,
      })
      await Bun.sleep(50)
      const other = await command('eval', { tabId: extra.handle, script: '6 * 7' })
      expect(other.ok).toBe(true)
      expect(other.result).toBe(42)
      const response = await running
      expect(response.ok).toBe(true)
    } finally {
      await closeExtraTab(extra, home)
    }
  }, 20_000)

  test('run reports an unknown result and recovers after extension reconnect', async () => {
    await loadSmokePage()
    const running = command('run', {
      source: `async (page) => {
        await new Promise(resolve => setTimeout(resolve, 1000));
        return await page.title();
      }`,
      timeoutMs: 10000,
    })
    await Bun.sleep(100)
    await checkedCommand('extension', { action: 'reconnect' })
    const response = await running
    expect(response.ok).toBe(false)
    expect(response.error).toMatchObject({ code: 'COMMAND_EXECUTION_UNKNOWN' })
    await waitFor(
      'the extension to reconnect after Playwright run disconnect',
      async () => (await getStatus(state.baseUrl)).extensionConnected === true,
      10000,
    )
    const after = await command('snapshot')
    expect(after.ok).toBe(true)
  }, 20_000)

  test('run cleans up Playwright routes without affecting later page requests', async () => {
    await loadSmokePage()
    const probeUrl = new URL('/routed-probe-a', state.pageUrl).href
    const routed = await checkedCommand<{ value: string }>('run', {
      source: `async (page) => {
        await page.route('**/routed-probe-a', route => route.fulfill({
          status: 200, contentType: 'text/plain', body: 'playwright-route'
        }));
        return await page.evaluate(async url => await (await fetch(url)).text(), ${JSON.stringify(probeUrl)});
      }`,
      timeoutMs: 20000,
    })
    expect(routed.value).toBe('playwright-route')
    const after = await checkedCommand<string>('eval', {
      script: `fetch(${JSON.stringify(probeUrl)}).then(response => response.text())`,
    })
    expect(after).toBe('real-probe-body:a')
  }, 30_000)

  test('executes raw tab-scoped CDP methods', async () => {
    const response = await command('cdp', {
      method: 'Runtime.evaluate',
      params: { expression: '6 * 7', returnByValue: true },
    })
    expect(response.ok).toBe(true)
    const result = response.result as {
      method?: string
      result?: { result?: { value?: number } }
    }
    expect(result.method).toBe('Runtime.evaluate')
    expect(result.result?.result?.value).toBe(42)
  }, 30_000)

  test('collects structured virtual-list cards and dedupes items without URLs', async () => {
    await checkedCommand('goto', {
      url: new URL('/feed-fixture', state.pageUrl).href,
      waitUntil: 'load',
    })
    const result = await checkedCommand<{
      count: number
      items: Array<{
        author: string
        handle: string
        time: string | null
        text: string
        url: string | null
        mediaUrls: string[]
        avatarUrls: string[]
        timelineContext: string | null
        repostBy: string | null
        adapter?: string | null
      }>
    }>('feed', { selector: 'article', limit: 3, dedupe: 'url', maxScrolls: 0, pauseMs: 0 })
    expect(result.count).toBe(2)
    expect(result.items[0]).toMatchObject({
      author: 'Ada',
      handle: '@ada',
      time: '2026-01-01',
      text: 'same text',
      timelineContext: 'Hongbo Zhang 已转帖',
      repostBy: 'Hongbo Zhang',
    })
    // 头像不再混进正文媒体
    expect(result.items[0]?.mediaUrls).toEqual([expect.stringMatching(/\/image\.png$/)])
    expect(result.items[0]?.avatarUrls).toEqual([expect.stringContaining('/profile_images/')])
    // 普通卡片没有转帖上下文
    expect(result.items[1]?.timelineContext).toBeNull()
    expect(result.items[1]?.repostBy).toBeNull()
    expect(result.items[1]?.url).toContain('/status/2')
    await checkedCommand('goto', { url: state.pageUrl })
    await checkedCommand('wait', { selector: '#increment', timeout: 15_000 })
  }, 30_000)

  test('discovers and calls WebMCP tools when the browser supports the API', async () => {
    const supported = await checkedCommand<boolean>('eval', {
      script:
        'Boolean(document.modelContext && document.modelContext.getTools && document.modelContext.executeTool)',
    })
    if (!supported) {
      const response = await command('webmcp', { action: 'list' })
      expect(response.ok).toBe(false)
      expect(response.error).toMatchObject({ code: 'WEBMCP_UNSUPPORTED' })
      return
    }

    await checkedCommand('eval', {
      script: `document.modelContext.registerTool({
        name: 'autobrowser_echo',
        description: 'untrusted live smoke echo',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'number' } },
          required: ['value']
        },
        annotations: { readOnlyHint: true },
        execute: async args => ({ echoed: args.value })
      })`,
    })
    const listed = await checkedCommand<{
      tools: Array<{ name: string; frame: { id: string }; untrusted: boolean }>
    }>('webmcp', { action: 'list' })
    const tool = listed.tools.find((item) => item.name === 'autobrowser_echo')
    expect(tool?.untrusted).toBe(true)
    const called = await checkedCommand<{ untrusted: boolean; result: { echoed: number } }>(
      'webmcp',
      { action: 'call', name: 'autobrowser_echo', args: { value: 42 }, frame: tool?.frame.id },
    )
    expect(called).toMatchObject({ untrusted: true, result: { echoed: 42 } })
  }, 30_000)

  test('records tracing, action timeline and automatic snapshots', async () => {
    await checkedCommand('set', { type: 'auto-snapshot', enabled: true })
    const clicked = await checkedCommand<{ snapshot?: { elements?: unknown[] } }>('click', {
      selector: '#increment',
    })
    expect(Array.isArray(clicked.snapshot?.elements)).toBe(true)
    await checkedCommand('set', { type: 'auto-snapshot', enabled: false })

    const timeline = await checkedCommand<{ actions: Array<{ command: string; ok: boolean }> }>(
      'actions',
      { action: 'list' },
    )
    expect(timeline.actions.some((entry) => entry.command === 'click' && entry.ok)).toBe(true)
    expect(JSON.stringify(timeline)).not.toContain('#increment')

    await checkedCommand('tracing', { action: 'start' })
    const trace = await checkedCommand<{ data: string; base64Encoded: boolean }>('tracing', {
      action: 'stop',
    })
    expect(trace.data.length).toBeGreaterThan(0)
  }, 30_000)

  test('supports coordinate mouse input and text/file drops', async () => {
    await loadSmokePage()
    const point = await checkedCommand<{ x: number; y: number }>('eval', {
      script: `(() => {
        const rect = document.getElementById('increment').getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`,
    })
    await checkedCommand('mousemove', point)
    await checkedCommand('mousedown', { button: 'left' })
    await checkedCommand('mouseup', { button: 'left' })
    expect(
      await checkedCommand<string>('eval', {
        script: 'document.getElementById("counter").textContent',
      }),
    ).toBe('1')

    await checkedCommand('drop', {
      selector: '#drop-zone',
      data: { 'text/plain': 'dropped text' },
      files: [{ name: 'note.txt', mimeType: 'text/plain', dataBase64: 'ZmlsZSBkcm9w' }],
    })
    expect(
      await checkedCommand<string>('eval', {
        script: 'document.getElementById("drop-zone").dataset.text',
      }),
    ).toBe('dropped text')
    await checkedCommand('wait', {
      fn: 'document.getElementById("drop-zone").dataset.fileText === "file drop"',
      timeout: 5000,
    })
  }, 30_000)

  test('evaluates elements, generates locators and restores highlights', async () => {
    const locator = await checkedCommand<{ selector: string; unique: boolean }>('locator', {
      selector: '#increment',
    })
    expect(locator.selector).toBe('#increment')
    expect(locator.unique).toBe(true)
    expect(
      await checkedCommand<string>('eval', {
        element: locator.selector,
        script: 'el => el.textContent',
      }),
    ).toBe('Increment')

    await checkedCommand('highlight', { selector: locator.selector, style: '3px dashed red' })
    expect(
      await checkedCommand<{ width: string; style: string; color: string }>('eval', {
        element: locator.selector,
        script: `el => ({
          width: el.style.outlineWidth,
          style: el.style.outlineStyle,
          color: el.style.outlineColor
        })`,
      }),
    ).toEqual({ width: '3px', style: 'dashed', color: 'red' })
    await checkedCommand('highlight', { selector: locator.selector, hide: true })
    expect(
      await checkedCommand<string>('eval', {
        element: locator.selector,
        script: 'el => el.style.outline',
      }),
    ).toBe('')
  }, 30_000)

  test('fill sets the input value', async () => {
    const fillResponse = await command('fill', {
      selector: '#name-input',
      value: 'autobrowser-live',
    })
    expect(fillResponse.ok).toBe(true)
    const fillResult = fillResponse.result as { found?: boolean }
    expect(fillResult.found).toBe(true)

    const evalResponse = await command('eval', {
      script: 'document.getElementById("name-input").value',
    })
    expect(evalResponse.ok).toBe(true)
    expect(evalResponse.result).toBe('autobrowser-live')
  }, 30_000)

  test('network records page requests', async () => {
    await loadSmokePage()
    const response = await command('network', { action: 'requests' })
    expect(response.ok).toBe(true)
    const result = response.result as { total?: number; requests?: Array<{ url?: string }> }
    expect(typeof result.total).toBe('number')
    expect(result.total || 0).toBeGreaterThan(0)
    expect(Array.isArray(result.requests)).toBe(true)
    expect((result.requests || []).length).toBeGreaterThan(0)
  }, 30_000)

  test('snapshot supports roles and changed filters', async () => {
    const rolesResponse = await command('snapshot', { roles: ['button'] })
    expect(rolesResponse.ok).toBe(true)
    const rolesResult = rolesResponse.result as { elements?: Array<{ role?: string }> }
    const rolesElements = rolesResult.elements || []
    expect(rolesElements.length).toBeGreaterThan(0)
    expect(rolesElements.every((element) => element.role === 'button')).toBe(true)

    const changedResponse = await command('snapshot', { changed: true })
    expect(changedResponse.ok).toBe(true)
    const changedResult = changedResponse.result as { elements?: Array<unknown> }
    expect(Array.isArray(changedResult.elements)).toBe(true)
  }, 30_000)

  test('HAR records real HTTP redirects in hop order with statuses, Location and final body', async () => {
    await loadSmokePage()
    let recording = false
    try {
      await checkedCommand('network', { action: 'har', subaction: 'start' })
      recording = true
      expect(
        await checkedCommand<{ status: number; url: string; body: string }>('eval', {
          script:
            '(async () => { const response = await fetch("/redirect-start", { cache: "no-store" }); return { status: response.status, url: response.url, body: await response.text() }; })()',
        }),
      ).toEqual({
        status: 200,
        url: new URL('/redirect-final', state.pageUrl).href,
        body: 'synthetic redirect final body',
      })
      const stopped = await checkedCommand<{
        recording: boolean
        har: {
          log: {
            entries: Array<{
              request: { url: string }
              response: {
                status: number
                redirectURL: string
                headers: Array<{ name: string; value: string }>
                content: { text?: string }
              }
            }>
          }
        }
      }>('network', { action: 'har', subaction: 'stop' })
      recording = false
      expect(stopped.recording).toBe(false)
      const hops = stopped.har.log.entries.filter((entry) =>
        new URL(entry.request.url).pathname.startsWith('/redirect-'),
      )
      expect(hops.map((entry) => entry.request.url)).toEqual([
        new URL('/redirect-start', state.pageUrl).href,
        new URL('/redirect-middle', state.pageUrl).href,
        new URL('/redirect-final', state.pageUrl).href,
      ])
      expect(hops.map((entry) => entry.response.status)).toEqual([301, 302, 200])
      for (const [index, location] of ['/redirect-middle', '/redirect-final'].entries()) {
        const response = hops[index]!.response
        expect(
          response.headers.find((header) => header.name.toLowerCase() === 'location')?.value,
        ).toBe(location)
        expect(response.redirectURL).toBe(location)
      }
      expect(hops[2]!.response.content.text).toBe('synthetic redirect final body')
    } finally {
      if (recording) await checkedCommand('network', { action: 'har', subaction: 'stop' })
      await loadSmokePage()
    }
  }, 60_000)

  test('changed snapshots include semantic-only mutations and removedRefs', async () => {
    await loadSmokePage()
    try {
      await checkedCommand('eval', {
        script: `document.body.innerHTML = '<input id="check" aria-label="Check" type="checkbox"><button id="disable">Disable</button><a id="link" href="/before">Link</a><input id="value" aria-label="Value" value="before"><button id="remove">Remove</button>'; true`,
      })
      const first = await checkedCommand<Snapshot>('snapshot', { changed: true })
      expect(first.full).toBe(true)
      expect(first.elements).toHaveLength(5)
      expect((await checkedCommand<Snapshot>('snapshot', { changed: true })).elements).toHaveLength(
        0,
      )
      const cases = [
        {
          name: 'Check',
          script: 'document.getElementById("check").checked = true',
          field: { checked: true },
        },
        {
          name: 'Disable',
          script: 'document.getElementById("disable").disabled = true',
          field: { disabled: true },
        },
        {
          name: 'Link',
          script: 'document.getElementById("link").href = "/after"',
          field: { href: new URL('/after', state.pageUrl).href },
        },
        {
          name: 'Value',
          script: 'document.getElementById("value").value = "after"',
          field: { value: 'after' },
        },
      ]
      for (const mutation of cases) {
        await checkedCommand('eval', { script: mutation.script })
        const delta = await checkedCommand<Snapshot>('snapshot', { changed: true })
        expect(delta.full).toBe(false)
        expect(delta.elements).toHaveLength(1)
        expect(delta.elements[0]).toMatchObject({ name: mutation.name, ...mutation.field })
        expect(delta.removedRefs).toEqual([])
      }
      const removed = first.elements.find((item) => item.name === 'Remove')!.ref
      await checkedCommand('eval', { script: 'document.getElementById("remove").remove(); true' })
      const delta = await checkedCommand<Snapshot>('snapshot', { changed: true })
      expect(delta.elements).toHaveLength(0)
      expect(delta.removedRefs).toEqual([removed])
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('find write prefers unique exact match and rejects real ambiguity without side effects', async () => {
    await loadSmokePage()
    try {
      const clickHandler = 'this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)'
      const setButtons = async (buttons: Array<[string, string]>) => {
        const html = buttons
          .map(([id, label]) => `<button id="${id}" onclick="${clickHandler}">${label}</button>`)
          .join('')
        await checkedCommand('eval', {
          script: `document.body.innerHTML = ${JSON.stringify(html)}; true`,
        })
      }
      const target = { strategy: 'role', role: 'button', name: 'Save' }
      const readClicks = () =>
        checkedCommand<number[]>('eval', {
          script:
            'Array.from(document.querySelectorAll("button"), node => Number(node.dataset.clicks || 0))',
        })

      // 1. 唯一精确匹配：模糊查询命中 Save 与 Save copy 时，click 收窄到唯一的精确匹配 Save
      await setButtons([
        ['save', 'Save'],
        ['copy', 'Save copy'],
      ])
      const located = await checkedCommand<{ match: { name: string } }>('find', target)
      expect(located.match.name).toBe('Save')
      const narrowed = await checkedCommand<{ match: { name: string } }>('find', {
        ...target,
        action: 'click',
      })
      expect(narrowed.match.name).toBe('Save')
      expect(await readClicks()).toEqual([1, 0])

      // 2. 多个精确同名候选仍算歧义：普通与 --exact 的 click 都必须拒绝且零副作用
      await setButtons([
        ['save-a', 'Save'],
        ['save-b', 'Save'],
      ])
      const duplicateExact = await command('find', { ...target, action: 'click' })
      expect(duplicateExact.ok).toBe(false)
      expect(duplicateExact.error?.code).toBe('AMBIGUOUS_TARGET')
      expect(duplicateExact.error?.suggestedAction).toContain('--exact')
      expect(await readClicks()).toEqual([0, 0])
      const duplicateExactFlag = await command('find', { ...target, action: 'click', exact: true })
      expect(duplicateExactFlag.ok).toBe(false)
      expect(duplicateExactFlag.error?.code).toBe('AMBIGUOUS_TARGET')
      expect(await readClicks()).toEqual([0, 0])

      // 3. 没有精确匹配、只有多个包含候选时同样拒绝写入且零副作用
      await setButtons([
        ['save-one', 'Save one'],
        ['save-two', 'Save two'],
      ])
      const noExact = await command('find', { ...target, action: 'click' })
      expect(noExact.ok).toBe(false)
      expect(noExact.error?.code).toBe('AMBIGUOUS_TARGET')
      expect(noExact.error?.suggestedAction).toContain('--exact')
      expect(await readClicks()).toEqual([0, 0])

      // 4. --exact 与显式 position 仍可操作：前者只点精确匹配，后者按 DOM 顺序选 last
      await setButtons([
        ['save', 'Save'],
        ['copy', 'Save copy'],
      ])
      await checkedCommand('find', { ...target, action: 'click', exact: true })
      expect(await readClicks()).toEqual([1, 0])
      await checkedCommand('find', { ...target, action: 'click', position: 'last' })
      expect(await readClicks()).toEqual([1, 1])
    } finally {
      await loadSmokePage()
    }
  }, 60_000)

  test('cancelling a running batch prevents its next click and releases the queue', async () => {
    await loadSmokePage()
    const signal = crypto.randomUUID()
    let batch: Promise<CommandResponse> | undefined
    let runningId: string | undefined
    try {
      batch = command('batch', {
        steps: [
          {
            command: 'eval',
            args: {
              script: `(async () => { await fetch('/batch-signal/${signal}'); await new Promise(resolve => setTimeout(resolve, 2500)); window.batchFinished = true; return true; })()`,
            },
          },
          { command: 'click', args: { selector: '#increment' } },
        ],
      })
      await waitFor(
        'the first batch eval to start in Chrome',
        () => state.batchSignals.has(signal),
        10_000,
      )
      const listed = await checkedCommand<{ commands: Array<{ id: string; state: string }> }>(
        'command',
        { action: 'list' },
      )
      const running = listed.commands.filter((entry) => entry.state === 'running')
      expect(running).toHaveLength(1)
      runningId = running[0]!.id
      expect(
        await checkedCommand('command', { action: 'cancel', commandId: runningId }),
      ).toMatchObject({ cancelled: true })
      const cancelled = await batch
      expect(cancelled.ok).toBe(false)
      expect(cancelled.error?.code).toBe('COMMAND_CANCELLED')
      // 先证明取消后队列可用，再等原 CDP promise 真正结束，不能仅在延迟中检查未点击。
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("counter").textContent',
        }),
      ).toBe('0')
      await checkedCommand('wait', { fn: 'window.batchFinished === true', timeout: 10_000 })
      await Bun.sleep(150)
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("counter").textContent',
        }),
      ).toBe('0')
      await checkedCommand('click', { selector: '#increment' })
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("counter").textContent',
        }),
      ).toBe('1')
    } finally {
      if (runningId) await command('command', { action: 'cancel', commandId: runningId })
      if (batch) await batch
      state.batchSignals.delete(signal)
      await loadSmokePage()
    }
  }, 30_000)

  test('queued default-target command keeps the tab pinned from enqueue time', async () => {
    await loadSmokePage()
    const signal = crypto.randomUUID()
    let home: string | null = null
    let extra: { handle: string; tabId: number } | null = null
    let blocker: Promise<CommandResponse> | undefined
    try {
      home = await smokeTabHandle()
      extra = await openExtraTab()
      await checkedCommand('tab.select', { handle: home })

      // 先用显式 handle 占住冒烟页的串行队列；signal 确认它已在 Chrome 中执行
      blocker = command('eval', {
        handle: home,
        timeoutMs: 20_000,
        script: `(async () => { await fetch('/batch-signal/${signal}'); await new Promise(resolve => setTimeout(resolve, 2500)); return 'blocker-done'; })()`,
      })
      await waitFor(
        'the queue-blocking eval to start in Chrome',
        () => state.batchSignals.has(signal),
        10_000,
      )

      // 未显式指定目标：入队时默认目标就是冒烟页
      const pinned = command('eval', {
        script: 'window.pinProbe = "pinned-to-home"; "pinned-result"',
      })
      // 前置条件：这条命令确实在队列里等待，而不是立刻执行完
      await waitFor(
        'the pinned eval to wait behind the blocking eval',
        async () => {
          const listed = await checkedCommand<{ commands: Array<{ state?: string }> }>('command', {
            action: 'list',
          })
          return listed.commands.some((entry) => entry.state === 'queued')
        },
        5_000,
      )
      // 排队等待期间改掉默认目标；已入队的命令不能漂移到新 tab
      await checkedCommand('tab.select', { handle: extra.handle })
      const pinnedResponse = await pinned
      expect(pinnedResponse.error).toBeUndefined()
      expect(pinnedResponse.ok).toBe(true)
      expect(pinnedResponse.result).toBe('pinned-result')
      expect(await blocker).toMatchObject({ ok: true })

      expect(
        await checkedCommand<string | null>('eval', {
          handle: home,
          script: 'window.pinProbe || null',
        }),
      ).toBe('pinned-to-home')
      expect(
        await checkedCommand<string | null>('eval', {
          handle: extra.handle,
          script: 'window.pinProbe || null',
        }),
      ).toBe(null)
    } finally {
      if (blocker) await blocker
      state.batchSignals.delete(signal)
      await closeExtraTab(extra, home)
      await loadSmokePage()
    }
  }, 90_000)

  test('fill, storage and cookies accept empty values and default cookie scope', async () => {
    const cookieName = 'autobrowser_live_default_scope'
    const storageKey = 'autobrowser-live-empty'
    try {
      await loadSmokePage()
      await checkedCommand('fill', { selector: '#name-input', value: 'about-to-be-cleared' })
      expect(await checkedCommand('fill', { selector: '#name-input', value: '' })).toMatchObject({
        found: true,
        selector: '#name-input',
      })
      expect(
        await checkedCommand<string>('eval', {
          script: 'document.getElementById("name-input").value',
        }),
      ).toBe('')

      for (const sessionOnly of [false, true]) {
        expect(
          await checkedCommand('storage', {
            action: 'set',
            key: storageKey,
            value: '',
            session: sessionOnly,
          }),
        ).toMatchObject({ key: storageKey, value: '', set: true })
        expect(
          await checkedCommand('storage', { action: 'get', key: storageKey, session: sessionOnly }),
        ).toMatchObject({ key: storageKey, value: '' })
        expect(
          await checkedCommand<string | null>('eval', {
            script: `${sessionOnly ? 'sessionStorage' : 'localStorage'}.getItem(${JSON.stringify(storageKey)})`,
          }),
        ).toBe('')
      }

      // 只给 name/value：不带 domain/path 时用当前页面 URL 作为 cookie 作用域
      expect(
        await checkedCommand('cookies', { action: 'set', name: cookieName, value: '' }),
      ).toMatchObject({ set: true, name: cookieName, value: '', domain: '127.0.0.1' })
      const listed = await checkedCommand<{
        cookies: Array<{ name?: string; value?: string; domain?: string; path?: string }>
      }>('cookies', { action: 'get' })
      const stored = listed.cookies.filter((cookie) => cookie.name === cookieName)
      expect(stored).toHaveLength(1)
      expect(stored[0]).toMatchObject({ value: '', domain: '127.0.0.1', path: '/' })
      expect(await checkedCommand<string>('eval', { script: 'document.cookie' })).toContain(
        `${cookieName}=`,
      )
    } finally {
      await loadSmokePage()
      await checkedCommand('cookies', { action: 'delete', name: cookieName })
      for (const sessionOnly of [false, true]) {
        await checkedCommand('storage', {
          action: 'delete',
          key: storageKey,
          session: sessionOnly,
        })
      }
      await loadSmokePage()
    }
  }, 90_000)
})
