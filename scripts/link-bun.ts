import { access, chmod, rename, rm, symlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { bunLauncherBuildArgs, bunStandaloneBuildArgs } from './build-launcher-bun'
import { currentBuildEnv, launcherLdflags } from './build-launcher-go'
import { assertBunSupportsAot } from './lib/bun-version'
import { resolveLinkBunMode, type LinkBunMode } from './lib/link-bun-mode'

const execFileAsync = promisify(execFile)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')
const distEntry = path.join(rootDir, 'dist', 'autobrowser.js')
const args = process.argv.slice(2).filter((arg) => arg !== '--')

const MODE_LABELS: Record<LinkBunMode, string> = {
  js: 'Bun + JS symlink',
  aot: 'Bun AOT standalone',
  go: 'Go fallback',
  launcher: 'Bun + JS launcher',
}

function resolveModeOrExit(): LinkBunMode {
  try {
    return resolveLinkBunMode(args, os.platform())
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

const mode = resolveModeOrExit()

const bunPath = Bun.which('bun')
if (!bunPath) {
  console.error('bun executable not found on PATH')
  process.exit(1)
}

try {
  await access(distEntry)
} catch {
  console.error(`Missing build artifact: ${distEntry}`)
  console.error('Run `bun run build:cli` first.')
  process.exit(1)
}

const isWindows = os.platform() === 'win32'
const bunDir = path.dirname(bunPath)
// JS symlink 和 Go fallback 不经过 Bun AOT，只有 AOT/native launcher 构建需要 Bun 1.5+。
if (mode === 'aot' || mode === 'launcher') {
  try {
    assertBunSupportsAot()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
const targetPath = path.join(bunDir, isWindows ? 'autobrowser.exe' : 'autobrowser')
// 先写同目录临时文件再 rename，避免覆盖正在运行的入口时留下半个文件。
const tempPath = path.join(bunDir, `.autobrowser-link-${process.pid}${isWindows ? '.exe' : ''}`)

try {
  try {
    switch (mode) {
      case 'go':
        await execFileAsync(
          'go',
          [
            'build',
            '-trimpath',
            '-ldflags',
            launcherLdflags({ bunPath, distEntry }),
            '-o',
            tempPath,
            '.',
          ],
          {
            cwd: path.join(rootDir, 'scripts', 'launcher-go'),
            // 显式指定宿主目标，避免外部 GOOS/GOARCH 交叉编译设置产出非本机二进制。
            env: { ...process.env, ...currentBuildEnv() },
          },
        )
        break
      case 'aot':
        await execFileAsync(
          process.execPath,
          bunStandaloneBuildArgs({
            entrypoint: distEntry,
            outfile: tempPath,
          }),
          { cwd: rootDir },
        )
        break
      case 'launcher':
        await execFileAsync(
          process.execPath,
          bunLauncherBuildArgs({
            entrypoint: path.join(rootDir, 'scripts', 'launcher-bun.ts'),
            outfile: tempPath,
            bunPath,
            distEntry,
          }),
          { cwd: rootDir },
        )
        break
      case 'js':
        await symlink(distEntry, tempPath)
        break
    }
  } catch (error) {
    if (mode === 'go') {
      console.error(
        'Go fallback build failed. Install Go and add go to PATH, or rerun `bun run link:bun` without --go.',
      )
    }
    throw error
  }
  if (mode !== 'js') {
    await chmod(tempPath, 0o755)
  }
  try {
    await rename(tempPath, targetPath)
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
    if (isWindows && mode !== 'js' && (code === 'EPERM' || code === 'EBUSY')) {
      throw new Error(
        `Cannot replace ${targetPath} (${code}): Windows locks a running autobrowser.exe, such as a standalone relay. ` +
          'Run `autobrowser server stop` first (this stops local default/related autobrowser relays and affects workspaces using them), ' +
          'wait for it to exit, rerun `bun run link:bun`, then restore the relay with your original command.',
        { cause: error },
      )
    }
    throw error
  }
} finally {
  await rm(tempPath, { force: true })
}

if (isWindows) {
  // 旧的无扩展名 sh 入口和 .cmd 会让调用方继续走 shell 路径，链接时一并清理。
  await rm(path.join(bunDir, 'autobrowser'), { force: true })
  await rm(path.join(bunDir, 'autobrowser.cmd'), { force: true })
}

console.log(`Linked autobrowser (${MODE_LABELS[mode]}) ->\n  ${targetPath}`)
