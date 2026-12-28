import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeBuildInfo, type BuildInfo } from '../core/build-info.js'

/** 读取 build-info.json；缺失或格式损坏一律退化为全 null，诊断信息不能让命令失败。 */
export async function readBuildInfoFile(filePath: string): Promise<BuildInfo> {
  try {
    return normalizeBuildInfo(JSON.parse(await readFile(filePath, 'utf8')))
  } catch {
    return { version: null, commit: null, buildTime: null }
  }
}

let cached: Promise<BuildInfo> | null = null

/**
 * 当前 relay 进程的构建信息。运行中的 relay 代码就是进程启动时加载的那份，
 * 进程内只读一次即可；打包进 dist/autobrowser.js 后 import.meta.dir 即 dist/，
 * 与 CLI 读取 build-info.json 的路径一致。
 */
export async function readRuntimeBuildInfo(): Promise<BuildInfo> {
  cached ??= readBuildInfoFile(path.join(import.meta.dir, 'build-info.json'))
  return await cached
}
