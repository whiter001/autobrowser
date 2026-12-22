import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  cleanupStaleTempFiles,
  isPortInUse,
  isValidPort,
  readJsonFile,
  writeJsonFile,
} from '../src/node/protocol.js'

describe('protocol file helpers', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map(async (dir) => {
        await rm(dir, { recursive: true, force: true })
      }),
    )
  })

  test('writes readable JSON with private file permissions', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
    tempDirs.push(tempDir)
    const filePath = path.join(tempDir, '.autobrowser', 'token')

    await writeJsonFile(filePath, { token: 'secret' })

    await expect(readJsonFile(filePath)).resolves.toEqual({ token: 'secret' })
    if (process.platform !== 'win32') {
      expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    }
  })

  test('replaces an existing JSON file repeatedly on Windows-compatible paths', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-replace-'))
    tempDirs.push(tempDir)
    const filePath = path.join(tempDir, 'state.json')

    await writeJsonFile(filePath, { version: 1 })
    await writeJsonFile(filePath, { version: 2 })
    await writeJsonFile(filePath, { version: 3 })

    await expect(readJsonFile<{ version: number } | null>(filePath, null)).resolves.toEqual({
      version: 3,
    })
  })

  test('concurrent reads during writes never observe invalid or mixed JSON', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-atomic-'))
    tempDirs.push(tempDir)
    const filePath = path.join(tempDir, '.autobrowser', 'state.json')
    // 大小交替才能暴露「直接覆盖写」：旧文件尾巴没被截掉前，读侧会读到新旧混合的内容
    const large = { version: 'large', payload: 'a'.repeat(200_000) }
    const small = { version: 'small', payload: 'b'.repeat(100) }
    await writeJsonFile(filePath, large)

    let reading = true
    let invalid = 0
    let reads = 0
    const reader = (async () => {
      while (reading) {
        try {
          const text = await readFile(filePath, 'utf8')
          reads += 1
          try {
            JSON.parse(text)
          } catch {
            invalid += 1
          }
        } catch (error) {
          // 原子替换下最多只允许目标短暂缺失（读侧按 ENOENT 走默认值兜底），不允许非法内容
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    })()

    for (let index = 0; index < 200; index += 1) {
      await writeJsonFile(filePath, index % 2 === 0 ? small : large)
    }
    reading = false
    await reader

    expect(reads).toBeGreaterThan(0)
    expect(invalid).toBe(0)
    await expect(readJsonFile(filePath)).resolves.toEqual(large)
  }, 30_000)

  test('returns the fallback when JSON content is corrupted', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
    tempDirs.push(tempDir)
    const filePath = path.join(tempDir, '.autobrowser', 'state.json')

    await Bun.write(filePath, '{bad json')

    await expect(readJsonFile(filePath, { ok: false })).resolves.toEqual({ ok: false })
  })

  test('removes stale crash-left temp files but keeps fresh ones', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
    tempDirs.push(tempDir)
    const stateDir = path.join(tempDir, '.autobrowser')
    await mkdir(stateDir, { recursive: true })

    // writeFileAtomically 的实际命名：<目标文件名>.<pid>.<uuid>.tmp（任意目标文件名）。
    const staleState = path.join(
      stateDir,
      'state.json.1234.00000000-0000-4000-8000-000000000001.tmp',
    )
    const staleToken = path.join(stateDir, 'token.1234.00000000-0000-4000-8000-000000000002.tmp')
    const staleWebdriver = path.join(
      stateDir,
      'webdriver-firefox.json.1234.00000000-0000-4000-8000-000000000003.tmp',
    )
    const fresh = path.join(stateDir, 'config.json.9999.00000000-0000-4000-8000-000000000004.tmp')
    const unrelated = path.join(stateDir, 'notes.txt')
    const plainTmp = path.join(stateDir, 'notes.tmp')
    await writeFile(staleState, '{')
    await writeFile(staleToken, '{')
    await writeFile(staleWebdriver, '{')
    await writeFile(fresh, '{')
    await writeFile(unrelated, 'keep me')
    await writeFile(plainTmp, 'keep me too')

    const hourAgo = new Date(Date.now() - 3_600_000)
    await utimes(staleState, hourAgo, hourAgo)
    await utimes(staleToken, hourAgo, hourAgo)
    await utimes(staleWebdriver, hourAgo, hourAgo)

    await cleanupStaleTempFiles(tempDir)

    await expect(access(staleState)).rejects.toThrow()
    await expect(access(staleToken)).rejects.toThrow()
    await expect(access(staleWebdriver)).rejects.toThrow()
    // 新鲜（仍在写入中）的临时文件、无关文件以及不符合 writeFileAtomically 命名的 .tmp 不应被删
    // （bun 的 access() 成功时 resolve 为 null，因此这里直接 await，缺文件会抛 ENOENT）
    await access(fresh)
    await access(unrelated)
    await access(plainTmp)
  })

  test('passes the requested mode to writeFile when creating the temp file', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
    tempDirs.push(tempDir)
    const filePath = path.join(tempDir, '.autobrowser', 'token')
    const options: Array<unknown> = []
    const originalWriteFile = fsPromises.writeFile
    const spy = spyOn(fsPromises, 'writeFile').mockImplementation(async (file, data, opts) => {
      if (String(file).endsWith('.tmp')) options.push(opts)
      await originalWriteFile(file, data, opts)
    })
    try {
      await writeJsonFile(filePath, { token: 'secret' })
    } finally {
      spy.mockRestore()
    }
    expect(options).toEqual([{ encoding: 'utf8', mode: 0o600 }])
  })

  test.skipIf(process.platform === 'win32')(
    'creates the temp file with restricted permissions before chmod runs',
    async () => {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
      tempDirs.push(tempDir)
      const filePath = path.join(tempDir, '.autobrowser', 'state.json')
      const observedModes: number[] = []
      const originalWriteFile = fsPromises.writeFile
      const spy = spyOn(fsPromises, 'writeFile').mockImplementation(async (file, data, opts) => {
        await originalWriteFile(file, data, opts)
        if (String(file).endsWith('.tmp')) {
          observedModes.push((await stat(String(file))).mode & 0o777)
        }
      })
      try {
        await writeJsonFile(filePath, { version: 1 })
      } finally {
        spy.mockRestore()
      }
      // 在 writeFile 刚完成、chmod 尚未执行时，临时文件就已经是 0o600，不存在宽权限窗口。
      expect(observedModes).toEqual([0o600])
    },
  )

  test('tolerates a missing state directory during temp cleanup', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-protocol-test-'))
    tempDirs.push(tempDir)

    await expect(cleanupStaleTempFiles(tempDir)).resolves.toBeUndefined()
  })
})

describe('protocol validation helpers', () => {
  test('validates TCP port ranges', () => {
    expect(isValidPort(1)).toBe(true)
    expect(isValidPort(65535)).toBe(true)
    expect(isValidPort(0)).toBe(false)
    expect(isValidPort(65536)).toBe(false)
    expect(isValidPort(Number.NaN)).toBe(false)
  })

  test('detects listening TCP ports even when they do not expose /status', async () => {
    const server = createServer((_request, response) => {
      response.statusCode = 404
      response.end('not autobrowser')
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })

    try {
      const address = server.address()
      if (!address || typeof address === 'string') {
        throw new Error('failed to allocate test port')
      }

      await expect(isPortInUse(address.port)).resolves.toBe(true)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error)
            return
          }

          resolve()
        })
      })
    }
  })
})
