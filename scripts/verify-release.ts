import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describePageScriptStaleness, inspectPageScripts } from './build-page-scripts'
import { bunLauncherTargets } from './build-launcher-bun'
import { launcherTargets } from './build-launcher-go'
import { collectDocumentationPathIssues } from './lib/docs-paths'
import {
  bunTargetForLauncher,
  expectedLauncherFileName,
  LAUNCHER_NODE_ARCHS,
  LAUNCHER_NODE_PLATFORMS,
  LAUNCHER_PLATFORMS_FILE,
  LAUNCHER_TARGETS,
} from './lib/launcher-platforms'
import { launcherFileName } from './npm-postinstall.mjs'

/**
 * 发布前校验：`prepublishOnly` 先跑这里再 build。
 *
 * 这里只覆盖「构建不会因它失败的漂移」：页面脚本生成物过期（--check 的同一套检查）、
 * 启动器平台映射三处消费方不一致、文档里的源码路径已失效。任何失败都带 file:line，
 * 避免 release 时只得到一句含糊的“校验失败”。
 */
export interface ReleaseIssue {
  location: string
  message: string
}

export function formatReleaseIssue(issue: ReleaseIssue): string {
  return `${issue.location}: ${issue.message}`
}

const defaultRootDir = path.resolve(import.meta.dir, '..')

function lineContaining(rootDir: string, file: string, needles: readonly string[]): number {
  try {
    const lines = readFileSync(path.join(rootDir, file), 'utf8').split('\n')
    const index = lines.findIndex((line) => needles.every((needle) => line.includes(needle)))
    return index >= 0 ? index + 1 : 1
  } catch {
    return 1
  }
}

function launcherPlatformLocation(rootDir: string, fileName: string): string {
  const line = lineContaining(rootDir, LAUNCHER_PLATFORMS_FILE, [`"file": "${fileName}"`])
  return `${LAUNCHER_PLATFORMS_FILE}:${line}`
}

function collectLauncherPlatformIssues(rootDir: string): ReleaseIssue[] {
  const issues: ReleaseIssue[] = []
  const bunLocation = `scripts/build-launcher-bun.ts:${lineContaining(
    rootDir,
    'scripts/build-launcher-bun.ts',
    ['export function bunLauncherTargets'],
  )}`
  const goLocation = `scripts/build-launcher-go.ts:${lineContaining(
    rootDir,
    'scripts/build-launcher-go.ts',
    ['export function launcherTargets'],
  )}`
  const npmLocation = `scripts/npm-postinstall.mjs:${lineContaining(
    rootDir,
    'scripts/npm-postinstall.mjs',
    ['export function launcherFileName'],
  )}`

  const declaredKeys = LAUNCHER_TARGETS.map((target) => `${target.platform}/${target.arch}`)
  const expectedKeys = LAUNCHER_NODE_PLATFORMS.flatMap((platform) =>
    LAUNCHER_NODE_ARCHS.map((arch) => `${platform}/${arch}`),
  )
  for (const key of expectedKeys) {
    if (!declaredKeys.includes(key)) {
      issues.push({
        location: `${LAUNCHER_PLATFORMS_FILE}:1`,
        message: `启动器平台清单缺少目标 ${key}（实现的平台集合应覆盖 ${expectedKeys.join(', ')}）`,
      })
    }
  }
  for (const target of LAUNCHER_TARGETS) {
    const expectedFile = expectedLauncherFileName(target)
    if (target.file !== expectedFile) {
      issues.push({
        location: launcherPlatformLocation(rootDir, target.file),
        message:
          `启动器文件名与平台规则不一致：清单写 ${target.file}，` +
          `按 ${target.os}/${target.arch} 应为 ${expectedFile}`,
      })
    }
  }

  const expectedByName = new Map(
    LAUNCHER_TARGETS.map((target) => [
      target.file,
      { target, bunTarget: bunTargetForLauncher(target), goos: target.os, goarch: target.goarch },
    ]),
  )

  const bunTargets = bunLauncherTargets([])
  const bunByName = new Map(bunTargets.map((entry) => [entry.name, entry.target]))
  for (const [name, expected] of expectedByName) {
    const actual = bunByName.get(name)
    if (actual === undefined) {
      issues.push({
        location: bunLocation,
        message: `build-launcher-bun 缺少启动器目标 ${name}（清单声明的目标为 ${[...expectedByName.keys()].join(', ')}）`,
      })
    } else if (actual !== expected.bunTarget) {
      issues.push({
        location: bunLocation,
        message:
          `Bun 构建目标与平台清单不一致：${name} 清单应为 ${expected.bunTarget}，` +
          `实际生成 ${actual}`,
      })
    }
  }
  for (const name of bunByName.keys()) {
    if (!expectedByName.has(name)) {
      issues.push({
        location: bunLocation,
        message: `build-launcher-bun 生成了清单未声明的启动器文件名 ${name}`,
      })
    }
  }

  const goTargets = launcherTargets([])
  const goByName = new Map(goTargets.map((entry) => [entry.name, entry]))
  for (const [name, expected] of expectedByName) {
    const actual = goByName.get(name)
    if (actual === undefined) {
      issues.push({
        location: goLocation,
        message: `build-launcher-go 缺少启动器目标 ${name}`,
      })
    } else if (actual.goos !== expected.goos || actual.goarch !== expected.goarch) {
      issues.push({
        location: goLocation,
        message:
          `Go 构建目标与平台清单不一致：${name} 清单应为 ${expected.goos}/${expected.goarch}，` +
          `实际是 ${actual.goos}/${actual.goarch}`,
      })
    }
  }
  for (const name of goByName.keys()) {
    if (!expectedByName.has(name)) {
      issues.push({
        location: goLocation,
        message: `build-launcher-go 生成了清单未声明的启动器文件名 ${name}`,
      })
    }
  }

  for (const target of LAUNCHER_TARGETS) {
    const actualName = launcherFileName(target.platform, target.arch)
    if (actualName !== target.file) {
      issues.push({
        location: npmLocation,
        message:
          `npm postinstall 的平台文件名映射与清单不一致：${target.platform}/${target.arch} ` +
          `清单写 ${target.file}，实际得到 ${actualName ?? '(null)'}`,
      })
    }
  }

  return issues
}

export async function collectReleaseIssues(
  rootDir: string = defaultRootDir,
): Promise<ReleaseIssue[]> {
  const issues: ReleaseIssue[] = []

  for (const issue of await inspectPageScripts(rootDir)) {
    issues.push({
      location: `${issue.file}:${issue.line}`,
      message: describePageScriptStaleness(issue),
    })
  }

  issues.push(...collectLauncherPlatformIssues(rootDir))

  for (const issue of await collectDocumentationPathIssues(rootDir)) {
    issues.push({ location: `${issue.file}:${issue.line}`, message: issue.message })
  }

  return issues
}

if (import.meta.main) {
  const issues = await collectReleaseIssues()
  if (issues.length > 0) {
    for (const issue of issues) {
      console.error(formatReleaseIssue(issue))
    }
    console.error(`release verification failed: ${issues.length} 处不一致（见上方 file:line）`)
    process.exitCode = 1
  } else {
    console.log(
      `release verification passed: page script outputs, ${LAUNCHER_TARGETS.length} launcher targets, and documentation paths are consistent`,
    )
  }
}
