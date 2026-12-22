import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { STALE_TEMP_FILE_MAX_AGE_MS } from '../core/timeouts.js'
import { stripBom } from '../core/text.js'

export const DEFAULT_RELAY_PORT = 57978
export const DEFAULT_IPC_PORT = 57979
const STATE_DIR_NAME = '.autobrowser'
const CONFIG_FILE_NAME = 'config.json'
const TOKEN_FILE_NAME = 'token'
const STATE_FILE_NAME = 'state.json'
interface ResponseInit {
  headers?: Record<string, string>
  status?: number
}

/**
 * 获取用户家目录路径。
 * 优先级：AUTOBROWSER_HOME > HOME > os.homedir()。
 * @returns 家目录绝对路径
 */
export function getHomeDir(): string {
  return process.env.AUTOBROWSER_HOME || process.env.HOME || os.homedir()
}

/**
 * 获取 .autobrowser 状态目录的路径。
 * @param homeDir 可选的家目录路径
 * @returns 状态目录绝对路径
 */
export function getStateDir(homeDir: string = getHomeDir()): string {
  return path.join(homeDir, STATE_DIR_NAME)
}

/**
 * 获取 token 文件的完整路径。
 * @param homeDir 可选的家目录路径
 * @returns token 文件绝对路径
 */
export function getTokenPath(homeDir: string = getHomeDir()): string {
  return path.join(getStateDir(homeDir), TOKEN_FILE_NAME)
}

/**
 * 获取 state.json 状态文件的完整路径。
 * @param homeDir 可选的家目录路径
 * @returns 状态文件绝对路径
 */
export function getStatePath(homeDir: string = getHomeDir()): string {
  return path.join(getStateDir(homeDir), STATE_FILE_NAME)
}

/**
 * 获取 config.json 配置文件路径。
 * @param homeDir 可选的家目录路径
 * @returns 配置文件绝对路径
 */
export function getConfigPath(homeDir: string = getHomeDir()): string {
  return path.join(getStateDir(homeDir), CONFIG_FILE_NAME)
}

/**
 * 生成一个新的连接 token (UUID)。
 */
export function createToken(): string {
  return crypto.randomUUID().replaceAll('-', '')
}

/**
 * 生成一个带前缀的唯一请求/资源 ID。
 * @param prefix ID 前缀，默认为 'req'
 */
export function createId(prefix: string = 'req'): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`
}

/**
 * 校验端口号是否有效。
 */
export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

/** writeFileAtomically 的临时文件命名：<目标文件名>.<pid>.<uuid>.tmp。 */
function atomicTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
}

/**
 * 启动清理与 atomicTempPath 共用同一命名约定：任意目标文件名 + .<pid>.<uuid>.tmp。
 * 不再只列 state.json/token/config.json —— writeJsonFile 也用于 webdriver、session、recipe、collect 等。
 */
const TEMP_FILE_NAME_PATTERN =
  /^.+\.[0-9]+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
/** 启动清理时仅删除明显是上一次崩溃残留的临时文件（默认老于 5s），避免误删并发写入中的临时文件 */

/**
 * 清理状态目录中由崩溃中断（如 SIGKILL）残留的临时文件。
 * writeFileAtomically（writeJsonFile 等）先写 .tmp 再原子 rename；进程在两者之间被杀会留下 .tmp 残渣。
 * 带年龄守卫：只删除超过 maxAgeMs 未修改的文件，避免误删正在进行的并发写入。
 * @param homeDir 可选的家目录路径
 * @param maxAgeMs 文件保留最大年龄，默认 5 秒
 */
export async function cleanupStaleTempFiles(
  homeDir: string = getHomeDir(),
  maxAgeMs: number = STALE_TEMP_FILE_MAX_AGE_MS,
): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(getStateDir(homeDir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }

  const cutoff = Date.now() - maxAgeMs
  const stalePaths: string[] = []

  for (const entry of entries) {
    if (!TEMP_FILE_NAME_PATTERN.test(entry)) {
      continue
    }

    const filePath = path.join(getStateDir(homeDir), entry)
    try {
      const fileStats = await stat(filePath)
      if (fileStats.mtimeMs < cutoff) {
        stalePaths.push(filePath)
      }
    } catch {
      // 文件可能已被并发清理，忽略
    }
  }

  await Promise.all(
    stalePaths.map(async (filePath) => {
      await rm(filePath, { force: true }).catch(() => {})
    }),
  )
}

/**
 * 从文件系统中读取并解析 JSON 文件。
 * @param filePath 文件路径
 * @param fallback 读取失败或文件不存在时的回退值
 */
export async function readJsonFile<T>(
  filePath: string,
  fallback: T | null = null,
): Promise<T | null> {
  try {
    const content = await readFile(filePath, 'utf8')
    return JSON.parse(stripBom(content)) as T
  } catch (error) {
    if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return fallback
    }

    if (error instanceof SyntaxError) {
      // 状态文件损坏（如进程中途被杀留下截断的 JSON）：回退默认值，但必须留痕
      console.error(
        `[autobrowser] failed to parse JSON file ${filePath}, falling back to default value:`,
        error.message,
      )
      return fallback
    }

    throw error
  }
}

/**
 * 将对象转换并写入为缩进后的 JSON 文件，并设置严格的权限 (0o600)。
 * 经 writeFileAtomically 先写同目录临时文件再原子 rename，避免进程中途被杀留下截断的状态文件。
 */
export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`
  await writeFileAtomically(filePath, content, { mode: 0o600 })
}

/** Windows 上替换目标时若目标被其他进程短暂打开（读取状态的 CLI / 杀毒扫描），rename 可能报这些错误 */
const REPLACE_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
/** 有限次重试的次数与退避基数（合计最多等待约 100ms，不能把写盘拖成长期阻塞） */
const REPLACE_MAX_ATTEMPTS = 5
const REPLACE_RETRY_BASE_DELAY_MS = 10

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 用临时文件替换目标文件。
 *
 * POSIX 上 rename 覆盖是原子的，直接替换即可。
 * Windows 上 rename 同样走 MoveFileEx(REPLACE_EXISTING)，但只要目标正被别的进程打开就可能失败，
 * 因此做有限次短退避重试；仍然失败时退化为「删旧目标 → 改名临时文件」：
 * 会有一个极短的目标缺失窗口（读侧看到 ENOENT 走默认值兜底），但绝不会像直接覆盖那样
 * 让读侧读到「已截断 / 新旧混合」的半截 JSON（这正是要消灭的窗口）。
 */
async function replaceFile(tempPath: string, filePath: string): Promise<void> {
  if (process.platform !== 'win32') {
    await rename(tempPath, filePath)
    return
  }
  for (let attempt = 1; attempt <= REPLACE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await rename(tempPath, filePath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (typeof code !== 'string' || !REPLACE_RETRYABLE_CODES.has(code)) throw error
      if (attempt < REPLACE_MAX_ATTEMPTS) {
        await retryDelay(REPLACE_RETRY_BASE_DELAY_MS * attempt)
        continue
      }
      // 重试耗尽：目标仍被短暂占用时选择删旧再改名，保证读侧要么 ENOENT、要么完整 JSON
      await rm(filePath, { force: true })
      await rename(tempPath, filePath)
    }
  }
}

/**
 * 原子写文件：先写同目录临时文件，再一次性替换目标，任何时刻读到的目标要么是旧的完整内容、
 * 要么是新的完整内容（Windows 上也不能直接覆盖写，否则并发读会读到截断/新旧混合的半截 JSON）。
 * mode 传入时在创建临时文件时就用目标权限，再用 chmod 兜底，消除「默认 umask 权限 → chmod」的
 * 宽权限窗口期；Windows 不使用 chmod 语义，只把 mode 交给 writeFile（系统忽略 POSIX 权限位）。
 */
export async function writeFileAtomically(
  filePath: string,
  content: string,
  options: { mode?: number } = {},
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = atomicTempPath(filePath)
  try {
    await writeFile(
      tempPath,
      content,
      options.mode === undefined ? 'utf8' : { encoding: 'utf8', mode: options.mode },
    )
    if (process.platform !== 'win32' && options.mode !== undefined) {
      try {
        await chmod(tempPath, options.mode)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`failed to set private file permissions for ${filePath}: ${message}`, {
          cause: error,
        })
      }
    }
    await replaceFile(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 创建一个 JSON 响应。
 */
export function jsonResponse(value: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers || {})
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json; charset=utf-8')
  }
  return new Response(`${JSON.stringify(value, null, 2)}\n`, {
    ...init,
    headers,
  })
}

/**
 * 创建一个纯文本响应。
 */
export function textResponse(value: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers || {})
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/plain; charset=utf-8')
  }
  return new Response(value, { ...init, headers })
}

/**
 * 创建一个 HTML 响应。
 */
export function htmlResponse(value: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers || {})
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/html; charset=utf-8')
  }
  return new Response(value, { ...init, headers })
}

/**
 * 检查指定端口是否正在被占用。
 */
export async function isPortInUse(port: number): Promise<boolean> {
  if (!isValidPort(port)) {
    return false
  }

  return await new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false

    const finish = (result: boolean): void => {
      if (settled) {
        return
      }

      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(result)
    }

    socket.setTimeout(250)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}
