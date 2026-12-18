import { resolveExtensionId } from '../node/config.js'
import { CLI_ERROR_CODES, CliUsageError, toCliError } from './cli-error.js'
import { getStatus } from './client.js'
import { getLocalControlBaseUrl } from './connection.js'
import { startBackgroundServer } from './server-boot.js'
import {
  isServerSnapshotStatus,
  readPersistedConnectionInfo,
  spawnDetachedProcess,
  stopBackgroundServer,
  waitForPortsToClose,
  type ServerSnapshotStatus,
} from './server-control.js'
import type { CliDependencies, CliFlags } from './types.js'

/** 启动后台服务所需的 CLI 上下文；CommandContext 与 ConnectionFlow 都满足该结构。 */
export interface ServerLifecycleContext {
  flags: CliFlags
  homeDir: string
  dependencies: CliDependencies
}

interface BackgroundServerStartOutcome {
  kind: 'already-running' | 'started'
  status: ServerSnapshotStatus
}

export interface PersistedServerTarget {
  token: string
  relayPort: number
  ipcPort: number
}

async function attemptStartBackgroundServer(
  context: ServerLifecycleContext,
  ports: { relayPort: number; ipcPort: number },
  options: { onStartAttempt?: () => void } = {},
) {
  return await startBackgroundServer({
    relayPort: ports.relayPort,
    ipcPort: ports.ipcPort,
    session: context.flags.session,
    resolveExtensionId: () => resolveExtensionId(context.homeDir, context.flags.extensionId),
    spawnCommand: context.dependencies.spawnDetachedProcess ?? spawnDetachedProcess,
    ...(options.onStartAttempt ? { onStartAttempt: options.onStartAttempt } : {}),
  })
}

/**
 * 在指定端口上拉起后台服务，并把所有失败结局统一翻成带恢复建议的 CLI 错误。
 *
 * 默认端口来自 flags，restart 需要覆盖成持久化/显式指定的端口，所以端口是参数而不是
 * 直接读 context.flags：两处各写一遍 spawn 选项很容易在重启时漏掉解析出的端口。
 */
export async function startBackgroundServerOnPorts(
  context: ServerLifecycleContext,
  ports: { relayPort: number; ipcPort: number },
  options: { onStartAttempt?: () => void } = {},
): Promise<BackgroundServerStartOutcome> {
  const result = await attemptStartBackgroundServer(context, ports, options)

  switch (result.kind) {
    case 'already-running':
      return { kind: 'already-running', status: result.status }

    case 'started':
      return { kind: 'started', status: result.status }

    case 'spawn-failed':
      throwServerStartupError(
        result.error instanceof Error ? result.error.message : 'failed to start background server',
      )

    case 'exited-before-ready':
      throwServerStartupError(
        `Background server exited before becoming ready${
          result.exitInfo.code !== null ? ` (code ${result.exitInfo.code})` : ''
        }${result.exitInfo.signal ? ` (signal ${result.exitInfo.signal})` : ''}.`,
      )

    case 'not-ready':
      throwServerStartupError(
        `Failed to start background server on ${getLocalControlBaseUrl(ports.ipcPort)}`,
      )
  }
}

/**
 * 自动恢复路径用的启动：不抛启动错误、不打印提示，只把 started/already-running 交给调用方。
 * 失败（spawn/未就绪/提前退出）返回 null，由上层按连接恢复提示处理。
 */
export async function autoStartBackgroundServer(
  context: ServerLifecycleContext,
  options: { onStartAttempt?: () => void } = {},
): Promise<{
  status: ServerSnapshotStatus
  started: boolean
} | null> {
  const result = await attemptStartBackgroundServer(
    context,
    { relayPort: context.flags.relayPort, ipcPort: context.flags.ipcPort },
    options,
  )

  if (result.kind === 'already-running') {
    return { status: result.status, started: false }
  }

  if (result.kind !== 'started') {
    return null
  }

  return { status: result.status, started: true }
}

export async function ensureBackgroundServer(
  context: ServerLifecycleContext,
  options: {
    announceAlreadyRunning?: boolean
  } = {},
): Promise<{
  status: ServerSnapshotStatus
  started: boolean
} | null> {
  const outcome = await startBackgroundServerOnPorts(context, {
    relayPort: context.flags.relayPort,
    ipcPort: context.flags.ipcPort,
  })

  if (outcome.kind === 'already-running') {
    if (options.announceAlreadyRunning ?? true) {
      process.stdout.write('autobrowser server already running\n')
    }
    return { status: outcome.status, started: false }
  }

  process.stdout.write(
    `autobrowser server started in background\nrelay: http://127.0.0.1:${context.flags.relayPort}\nipc: ${getLocalControlBaseUrl(context.flags.ipcPort)}\n`,
  )
  return { status: outcome.status, started: true }
}

/**
 * 后台服务起不来是运行期失败而不是用法错误，给出"先看状态、再前台启动看报错"的下一步。
 */
export function throwServerStartupError(message: string): never {
  throw new CliUsageError(message, {
    code: CLI_ERROR_CODES.FAILED,
    suggestedAction:
      "Run 'autobrowser status' to check the server state, then start it again; if it keeps failing, run 'autobrowser server --serve' in a foreground terminal to see the startup error.",
  })
}

/**
 * stop/restart 的端口解析：以持久化 state 为默认，显式的 --relay-port/--ipc-port 覆盖之。
 *
 * 不能直接用 flags 的默认值：默认端口只是"没配置时用哪个"，而这里要操作的是记录在案的那个
 * 服务；拿默认端口去 stop 会在用户改过端口后打空。
 */
export async function resolvePersistedServerTarget(
  context: ServerLifecycleContext,
): Promise<PersistedServerTarget | null> {
  const persisted = await readPersistedConnectionInfo(
    context.flags.relayPort,
    context.flags.ipcPort,
    context.homeDir,
  )
  if (!persisted?.token) {
    return null
  }

  return {
    token: persisted.token,
    relayPort: context.flags.relayPortExplicitlySet ? context.flags.relayPort : persisted.relayPort,
    ipcPort: context.flags.ipcPortExplicitlySet ? context.flags.ipcPort : persisted.ipcPort,
  }
}

export function throwServerShutdownTimeout(ports: number[], action: 'stop' | 'restart'): never {
  const portList = ports.join(', ')
  throw new CliUsageError(
    action === 'stop'
      ? `Background server accepted the shutdown request but ports ${portList} are still in use.`
      : `Restart aborted: the old server did not release port ${portList} in time.`,
    {
      code: CLI_ERROR_CODES.FAILED,
      suggestedAction:
        "Run 'autobrowser status' to check what is still listening; if another process took the port, stop it manually before retrying.",
    },
  )
}

/**
 * 停掉持久化的后台服务并等待其端口释放。
 *
 * 200 只代表接受关闭，进程退出是异步的。IPC 通常先关，relay 与进程可能还在收尾；
 * 只等 IPC 就返回，调用方马上替换文件/重启仍会撞上旧 relay。两个目标端口都释放才算停完。
 */
export async function stopPersistedBackgroundServer(
  target: PersistedServerTarget,
  context: ServerLifecycleContext,
  action: 'stop' | 'restart',
): Promise<void> {
  try {
    // 只发 /shutdown 控制请求，绝不走普通命令通道：不该依赖扩展连接，也不该
    // 因为服务不在而顺手拉起一个新的。
    await stopBackgroundServer(
      target.ipcPort,
      target.token,
      context.dependencies.findProcessIdByPort,
      context.dependencies.killProcess,
    )
  } catch (error) {
    throw toCliError(error)
  }

  const ports = [target.ipcPort, target.relayPort]
  if (!(await waitForPortsToClose(ports))) {
    return throwServerShutdownTimeout(ports, action)
  }
}

export async function stopServer(context: ServerLifecycleContext): Promise<number | void> {
  const target = await resolvePersistedServerTarget(context)
  if (!target) {
    throw toCliError('No persisted background server state found.')
  }

  await stopPersistedBackgroundServer(target, context, 'stop')

  process.stdout.write('autobrowser server stopped\n')
  return
}

export async function restartServer(context: ServerLifecycleContext): Promise<number | void> {
  const target = await resolvePersistedServerTarget(context)
  if (!target) {
    throw toCliError('No persisted background server state found.')
  }

  // 直接探测 IPC 端口判断服务是否在跑，而不是走 getCommandStatus：后者会在本地服务不可达时
  // 自动拉起 relay，restart 就会把"先起一个新进程"当成重启的第一步，最后还报告成功。
  const current = await getStatus(`http://127.0.0.1:${target.ipcPort}`).catch(() => null)
  if (!isServerSnapshotStatus(current)) {
    throw toCliError(
      new CliUsageError('No running background server found to restart.', {
        code: CLI_ERROR_CODES.FAILED,
        suggestedAction:
          "Run 'autobrowser server' to start one, or 'autobrowser status' to inspect the recorded connection state.",
      }),
    )
  }

  await stopPersistedBackgroundServer(target, context, 'restart')

  const outcome = await startBackgroundServerOnPorts(context, {
    relayPort: target.relayPort,
    ipcPort: target.ipcPort,
  })

  // 端口已释放却仍有同端口服务应答，说明旧进程没退干净；这种情况不能对外宣称重启成功。
  if (outcome.kind === 'already-running') {
    throw toCliError(
      new CliUsageError(
        `Restart failed: a background server is still running on ${getLocalControlBaseUrl(target.ipcPort)}.`,
        {
          code: CLI_ERROR_CODES.FAILED,
          suggestedAction:
            "Run 'autobrowser status' to confirm the running server, then retry 'autobrowser server restart'.",
        },
      ),
    )
  }

  process.stdout.write(
    `autobrowser server restarted in background\nrelay: http://127.0.0.1:${target.relayPort}\nipc: ${getLocalControlBaseUrl(target.ipcPort)}\n`,
  )
  return
}
