/**
 * 真实浏览器取证：tabCapture 的「扩展被用户调用过（activeTab）」前置条件（I-08c）。
 *
 * 证明链路（全部走真实 Chrome for Testing + 已构建的 chrome/ 扩展 + 真实 relay/IPC 命令通道）：
 *   1. 调用前：video start 失败，错误码是专用码 VIDEO_TAB_NOT_INVOKED（不是 Chromium 原文透传），
 *      retryable=true 且 suggestedAction 指向「在目标标签页点击扩展图标后重试」；
 *      video status 的只读诊断字段 invokedTabId / invokedAt 为 null。
 *   2. 触发扩展默认动作（相当于用户点击工具栏图标）：chrome.action.onClicked 把「哪个标签页被调用」
 *      写进 chrome.storage.session 的 autobrowser.actionInvocation.v1。
 *   3. 调用后：该标签页获得 activeTab 授予，video start 成功并真的录出 WebM（video stop 返回视频字节）；
 *      video status 的 invokedTabId === 目标标签页 id。
 *
 * 两种模式：
 *   --mode=auto（默认）：用 CDP Extensions.triggerAction 在目标 tab target 上执行扩展默认动作
 *     （Chromium 自己的「运行扩展 action」路径，不需要物理鼠标；默认用 --headless=new）。
 *   --mode=manual：打开可见窗口，打印操作提示并轮询 video status 的 invokedTabId，等用户/主 agent
 *     手动点击 Chrome 工具栏上的 autobrowser 扩展图标（看不到图标时：点拼图「扩展程序」菜单 → autobrowser）
 *     后继续断言；默认有头模式。
 *
 * 用法：
 *   bun scripts/verify-video-tab-invocation.ts [--mode=auto|manual] [--headed|--headless]
 *     [--chrome=<path>] [--timeout-ms=<n>] [--record-ms=<n>] [--keep-open]
 *   --record-ms 控制 video start 后等待多少毫秒再 video stop（默认 10000）；短录制（如 5000，
 *   小于 vp9 首帧延迟）用于验证 vp8 优先编码下能产出非空视频；极短录制（如 1500）在部分环境下
 *   仍可能受采集/合成器启动延迟影响而没有帧。
 *
 * 前置：先 bun run build:chrome（脚本会检查 chrome/manifest.json 是否声明 activeTab 与入口产物）。
 * 隔离性：自带随机端口的 relay/IPC、临时 profile 与本地 HTTP 靶页，不触碰常驻 relay（57978/57979）
 * 或用户已有浏览器窗口。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { getStatus, requestCommandRaw, type CommandResponse } from '../src/cli/client.js'
import { getExtensionId, getExtensionUrl } from '../src/node/extension.js'
import { startServers } from '../src/server.js'

interface ProbeOptions {
  mode: 'auto' | 'manual'
  headed: boolean | null
  chromePath: string | null
  timeoutMs: number
  recordMs: number
  keepOpen: boolean
}

function parseArgs(argv: readonly string[]): ProbeOptions {
  const options: ProbeOptions = {
    mode: 'auto',
    headed: null,
    chromePath: process.env.CHROME_BIN || null,
    timeoutMs: 120_000,
    recordMs: 10_000,
    keepOpen: false,
  }
  for (const arg of argv) {
    if (arg === '--mode=auto') options.mode = 'auto'
    else if (arg === '--mode=manual') options.mode = 'manual'
    else if (arg === '--headed') options.headed = true
    else if (arg === '--headless') options.headed = false
    else if (arg === '--keep-open') options.keepOpen = true
    else if (arg.startsWith('--chrome=')) options.chromePath = arg.slice('--chrome='.length)
    else if (arg.startsWith('--timeout-ms=')) {
      const parsed = Number.parseInt(arg.slice('--timeout-ms='.length), 10)
      if (Number.isFinite(parsed) && parsed > 0) options.timeoutMs = parsed
    } else if (arg.startsWith('--record-ms=')) {
      const parsed = Number.parseInt(arg.slice('--record-ms='.length), 10)
      if (Number.isFinite(parsed) && parsed > 0) options.recordMs = parsed
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function findChromeBinaries(): string[] {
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
  if (!existsSync(cacheDir)) return []
  const revisions = readdirSync(cacheDir)
    .filter((entry) => /^chromium-\d+$/.test(entry))
    .sort((left, right) => Number(right.split('-')[1]) - Number(left.split('-')[1]))
  const found: string[] = []
  for (const dir of revisions) {
    const base = path.join(cacheDir, dir)
    const candidates =
      process.platform === 'win32'
        ? [
            path.join(base, 'chrome-win64', 'chrome.exe'),
            path.join(base, 'chrome-win', 'chrome.exe'),
          ]
        : process.platform === 'darwin'
          ? [
              path.join(
                base,
                'chrome-mac-arm64',
                'Google Chrome for Testing.app',
                'Contents',
                'MacOS',
                'Google Chrome for Testing',
              ),
              path.join(
                base,
                'chrome-mac',
                'Google Chrome for Testing.app',
                'Contents',
                'MacOS',
                'Google Chrome for Testing',
              ),
            ]
          : [path.join(base, 'chrome-linux64', 'chrome'), path.join(base, 'chrome-linux', 'chrome')]
    for (const candidate of candidates) {
      if (existsSync(candidate) && !found.includes(candidate)) found.push(candidate)
    }
  }
  return found
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('failed to allocate a port')))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

interface CdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  close(): void
}

function connectCdp(wsUrl: string, timeoutMs = 15_000): Promise<CdpClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl)
    const pending = new Map<
      number,
      { resolve: (value: Record<string, unknown>) => void; reject: (reason: Error) => void }
    >()
    let nextId = 1
    const timer = setTimeout(() => {
      try {
        socket.close()
      } catch {
        // 连接可能尚未建立
      }
      reject(new Error(`timed out connecting to CDP endpoint ${wsUrl}`))
    }, timeoutMs)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve({
        send(method, params = {}) {
          return new Promise<Record<string, unknown>>((resolveSend, rejectSend) => {
            const id = nextId++
            pending.set(id, { resolve: resolveSend, reject: rejectSend })
            const { sessionId, ...commandParams } = params
            socket.send(
              JSON.stringify({
                id,
                method,
                params: commandParams,
                ...(typeof sessionId === 'string' ? { sessionId } : {}),
              }),
            )
          })
        },
        close() {
          try {
            socket.close()
          } catch {
            // 已关闭
          }
        },
      })
    })
    socket.addEventListener('message', (event) => {
      let message: {
        id?: number
        result?: Record<string, unknown>
        error?: { message?: string }
      }
      try {
        message = JSON.parse(String(event.data)) as typeof message
      } catch {
        return
      }
      if (!message || typeof message.id !== 'number') return
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error.message || 'CDP command failed'))
      else waiter.resolve(message.result || {})
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`CDP WebSocket to ${wsUrl} failed`))
    })
  })
}

interface DomTarget {
  type: string
  url: string
  targetId: string
}

export interface ProbeOutcome {
  pass: boolean
  mode: 'auto' | 'manual'
  extensionId: string
  targetTabId: number | null
  activeTabGranted: boolean | null
  beforeInvocation: CommandResponse | null
  afterInvocation: CommandResponse | null
  stopResponse: CommandResponse | null
  diagnostics: Record<string, unknown>
}

function spawnChrome(
  binary: string,
  profileDir: string,
  extensionDir: string,
  headed: boolean,
): ChildProcess {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=40,40',
    '--window-size=1280,900',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--metrics-recording-only',
    ...(headed ? [] : ['--headless=new']),
    'about:blank',
  ]
  return spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] })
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

async function killChrome(child: ChildProcess | null): Promise<void> {
  if (!child || !child.pid) return
  const exited = () => child.exitCode !== null || child.signalCode !== null
  try {
    if (process.platform === 'win32') await killWindowsProcessTree(child.pid)
    else child.kill('SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !exited()) await Bun.sleep(100)
}

async function removeDirectory(directory: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (true) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(String(code)) || Date.now() >= deadline) {
        console.warn(`[verify-video-tab-invocation] could not remove ${directory}`, error)
        return
      }
      await Bun.sleep(150)
    }
  }
}

async function waitForDevToolsActivePort(profileDir: string, timeoutMs: number): Promise<string> {
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const lines = (await readFile(portFile, 'utf8'))
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
      const port = Number.parseInt(lines[0] || '', 10)
      if (lines.length >= 2 && Number.isInteger(port) && port > 0) {
        return `ws://127.0.0.1:${port}${lines[1]}`
      }
    } catch {
      // 尚未写入，继续轮询
    }
    await Bun.sleep(200)
  }
  throw new Error(`Chrome did not write DevToolsActivePort within ${timeoutMs}ms`)
}

async function waitFor<T>(
  description: string,
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value as T
    } catch (error) {
      lastError = error
    }
    await Bun.sleep(300)
  }
  throw new Error(
    `timed out after ${timeoutMs}ms waiting for ${description}` +
      (lastError instanceof Error ? ` (last error: ${lastError.message})` : ''),
  )
}

/**
 * 等靶页标签页真正加载完（tab.url === 靶页 URL 且 status === 'complete'）。
 * 本机 Chrome 启动瞬间网络服务可能崩溃重启，导致首次导航悬空（url 一直为空串、状态却是
 * complete）：超过 6 秒仍未就绪就重新 chrome.tabs.update 导航一次，规避这个竞态。
 */
async function waitForTabLoaded(
  evalInSw: (expression: string) => Promise<unknown>,
  pageUrl: string,
  tabId: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastNavigateAt = Date.now()
  let lastState: unknown = null
  while (Date.now() < deadline) {
    lastState = await evalInSw(
      `chrome.tabs.get(${tabId}).then(t => ({ url: t.url, pendingUrl: t.pendingUrl, status: t.status }), e => ({ error: String(e && e.message || e) }))`,
    )
    const state = lastState as { url?: string; status?: string } | null
    if (state?.url === pageUrl && state.status === 'complete') return
    if (Date.now() - lastNavigateAt >= 6000) {
      await evalInSw(
        `chrome.tabs.update(${tabId}, { url: ${JSON.stringify(pageUrl)} }).then(() => true, () => false)`,
      ).catch(() => {})
      lastNavigateAt = Date.now()
    }
    await Bun.sleep(300)
  }
  throw new Error(
    `timed out after ${timeoutMs}ms waiting for 靶页加载完成（最后状态：${JSON.stringify(lastState)}）`,
  )
}

function describeFailure(label: string, response: CommandResponse): void {
  console.error(`  ${label}: ok=${response.ok} error=${JSON.stringify(response.error, null, 2)}`)
}

/**
 * 打印用摘要：video stop 的 result.data 是整段视频的 base64（数百 KB），不能原样打到 stdout。
 * 省略正文，只保留长度等摘要字段，避免日志被淹没与视频内容外泄。
 */
function summarizeCommandResponse(response: CommandResponse | null): unknown {
  if (!response) return response
  const result = response.result as Record<string, unknown> | undefined
  if (!result || typeof result !== 'object' || typeof result.data !== 'string') return response
  const { data, ...rest } = result
  return {
    ...response,
    result: { ...rest, dataOmitted: true, dataLength: data.length },
  }
}

function summarizeOutcome(outcome: ProbeOutcome): unknown {
  return { ...outcome, stopResponse: summarizeCommandResponse(outcome.stopResponse) }
}

/** 返回一个在扩展 Service Worker 上下文里执行表达式并取回的 helper（CDP Runtime.evaluate）。 */
function createSwEvaluator(
  cdp: CdpClient,
  sessionId: string,
): (expression: string) => Promise<unknown> {
  return async (expression: string) => {
    const result = await cdp.send('Runtime.evaluate', {
      sessionId,
      awaitPromise: true,
      returnByValue: true,
      expression,
    })
    if (result.exceptionDetails) {
      const details = result.exceptionDetails as {
        exception?: { description?: string }
        text?: string
      }
      throw new Error(details.exception?.description ?? details.text ?? 'SW evaluation failed')
    }
    const remote = result.result as { value?: unknown } | undefined
    return remote?.value
  }
}

async function run(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  const headed = options.headed ?? options.mode === 'manual'
  const rootDir = path.resolve(import.meta.dir, '..')
  const extensionDir = path.join(rootDir, 'chrome')

  if (!existsSync(path.join(extensionDir, 'manifest.json'))) {
    console.error('chrome/manifest.json 不存在：请先运行 bun run build:chrome')
    return 2
  }
  const manifest = JSON.parse(await readFile(path.join(extensionDir, 'manifest.json'), 'utf8')) as {
    permissions?: unknown
  }
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : []
  if (!permissions.includes('activeTab')) {
    console.error('chrome/manifest.json 未声明 activeTab：请先运行 bun run build:chrome')
    return 2
  }

  const chromeBinaries = options.chromePath ? [options.chromePath] : findChromeBinaries()
  if (chromeBinaries.length === 0) {
    console.error('找不到 Chrome for Testing：用 --chrome=<path> 或 CHROME_BIN 指定')
    return 2
  }

  const outcome: ProbeOutcome = {
    pass: false,
    mode: options.mode,
    extensionId: getExtensionId(),
    targetTabId: null,
    activeTabGranted: null,
    beforeInvocation: null,
    afterInvocation: null,
    stopResponse: null,
    diagnostics: { recordMs: options.recordMs },
  }

  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-video-probe-home-'))
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-video-probe-chrome-'))
  const relayPort = await getFreePort()
  const ipcPort = await getFreePort()
  const token = 'video-tab-invocation-probe-token'
  // 靶页必须持续重绘：tabCapture 采集的是合成器帧，完全静止的页面在部分环境下产出 0 帧
  // （MediaRecorder 会返回空视频）。用 rAF + setInterval 双保险让画面持续变化。
  const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8" /><title>autobrowser video probe</title></head>
<body style="margin:0;background:#123">
<canvas id="probe-canvas" width="640" height="360" style="display:block;width:100%;height:100vh"></canvas>
<script>
  const canvas = document.getElementById('probe-canvas');
  const ctx = canvas.getContext('2d');
  let tick = 0;
  function paint() {
    tick += 1;
    ctx.fillStyle = 'hsl(' + ((tick * 7) % 360) + ' 70% 20%)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#fff';
    ctx.font = '28px sans-serif';
    ctx.fillText('autobrowser video probe ' + tick, 24, 60 + ((tick * 3) % 240));
  }
  function loop() { paint(); requestAnimationFrame(loop); }
  loop();
  setInterval(paint, 50);
</script>
</body></html>`
  const httpServer: HttpServer = createServer((request, response) => {
    const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname
    console.log(`[probe] http request ${pathname}`)
    response.writeHead(200, {
      'content-type': pathname === '/favicon.ico' ? 'image/x-icon' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    response.end(pathname === '/favicon.ico' ? '' : PAGE_HTML)
  })
  const httpPort = await new Promise<number>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(0, '127.0.0.1', () => {
      const address = httpServer.address()
      if (!address || typeof address === 'string') {
        reject(new Error('failed to bind probe http server'))
        return
      }
      resolve(address.port)
    })
  })
  const pageUrl = `http://127.0.0.1:${httpPort}/video-target.html`

  let servers: Awaited<ReturnType<typeof startServers>> | null = null
  let chrome: ChildProcess | null = null
  let chromeStderr = ''
  let cdp: CdpClient | null = null
  let recordingStarted = false
  let targetTabId: number | null = null
  let cleanupPromise: Promise<void> | null = null
  let cleanedWithKeepOpen: boolean | null = null

  /**
   * 幂等清理：正常退出与信号退出共用同一个 promise，避免重复 kill / 重复删除。
   * --keep-open 只在正常退出时保留 Chrome 与临时目录；信号中断一律结束 Chrome 进程树并删临时目录。
   */
  function cleanup(keepChromeOpen: boolean): Promise<void> {
    if (!cleanupPromise) {
      cleanedWithKeepOpen = keepChromeOpen
      cleanupPromise = (async () => {
        if (!keepChromeOpen) {
          cdp?.close()
          await killChrome(chrome)
          await removeDirectory(profileDir)
        }
        servers?.stop()
        httpServer.close()
        if (!keepChromeOpen) await removeDirectory(homeDir)
      })()
    } else if (!keepChromeOpen && cleanedWithKeepOpen === true) {
      // 正常退出已按 --keep-open 跳过清理，随后才收到信号：在清理末尾补做强制清理。
      cleanedWithKeepOpen = false
      cleanupPromise = cleanupPromise.then(async () => {
        cdp?.close()
        await killChrome(chrome)
        await removeDirectory(profileDir)
        await removeDirectory(homeDir)
      })
    }
    return cleanupPromise
  }

  let signalHandling = false
  const handleSignal = (signal: NodeJS.Signals): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143
    if (signalHandling) process.exit(exitCode)
    signalHandling = true
    console.error(`\n[probe] 收到 ${signal}：结束 Chrome 进程树并清理临时目录后退出`)
    void cleanup(false).finally(() => {
      process.exit(exitCode)
    })
  }
  const handleSigint = (): void => handleSignal('SIGINT')
  const handleSigterm = (): void => handleSignal('SIGTERM')
  process.on('SIGINT', handleSigint)
  process.on('SIGTERM', handleSigterm)

  try {
    servers = await startServers({ homeDir, relayPort, ipcPort, token })
    const baseUrl = `http://127.0.0.1:${ipcPort}`
    const command = async (name: string, args: Record<string, unknown>): Promise<CommandResponse> =>
      await requestCommandRaw(baseUrl, name, args, { token })

    let launched = false
    let lastLaunchError: unknown = null
    for (const binary of chromeBinaries) {
      // 复用同一个 profileDir 时，先清掉上一次候选/上一次运行遗留的端口文件，
      // 否则 waitForDevToolsActivePort 会读到旧端口并误连。
      await rm(path.join(profileDir, 'DevToolsActivePort'), { force: true })
      const candidate = spawnChrome(binary, profileDir, extensionDir, headed)
      chrome = candidate
      let stderr = ''
      candidate.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-4000)
        chromeStderr = stderr
      })
      candidate.once('error', () => {})
      try {
        const devtoolsUrl = await waitForDevToolsActivePort(profileDir, 20_000)
        cdp = await connectCdp(devtoolsUrl)
        launched = true
        break
      } catch (error) {
        lastLaunchError = error instanceof Error ? error : new Error(String(error))
        await killChrome(candidate)
        if (chrome === candidate) chrome = null
        console.warn(
          `[verify-video-tab-invocation] chrome candidate failed: ${binary}`,
          stderr.slice(-500),
        )
      }
    }
    if (!launched || !chrome || !cdp) {
      throw new Error(
        `无法启动能加载扩展的 Chrome（试过：${chromeBinaries.join(', ')}）：${lastLaunchError instanceof Error ? lastLaunchError.message : String(lastLaunchError)}`,
      )
    }
    const cdpClient: CdpClient = cdp

    // 1) 用 connect.html 唤醒 SW 并接入隔离 relay（与 live-smoke harness 同一套路径）。
    // 先连 relay 再开靶页：本机 Chrome 启动瞬间网络服务偶发崩溃重启，过早发起的导航可能悬空。
    await cdpClient.send('Target.createTarget', {
      url: getExtensionUrl('/connect.html', { token, relayPort, ipcPort }, outcome.extensionId),
    })
    await waitFor(
      '扩展接入隔离 relay',
      async () => (await getStatus(baseUrl)).extensionConnected === true,
      30_000,
    )
    const swTarget = await waitFor(
      '扩展 Service Worker target',
      async () => {
        const targets = await cdpClient.send('Target.getTargets', {
          filter: [
            { type: 'service_worker', exclude: false },
            { type: 'page', exclude: false },
            { type: 'tab', exclude: false },
            {},
          ],
        })
        const infos = (targets.targetInfos as DomTarget[] | undefined) ?? []
        const found = infos.find(
          (info) => info.type === 'service_worker' && info.url.includes(outcome.extensionId),
        )
        return found ?? null
      },
      30_000,
    ).catch(() => null)
    if (!swTarget) throw new Error('找不到扩展 Service Worker target')
    const attached = await cdpClient.send('Target.attachToTarget', {
      targetId: String((swTarget as unknown as { targetId?: string }).targetId),
      flatten: true,
    })
    const swSessionId = String(attached.sessionId || '')
    if (!swSessionId) throw new Error('无法 attach 到扩展 Service Worker')
    const evalInSw = createSwEvaluator(cdpClient, swSessionId)

    // 2) 用扩展自己开靶页标签页（active=true），并等它真正加载完；悬空导航会被重新发起。
    const createdTab = (await evalInSw(
      `chrome.tabs.create({ url: ${JSON.stringify(pageUrl)}, active: true }).then(t => ({ id: t.id }))`,
    )) as { id?: unknown }
    if (typeof createdTab?.id !== 'number') throw new Error('无法创建靶页标签页')
    targetTabId = createdTab.id
    outcome.targetTabId = targetTabId
    await waitForTabLoaded(evalInSw, pageUrl, targetTabId, 60_000)
    console.log(`[probe] 靶页已加载：tabId=${targetTabId} url=${pageUrl}`)

    // 3) 调用前：video status 的诊断字段为 null；video start 报 VIDEO_TAB_NOT_INVOKED。
    const statusBefore = await command('video', { action: 'status', tabId: targetTabId })
    if (!statusBefore.ok) {
      describeFailure('video status (before)', statusBefore)
      throw new Error('调用前 video status 应成功')
    }
    const beforeResult = statusBefore.result as Record<string, unknown>
    outcome.diagnostics.statusBefore = beforeResult
    outcome.diagnostics.permissionsContainsActiveTabBefore = await evalInSw(
      `chrome.permissions.contains({ permissions: ['activeTab'] })`,
    )
    if (beforeResult.invokedTabId !== null || beforeResult.invokedAt !== null) {
      throw new Error(
        `调用前 invokedTabId/invokedAt 应为 null，实际 ${JSON.stringify(beforeResult)}`,
      )
    }

    const startBefore = await command('video', { action: 'start', tabId: targetTabId })
    outcome.beforeInvocation = startBefore
    if (startBefore.ok) {
      // 理论上不可能（未调用就得先报错），但真出现说明前置条件假设被推翻：先停掉再如实报告。
      recordingStarted = true
      await command('video', { action: 'stop', tabId: targetTabId })
      throw new Error('调用前 video start 竟然成功了：activeTab 前置条件在当前 Chromium 上不成立')
    }
    const beforeError = startBefore.error || { message: '' }
    const beforeMessage = String(beforeError.message || '')
    const beforeChecks = {
      code: beforeError.code === 'VIDEO_TAB_NOT_INVOKED',
      retryable: beforeError.retryable === true,
      suggestedActionMentionsIcon: /(toolbar icon|扩展图标|extension icon)/i.test(
        String(beforeError.suggestedAction || ''),
      ),
      notRawChromiumMessage: !/has not been invoked for the current page/i.test(beforeMessage),
    }
    outcome.diagnostics.beforeChecks = beforeChecks
    if (Object.values(beforeChecks).includes(false)) {
      describeFailure('video start (before)', startBefore)
      throw new Error(`调用前 video start 的失败形态不符合预期：${JSON.stringify(beforeChecks)}`)
    }
    console.log(
      `[probe] 调用前 video start 失败形态正确：code=${beforeError.code} retryable=${beforeError.retryable}`,
    )
    console.log(`[probe] 调用前 error.message = ${beforeMessage}`)
    console.log(`[probe] 调用前 suggestedAction = ${String(beforeError.suggestedAction || '')}`)

    // 4) 触发扩展默认动作（= 用户点工具栏图标）。
    if (options.mode === 'auto') {
      const tabTargets = (await cdpClient.send('Target.getTargets', {
        filter: [{ type: 'tab', exclude: false }, {}],
      })) as {
        targetInfos?: Array<{
          type: string
          url: string
          targetId: string
          embedderData?: { tabActive?: boolean }
        }>
      }
      const tabTarget = (tabTargets.targetInfos ?? []).find(
        (info) => info.type === 'tab' && info.url === pageUrl,
      )
      if (!tabTarget)
        throw new Error('找不到靶页的 tab target（Extensions.triggerAction 需要 tab target）')
      // 让靶页成为活动标签页（与用户点当前页图标一致）。
      await cdpClient
        .send('Target.activateTarget', { targetId: tabTarget.targetId })
        .catch(() => {})
      const triggered = await cdpClient
        .send('Extensions.triggerAction', { id: outcome.extensionId, targetId: tabTarget.targetId })
        .catch((error: unknown) => {
          throw new Error(
            `CDP Extensions.triggerAction 失败：${error instanceof Error ? error.message : String(error)}。` +
              '可改用 --mode=manual，在打开的窗口里手动点击 autobrowser 扩展图标。',
          )
        })
      console.log(`[probe] Extensions.triggerAction 已执行：${JSON.stringify(triggered)}`)
    } else {
      console.log('')
      console.log('[manual] 请在刚打开的 Chrome for Testing 窗口中：')
      console.log(`  1) 切到靶页标签页：${pageUrl}（标题 autobrowser video probe）`)
      console.log(
        '  2) 点击工具栏上的 autobrowser 扩展图标（看不到图标时：点拼图「扩展程序」按钮 → 点击 autobrowser）',
      )
      console.log(
        `  脚本正在等待 invokedTabId === ${targetTabId}（轮询 video status），超时 ${options.timeoutMs}ms ...`,
      )
      console.log('')
    }

    const statusAfter = await waitFor(
      `用户/触发动作调用扩展后 video status.invokedTabId === ${targetTabId}`,
      async () => {
        const response = await command('video', { action: 'status', tabId: targetTabId })
        if (!response.ok) return null
        const result = response.result as Record<string, unknown>
        if (result.invokedTabId !== targetTabId) return null
        if (
          typeof result.invokedAt !== 'string' ||
          !Number.isFinite(Date.parse(result.invokedAt))
        ) {
          return null
        }
        return response
      },
      options.mode === 'manual' ? options.timeoutMs : 15_000,
    )
    const afterStatus = statusAfter.result as Record<string, unknown>
    outcome.diagnostics.statusAfter = afterStatus
    console.log(
      `[probe] 调用已记录：invokedTabId=${String(afterStatus.invokedTabId)} invokedAt=${String(afterStatus.invokedAt)}`,
    )

    // 会话记录里应出现这次调用（按键名+tabId 精确落位）；permissions.contains 仅作诊断打印，
    // 不能当作 activeTab 授予的判据（host_permissions 已含 http/https，origin 检查恒为 true）。
    const sessionRecord = await evalInSw(
      `chrome.storage.session.get(${JSON.stringify('autobrowser.actionInvocation.v1')})`,
    )
    outcome.diagnostics.sessionStorage = sessionRecord
    outcome.diagnostics.permissionsContainsActiveTab = await evalInSw(
      `chrome.permissions.contains({ permissions: ['activeTab'] })`,
    )
    outcome.diagnostics.permissionsGetAll = await evalInSw(`chrome.permissions.getAll()`)
    console.log(
      `[probe] storage.session 记录：${JSON.stringify(sessionRecord)}；permissions.contains(activeTab)=${String(outcome.diagnostics.permissionsContainsActiveTab)}`,
    )

    // 5) 调用后：video start 成功、按 --record-ms 录制（默认 10 秒）、video stop 能拿到真实 WebM 字节。
    // activeTab 授予的硬证据就是 video start 自己成功走完 getMediaStreamId + offscreen getUserMedia：
    // 注意不要在录制前先在 SW 里额外调 getMediaStreamId，那会占用 tab 的待消费流，
    // 让紧随其后的 getUserMedia 失败（实测报 "Error starting tab capture"）。
    const startAfter = await command('video', {
      action: 'start',
      tabId: targetTabId,
      maxDurationMs: 60_000,
    })
    outcome.afterInvocation = startAfter
    if (!startAfter.ok) {
      describeFailure('video start (after)', startAfter)
      throw new Error('调用后 video start 仍失败（activeTab 未授予？）')
    }
    outcome.activeTabGranted = true
    recordingStarted = true
    console.log(`[probe] 调用后 video start 成功：${JSON.stringify(startAfter.result)}`)
    const statusRecording = await command('video', { action: 'status', tabId: targetTabId })
    outcome.diagnostics.statusRecording = statusRecording.result
    if (!statusRecording.ok || !(statusRecording.result as Record<string, unknown>).recording) {
      throw new Error(
        `调用后 video status 未显示 recording=true：${JSON.stringify(statusRecording)}`,
      )
    }
    // 默认编码为 vp8（vp9 仅作回退）：vp8 + 250ms timeslice 首帧延迟更短，短录制也能拿到非空数据；
    // 录制时长由 --record-ms 控制（默认 10 秒）。旧的 vp9 优先首选帧延迟更长（~7.5s 量级），
    // 因此用 --record-ms=5000 这类短录制即可复现「vp9 优先 → bytes:0」并验证 vp8 修复
    // （更短的 1500ms 在部分环境会因采集/合成器启动延迟同样拿不到帧）。
    console.log(`[probe] 录制 ${options.recordMs}ms 后 video stop`)
    await Bun.sleep(options.recordMs)
    const stopResponse = await command('video', { action: 'stop', tabId: targetTabId })
    outcome.stopResponse = stopResponse
    recordingStarted = false
    if (!stopResponse.ok) {
      describeFailure('video stop', stopResponse)
      throw new Error('video stop 失败')
    }
    const stopResult = stopResponse.result as {
      data?: unknown
      bytes?: unknown
      mimeType?: unknown
    }
    const data = typeof stopResult.data === 'string' ? stopResult.data : ''
    const bytes = typeof stopResult.bytes === 'number' ? stopResult.bytes : 0
    outcome.diagnostics.stopSummary = {
      bytes,
      mimeType: stopResult.mimeType,
      base64Length: data.length,
    }
    console.log(
      `[probe] video stop 返回视频：bytes=${bytes} mimeType=${String(stopResult.mimeType)} base64Length=${data.length}`,
    )
    if (!data || bytes <= 0) throw new Error('video stop 没有返回视频数据')

    outcome.pass = true
    console.log(
      '\nPASS: 未调用 → VIDEO_TAB_NOT_INVOKED；触发扩展默认动作 → invokedTabId 记录 + activeTab 授予 → video start/stop 产出 WebM。',
    )
    return 0
  } catch (error) {
    console.error('[probe] FAILED:', error instanceof Error ? error.message : error)
    if (chromeStderr) console.error('[probe] chrome stderr tail:', chromeStderr.slice(-1200))
    return 1
  } finally {
    if (recordingStarted && targetTabId !== null && servers) {
      await requestCommandRaw(
        `http://127.0.0.1:${ipcPort}`,
        'video',
        { action: 'stop', tabId: targetTabId },
        { token },
      ).catch(() => {})
    }
    if (options.keepOpen) {
      console.log(
        `[probe] --keep-open：保留 Chrome（pid=${chrome?.pid ?? '?'}，profile=${profileDir}）`,
      )
    }
    await cleanup(options.keepOpen)
    console.log(`[probe] outcome=${JSON.stringify(summarizeOutcome(outcome), null, 2)}`)
    process.removeListener('SIGINT', handleSigint)
    process.removeListener('SIGTERM', handleSigterm)
  }
}

if (import.meta.main) {
  process.exit(await run())
}
