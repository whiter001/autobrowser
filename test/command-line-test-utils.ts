import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { main } from '../src/cli.js'
import type { DetachedProcessHandle } from '../src/cli/server-control.js'
import type { CliDependencies } from '../src/cli/types.js'
import type { BrowserLaunchConfig } from '../src/node/config.js'

/** CLI 发给 relay 的请求体结构：command + args。 */
export interface CliCommandBody {
  command?: string
  args?: Record<string, unknown>
  [key: string]: unknown
}

/** CLI 发出的 fetch 请求参数；body 是 JSON 字符串，没有请求体时为 undefined。 */
interface CliFetchInit {
  method?: string
  headers?: Record<string, string | undefined>
  body?: string
}

/**
 * 测试里的 fetch 替身：CLI 只用到 ok/json()/text() 这几个成员。
 * 这些成员都设为可选，因为不同分支只读取其中一部分，替身不必实现全部成员
 * （例如解码失败的替身只需要 json()，而 CLI 在该分支上根本不看 ok）。
 */
export interface FetchResponseLike {
  ok?: boolean
  status?: number
  statusText?: string
  json?(): Promise<unknown>
  text?(): Promise<string>
}

export type FetchMock = (url: string, init: CliFetchInit) => Promise<FetchResponseLike>

interface FetchCall {
  url: string
  init: CliFetchInit
  body: CliCommandBody | null
}

interface SpawnCall {
  command: string
  args: string[]
}

interface RunCliOptions {
  homeDir?: string
  fetchImpl?: FetchMock
  openUrl?: (url: string, browserConfig: BrowserLaunchConfig | null) => Promise<void>
  spawnDetachedProcess?: (
    command: string,
    args: string[],
  ) => DetachedProcessHandle | Promise<DetachedProcessHandle>
  findProcessIdByPort?: (port: number) => Promise<number | null>
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean
  /** 为 true 时不改写 AUTOBROWSER_WORKSPACE，用于验证默认 auto 或自定义环境变量 */
  preserveWorkspaceEnv?: boolean
  /** 透传/扩展 CLI 依赖（例如注入 readCliBuildInfo）；默认 openUrl 替身仍生效 */
  dependencies?: Partial<CliDependencies>
}

export interface RunCliResult {
  exitCode: number | void
  fetchCalls: FetchCall[]
  spawnCalls: SpawnCall[]
  openCalls: string[]
  browserCalls: (BrowserLaunchConfig | null)[]
  stdout: string
  stderr: string
}

export const originalFetch = globalThis.fetch
const originalStdoutWrite = process.stdout.write.bind(process.stdout)
const originalStderrWrite = process.stderr.write.bind(process.stderr)
let cliRunQueue: Promise<unknown> = Promise.resolve()
/**
 * 所有会临时替换进程级状态（globalThis.fetch、stdout/stderr.write、AUTOBROWSER_* 环境变量）
 * 的测试作用域都经 cliRunQueue 串行化：bun test --max-concurrency 会并行执行用例，
 * 这些状态在同一进程内共享，不串行就会出现 A 用例的 fetch 替身捕获 B 用例的请求、
 * 或先结束的用例把另一个用例正在用的环境变量提前还原。
 * 嵌套作用域（withCliEnv → runCli / withCliGlobals）通过 AsyncLocalStorage 识别自己
 * 已在队列回调里，直接执行而不重新排队，避免同一条调用链自死锁。
 */
const insideCliScope = new AsyncLocalStorage<boolean>()

async function serializeCli<T>(run: () => Promise<T>): Promise<T> {
  if (insideCliScope.getStore()) return await run()
  const result = cliRunQueue.then(() => insideCliScope.run(true, run))
  // 队尾只记录完成状态：前一个用例失败不能阻断后续用例，也不能留下未处理的 rejection。
  cliRunQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return await result
}

/**
 * 资源化的环境变量作用域：run 期间临时改写 AUTOBROWSER_HOME / AUTOBROWSER_WORKSPACE 与任意额外
 * 环境变量，无论正常返回、抛错还是异步 reject，退出作用域时都会按逆序恢复原值。
 * 用法：withCliEnv({ workspace: 'auto' }, () => runCli([...], undefined, { preserveWorkspaceEnv: true }))。
 */
export interface CliEnvScope {
  /** AUTOBROWSER_HOME：string 设为该值，null 删除，undefined 不改写 */
  homeDir?: string | null
  /** AUTOBROWSER_WORKSPACE：string 设为该值，null 删除，undefined 不改写 */
  workspace?: string | null
  /** 其他临时环境变量；值为 undefined 表示删除 */
  env?: Record<string, string | undefined>
}

function applyCliEnv(scope: CliEnvScope): () => void {
  const restores: Array<() => void> = []
  const patch = (key: string, value: string | null | undefined): void => {
    if (value === undefined) return
    const previous = process.env[key]
    if (value === null) delete process.env[key]
    else process.env[key] = value
    restores.push(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  patch('AUTOBROWSER_HOME', scope.homeDir)
  patch('AUTOBROWSER_WORKSPACE', scope.workspace)
  for (const [key, value] of Object.entries(scope.env ?? {})) {
    patch(key, value === undefined ? null : value)
  }
  return () => {
    for (const restore of restores.reverse()) restore()
  }
}

export async function withCliEnv<T>(env: CliEnvScope, run: () => Promise<T> | T): Promise<T> {
  return await serializeCli(async () => {
    const restore = applyCliEnv(env)
    try {
      return await run()
    } finally {
      restore()
    }
  })
}

export interface CliGlobalsOptions {
  /** 自定义 fetch 响应；缺省返回 payload 包装的标准 JSON 响应 */
  fetchImpl?: FetchMock
  /** fetchImpl 缺省时返回的 payload；缺省为 { ok: true, result: { ok: true } } */
  payload?: unknown
}

export interface CliGlobalsCapture {
  /** 每次 fetch 的 url/init 与解析后的 JSON 请求体（无请求体时为 null） */
  fetchCalls: FetchCall[]
  /** stdout 捕获到的文本分片 */
  stdout: string[]
  /** stderr 捕获到的文本分片 */
  stderr: string[]
}

/**
 * 资源化的 CLI 全局 I/O 作用域：run 期间接管 globalThis.fetch 与 stdout/stderr.write，
 * 无论正常返回还是抛错都恢复原值；配合 serializeCli 避免并发用例互相踩全局替身。
 */
export async function withCliGlobals<T>(
  options: CliGlobalsOptions,
  run: (capture: CliGlobalsCapture) => Promise<T> | T,
): Promise<T> {
  return await serializeCli(async () => {
    const fetchCalls: FetchCall[] = []
    const stdout: string[] = []
    const stderr: string[] = []
    const payload = options.payload ?? { ok: true, result: { ok: true } }

    globalThis.fetch = (async (url: RequestInfo | URL, init: RequestInit = {}) => {
      const requestInit = init as CliFetchInit
      const bodyText = requestInit.body ? String(requestInit.body) : ''
      fetchCalls.push({
        url: String(url),
        init: requestInit,
        body: bodyText ? (JSON.parse(bodyText) as CliCommandBody) : null,
      })

      if (options.fetchImpl) {
        return await options.fetchImpl(String(url), requestInit)
      }

      return {
        ok: true,
        async json() {
          return payload
        },
        async text() {
          return `${JSON.stringify(payload)}\n`
        },
      }
    }) as typeof fetch

    process.stdout.write = interceptStream(stdout)
    process.stderr.write = interceptStream(stderr)

    try {
      return await run({ fetchCalls, stdout, stderr })
    } finally {
      globalThis.fetch = originalFetch
      process.stdout.write = originalStdoutWrite
      process.stderr.write = originalStderrWrite
    }
  })
}

export interface CliErrorPayload {
  ok: false
  error: {
    message: string
    code: string
    retryable: boolean
    details?: unknown
    suggestedAction: string
  }
}

/**
 * CLI 失败统一走 JSON 契约（stdout 上的 {ok:false,error:{...}}），
 * 测试里从这里取错误消息，避免到处散落 JSON.parse。
 */
export function cliErrorPayload(stdout: string): CliErrorPayload {
  return JSON.parse(stdout) as CliErrorPayload
}

function interceptStream(chunks: string[]): typeof process.stdout.write {
  return ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    chunks.push(String(chunk))
    if (typeof encoding === 'function') {
      encoding()
    }
    if (typeof callback === 'function') {
      callback()
    }
    return true
  }) as typeof process.stdout.write
}

export async function runCli(
  argv: string[],
  payload: unknown = { ok: true, result: { ok: true } },
  options: RunCliOptions = {},
): Promise<RunCliResult> {
  return await serializeCli(async () => {
    const spawnCalls: SpawnCall[] = []
    const openCalls: string[] = []
    const browserCalls: (BrowserLaunchConfig | null)[] = []
    let autoCreatedHomeDir: string | null = null
    const homeDir =
      options.homeDir ||
      (autoCreatedHomeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-home-run-')))

    try {
      const envScope: CliEnvScope = {
        homeDir,
        // CLI 默认启用 auto workspace；既有断言大多假设无 workspace，统一用 off 隔离。
        ...(options.preserveWorkspaceEnv ? {} : { workspace: 'off' }),
      }
      return await withCliEnv(envScope, () =>
        withCliGlobals(
          {
            payload,
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          },
          async ({ fetchCalls, stdout, stderr }) => {
            const dependencies: CliDependencies = { ...options.dependencies }
            const openUrlImpl = options.openUrl
            const spawnImpl = options.spawnDetachedProcess

            // 默认就注入 openUrl 替身：CLI 测试绝不能真的拉起浏览器，否则 connect 页会开在
            // 开发者机器的真实浏览器里，标签页越跑越多。需要断言时用 options.openUrl 覆盖。
            dependencies.openUrl = async (url, browserConfig) => {
              openCalls.push(url)
              browserCalls.push(browserConfig)
              if (openUrlImpl) {
                await openUrlImpl(url, browserConfig)
              }
            }

            if (spawnImpl) {
              const spawnDetached = spawnImpl
              dependencies.spawnDetachedProcess = (command, args) => {
                const child = spawnDetached(command, args)
                spawnCalls.push({ command, args })
                return child
              }
            }

            if (options.findProcessIdByPort) {
              dependencies.findProcessIdByPort = options.findProcessIdByPort
            }
            if (options.killProcess) {
              dependencies.killProcess = options.killProcess
            }

            const exitCode = await main(argv, dependencies)

            return {
              exitCode,
              fetchCalls,
              spawnCalls,
              openCalls,
              browserCalls,
              stdout: stdout.join(''),
              stderr: stderr.join(''),
            }
          },
        ),
      )
    } finally {
      // 只清理本次自动创建的 HOME；调用方显式传入的目录由调用方负责生命周期。
      if (autoCreatedHomeDir) {
        try {
          await rm(autoCreatedHomeDir, { recursive: true, force: true })
        } catch {
          // 清理失败不能掩盖本次测试原本的返回结果或异常。
        }
      }
    }
  })
}
