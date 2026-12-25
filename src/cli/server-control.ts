import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import {
  getHomeDir,
  getStatePath,
  getTokenPath,
  isPortInUse,
  readJsonFile,
} from '../node/protocol.js'
import { getStatus } from './client.js'
import { SERVER_CONTROL_DEFAULT_TIMEOUT_MS } from '../core/timeouts.js'

const execFileAsync = promisify(execFile)

declare const AUTOBROWSER_STANDALONE: boolean

export interface DetachedProcessHandle {
  pid?: number | undefined
  unref(): void
  kill?(signal?: NodeJS.Signals | number): boolean
  waitForExit?: () => Promise<{ code: number | null; signal: string | null }>
}

export interface ServerSnapshotStatus {
  token?: string
  relayPort: number
  ipcPort: number
  startedAt?: string
  extensionConnected?: boolean
}

interface PersistedConnectionInfo {
  token: string
  relayPort: number
  ipcPort: number
}

export function isServerSnapshotStatus(value: unknown): value is ServerSnapshotStatus {
  if (!value || typeof value !== 'object') {
    return false
  }

  const record = value as Record<string, unknown>
  const relayPort = record.relayPort
  const ipcPort = record.ipcPort
  return (
    typeof relayPort === 'number' &&
    Number.isInteger(relayPort) &&
    relayPort >= 1 &&
    typeof ipcPort === 'number' &&
    Number.isInteger(ipcPort) &&
    ipcPort >= 1
  )
}

export function isServerSnapshotOnPorts(
  value: unknown,
  relayPort: number,
  ipcPort: number,
): value is ServerSnapshotStatus {
  return isServerSnapshotStatus(value) && value.relayPort === relayPort && value.ipcPort === ipcPort
}

export function killDetachedProcess(handle: DetachedProcessHandle | null | undefined): void {
  if (!handle) {
    return
  }

  try {
    if (typeof handle.kill === 'function') {
      handle.kill()
      return
    }
  } catch {
    // Fall through to best-effort pid-based termination.
  }

  if (typeof handle.pid === 'number') {
    try {
      process.kill(handle.pid)
    } catch {
      // Best effort only.
    }
  }
}

function killProcessByPid(pid: number, signal?: NodeJS.Signals | number): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

/**
 * 等到这些端口都不再接受连接。
 *
 * /shutdown 返回 200 只代表服务接受了关闭请求，监听 socket 未必已经释放；`server stop`
 * 之后立刻 `server start`、或 `server restart` 在同一端口重新 bind 时，抢在旧进程
 * 真正退出前启动会直接 bind 失败。这里用「连接被拒绝」作为释放证据，超时返回 false,
 * 由调用方决定报错还是降级。
 */
export async function waitForPortsToClose(
  ports: number[],
  timeoutMs: number = SERVER_CONTROL_DEFAULT_TIMEOUT_MS,
  intervalMs: number = 100,
): Promise<boolean> {
  const uniquePorts = [...new Set(ports.filter((port) => Number.isInteger(port) && port > 0))]
  if (uniquePorts.length === 0) {
    return true
  }

  const deadline = Date.now() + timeoutMs

  while (true) {
    const closed = await Promise.all(
      uniquePorts.map((port) =>
        isPortInUse(port)
          .then((inUse) => !inUse)
          // 探测本身失败不能证明端口被占用，按已释放处理，避免因为偶发探测错误卡满超时
          .catch(() => true),
      ),
    )

    if (closed.every(Boolean)) {
      return true
    }

    if (Date.now() >= deadline) {
      return false
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export function parseWindowsNetstatListeningPid(stdout: string, port: number): number | null {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return null
  }

  const portToken = `:${port}`

  for (const line of String(stdout).split(/\r?\n/)) {
    const normalizedLine = line.trim()
    if (!normalizedLine || !normalizedLine.startsWith('TCP')) {
      continue
    }

    const columns = normalizedLine.split(/\s+/)
    if (columns.length < 5) {
      continue
    }

    const localAddress = columns[1] || ''
    const state = columns[3] || ''
    if (!localAddress.endsWith(portToken) || state.toUpperCase() !== 'LISTENING') {
      continue
    }

    const pid = Number(columns[columns.length - 1] || '')
    if (Number.isInteger(pid) && pid > 0) {
      return pid
    }
  }

  return null
}

async function findListeningProcessIdByPort(port: number): Promise<number | null> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return null
  }

  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'tcp'])
      return parseWindowsNetstatListeningPid(stdout, port)
    }

    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])

    for (const line of String(stdout).split(/\r?\n/)) {
      const pid = Number(line.trim())
      if (Number.isInteger(pid) && pid > 0) {
        return pid
      }
    }

    return null
  } catch {
    return null
  }
}

async function terminateProcessListeningOnPort(
  port: number,
  findProcessIdByPort: (port: number) => Promise<number | null> = findListeningProcessIdByPort,
  killProcess: (pid: number, signal?: NodeJS.Signals | number) => boolean = killProcessByPid,
): Promise<boolean> {
  const pid = await findProcessIdByPort(port)
  if (!pid) {
    return false
  }

  killProcess(pid, 'SIGTERM')
  return await waitForPortsToClose([port], 3000)
}

export async function spawnDetachedProcess(
  command: string,
  args: string[],
): Promise<DetachedProcessHandle> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })

    const exitPromise = new Promise<{
      code: number | null
      signal: string | null
    }>((resolveExit) => {
      child.once('exit', (code, signal) => {
        resolveExit({
          code,
          signal: signal ? String(signal) : null,
        })
      })
    })

    const cleanup = (): void => {
      child.removeListener('error', onError)
      child.removeListener('spawn', onSpawn)
    }

    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }

    const onSpawn = (): void => {
      cleanup()
      child.unref()
      resolve({
        pid: child.pid ?? undefined,
        unref() {
          child.unref()
        },
        kill(signal?: NodeJS.Signals | number) {
          return child.kill(signal)
        },
        waitForExit() {
          return exitPromise
        },
      })
    }

    child.once('error', onError)
    child.once('spawn', onSpawn)
  })
}

export async function waitForServerStatus(
  baseUrl: string,
  relayPort: number,
  ipcPort: number,
  timeoutMs: number = SERVER_CONTROL_DEFAULT_TIMEOUT_MS,
  intervalMs: number = 100,
  signal?: AbortSignal,
): Promise<ServerSnapshotStatus | null> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline && !signal?.aborted) {
    const controller = new AbortController()
    let onAbort: () => void = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => {
        controller.abort()
        resolve(null)
      }
      timer = setTimeout(onAbort, Math.max(0, deadline - Date.now()))
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
      }
    })

    try {
      const status = await Promise.race([getStatus(baseUrl, controller.signal), cancelled])
      if (controller.signal.aborted || signal?.aborted || Date.now() >= deadline) {
        return null
      }
      if (isServerSnapshotOnPorts(status, relayPort, ipcPort)) {
        return status
      }
    } catch {
      // keep polling until the server becomes available or the timeout elapses
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0 || signal?.aborted) {
      return null
    }

    await new Promise<void>((resolve) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (): void => {
        cleanup()
        resolve()
      }
      const timer = setTimeout(finish, Math.min(intervalMs, remainingMs))
      const onAbort = (): void => {
        finish()
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
      }
    })
  }

  return null
}

export async function stopBackgroundServer(
  ipcPort: number,
  token: string,
  findProcessIdByPort: (port: number) => Promise<number | null> = findListeningProcessIdByPort,
  killProcess: (pid: number, signal?: NodeJS.Signals | number) => boolean = killProcessByPid,
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${ipcPort}/shutdown`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
    },
  })

  const bodyText = await response.text().catch(() => '')
  const trimmedBodyText = bodyText.trim()
  let payload: {
    ok?: boolean
    error?: { message?: string }
  } | null = null

  if (trimmedBodyText) {
    try {
      payload = JSON.parse(trimmedBodyText) as {
        ok?: boolean
        error?: { message?: string }
      }
    } catch {
      if (response.ok) {
        return
      }
    }
  } else if (response.ok) {
    return
  }

  if (response.status === 404) {
    // 404 只说明没有 /shutdown 端点；杀进程前先确认占用端口的确是 autobrowser 服务，
    // 避免误杀端口复用的无关进程
    const status = await getStatus(`http://127.0.0.1:${ipcPort}`).catch(() => null)
    if (!isServerSnapshotStatus(status)) {
      throw new Error(
        `port ${ipcPort} is occupied by a process that is not an autobrowser server; stop it manually before retrying`,
      )
    }

    if (await terminateProcessListeningOnPort(ipcPort, findProcessIdByPort, killProcess)) {
      return
    }
  }

  if (!response.ok || payload?.ok === false) {
    throw new Error(
      payload?.error?.message ||
        trimmedBodyText ||
        response.statusText ||
        'failed to stop background server',
    )
  }
}

export function isStandaloneBinary(): boolean {
  return typeof AUTOBROWSER_STANDALONE === 'boolean' && AUTOBROWSER_STANDALONE
}

export function resolveServerExecutable(standalone: boolean = isStandaloneBinary()): string {
  return standalone ? process.execPath : 'bun'
}

export function buildServerLaunchArgs(
  ports: {
    relayPort: number
    ipcPort: number
  },
  extensionId: string,
  session = '',
  standalone: boolean = isStandaloneBinary(),
): string[] {
  return [
    // 普通模式由 Bun 执行入口脚本；standalone 自带 CLI，再传脚本路径会被当成额外参数。
    ...(standalone ? [] : [process.argv[1]!]),
    ...(session ? ['--session', session] : []),
    '--relay-port',
    String(ports.relayPort),
    '--ipc-port',
    String(ports.ipcPort),
    '--extension-id',
    extensionId,
    'server',
    '--serve',
  ]
}

export function normalizeSavedPort(value: unknown, fallback: number): number {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback
}

function readPersistedToken(
  stateRecord: Record<string, unknown> | null,
  tokenRecord: Record<string, unknown> | null,
): string {
  const stateToken = typeof stateRecord?.token === 'string' ? stateRecord.token : ''
  if (stateToken) {
    return stateToken
  }

  return typeof tokenRecord?.token === 'string' ? tokenRecord.token : ''
}

export async function readPersistedConnectionInfo(
  fallbackRelayPort: number,
  fallbackIpcPort: number,
  homeDir: string = getHomeDir(),
): Promise<PersistedConnectionInfo | null> {
  const [stateResult, tokenFileResult] = await Promise.allSettled([
    readJsonFile<{
      token?: unknown
      relayPort?: unknown
      ipcPort?: unknown
    } | null>(getStatePath(homeDir), null),
    readJsonFile<{ token?: unknown } | null>(getTokenPath(homeDir), null),
  ])

  const state = stateResult.status === 'fulfilled' ? stateResult.value : null
  const tokenFile = tokenFileResult.status === 'fulfilled' ? tokenFileResult.value : null

  const stateRecord = state && typeof state === 'object' ? (state as Record<string, unknown>) : null
  const tokenRecord =
    tokenFile && typeof tokenFile === 'object' ? (tokenFile as Record<string, unknown>) : null

  const token = readPersistedToken(stateRecord, tokenRecord)

  if (!token) {
    return null
  }

  return {
    token,
    relayPort: normalizeSavedPort(stateRecord?.relayPort, fallbackRelayPort),
    ipcPort: normalizeSavedPort(stateRecord?.ipcPort, fallbackIpcPort),
  }
}
