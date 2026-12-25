import { getHomeDir } from '../node/protocol.js'
import { readSession } from '../node/sessions.js'
import { normalizeWorkspaceId } from '../core/workspaces.js'
import { resolveAutomaticWorkspaceId } from './caller-identity.js'
import { CliUsageError } from './cli-error.js'
import { parseCli } from './flags.js'
import { isHelpToken } from './help.js'
import type { CliFlags } from './types.js'

interface Invocation {
  flags: CliFlags
  args: string[]
  homeDir: string
}

interface InvocationDependencies {
  /** 注入自动 workspace 身份解析，便于测试断言本地帮助路径不做进程枚举 */
  resolveAutomaticWorkspaceId?: (options?: { callerId?: string }) => Promise<string>
}

const LOCAL_ONLY_COMMANDS = new Set(['help', '--help', '-h', 'version'])

/**
 * 纯本地帮助/版本路径：不需要 relay，也就不需要 workspace 身份。
 * 各命令的 help 旗标同样由 handler 自己识别（`snapshot --help` 只打印帮助），因此一并算本地路径。
 */
function isLocalOnlyInvocation(args: string[]): boolean {
  const [command, ...rest] = args
  if (!command) return true
  if (LOCAL_ONLY_COMMANDS.has(command)) return true
  return isHelpToken(rest[0])
}

// --session 既支持全局 flag，也支持 `session attach|detach|close-all <name>` 的位置参数写法。
// 位置参数形式必须提前折叠进 flags.session，否则后面的端口/homeDir 覆写逻辑会漏掉会话。
export async function resolveInvocation(
  argv: string[],
  dependencies: InvocationDependencies = {},
): Promise<Invocation> {
  const { flags, args } = parseCli(argv)
  const [command, ...rest] = args

  if (
    command === 'session' &&
    ['attach', 'detach', 'close-all'].includes(rest[0] || '') &&
    rest[1]
  ) {
    if (flags.session && flags.session !== rest[1]) {
      throw new Error(`session argument ${rest[1]} conflicts with --session ${flags.session}`)
    }
    flags.session = rest[1]
  }

  const baseHomeDir = getHomeDir()
  let homeDir = baseHomeDir
  if (flags.session && command !== 'delete-data') {
    const session = await readSession(baseHomeDir, flags.session)
    homeDir = session.homeDir
    if (!flags.relayPortExplicitlySet) flags.relayPort = session.relayPort
    if (!flags.ipcPortExplicitlySet) flags.ipcPort = session.ipcPort
    if (!flags.serverExplicitlySet && !flags.ipcPortExplicitlySet) {
      flags.server = `http://127.0.0.1:${session.ipcPort}`
    }
  }

  // workspace 解析优先级：显式 --workspace > 显式 --caller-id > 非 off 的 AUTOBROWSER_WORKSPACE > 默认 auto。
  // --no-workspace 和 env=off 都退回无 workspace 的共享模式；显式 --workspace / --caller-id 仍覆盖 off。
  if (flags.noWorkspace && flags.workspace) {
    throw new CliUsageError('--no-workspace cannot be combined with --workspace', {
      suggestedAction:
        'Drop --no-workspace to use that workspace, or drop --workspace to keep the shared browser target.',
    })
  }

  // flags.callerId 在 parseCli 已 trim 并拒绝空值，这里只要非 null 就是有效身份。
  const callerId = flags.callerId
  if (callerId !== null && flags.workspace) {
    throw new CliUsageError('--caller-id cannot be combined with --workspace', {
      suggestedAction:
        'Drop --caller-id to use that explicit workspace, or drop --workspace to let --caller-id derive the workspace.',
    })
  }
  if (callerId !== null && flags.noWorkspace) {
    throw new CliUsageError('--caller-id cannot be combined with --no-workspace', {
      suggestedAction:
        'Drop --caller-id to keep the shared browser target, or drop --no-workspace to derive an isolated workspace from the caller id.',
    })
  }

  const envWorkspace = process.env.AUTOBROWSER_WORKSPACE?.trim() ?? ''
  const envDisablesWorkspace = envWorkspace.toLowerCase() === 'off'

  let requestedWorkspace = ''
  // 仅"默认 auto"在 WebDriver 引擎下静默跳过；显式配置仍按旧行为报错，避免用户以为已隔离
  let workspaceFromDefault = false
  if (flags.workspace) {
    requestedWorkspace = flags.workspace
  } else if (callerId !== null) {
    // --caller-id 是显式身份来源：覆盖 AUTOBROWSER_WORKSPACE（含 off）与 AUTOBROWSER_CALLER_ID，
    // 走与 auto 相同的 Chromium 引擎校验，只是身份材料换成固定 callerId（不查进程树）。
    requestedWorkspace = 'auto'
  } else if (envDisablesWorkspace || flags.noWorkspace) {
    requestedWorkspace = ''
  } else if (envWorkspace) {
    requestedWorkspace = envWorkspace
  } else {
    requestedWorkspace = 'auto'
    workspaceFromDefault = command !== 'workspace'
  }

  if (requestedWorkspace) {
    // 默认 auto 不算显式指定；显式 --workspace / --caller-id / env 才允许收窄 command list 历史
    flags.workspaceExplicitlySet = !workspaceFromDefault
    if (flags.engine !== 'chromium') {
      if (!workspaceFromDefault) {
        throw new Error('workspace mode is only supported by the Chromium extension')
      }
    } else if (requestedWorkspace === 'auto') {
      const resolveWorkspaceId =
        dependencies.resolveAutomaticWorkspaceId ?? resolveAutomaticWorkspaceId
      if (callerId !== null) {
        // 固定 callerId 直接哈希，不碰进程树，所以本地 help/version 也照常解析。
        flags.workspace = await resolveWorkspaceId({ callerId })
      } else if (!isLocalOnlyInvocation(args)) {
        // 本地 help/version 免解析：显式 --workspace / env 仍按原路径规范化，冲突与非法 id 校验不受影响。
        flags.workspace = await resolveWorkspaceId()
      }
    } else {
      flags.workspace = normalizeWorkspaceId(requestedWorkspace)
    }
  }

  return { flags, args, homeDir }
}
