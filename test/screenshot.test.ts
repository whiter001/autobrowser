import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type ScreenshotArgs } from '../src/cli/parse.js'
import { resolveScreenshotOutputPath } from '../src/cli/screenshot.js'

function screenshotArgs(overrides: Partial<ScreenshotArgs> = {}): ScreenshotArgs {
  return {
    path: null,
    full: false,
    annotate: false,
    element: null,
    screenshotDir: null,
    format: 'png',
    quality: null,
    ...overrides,
  }
}

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

// 裸相对文件名只有相对 cwd 才有意义，测试内临时切换 cwd，结束后务必还原，
// 避免影响同进程内其它测试文件的相对路径行为。
async function withCwd<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = process.cwd()
  process.chdir(dir)
  try {
    return await run()
  } finally {
    process.chdir(previous)
  }
}

async function expectDirectory(dir: string): Promise<void> {
  expect((await stat(dir)).isDirectory()).toBe(true)
}

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('screenshot output path resolution', () => {
  test('writes a bare relative filename into the current directory', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-cwd-')

    await withCwd(workDir, async () => {
      const resolved = await resolveScreenshotOutputPath(screenshotArgs({ path: 'shot.png' }))

      expect(resolved).toBe('shot.png')
      await writeFile(resolved, 'payload')
      expect(await readFile(resolved, 'utf8')).toBe('payload')
    })
  })

  test('treats an explicit current-directory path as the current directory', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-dot-')

    await withCwd(workDir, async () => {
      const resolved = await resolveScreenshotOutputPath(screenshotArgs({ path: './shot.png' }))

      expect(resolved).toBe('./shot.png')
      expect(path.dirname(resolved)).toBe('.')
      await writeFile(resolved, 'payload')
      expect(await readFile(resolved, 'utf8')).toBe('payload')
    })
  })

  test('creates nested relative directories recursively', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-nested-')
    const relative = path.join('nested', 'deep', 'shot.png')

    await withCwd(workDir, async () => {
      const resolved = await resolveScreenshotOutputPath(screenshotArgs({ path: relative }))

      expect(resolved).toBe(relative)
      await expectDirectory(path.join(workDir, 'nested', 'deep'))
      await writeFile(resolved, 'payload')
      expect(await readFile(path.join(workDir, relative), 'utf8')).toBe('payload')
    })
  })

  test('creates nested absolute directories recursively', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-absolute-')
    const target = path.join(workDir, 'shots', 'nested', 'shot.jpeg')

    const resolved = await resolveScreenshotOutputPath(screenshotArgs({ path: target }))

    expect(resolved).toBe(target)
    await expectDirectory(path.dirname(target))
    await writeFile(resolved, 'payload')
    expect(await readFile(target, 'utf8')).toBe('payload')
  })

  test('reuses an already existing target directory', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-existing-')
    const target = path.join(workDir, 'shot.png')

    expect(await resolveScreenshotOutputPath(screenshotArgs({ path: target }))).toBe(target)
    expect(await resolveScreenshotOutputPath(screenshotArgs({ path: target }))).toBe(target)
  })

  test('falls back to a timestamped temp file when no path is given', async () => {
    const resolved = await resolveScreenshotOutputPath(screenshotArgs())
    tempDirs.push(path.dirname(resolved))

    expect(path.basename(resolved)).toMatch(/^screenshot-.+\.png$/)
    await expectDirectory(path.dirname(resolved))
  })

  test('uses the jpeg extension in the temp fallback for jpeg format', async () => {
    const resolved = await resolveScreenshotOutputPath(screenshotArgs({ format: 'jpeg' }))
    tempDirs.push(path.dirname(resolved))

    expect(path.basename(resolved)).toMatch(/^screenshot-.+\.jpeg$/)
    await expectDirectory(path.dirname(resolved))
  })

  test('creates an explicit screenshotDir recursively', async () => {
    const workDir = await makeTempDir('autobrowser-screenshot-dir-')
    const screenshotDir = path.join(workDir, 'exports', 'nested')

    const resolved = await resolveScreenshotOutputPath(screenshotArgs({ screenshotDir }))

    expect(path.dirname(resolved)).toBe(screenshotDir)
    expect(path.basename(resolved)).toMatch(/^screenshot-.+\.png$/)
    await expectDirectory(screenshotDir)
  })
})
