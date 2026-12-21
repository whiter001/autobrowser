/**
 * 扩展 Service Worker 冷启动基准：测量「解析/执行 chrome/background.js → 通过 mock relay 应答第一条 status」耗时。
 *
 * 为什么这样做：
 * - Chrome MV3 的 SW 冷启动包含脚本解析/执行与首个命令往返；在真实 Chrome 里难以自动重复且噪声大，
 *   这里用每个样本独立的 Bun 进程执行同一份经典脚本产物（chrome/background.js），配合最小 chrome.*
 *   mock 与 mock WebSocket 模拟 relay 下发首条只读命令，从执行前一瞬计时到收到 response 为止。
 * - 每个样本都是新进程，避免同进程热身后的 JIT/内联缓存掩盖冷启动成本；先跑 warmup 次丢弃，
 *   排除首次读取 bundle 的磁盘缓存与 OS 调度噪声，再取后续样本的中位数/均值/p95。
 *
 * 用法：bun scripts/measure-sw-startup.ts [--samples=20] [--warmup=3] [--bundle=<path>] [--baseline=<path>] [--json]
 *       （默认测量仓库根目录的 chrome/background.js，需先 bun run build:chrome；--baseline 与当前产物交替采样）
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const DEFAULT_SAMPLES = 20
const DEFAULT_WARMUP = 3
const CHILD_FLAG = '--child'
const SCRIPT_PATH = path.resolve(import.meta.dir, 'measure-sw-startup.ts')
function resolveBundlePath(args: readonly string[]): string {
  const prefix = '--bundle='
  const override = args.find((arg) => arg.startsWith(prefix))
  return override
    ? path.resolve(process.cwd(), override.slice(prefix.length))
    : path.resolve(import.meta.dir, '../chrome/background.js')
}

/** 可选的对照产物（如改动前 HEAD 构建的 background.js）：提供后与当前产物交替采样，抵消机器负载漂移。 */
function resolveBaselinePath(args: readonly string[]): string | null {
  const prefix = '--baseline='
  const override = args.find((arg) => arg.startsWith(prefix))
  return override ? path.resolve(process.cwd(), override.slice(prefix.length)) : null
}

interface SampleResult {
  /** 从计时开始到脚本执行完毕（含解析/编译与顶层初始化）的毫秒数 */
  loadMs: number
  /** 执行产物后到 mock WebSocket 建立（进入连接初始化）的等待毫秒数 */
  socketWaitMs: number
  /** 从计时开始到收到首条 status 命令响应（含连接握手与命令执行）的毫秒数 */
  responseMs: number
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return sorted[index]!
}

interface Stats {
  mean: number
  median: number
  p95: number
  min: number
  max: number
}

function summarize(values: readonly number[]): Stats {
  const sum = values.reduce((total, value) => total + value, 0)
  return {
    mean: values.length === 0 ? 0 : sum / values.length,
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    min: values.length === 0 ? 0 : Math.min(...values),
    max: values.length === 0 ? 0 : Math.max(...values),
  }
}

type Listener = (...args: unknown[]) => unknown

interface EventStub {
  addListener: (listener: Listener) => void
  removeListener: (listener: Listener) => void
  hasListener: (listener: Listener) => boolean
  dispatch: (...args: unknown[]) => void
}

function createEvent(): EventStub {
  const listeners: Listener[] = []
  return {
    addListener: (listener) => {
      listeners.push(listener)
    },
    removeListener: (listener) => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    },
    hasListener: (listener) => listeners.includes(listener),
    dispatch: (...args) => {
      for (const listener of listeners.slice()) listener(...args)
    },
  }
}

function defineGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  })
}

/**
 * 执行单次样本：在 mock chrome 环境里以经典脚本方式执行产物，握手 mock relay 后下发 status。
 * 只用于测量，不覆盖任何真实浏览器行为。
 */
async function runSingleSample(bundlePath: string): Promise<SampleResult> {
  const code = readFileSync(bundlePath, 'utf8')

  const runtimeInstalled = createEvent()
  const runtimeStartup = createEvent()
  const runtimeMessage = createEvent()
  const storageChanged = createEvent()
  const tabRemoved = createEvent()
  const tabCreated = createEvent()
  const debuggerEvent = createEvent()
  const debuggerDetach = createEvent()
  const alarmFired = createEvent()
  const downloadCreated = createEvent()
  const downloadChanged = createEvent()

  const storageData: Record<string, unknown> = {
    autobrowserToken: 'bench-token',
    autobrowserRelayPort: 57978,
  }

  function readStorage(keys: unknown): Record<string, unknown> {
    if (Array.isArray(keys)) {
      return Object.fromEntries(keys.map((key) => [String(key), storageData[String(key)]]))
    }
    if (typeof keys === 'string') return { [keys]: storageData[keys] }
    if (keys && typeof keys === 'object') {
      return Object.fromEntries(
        Object.keys(keys as Record<string, unknown>).map((key) => [key, storageData[key]]),
      )
    }
    return { ...storageData }
  }

  const chromeStub = {
    runtime: {
      id: 'bench-extension-id',
      lastError: undefined,
      getManifest: () => ({ version: '0.1.7' }),
      getURL: (resource: string) => `chrome-extension://bench-extension-id/${resource}`,
      openOptionsPage: async () => {},
      reload: () => {},
      onInstalled: runtimeInstalled,
      onStartup: runtimeStartup,
      onMessage: runtimeMessage,
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local: {
        get: (keys: unknown, callback?: (items: Record<string, unknown>) => void) => {
          const items = readStorage(keys)
          if (typeof callback === 'function') {
            queueMicrotask(() => callback(items))
            return undefined
          }
          return Promise.resolve(items)
        },
        set: (items: Record<string, unknown>, callback?: () => void) => {
          Object.assign(storageData, items)
          if (typeof callback === 'function') {
            queueMicrotask(() => callback())
            return undefined
          }
          return Promise.resolve()
        },
      },
      onChanged: storageChanged,
    },
    tabs: {
      query: (_queryInfo: unknown, callback: (tabs: unknown[]) => void) => {
        queueMicrotask(() => callback([]))
      },
      get: (_tabId: number, callback: (tab: undefined) => void) => {
        queueMicrotask(() => callback(undefined))
      },
      create: (_props: unknown, callback: (tab: undefined) => void) => {
        queueMicrotask(() => callback(undefined))
      },
      update: (_tabId: number, _props: unknown, callback: (tab: undefined) => void) => {
        queueMicrotask(() => callback(undefined))
      },
      remove: (_tabIds: unknown, callback: () => void) => {
        queueMicrotask(() => callback())
      },
      reload: (_tabId: number, callback: () => void) => {
        queueMicrotask(() => callback())
      },
      onRemoved: tabRemoved,
      onCreated: tabCreated,
    },
    debugger: {
      onEvent: debuggerEvent,
      onDetach: debuggerDetach,
      attach: (_target: unknown, _version: string, callback: () => void) => {
        queueMicrotask(() => callback())
      },
      detach: (_target: unknown, callback: () => void) => {
        queueMicrotask(() => callback())
      },
      sendCommand: (
        _target: unknown,
        _method: string,
        _params: unknown,
        callback: (result?: unknown) => void,
      ) => {
        queueMicrotask(() => callback({}))
      },
      getTargets: async () => [],
    },
    downloads: {
      onCreated: downloadCreated,
      onChanged: downloadChanged,
      search: async () => [],
      pause: async () => {},
      resume: async () => {},
      cancel: async () => {},
      removeFile: async () => {},
    },
    alarms: {
      create: () => {},
      onAlarm: alarmFired,
    },
    management: {
      getAll: async () => [],
      setEnabled: async () => {},
    },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {},
      closeDocument: async () => {},
    },
    tabCapture: {
      getMediaStreamId: async () => 'stream-id',
    },
    windows: {
      get: (_windowId: number, callback: (win: undefined) => void) => {
        queueMicrotask(() => callback(undefined))
      },
      update: (_windowId: number, _info: unknown, callback: (win: undefined) => void) => {
        queueMicrotask(() => callback(undefined))
      },
    },
  }

  let resolveSocket: (socket: MockWebSocket) => void = () => {}
  const socketReady = new Promise<MockWebSocket>((resolve) => {
    resolveSocket = resolve
  })
  let resolveResponse: (at: number) => void = () => {}
  const responseReady = new Promise<number>((resolve) => {
    resolveResponse = resolve
  })
  const responseState: { payload: { ok?: unknown; result?: unknown } | null } = {
    payload: null,
  }

  class MockWebSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3

    readyState = MockWebSocket.CONNECTING
    readonly url: string
    private readonly listeners = new Map<string, Listener[]>()

    constructor(url: string) {
      this.url = url
      resolveSocket(this)
    }

    addEventListener(type: string, listener: Listener): void {
      const list = this.listeners.get(type) ?? []
      list.push(listener)
      this.listeners.set(type, list)
    }

    removeEventListener(type: string, listener: Listener): void {
      const list = this.listeners.get(type)
      if (!list) return
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    }

    send(raw: string): void {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return
      }
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as { type?: unknown }).type === 'response' &&
        (parsed as { id?: unknown }).id === 'bench-status'
      ) {
        responseState.payload = parsed as { ok?: unknown; result?: unknown }
        resolveResponse(performance.now())
      }
    }

    close(): void {
      this.readyState = MockWebSocket.CLOSED
      this.dispatch('close', { code: 1000, reason: '', wasClean: true })
    }

    dispatch(type: string, event: unknown = {}): void {
      if (type === 'open') this.readyState = MockWebSocket.OPEN
      for (const listener of (this.listeners.get(type) ?? []).slice()) listener(event)
    }
  }

  defineGlobal('chrome', chromeStub)
  defineGlobal('WebSocket', MockWebSocket)

  const startedAt = performance.now()
  // 以经典脚本方式执行产物（等价于浏览器 SW 直接加载 chrome/background.js）
  new Function(code)()
  const loadMs = performance.now() - startedAt

  const socket = await socketReady
  const socketWaitMs = performance.now() - startedAt - loadMs
  socket.dispatch('open')
  socket.dispatch('message', {
    data: JSON.stringify({ type: 'hello', capabilities: { responseUpload: 0 } }),
  })
  socket.dispatch('message', {
    data: JSON.stringify({ type: 'command', id: 'bench-status', command: 'status', args: {} }),
  })

  await responseReady
  const responseMs = performance.now() - startedAt
  if (responseState.payload?.ok !== true) {
    throw new Error(`status command did not succeed: ${JSON.stringify(responseState.payload)}`)
  }
  return { loadMs, socketWaitMs, responseMs }
}

async function runChild(args: readonly string[]): Promise<void> {
  try {
    const result = await runSingleSample(resolveBundlePath(args))
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error))
    process.exit(1)
  }
}

function parseNumberFlag(args: readonly string[], name: string, fallback: number): number {
  const prefix = `--${name}=`
  const hit = args.find((arg) => arg.startsWith(prefix))
  if (!hit) return fallback
  const value = Number(hit.slice(prefix.length))
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function runSampleProcess(bundlePath: string, runLabel: string): SampleResult {
  const child = spawnSync(process.execPath, [SCRIPT_PATH, CHILD_FLAG, `--bundle=${bundlePath}`], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (child.status !== 0) {
    throw new Error(`benchmark child failed (${runLabel}): ${child.stderr || child.stdout}`)
  }
  const line = child.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || ''
  return JSON.parse(line) as SampleResult
}

function buildSummary(
  bundlePath: string,
  results: readonly SampleResult[],
  samples: number,
  warmup: number,
) {
  const loadValues = results.map((item) => item.loadMs)
  const socketValues = results.map((item) => item.socketWaitMs)
  const responseValues = results.map((item) => item.responseMs)
  return {
    bundle: path.relative(process.cwd(), bundlePath),
    samples,
    warmup,
    loadMs: summarize(loadValues),
    socketWaitMs: summarize(socketValues),
    responseMs: summarize(responseValues),
  }
}

type Summary = ReturnType<typeof buildSummary>

function formatSummary(label: string, summary: Summary): string {
  const line = (name: string, stats: Stats) =>
    `${label} ${name}: median ${stats.median.toFixed(2)}  mean ${stats.mean.toFixed(2)}  p95 ${stats.p95.toFixed(2)}  min ${stats.min.toFixed(2)}  max ${stats.max.toFixed(2)}`
  return [
    line('loadMs    ', summary.loadMs),
    line('socketWait', summary.socketWaitMs),
    line('responseMs', summary.responseMs),
  ].join('\n')
}

function runParent(args: readonly string[]): void {
  const samples = parseNumberFlag(args, 'samples', DEFAULT_SAMPLES)
  const warmup = parseNumberFlag(args, 'warmup', DEFAULT_WARMUP)
  const asJson = args.includes('--json')
  const bundlePath = resolveBundlePath(args)
  const baselinePath = resolveBaselinePath(args)

  if (samples < 1) {
    throw new Error('--samples must be >= 1')
  }

  if (baselinePath !== null) {
    const baselineResults: SampleResult[] = []
    const currentResults: SampleResult[] = []
    // 两个产物逐次交替（且每轮交换先后顺序），把 CPU 频率/负载漂移均摊到两侧
    for (let index = 0; index < warmup; index += 1) {
      runSampleProcess(baselinePath, `baseline warmup ${index + 1}/${warmup}`)
      runSampleProcess(bundlePath, `current warmup ${index + 1}/${warmup}`)
    }
    for (let index = 0; index < samples; index += 1) {
      const baselineFirst = index % 2 === 0
      if (baselineFirst) {
        baselineResults.push(
          runSampleProcess(baselinePath, `baseline sample ${index + 1}/${samples}`),
        )
        currentResults.push(runSampleProcess(bundlePath, `current sample ${index + 1}/${samples}`))
      } else {
        currentResults.push(runSampleProcess(bundlePath, `current sample ${index + 1}/${samples}`))
        baselineResults.push(
          runSampleProcess(baselinePath, `baseline sample ${index + 1}/${samples}`),
        )
      }
    }
    const baselineSummary = buildSummary(baselinePath, baselineResults, samples, warmup)
    const currentSummary = buildSummary(bundlePath, currentResults, samples, warmup)
    const changePercent = (before: number, after: number) =>
      before === 0 ? 0 : ((after - before) / before) * 100
    const delta = {
      loadMsMedianPercent: changePercent(
        baselineSummary.loadMs.median,
        currentSummary.loadMs.median,
      ),
      responseMsMedianPercent: changePercent(
        baselineSummary.responseMs.median,
        currentSummary.responseMs.median,
      ),
      responseMsMeanPercent: changePercent(
        baselineSummary.responseMs.mean,
        currentSummary.responseMs.mean,
      ),
    }
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ baseline: baselineSummary, current: currentSummary, delta, baselineResults, currentResults })}\n`,
      )
      return
    }
    console.log(
      `compare baseline: ${baselineSummary.bundle}  current: ${currentSummary.bundle}  samples: ${samples}  warmup discarded: ${warmup}`,
    )
    console.log(formatSummary('baseline', baselineSummary))
    console.log(formatSummary('current ', currentSummary))
    console.log(
      `delta(current vs baseline): loadMs.median ${delta.loadMsMedianPercent.toFixed(1)}%  responseMs.median ${delta.responseMsMedianPercent.toFixed(1)}%  responseMs.mean ${delta.responseMsMeanPercent.toFixed(1)}%`,
    )
    return
  }

  const results: SampleResult[] = []
  for (let index = 0; index < samples + warmup; index += 1) {
    const parsed = runSampleProcess(bundlePath, `run ${index + 1}/${samples + warmup}`)
    // 前 warmup 次只用于预热磁盘缓存与运行环境，不纳入统计
    if (index >= warmup) results.push(parsed)
  }

  const summary = buildSummary(bundlePath, results, samples, warmup)

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ summary, results })}\n`)
    return
  }

  console.log(`bundle: ${summary.bundle}  samples: ${samples}  warmup discarded: ${warmup}`)
  console.log(formatSummary('', summary).trimStart())
}

if (process.argv.includes(CHILD_FLAG)) {
  await runChild(process.argv.slice(2))
} else {
  runParent(process.argv.slice(2))
}
