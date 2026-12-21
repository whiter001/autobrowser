import { describe, expect, test } from 'bun:test'
import { bunLauncherTargets } from '../scripts/build-launcher-bun'
import { launcherTargets } from '../scripts/build-launcher-go'
import {
  bunTargetForLauncher,
  expectedLauncherFileName,
  LAUNCHER_NODE_ARCHS,
  LAUNCHER_NODE_PLATFORMS,
  LAUNCHER_TARGETS,
} from '../scripts/lib/launcher-platforms'
import { launcherFileName } from '../scripts/npm-postinstall.mjs'

/**
 * 启动器平台/文件名映射的三处消费方（Bun AOT、Go 备选、npm postinstall）必须与
 * scripts/lib/launcher-platforms.json 这份单一真源逐项一致；否则只改一处就会出现
 * 发布包少文件或安装到不存在的启动器名。
 */
describe('launcher platform mapping consistency', () => {
  test('shared manifest declares every node platform/arch pair with the naming rule applied', () => {
    const expectedPairs = LAUNCHER_NODE_PLATFORMS.flatMap((platform) =>
      LAUNCHER_NODE_ARCHS.map((arch) => `${platform}/${arch}`),
    )
    expect(LAUNCHER_TARGETS.map((target) => `${target.platform}/${target.arch}`).sort()).toEqual(
      [...expectedPairs].sort(),
    )
    for (const target of LAUNCHER_TARGETS) {
      expect(target.file).toBe(expectedLauncherFileName(target))
      const expectedOs = ({ darwin: 'darwin', linux: 'linux', win32: 'windows' } as const)[
        target.platform
      ]
      expect(target.os).toBe(expectedOs)
      expect(target.goarch).toBe(target.arch === 'x64' ? 'amd64' : 'arm64')
    }
  })

  test('Bun, Go and npm postinstall all derive the same target set and file names', () => {
    const expectedNames = LAUNCHER_TARGETS.map((target) => target.file)
    const expectedBunTargets = LAUNCHER_TARGETS.map(bunTargetForLauncher)

    const bun = bunLauncherTargets([])
    const go = launcherTargets([])

    expect(bun.map((target) => target.name)).toEqual(expectedNames)
    expect(bun.map((target) => target.target)).toEqual(expectedBunTargets)
    expect(go.map((target) => target.name)).toEqual(expectedNames)
    expect(
      LAUNCHER_TARGETS.map((target) => launcherFileName(target.platform, target.arch)),
    ).toEqual(expectedNames)
  })

  test('--current resolution picks the matching target in all three places', () => {
    for (const target of LAUNCHER_TARGETS) {
      expect(bunLauncherTargets(['--current'], target.platform, target.arch)).toEqual([
        { name: target.file, target: bunTargetForLauncher(target) },
      ])
      expect(launcherTargets(['--current'], target.platform, target.arch)).toEqual([
        { goos: target.os, goarch: target.goarch, name: target.file },
      ])
      expect(launcherFileName(target.platform, target.arch)).toBe(target.file)
    }
  })

  test('unsupported platform/arch combinations are rejected by every consumer', () => {
    expect(() => bunLauncherTargets(['--current'], 'freebsd', 'x64')).toThrow('Unsupported')
    expect(() => bunLauncherTargets([], 'linux', 'ia32')).toThrow('Unsupported')
    expect(() => launcherTargets(['--current'], 'freebsd', 'x64')).toThrow('Unsupported')
    expect(() => launcherTargets(['--current'], 'linux', 'ia32')).toThrow('Unsupported')
    expect(launcherFileName('freebsd', 'x64')).toBeNull()
    expect(launcherFileName('linux', 'ia32')).toBeNull()
  })
})
