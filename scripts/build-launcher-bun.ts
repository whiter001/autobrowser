import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launcherLdflags } from './build-launcher-go'
import { assertBunSupportsAot } from './lib/bun-version'
import {
  bunTargetForLauncher,
  findLauncherTarget,
  LAUNCHER_NODE_ARCHS,
  LAUNCHER_TARGETS,
} from './lib/launcher-platforms'

const execFileAsync = promisify(execFile)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

type BunLauncherTarget = { name: string; target: string }

type BunLauncherBuildOptions = {
  entrypoint: string
  outfile: string
  target?: string
  bunPath?: string
  distEntry?: string
}

type BunStandaloneBuildOptions = {
  entrypoint: string
  outfile: string
  target?: string
}

export function bunLauncherTargets(
  args: string[],
  platform: string = process.platform,
  arch: string = process.arch,
): BunLauncherTarget[] {
  const flags = args.filter((arg) => arg !== '--')
  if (flags.some((arg) => arg !== '--current')) {
    throw new Error('Usage: bun run build:launcher [-- --current]')
  }
  if (!(LAUNCHER_NODE_ARCHS as readonly string[]).includes(arch)) {
    throw new Error(`Unsupported launcher platform: ${platform}/${arch}`)
  }
  const selected = flags.includes('--current')
    ? [findLauncherTarget(platform, arch)]
    : LAUNCHER_TARGETS
  if (selected.some((target) => target === undefined)) {
    throw new Error(`Unsupported launcher platform: ${platform}/${arch}`)
  }
  return selected.map((target) => {
    const launcher = target!
    return { target: bunTargetForLauncher(launcher), name: launcher.file }
  })
}

export function bunLauncherBuildArgs(options: BunLauncherBuildOptions): string[] {
  const args = [
    'build',
    options.entrypoint,
    '--compile',
    '--aot',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    '--outfile',
    options.outfile,
  ]
  if (options.target) args.push('--target', options.target)
  if (options.bunPath) {
    args.push('--define', `AUTOBROWSER_DEFAULT_BUN_PATH=${JSON.stringify(options.bunPath)}`)
  }
  if (options.distEntry) {
    args.push('--define', `AUTOBROWSER_DEFAULT_DIST_ENTRY=${JSON.stringify(options.distEntry)}`)
  }
  return args
}

export function bunStandaloneBuildArgs(options: BunStandaloneBuildOptions): string[] {
  const args = bunLauncherBuildArgs({
    entrypoint: options.entrypoint,
    outfile: options.outfile,
    ...(options.target ? { target: options.target } : {}),
  })
  args.push(
    '--define',
    'AUTOBROWSER_STANDALONE=true',
    '--asset',
    'dist/build-info.json',
    '--asset',
    '.agents/skills/autobrowser',
  )
  return args
}

async function buildGoFallback(target: BunLauncherTarget, output: string): Promise<void> {
  const match = /^bun-(darwin|linux|windows)-(x64|arm64)$/.exec(target.target)
  if (!match) throw new Error(`Unsupported Go fallback target: ${target.target}`)
  await execFileAsync(
    'go',
    ['build', '-trimpath', '-ldflags', launcherLdflags(), '-o', output, '.'],
    {
      cwd: path.join(rootDir, 'scripts/launcher-go'),
      env: {
        ...process.env,
        CGO_ENABLED: '0',
        GOOS: match[1]!,
        GOARCH: match[2] === 'x64' ? 'amd64' : 'arm64',
      },
    },
  )
  console.log(`Go fallback launcher built (Bun AOT cannot cross-compile): ${output}`)
}

async function buildLaunchers(args: string[]): Promise<void> {
  const targets = bunLauncherTargets(args)
  const currentTarget = bunLauncherTargets(['--current'])[0]!
  const needsGo = targets.some((target) => target.target !== currentTarget.target)
  if (needsGo) {
    try {
      await execFileAsync('go', ['version'])
    } catch {
      throw new Error(
        'Bun AOT cannot cross-compile. Install Go for non-host fallback targets, or use --current / build on each target host.',
      )
    }
  }
  const outDir = path.join(rootDir, 'launchers')
  await mkdir(outDir, { recursive: true })
  for (const target of targets) {
    const output = path.join(outDir, target.name)
    if (target.target !== currentTarget.target) {
      await buildGoFallback(target, output)
      continue
    }
    // 本机目标走 Bun AOT：老 Bun 会静默忽略 --aot，产出没有 AOT 的启动器。
    assertBunSupportsAot()
    await execFileAsync(
      process.execPath,
      bunLauncherBuildArgs({
        entrypoint: path.join(rootDir, 'scripts', 'launcher-bun.ts'),
        outfile: output,
        target: target.target,
      }),
      { cwd: rootDir },
    )
    console.log(`Bun AOT launcher built: ${output}`)
  }
}

if (import.meta.main) {
  try {
    await buildLaunchers(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
