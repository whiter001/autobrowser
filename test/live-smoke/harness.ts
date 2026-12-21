import { expect } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { getStatus, requestCommandRaw, type CommandResponse } from '../../src/cli/client.js'
import { getExtensionId, getExtensionUrl } from '../../src/node/extension.js'
import { startServers } from '../../src/server.js'

// 真实浏览器冒烟测试（opt-in），分两层触发：
//   快层：AUTOBROWSER_LIVE=1 bun test test/live-smoke/
//   全量：AUTOBROWSER_LIVE_FULL=1 bun test test/live-smoke/（bun run test:live 走这条）
// bun run test:live 走 AUTOBROWSER_LIVE_FULL=1 跑全量 47 条；开发者手工只设 AUTOBROWSER_LIVE=1
// 时只跑快层，这是有意的分层，不是用例丢失。
// 默认 bun test 走 bun:test 的 skip 机制，不依赖 Chrome。
const LIVE_TOKEN = 'live-smoke-token'
const EXTENSION_DIR = path.resolve(import.meta.dir, '../..', 'chrome')

const SMOKE_PAGE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>autobrowser live smoke</title>
  </head>
  <body>
    <h1 id="live-smoke-heading">Live Smoke Test</h1>
    <p id="counter">0</p>
    <button id="increment">Increment</button>
    <input id="name-input" type="text" placeholder="enter name" />
    <button id="regression-click" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Top click</button>
    <div id="editable" contenteditable="true"></div>
    <input id="form-input" type="text" />
    <div id="drop-zone" style="width:200px;height:60px;border:1px solid">Drop here</div>
    <iframe id="offset-frame" style="display:block; margin:45px 0 0 170px; border:13px solid black; width:340px; height:150px"
      srcdoc="<!doctype html><html><body style='margin:20px'><button id='regression-click' data-clicks='0' onclick='this.dataset.clicks = String(Number(this.dataset.clicks) + 1)'>Frame click</button></body></html>"></iframe>
    <script>
      const editable = document.getElementById('editable');
      editable.dataset.inputs = '0';
      editable.addEventListener('input', () => {
        editable.dataset.inputs = String(Number(editable.dataset.inputs) + 1);
        editable.dataset.lastInputText = editable.textContent;
      });
      const counter = document.getElementById('counter');
      const button = document.getElementById('increment');
      let count = 0;
      button.addEventListener('click', () => {
        count += 1;
        counter.textContent = String(count);
      });
      const dropZone = document.getElementById('drop-zone');
      dropZone.addEventListener('dragover', event => event.preventDefault());
      dropZone.addEventListener('drop', event => {
        event.preventDefault();
        dropZone.dataset.text = event.dataTransfer.getData('text/plain');
        const file = event.dataTransfer.files[0];
        if (file) file.text().then(text => { dropZone.dataset.fileText = text; });
      });
    </script>
  </body>
</html>`

const FEED_FIXTURE_HTML = `<!doctype html><body>
  <article><div data-testid="Tweet-User-Avatar"><img src="/profile_images/ada_avatar.jpg"></div><div data-testid="socialContext">Hongbo Zhang 已转帖</div><div data-testid="User-Name">Ada · @ada</div><time datetime="2026-01-01"></time><div data-testid="tweetText">same text</div><img src="image.png"></article>
  <article><div data-testid="User-Name">Ada · @ada</div><time datetime="2026-01-01"></time><div data-testid="tweetText">same text</div></article>
  <article><div data-testid="User-Name">Bob · @bob</div><div data-testid="tweetText">linked</div><a href="/status/2">link</a></article>
</body>`
export const liveEnvEnabled =
  process.env.AUTOBROWSER_LIVE === '1' || process.env.AUTOBROWSER_LIVE_FULL === '1'
export const liveFullEnabled = process.env.AUTOBROWSER_LIVE_FULL === '1'
const extensionBuilt = existsSync(path.join(EXTENSION_DIR, 'manifest.json'))
// Chrome 137+ 的品牌版（如本机 Chrome 150）会静默忽略 --load-extension，只有
// Chrome for Testing 能可靠加载扩展。候选顺序：CHROME_BIN 环境变量（显式指定）
// → Playwright 缓存里的 CfT（按 revision 降序）→ 系统 Chrome 兜底。
const chromeBinaries = resolveBinaries()

if (liveEnvEnabled && chromeBinaries.length === 0) {
  console.warn(
    '[live-smoke] AUTOBROWSER_LIVE=1 set but no Chrome binary was found (checked CHROME_BIN, the Playwright cache and common install paths); skipping live smoke test',
  )
}
if (liveEnvEnabled && !extensionBuilt) {
  console.warn(
    `[live-smoke] AUTOBROWSER_LIVE=1 set but ${EXTENSION_DIR} is not built; run 'bun run build:chrome' first; skipping live smoke test`,
  )
}

export const liveEnvironmentReady = chromeBinaries.length > 0 && extensionBuilt

/** 快层在 AUTOBROWSER_LIVE / AUTOBROWSER_LIVE_FULL 下运行；深层只在 AUTOBROWSER_LIVE_FULL 下运行。 */
export function liveLayerEnabled(layer: 'fast' | 'deep'): boolean {
  if (!liveEnvironmentReady) return false
  return layer === 'deep' ? liveFullEnabled : liveEnvEnabled
}
export const harBody = 'synthetic-har-body:'.padEnd(256 * 1024, 'h')

interface CdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  close(): void
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('failed to allocate a test port')))
        return
      }

      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

export async function waitFor(
  description: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) {
      return
    }
    await Bun.sleep(250)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`)
}

function connectCdp(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
  return new Promise((resolve, reject) => {
    // 新版 Chrome 会校验 CDP WebSocket 的 Origin；Bun 客户端默认不带 Origin 头，
    // 配合 Chrome 侧 --remote-allow-origins=* 可放行（也兜底其它客户端）。
    const socket = new WebSocket(wsUrl)
    const pending = new Map<
      number,
      { resolve: (value: Record<string, unknown>) => void; reject: (reason: Error) => void }
    >()
    let nextId = 1

    const timer = setTimeout(() => {
      reject(new Error(`timed out connecting to CDP endpoint ${wsUrl} after ${timeoutMs}ms`))
      try {
        socket.close()
      } catch {
        // 连接可能尚未建立，close 抛异常可忽略
      }
    }, timeoutMs)

    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve({
        send(method, params = {}) {
          return new Promise<Record<string, unknown>>((resolveSend, rejectSend) => {
            const id = nextId++
            pending.set(id, { resolve: resolveSend, reject: rejectSend })
            const { sessionId, ...commandParams } = params
            // Target.detachFromTarget 的 sessionId 属于 params，不是 WebSocket 顶层会话路由。
            const detachUsesParamSession = method === 'Target.detachFromTarget'
            socket.send(
              JSON.stringify({
                id,
                method,
                params: detachUsesParamSession ? params : commandParams,
                ...(sessionId && !detachUsesParamSession ? { sessionId } : {}),
              }),
            )
          })
        },
        close() {
          try {
            socket.close()
          } catch {
            // 连接已关闭时 close 抛异常可忽略
          }
        },
      })
    })

    socket.addEventListener('message', (event) => {
      let message: {
        id?: number
        result?: Record<string, unknown>
        error?: { message?: string }
      } | null
      try {
        message = JSON.parse(String(event.data)) as typeof message
      } catch {
        return
      }
      if (!message || typeof message.id !== 'number') {
        return
      }
      const waiter = pending.get(message.id)
      if (!waiter) {
        return
      }
      pending.delete(message.id)
      if (message.error) {
        waiter.reject(new Error(message.error.message || 'CDP command failed'))
      } else {
        waiter.resolve(message.result || {})
      }
    })

    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`CDP connection to ${wsUrl} failed`))
    })

    socket.addEventListener('close', () => {
      clearTimeout(timer)
      for (const waiter of pending.values()) {
        waiter.reject(new Error('CDP connection closed before the command completed'))
      }
      pending.clear()
    })
  })
}

function findChromeForTesting(): string[] {
  const cacheDir =
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
      : process.platform === 'win32'
        ? path.join(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'ms-playwright',
          )
        : path.join(
            process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
            'ms-playwright',
          )
  if (!existsSync(cacheDir)) {
    return []
  }

  let entries: string[] = []
  try {
    entries = readdirSync(cacheDir)
  } catch {
    return []
  }

  const revisions = entries
    .filter((entry) => /^chromium-(\d+)$/.test(entry))
    .map((entry) => {
      const revision = /^chromium-(\d+)$/.exec(entry)?.[1] ?? '0'
      return { dir: entry, revision: Number.parseInt(revision, 10) }
    })
    .sort((a, b) => b.revision - a.revision)

  const found: string[] = []
  for (const { dir } of revisions) {
    const base = path.join(cacheDir, dir)
    const candidates: string[] = []
    if (process.platform === 'darwin') {
      // Playwright 的 Chrome for Testing 目录形如 chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app
      for (const archDir of ['chrome-mac-arm64', 'chrome-mac']) {
        const appDir = path.join(base, archDir)
        if (!existsSync(appDir)) {
          continue
        }
        for (const appName of readdirSync(appDir)) {
          if (!appName.endsWith('.app')) {
            continue
          }
          const macosDir = path.join(appDir, appName, 'Contents', 'MacOS')
          if (!existsSync(macosDir)) {
            continue
          }
          for (const executable of readdirSync(macosDir)) {
            candidates.push(path.join(macosDir, executable))
          }
        }
      }
    } else if (process.platform === 'linux') {
      candidates.push(path.join(base, 'chrome-linux64', 'chrome'))
      candidates.push(path.join(base, 'chrome-linux', 'chrome'))
    } else if (process.platform === 'win32') {
      candidates.push(path.join(base, 'chrome-win64', 'chrome.exe'))
      candidates.push(path.join(base, 'chrome-win', 'chrome.exe'))
    }
    for (const candidate of candidates) {
      if (existsSync(candidate) && !found.includes(candidate)) {
        found.push(candidate)
      }
    }
  }
  return found
}

function resolveBinaries(): string[] {
  const explicit = process.env.CHROME_BIN
  const binaries = new Set<string>()
  if (explicit) {
    binaries.add(explicit)
  } else {
    for (const bin of findChromeForTesting()) {
      binaries.add(bin)
    }
    if (process.platform === 'darwin') {
      binaries.add('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    } else if (process.platform === 'win32') {
      binaries.add(
        path.join(
          process.env.PROGRAMFILES || 'C:\\Program Files',
          'Google',
          'Chrome',
          'Application',
          'chrome.exe',
        ),
      )
    } else {
      binaries.add('/usr/bin/google-chrome')
      binaries.add('/usr/bin/chromium')
      binaries.add('/usr/bin/chromium-browser')
    }
  }
  return [...binaries].filter((bin) => existsSync(bin))
}

function launchChrome(
  bin: string,
  profileDir: string,
): { process: ChildProcess; stderr: () => string } {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${EXTENSION_DIR}`,
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--headless=new',
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
  ]
  const process = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  process.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4000)
  })
  // 候选二进制可能不可执行（spawn 异步抛 error）；若不监听会触发未处理的
  // error 事件直接中断测试，而这里应让它在 DevToolsActivePort 超时后换下一个候选
  process.once('error', () => {})
  return { process, stderr: () => stderr }
}

async function killWindowsProcessTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
    })
    killer.once('error', () => resolve())
    killer.once('close', () => resolve())
  })
}

async function killChrome(process: ChildProcess | null): Promise<void> {
  if (!process || !process.pid) return
  const hasExited = () => process.exitCode !== null || process.signalCode !== null
  const waitForExit = async () => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !hasExited()) await Bun.sleep(100)
  }
  try {
    // Windows 只杀主进程会留下持有 profile 锁的子进程；必须结束整棵进程树。
    if (globalThis.process.platform === 'win32') await killWindowsProcessTree(process.pid)
    else process.kill('SIGTERM')
  } catch {
    return
  }
  await waitForExit()
  if (!hasExited()) {
    try {
      process.kill('SIGKILL')
    } catch {
      return
    }
    await waitForExit()
  }
}

async function removeTestDirectory(directory: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (true) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(String(code)) || Date.now() >= deadline) {
        throw error
      }
      await Bun.sleep(100)
    }
  }
}

async function waitForDevToolsActivePort(profileDir: string, timeoutMs: number): Promise<string> {
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const content = await readFile(portFile, 'utf8')
      const lines = content
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      const port = Number.parseInt(lines[0] || '', 10)
      if (lines.length >= 2 && Number.isInteger(port) && port > 0) {
        // 第二行是 browser 级 WebSocket 路径，如 /devtools/browser/<uuid>
        return `ws://127.0.0.1:${port}${lines[1]}`
      }
    } catch {
      // DevToolsActivePort 尚未写入，继续轮询
    }
    await Bun.sleep(250)
  }
  throw new Error(`Chrome did not write DevToolsActivePort within ${timeoutMs}ms`)
}
export interface Snapshot {
  full?: boolean
  removedRefs?: string[]
  elements: Array<{
    ref: string
    role: string
    name: string
    checked?: boolean
    disabled?: boolean
    href?: string
    value?: string
  }>
  frames: Array<{ ref: string }>
}

export interface LiveSmokeState {
  baseUrl: string
  pageUrl: string
  homeDir: string
  userDataDir: string
  server: { stop(): void } | null
  httpServer: HttpServer | null
  chromeProcess: ChildProcess | null
  chromeStderr: string
  cdp: CdpClient | null
  batchSignals: Set<string>
}

/** 一次真实浏览器冒烟套件的隔离上下文：Chrome、relay、HTTP fixture 与命令辅助函数都在这里。 */
export function createLiveSmokeHarness() {
  const state: LiveSmokeState = {
    baseUrl: '',
    pageUrl: '',
    homeDir: '',
    userDataDir: '',
    server: null,
    httpServer: null,
    chromeProcess: null,
    chromeStderr: '',
    cdp: null,
    batchSignals: new Set<string>(),
  }

  async function command(
    commandName: string,
    args: Record<string, unknown> = {},
  ): Promise<CommandResponse> {
    return await requestCommandRaw(state.baseUrl, commandName, args, { token: LIVE_TOKEN })
  }

  async function checkedCommand<T = unknown>(
    commandName: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const response = await command(commandName, args)
    if (!response.ok)
      console.error(`[live-smoke] ${commandName} failed: ${JSON.stringify(response.error)}`)
    expect(response.error).toBeUndefined()
    expect(response.ok).toBe(true)
    // 对象型结果附带路由 meta，数据断言只剥离该协议字段，保留所有实际返回字段。
    if (response.result && typeof response.result === 'object' && !Array.isArray(response.result)) {
      const { meta: _meta, ...result } = response.result as Record<string, unknown>
      return result as T
    }
    return response.result as T
  }

  async function loadSmokePage(url = state.pageUrl): Promise<void> {
    await checkedCommand('frame', { selector: 'top' })
    await checkedCommand('goto', { url })
    await checkedCommand('wait', { type: 'selector', selector: '#increment', timeout: 15_000 })
    // Chrome 后台/被遮挡时可能暂停 rAF；先激活本测试 target，再给 compositor 切换文档的机会。
    if (state.cdp) {
      const targets = (await state.cdp.send('Target.getTargets')) as {
        targetInfos: Array<{ targetId: string; url: string }>
      }
      const target = targets.targetInfos.find((entry) => entry.url === url)
      if (target) await state.cdp.send('Target.activateTarget', { targetId: target.targetId })
    }
    await Bun.sleep(150)
  }

  /** 打开第二个本地冒烟页 tab 并等它就绪；handle/targeting 用例的真实目标 tab */
  async function openExtraTab(): Promise<{ handle: string; tabId: number }> {
    const created = await checkedCommand<{ tab: { id?: number | null; handle?: string | null } }>(
      'tab.new',
      { url: state.pageUrl },
    )
    const handle = created.tab.handle || ''
    expect(handle).toMatch(/^t\d+$/)
    expect(typeof created.tab.id).toBe('number')
    await checkedCommand('wait', { selector: '#increment', handle, timeout: 15_000 })
    return { handle, tabId: created.tab.id as number }
  }

  /** 当前默认目标 tab 的 handle（冒烟页），用于区分新建的临时 tab */
  async function smokeTabHandle(): Promise<string> {
    const listed = await checkedCommand<{ tabs: Array<{ handle?: string | null; url?: string }> }>(
      'tab.list',
    )
    const smoke = listed.tabs.find(
      (tab) =>
        String(tab.url || '').includes('live-smoke.html') &&
        /^t\d+$/.test(String(tab.handle || '')),
    )
    expect(smoke?.handle).toBeTruthy()
    return String(smoke!.handle)
  }

  /** 关闭临时 tab 并把默认目标切回冒烟页；无论断言在哪一步失败都要恢复 */
  async function closeExtraTab(
    extra: { handle: string } | null,
    home: string | null,
  ): Promise<void> {
    if (extra) await command('tab.close', { handle: extra.handle })
    if (home) await command('tab.select', { handle: home })
  }

  async function logExtensionDiagnostics(): Promise<void> {
    if (!state.cdp) return
    try {
      const targets = (await state.cdp.send('Target.getTargets')) as {
        targetInfos: Array<{ targetId: string; type: string; url: string }>
      }
      const worker = targets.targetInfos.find(
        (target) =>
          target.type === 'service_worker' &&
          target.url.startsWith(`chrome-extension://${getExtensionId()}/`),
      )
      if (!worker) return
      const { sessionId } = await state.cdp.send('Target.attachToTarget', {
        targetId: worker.targetId,
        flatten: true,
      })
      try {
        const diagnostics = await state.cdp.send('Runtime.evaluate', {
          sessionId,
          awaitPromise: true,
          returnByValue: true,
          expression:
            'chrome.storage.local.get("autobrowserConnectionDiagnostics").then(value => value.autobrowserConnectionDiagnostics)',
        })
        console.error(
          `[live-smoke] isolated extension connection diagnostics: ${JSON.stringify(diagnostics)}`,
        )
      } finally {
        await state.cdp.send('Target.detachFromTarget', { sessionId })
      }
    } catch (error) {
      console.error('[live-smoke] could not read isolated extension diagnostics', error)
    }
  }

  async function setupLive() {
    state.homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-live-home-'))
    const relayPort = await getFreePort()
    const ipcPort = await getFreePort()
    state.server = await startServers({
      homeDir: state.homeDir,
      relayPort,
      ipcPort,
      token: LIVE_TOKEN,
    })
    state.baseUrl = `http://127.0.0.1:${ipcPort}`

    state.httpServer = createHttpServer((request, response) => {
      const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname
      if (pathname === '/feed-fixture') {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(FEED_FIXTURE_HTML)
        return
      }
      if (pathname.startsWith('/batch-signal/')) {
        state.batchSignals.add(pathname.split('/').pop()!)
        response.writeHead(200, { 'cache-control': 'no-store' })
        response.end('ok')
        return
      }
      if (pathname === '/regression-frame') {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(
          '<!doctype html><button id="same" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Same frame button</button>',
        )
        return
      }
      if (pathname.startsWith('/har-body/')) {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(harBody)
        return
      }
      if (pathname === '/redirect-start' || pathname === '/redirect-middle') {
        response.writeHead(pathname === '/redirect-start' ? 301 : 302, {
          location: pathname === '/redirect-start' ? '/redirect-middle' : '/redirect-final',
          'cache-control': 'no-store',
        })
        response.end()
        return
      }
      if (pathname === '/redirect-final') {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end('synthetic redirect final body')
        return
      }
      // 分开延迟响应头和尾部，真实 CDP timing 必须体现 wait/receive 两个阶段。
      if (pathname === '/routed-probe-slow') {
        setTimeout(() => {
          response.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.write('slow-')
          setTimeout(() => response.end('probe-body'), 300)
        }, 400)
        return
      }
      if (pathname === '/download-probe') {
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="live-probe.txt"',
          'content-length': Buffer.byteLength(harBody),
          'cache-control': 'no-store',
        })
        response.end(harBody)
        return
      }
      // route 用例的真实回源响应：unroute 之后必须拿到这里的正文，而不是 mock 正文
      if (pathname === '/routed-probe-a' || pathname === '/routed-probe-b') {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(`real-probe-body:${pathname.slice('/routed-probe-'.length)}`)
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(SMOKE_PAGE_HTML)
    })
    const httpPort = await new Promise<number>((resolve, reject) => {
      state.httpServer?.once('error', reject)
      state.httpServer?.listen(0, '127.0.0.1', () => {
        const address = state.httpServer?.address()
        if (!address || typeof address === 'string') {
          reject(new Error('failed to bind the smoke page http server'))
          return
        }
        resolve(address.port)
      })
    })
    state.pageUrl = `http://127.0.0.1:${httpPort}/live-smoke.html`

    // 逐个候选启动 Chrome 并验证扩展真的连上了 relay；失败则清理后换下一个
    let lastError: Error | null = null
    for (const bin of chromeBinaries) {
      state.userDataDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-live-chrome-'))
      try {
        const launched = launchChrome(bin, state.userDataDir)
        state.chromeProcess = launched.process
        state.chromeStderr = launched.stderr()

        let devtoolsWsUrl: string
        try {
          devtoolsWsUrl = await waitForDevToolsActivePort(state.userDataDir, 20_000)
        } catch (error) {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}\nChrome binary: ${bin}\nChrome stderr:\n${state.chromeStderr}`,
          )
        }
        state.cdp = await connectCdp(devtoolsWsUrl)

        const connectUrl = getExtensionUrl(
          '/connect.html',
          {
            token: LIVE_TOKEN,
            relayPort,
            ipcPort,
          },
          getExtensionId(),
        )
        await state.cdp.send('Target.createTarget', { url: connectUrl })

        // MV3 的 service worker 是懒启动的，CDP target 列表里看不到扩展，
        // 因此以 relay 侧的 extensionConnected 作为扩展真正加载并连上的判据
        await waitFor(
          'the extension to connect to the relay server',
          async () => {
            const status = await getStatus(state.baseUrl)
            return status.extensionConnected === true
          },
          25_000,
        )
        break
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        // 本候选失败：清理 Chrome 进程与 user-data-dir，继续尝试下一个候选
        state.cdp?.close()
        state.cdp = null
        await killChrome(state.chromeProcess)
        state.chromeProcess = null
        await removeTestDirectory(state.userDataDir)
        state.userDataDir = ''
      }
    }

    if (!state.chromeProcess) {
      throw new Error(
        [
          'no Chrome binary could load the autobrowser extension; tried:',
          ...chromeBinaries.map((bin) => `  - ${bin}`),
          'Chrome 137+ branded builds silently ignore --load-extension. Install Chrome for Testing',
          "(e.g. 'bunx playwright install chromium', or place it under the Playwright cache) or set CHROME_BIN.",
          `Last failure: ${lastError?.message || 'unknown'}`,
        ].join('\n'),
      )
    }

    await state.cdp!.send('Target.createTarget', { url: state.pageUrl })

    // 通过 tab.list 定位冒烟页面 tab 并选中，之后命令无需再显式传 tab
    let smokeTab: { handle?: string; url?: string } | null = null
    await waitFor(
      'the smoke page tab to appear in tab.list',
      async () => {
        const response = await command('tab.list')
        if (!response.ok) {
          return false
        }
        const tabs =
          (response.result as { tabs?: Array<{ handle?: string; url?: string }> })?.tabs || []
        smokeTab = tabs.find((tab) => String(tab.url).includes('live-smoke.html')) || null
        return smokeTab !== null
      },
      15_000,
    )

    const selectResponse = await command('tab.select', { handle: smokeTab!.handle })
    if (!selectResponse.ok) {
      throw new Error(
        `tab.select failed: ${JSON.stringify(selectResponse.error || selectResponse)}`,
      )
    }
  }
  async function teardownLive() {
    state.cdp?.close()
    state.cdp = null

    await killChrome(state.chromeProcess)
    state.chromeProcess = null

    state.server?.stop()
    state.server = null

    if (state.httpServer) {
      await new Promise<void>((resolve) => {
        state.httpServer?.close(() => resolve())
      })
      state.httpServer = null
    }

    // 先删 Chrome 的 user-data-dir，再稍作延迟删 homeDir：runtime 的
    // schedulePersist 可能仍在异步写 homeDir/.autobrowser/state.json，
    // 立刻删除会让写盘的原子 rename 因目标目录缺失而抛 ENOENT。
    if (state.userDataDir) {
      await removeTestDirectory(state.userDataDir)
      state.userDataDir = ''
    }
    if (state.homeDir) {
      await Bun.sleep(400)
      await removeTestDirectory(state.homeDir)
      state.homeDir = ''
    }
  }
  return {
    state,
    command,
    checkedCommand,
    loadSmokePage,
    openExtraTab,
    smokeTabHandle,
    closeExtraTab,
    logExtensionDiagnostics,
    setupLive,
    teardownLive,
  }
}
