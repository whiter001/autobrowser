import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConnectLaunchConfig } from '../src/node/config.js'
import { getConfigPath } from '../src/node/protocol.js'

const DEFAULT_EXTENSION_ID = 'bfccnpkjkbhceghimfjgnkigilidldep'
const tempDirs: string[] = []
const originalAutobrowserExtensionId = process.env.AUTOBROWSER_EXTENSION_ID
const originalAutobrowserBrowserCommand = process.env.AUTOBROWSER_BROWSER_COMMAND
const originalAutobrowserBrowserArgs = process.env.AUTOBROWSER_BROWSER_ARGS
const originalAutobrowserBrowserProxy = process.env.AUTOBROWSER_BROWSER_PROXY
const originalAutobrowserBrowserUserAgent = process.env.AUTOBROWSER_BROWSER_USER_AGENT

async function writeConfig(homeDir: string, value: unknown): Promise<void> {
  const configPath = getConfigPath(homeDir)
  await mkdir(path.dirname(configPath), { recursive: true })
  await writeFile(configPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function readConfig(homeDir: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(getConfigPath(homeDir), 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

afterEach(async () => {
  if (originalAutobrowserExtensionId === undefined) {
    delete process.env.AUTOBROWSER_EXTENSION_ID
  } else {
    process.env.AUTOBROWSER_EXTENSION_ID = originalAutobrowserExtensionId
  }

  if (originalAutobrowserBrowserCommand === undefined) {
    delete process.env.AUTOBROWSER_BROWSER_COMMAND
  } else {
    process.env.AUTOBROWSER_BROWSER_COMMAND = originalAutobrowserBrowserCommand
  }

  if (originalAutobrowserBrowserArgs === undefined) {
    delete process.env.AUTOBROWSER_BROWSER_ARGS
  } else {
    process.env.AUTOBROWSER_BROWSER_ARGS = originalAutobrowserBrowserArgs
  }

  if (originalAutobrowserBrowserProxy === undefined) {
    delete process.env.AUTOBROWSER_BROWSER_PROXY
  } else {
    process.env.AUTOBROWSER_BROWSER_PROXY = originalAutobrowserBrowserProxy
  }

  if (originalAutobrowserBrowserUserAgent === undefined) {
    delete process.env.AUTOBROWSER_BROWSER_USER_AGENT
  } else {
    process.env.AUTOBROWSER_BROWSER_USER_AGENT = originalAutobrowserBrowserUserAgent
  }

  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true })
    }),
  )
})

describe('connect launch config', () => {
  test('persists explicit extension and browser launch settings together', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    const result = await resolveConnectLaunchConfig(homeDir, {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: '  /Applications/Google Chrome  ',
      browserArgs: [' --profile-directory=Profile 1 ', '   '],
    })

    expect(result).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserConfig: {
        command: '/Applications/Google Chrome',
        args: ['--profile-directory=Profile 1'],
      },
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: '/Applications/Google Chrome',
      browserArgs: ['--profile-directory=Profile 1'],
    })
  })

  test('reuses persisted settings when no explicit overrides are provided', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    await writeConfig(homeDir, {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: ['--profile-directory=Profile 1'],
    })

    const result = await resolveConnectLaunchConfig(homeDir)

    expect(result).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserConfig: {
        command: 'chrome',
        args: ['--profile-directory=Profile 1'],
      },
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: ['--profile-directory=Profile 1'],
    })
  })

  test('keeps persisted browser args when an explicit browser command is provided', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    await writeConfig(homeDir, {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: [
        '--user-data-dir=/tmp/autobrowser-profile',
        '--load-extension=/tmp/autobrowser-extension',
      ],
    })

    const result = await resolveConnectLaunchConfig(homeDir, { browserCommand: 'msedge' })

    expect(result).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserConfig: {
        command: 'msedge',
        args: [
          '--user-data-dir=/tmp/autobrowser-profile',
          '--load-extension=/tmp/autobrowser-extension',
        ],
      },
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'msedge',
      browserArgs: [
        '--user-data-dir=/tmp/autobrowser-profile',
        '--load-extension=/tmp/autobrowser-extension',
      ],
    })
  })

  test('keeps persisted browser args when browser args are passed as an empty array', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    await writeConfig(homeDir, {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: ['--user-data-dir=/tmp/autobrowser-profile'],
    })

    const result = await resolveConnectLaunchConfig(homeDir, {
      browserCommand: 'msedge',
      browserArgs: [],
    })

    expect(result.browserConfig).toEqual({
      command: 'msedge',
      args: ['--user-data-dir=/tmp/autobrowser-profile'],
    })
  })

  test('replaces persisted browser args when explicit browser args are provided', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    await writeConfig(homeDir, {
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: ['--user-data-dir=/tmp/autobrowser-profile'],
    })

    const result = await resolveConnectLaunchConfig(homeDir, {
      browserCommand: 'chrome',
      browserArgs: [' --new-window ', '--incognito'],
    })

    expect(result.browserConfig).toEqual({
      command: 'chrome',
      args: ['--new-window', '--incognito'],
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      browserCommand: 'chrome',
      browserArgs: ['--new-window', '--incognito'],
    })
  })

  test('repairs an invalid persisted extension id without dropping browser config', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    await writeConfig(homeDir, {
      extensionId: 'invalid-extension-id',
      browserCommand: 'msedge',
      browserArgs: ['--profile-directory=Profile 1'],
    })

    const result = await resolveConnectLaunchConfig(homeDir)

    expect(result).toEqual({
      extensionId: DEFAULT_EXTENSION_ID,
      browserConfig: {
        command: 'msedge',
        args: ['--profile-directory=Profile 1'],
      },
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: DEFAULT_EXTENSION_ID,
      browserCommand: 'msedge',
      browserArgs: ['--profile-directory=Profile 1'],
    })
  })

  test('uses environment browser launch settings when no config file exists', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-config-'))
    tempDirs.push(homeDir)

    process.env.AUTOBROWSER_BROWSER_COMMAND = '/Applications/Google Chrome'
    process.env.AUTOBROWSER_BROWSER_ARGS = '["--profile-directory=Profile 1","--new-window"]'
    process.env.AUTOBROWSER_BROWSER_PROXY = 'http://127.0.0.1:8888'
    process.env.AUTOBROWSER_BROWSER_USER_AGENT = 'Autobrowser Test Agent/1.0'

    const result = await resolveConnectLaunchConfig(homeDir)

    expect(result).toEqual({
      extensionId: DEFAULT_EXTENSION_ID,
      browserConfig: {
        command: '/Applications/Google Chrome',
        args: [
          '--profile-directory=Profile 1',
          '--new-window',
          '--proxy-server=http://127.0.0.1:8888',
          '--user-agent=Autobrowser Test Agent/1.0',
        ],
      },
    })
    expect(await readConfig(homeDir)).toEqual({
      extensionId: DEFAULT_EXTENSION_ID,
      browserCommand: '/Applications/Google Chrome',
      browserArgs: [
        '--profile-directory=Profile 1',
        '--new-window',
        '--proxy-server=http://127.0.0.1:8888',
        '--user-agent=Autobrowser Test Agent/1.0',
      ],
    })
  })
})
