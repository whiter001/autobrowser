import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * 全仓唯一的启动器平台/文件名映射。
 *
 * Bun AOT 构建、Go 备选构建与 npm postinstall 都需要知道「某个 node 平台/架构对应
 * 哪个启动器文件」。三处各写一份时只改一处就会出现发布包缺文件或安装到错名字，
 * 所以映射放在同一份 JSON：TS 构建脚本经本模块读取，纯 Node 的 npm-postinstall.mjs
 * 直接读同一份 JSON（它无法直接 import TS）。
 */
export const LAUNCHER_PLATFORMS_FILE = 'scripts/lib/launcher-platforms.json'

export const LAUNCHER_NODE_PLATFORMS = ['darwin', 'linux', 'win32'] as const
export const LAUNCHER_NODE_ARCHS = ['x64', 'arm64'] as const

export type LauncherNodePlatform = (typeof LAUNCHER_NODE_PLATFORMS)[number]
export type LauncherNodeArch = (typeof LAUNCHER_NODE_ARCHS)[number]
export type LauncherOs = 'darwin' | 'linux' | 'windows'
export type LauncherGoArch = 'amd64' | 'arm64'

export interface LauncherTarget {
  platform: LauncherNodePlatform
  arch: LauncherNodeArch
  os: LauncherOs
  goarch: LauncherGoArch
  file: string
}

const LAUNCHER_PLATFORMS_PATH = fileURLToPath(new URL('./launcher-platforms.json', import.meta.url))

function isLauncherNodePlatform(value: unknown): value is LauncherNodePlatform {
  return typeof value === 'string' && (LAUNCHER_NODE_PLATFORMS as readonly string[]).includes(value)
}

function isLauncherNodeArch(value: unknown): value is LauncherNodeArch {
  return typeof value === 'string' && (LAUNCHER_NODE_ARCHS as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLauncherTargets(raw: unknown): LauncherTarget[] {
  if (!isRecord(raw) || !Array.isArray(raw.targets)) {
    throw new Error(`${LAUNCHER_PLATFORMS_FILE}: targets must be an array`)
  }
  return raw.targets.map((entry, index) => {
    const location = `${LAUNCHER_PLATFORMS_FILE}: targets[${index}]`
    if (!isRecord(entry)) throw new Error(`${location} must be an object`)
    const { platform, arch, os, goarch, file } = entry
    if (!isLauncherNodePlatform(platform) || !isLauncherNodeArch(arch)) {
      throw new Error(
        `${location} has unsupported platform/arch: ${String(platform)}/${String(arch)}`,
      )
    }
    if (os !== 'darwin' && os !== 'linux' && os !== 'windows') {
      throw new Error(`${location} has unsupported os: ${String(os)}`)
    }
    if (goarch !== 'amd64' && goarch !== 'arm64') {
      throw new Error(`${location} has unsupported goarch: ${String(goarch)}`)
    }
    if (typeof file !== 'string' || !file) {
      throw new Error(`${location} has invalid file name: ${String(file)}`)
    }
    return { platform, arch, os, goarch, file }
  })
}

export const LAUNCHER_TARGETS: readonly LauncherTarget[] = parseLauncherTargets(
  JSON.parse(readFileSync(LAUNCHER_PLATFORMS_PATH, 'utf8')) as unknown,
)

export function findLauncherTarget(platform: string, arch: string): LauncherTarget | undefined {
  return LAUNCHER_TARGETS.find((target) => target.platform === platform && target.arch === arch)
}

/** 文件名规则：只看映射后的 OS 与 node 架构，Windows 加 .exe。 */
export function expectedLauncherFileName(target: Pick<LauncherTarget, 'os' | 'arch'>): string {
  return `autobrowser-${target.os}-${target.arch}${target.os === 'windows' ? '.exe' : ''}`
}

/** Bun `--target` 标识：bun-<os>-<node arch>。 */
export function bunTargetForLauncher(target: LauncherTarget): string {
  return `bun-${target.os}-${target.arch}`
}
