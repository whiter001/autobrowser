import { getExtensionId } from './extension.js'
import { getConfigPath, getHomeDir, readJsonFile, writeJsonFile } from './protocol.js'

export interface BrowserLaunchConfig {
  command: string
  args: string[]
}

interface CliConfig {
  extensionId?: string
  browserCommand?: string
  browserArgs?: string[]
}

interface ResolveConnectLaunchOptions {
  extensionId?: string | null
  browserCommand?: string | null
  browserArgs?: string[]
}

interface ResolvedConnectLaunchConfig {
  extensionId: string
  browserConfig: BrowserLaunchConfig | null
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }

  return value.map((item) => normalizeString(item)).filter((item) => item.length > 0)
}

function normalizeExtensionIdCandidate(value: unknown): string {
  return normalizeString(value)
}

function isValidExtensionId(value: string): boolean {
  return /^[a-p]{32}$/.test(value)
}

function normalizeBrowserLaunchConfig(command: unknown, args: unknown): BrowserLaunchConfig | null {
  const normalizedCommand = normalizeString(command)
  if (!normalizedCommand) {
    return null
  }

  return {
    command: normalizedCommand,
    args: normalizeStringArray(args),
  }
}

function normalizeBrowserLaunchConfigFromEnv(
  command: unknown,
  args: unknown,
): BrowserLaunchConfig | null {
  const normalizedCommand = normalizeString(command)
  if (!normalizedCommand) {
    return null
  }

  if (typeof args === 'string' && args.trim()) {
    try {
      const parsedArgs = JSON.parse(args) as unknown
      return {
        command: normalizedCommand,
        args: normalizeStringArray(parsedArgs),
      }
    } catch {
      return null
    }
  }

  return {
    command: normalizedCommand,
    args: [],
  }
}

function buildBrowserLaunchEnvironmentArgs(): string[] {
  const envArgs: string[] = []
  const proxy = normalizeString(process.env.AUTOBROWSER_BROWSER_PROXY)
  const userAgent = normalizeString(process.env.AUTOBROWSER_BROWSER_USER_AGENT)

  if (proxy) {
    envArgs.push(`--proxy-server=${proxy}`)
  }

  if (userAgent) {
    envArgs.push(`--user-agent=${userAgent}`)
  }

  return envArgs
}

function mergeBrowserLaunchConfigEnvironmentArgs(
  browserConfig: BrowserLaunchConfig | null,
): BrowserLaunchConfig | null {
  if (!browserConfig) {
    return null
  }

  const envArgs = buildBrowserLaunchEnvironmentArgs()
  if (envArgs.length === 0) {
    return browserConfig
  }

  const mergedArgs = [...browserConfig.args]
  for (const envArg of envArgs) {
    // split 必返回至少一项
    const prefix = envArg.split('=')[0]!
    if (mergedArgs.some((arg) => arg.startsWith(prefix))) {
      continue
    }

    mergedArgs.push(envArg)
  }

  if (mergedArgs.length === browserConfig.args.length) {
    return browserConfig
  }

  return {
    command: browserConfig.command,
    args: mergedArgs,
  }
}

function normalizeCliConfig(value: unknown): CliConfig {
  if (!value || typeof value !== 'object') {
    return {}
  }

  const record = value as Record<string, unknown>
  const config: CliConfig = {}

  const extensionId = normalizeExtensionIdCandidate(record.extensionId)
  if (isValidExtensionId(extensionId)) {
    config.extensionId = extensionId
  }

  const browserConfig = normalizeBrowserLaunchConfig(record.browserCommand, record.browserArgs)
  if (browserConfig) {
    config.browserCommand = browserConfig.command
    config.browserArgs = browserConfig.args
  }

  return config
}

function areStringArraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

async function readRawCliConfig(homeDir: string): Promise<Record<string, unknown>> {
  try {
    const rawConfig = await readJsonFile<Record<string, unknown> | null>(
      getConfigPath(homeDir),
      null,
    )
    return rawConfig && typeof rawConfig === 'object' ? { ...rawConfig } : {}
  } catch {
    return {}
  }
}

async function writeCliConfig(homeDir: string, config: Record<string, unknown>): Promise<void> {
  try {
    await writeJsonFile(getConfigPath(homeDir), config)
  } catch (error) {
    // 配置写盘失败必须留痕：扩展 ID/浏览器配置的修改无声丢失会让用户误以为已生效
    console.error('[autobrowser] failed to write CLI config:', error)
  }
}

function applyCliConfigUpdates(
  config: Record<string, unknown>,
  updates: {
    extensionId?: string | null
    browserCommand?: string | null
    browserArgs?: string[] | null
  },
): boolean {
  let changed = false

  if ('extensionId' in updates) {
    const extensionId = normalizeExtensionIdCandidate(updates.extensionId)
    if (extensionId) {
      if (config.extensionId !== extensionId) {
        config.extensionId = extensionId
        changed = true
      }
    } else if ('extensionId' in config) {
      delete config.extensionId
      changed = true
    }
  }

  if ('browserCommand' in updates) {
    const browserCommand = normalizeString(updates.browserCommand)
    if (browserCommand) {
      if (config.browserCommand !== browserCommand) {
        config.browserCommand = browserCommand
        changed = true
      }
    } else if ('browserCommand' in config) {
      delete config.browserCommand
      changed = true
    }
  }

  if ('browserArgs' in updates) {
    const browserArgs = Array.isArray(updates.browserArgs)
      ? normalizeStringArray(updates.browserArgs)
      : []
    const currentArgs = Array.isArray(config.browserArgs)
      ? normalizeStringArray(config.browserArgs)
      : []

    if (browserArgs.length > 0) {
      if (!areStringArraysEqual(currentArgs, browserArgs)) {
        config.browserArgs = browserArgs
        changed = true
      }
    } else if ('browserArgs' in config) {
      delete config.browserArgs
      changed = true
    }
  }

  return changed
}

async function readCliConfig(homeDir: string = getHomeDir()): Promise<CliConfig> {
  const rawConfig = await readRawCliConfig(homeDir)
  return normalizeCliConfig(rawConfig)
}

async function mergeCliConfig(
  homeDir: string,
  updates: {
    extensionId?: string | null
    browserCommand?: string | null
    browserArgs?: string[] | null
  },
): Promise<void> {
  const nextConfig = await readRawCliConfig(homeDir)

  if (!applyCliConfigUpdates(nextConfig, updates)) {
    return
  }

  await writeCliConfig(homeDir, nextConfig)
}

/**
 * 解析打开 connect 页所需的浏览器启动配置与扩展 ID：
 * 扩展 ID 优先级为 显式参数 > 本地配置 > 环境变量 > 内置默认；
 * 浏览器命令依次取显式参数、配置文件、环境变量，环境变量里的额外启动参数再并入 args（同前缀不重复）。
 * 只有与已存配置不同的值才会合并写回，避免热路径上反复重写配置文件。
 */
export async function resolveConnectLaunchConfig(
  homeDir: string = getHomeDir(),
  options: ResolveConnectLaunchOptions = {},
): Promise<ResolvedConnectLaunchConfig> {
  const rawConfig = await readRawCliConfig(homeDir)
  const config = normalizeCliConfig(rawConfig)
  const nextConfig = { ...rawConfig }

  const explicitExtensionId = normalizeExtensionIdCandidate(options.extensionId)
  const envExtensionId = normalizeExtensionIdCandidate(process.env.AUTOBROWSER_EXTENSION_ID)
  const extensionId = isValidExtensionId(explicitExtensionId)
    ? explicitExtensionId
    : config.extensionId || (isValidExtensionId(envExtensionId) ? envExtensionId : getExtensionId())

  let shouldWrite = applyCliConfigUpdates(nextConfig, { extensionId })

  const explicitBrowserCommand = normalizeString(options.browserCommand)
  const explicitBrowserArgs = normalizeStringArray(options.browserArgs)
  const browserConfig = explicitBrowserCommand
    ? {
        command: explicitBrowserCommand,
        // 只显式换浏览器命令时沿用已存启动参数：命名会话的 --user-data-dir/--load-extension
        // 不能因为补一个 --browser-command 就丢失；调用方显式给出的非空 args 则完全覆盖旧值。
        args:
          explicitBrowserArgs.length > 0
            ? explicitBrowserArgs
            : normalizeStringArray(config.browserArgs),
      }
    : normalizeBrowserLaunchConfig(config.browserCommand, config.browserArgs) ||
      normalizeBrowserLaunchConfigFromEnv(
        process.env.AUTOBROWSER_BROWSER_COMMAND,
        process.env.AUTOBROWSER_BROWSER_ARGS,
      )

  const browserConfigWithEnvironment = mergeBrowserLaunchConfigEnvironmentArgs(browserConfig)

  if (browserConfigWithEnvironment) {
    shouldWrite =
      applyCliConfigUpdates(nextConfig, {
        browserCommand: browserConfigWithEnvironment.command,
        browserArgs: browserConfigWithEnvironment.args,
      }) || shouldWrite
  }

  if (shouldWrite) {
    // connect 流程里会同时用到扩展 ID 和浏览器启动配置，这里合并成一次持久化，减少热路径上的重复读写。
    await writeCliConfig(homeDir, nextConfig)
  }

  return {
    extensionId,
    browserConfig: browserConfigWithEnvironment,
  }
}

/**
 * 解析扩展 ID：显式值 > 配置文件 > 环境变量 > 内置默认。
 * 除直接命中配置的分支外，选中的 ID 都会写回配置，避免下次再走一遍探测。
 */
export async function resolveExtensionId(
  homeDir: string = getHomeDir(),
  explicitExtensionId?: string | null,
): Promise<string> {
  const config = await readCliConfig(homeDir)
  const explicitId = normalizeExtensionIdCandidate(explicitExtensionId)
  if (isValidExtensionId(explicitId)) {
    await mergeCliConfig(homeDir, { extensionId: explicitId })
    return explicitId
  }

  if (config.extensionId) {
    return config.extensionId
  }

  const envExtensionId = normalizeExtensionIdCandidate(process.env.AUTOBROWSER_EXTENSION_ID)
  if (isValidExtensionId(envExtensionId)) {
    await mergeCliConfig(homeDir, { extensionId: envExtensionId })
    return envExtensionId
  }

  const fallbackExtensionId = getExtensionId()
  await mergeCliConfig(homeDir, { extensionId: fallbackExtensionId })
  return fallbackExtensionId
}
