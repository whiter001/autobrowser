import path from 'node:path'
import type { BuildInfo } from '../core/build-info.js'
import { readBuildInfoFile } from '../node/build-info.js'

export { compareBuilds, normalizeBuildInfo } from '../core/build-info.js'
export type CliBuildInfo = BuildInfo

/** 普通 dist/npm 安装在 CLI 同目录放置 build-info.json，standalone AOT 使用可执行文件内嵌资产；`bun src/cli.ts` 开发直跑缺失时字段全部为 null */
const BUILD_INFO_PATH = path.join(import.meta.dir, 'build-info.json')

let cached: Promise<CliBuildInfo> | null = null

/**
 * 读取 CLI 构建信息：只用于诊断（版本错配、"扩展是不是没重载"），
 * 不参与能力协商；读取失败一律退化为 null，不能因为诊断信息缺失让命令失败。
 */
export async function readCliBuildInfo(): Promise<CliBuildInfo> {
  cached ??= readBuildInfoFile(BUILD_INFO_PATH)
  return await cached
}
