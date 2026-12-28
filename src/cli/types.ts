import type { BrowserLaunchConfig } from '../node/config.js'
import type { BuildInfo } from '../core/build-info.js'
import type { DetachedProcessHandle } from './server-control.js'
import type { ResponseFormat } from './response-format.js'

export interface CliFlags {
  json: boolean
  /** 是否显式传了 --json（默认 json 就是 true，需要区分"默认"和"显式要求 JSON"） */
  jsonExplicitlySet: boolean
  brief: boolean
  responseFormat: ResponseFormat
  responseFormatExplicitlySet: boolean
  server: string
  session: string
  workspace: string | null
  /** 用户是否通过 --workspace、--caller-id 或 AUTOBROWSER_WORKSPACE 显式指定 workspace；默认 auto 不算 */
  workspaceExplicitlySet: boolean
  /** --caller-id <id>：按固定调用方 ID 派生 workspace（替代进程树推导，仅命令名前有效） */
  callerId: string | null
  /** --no-workspace：退回无 workspace 的共享目标模式，优先级高于 AUTOBROWSER_WORKSPACE */
  noWorkspace: boolean
  /** workspace 模式下是否允许自动认领已有标签页；--no-auto-attach 关闭 */
  autoAttach: boolean
  engine: 'chromium' | 'firefox' | 'webkit'
  webdriverUrl: string
  relayPort: number
  ipcPort: number
  serverExplicitlySet: boolean
  relayPortExplicitlySet: boolean
  ipcPortExplicitlySet: boolean
  extensionId: string | null
  autoConnect: boolean
  browserCommand: string | null
  browserArgs: string[]
  stdin: boolean
  file: string | null
  base64: boolean
  /** 只打印持久化的 token 而不打开浏览器（connect --print-token） */
  printToken: boolean
  tab: string | null
  frame: string | null
}

export interface ParsedCli {
  flags: CliFlags
  args: string[]
}

export interface CliDependencies {
  openUrl?: (url: string, browserConfig: BrowserLaunchConfig | null) => Promise<void>
  spawnDetachedProcess?: (
    command: string,
    args: string[],
  ) => DetachedProcessHandle | Promise<DetachedProcessHandle>
  findProcessIdByPort?: (port: number) => Promise<number | null>
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean
  /** 读取 CLI 构建信息（默认读 dist/ 同目录 build-info.json）；测试可注入替身 */
  readCliBuildInfo?: () => Promise<BuildInfo>
}
