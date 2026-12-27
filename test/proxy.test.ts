import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec/index.js'
import { createProxyCommandHandler } from '../extension/background/command-router-proxy.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import {
  createProxyDomain,
  type ProxyDomain,
  type ProxyDomainApi,
} from '../extension/background/proxy.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

type FakeSettings = Awaited<ReturnType<ProxyDomainApi['getSettings']>>

function makeSettings(
  value: Partial<chrome.proxy.ProxyConfig>,
  levelOfControl = 'controllable_by_this_extension',
): FakeSettings {
  return { value: stub<chrome.proxy.ProxyConfig>(value), levelOfControl }
}

function makeExtension(partial: {
  id: string
  name?: string
  version?: string
  enabled?: boolean
  permissions?: string[]
}): chrome.management.ExtensionInfo {
  return stub<chrome.management.ExtensionInfo>({
    id: partial.id,
    ...(partial.name !== undefined ? { name: partial.name } : {}),
    ...(partial.version !== undefined ? { version: partial.version } : {}),
    enabled: partial.enabled ?? true,
    permissions: partial.permissions ?? [],
  })
}

function createFakeApi(options: {
  settings: FakeSettings | (() => Promise<FakeSettings>)
  extensions?:
    | chrome.management.ExtensionInfo[]
    | (() => Promise<chrome.management.ExtensionInfo[]>)
}): ProxyDomainApi {
  return {
    getSettings: async () =>
      typeof options.settings === 'function' ? await options.settings() : options.settings,
    getAllExtensions: async () => {
      if (options.extensions === undefined) return []
      return typeof options.extensions === 'function'
        ? await options.extensions()
        : options.extensions
    },
  }
}

function hasUndefinedValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUndefinedValue)
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasUndefinedValue)
  }
  return value === undefined
}

function captureValidationError(command: string, args: unknown) {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error(`expected validateCommandArgs(${command}) to throw`)
}

describe('proxy domain (read-only)', () => {
  test('fixed_servers 摘要包含 singleProxy/bypassList，缺省字段补 null 且不含 undefined', async () => {
    const settings = makeSettings(
      {
        mode: 'fixed_servers',
        rules: {
          singleProxy: { host: 'proxy.example', port: 8080 },
          proxyForHttp: { host: 'http-proxy.example', port: 3128, scheme: 'https' },
          fallbackProxy: { host: 'fallback.example', scheme: 'socks5' },
          bypassList: ['localhost', '*.internal.example'],
        },
      },
      'controllable_by_this_extension',
    )
    const domain = createProxyDomain(createFakeApi({ settings }))

    const result = await domain.get()

    expect(result.levelOfControl).toBe('controllable_by_this_extension')
    expect(result.mode).toBe('fixed_servers')
    expect(result.hasRules).toBe(true)
    expect(result.rules).toEqual({
      singleProxy: { host: 'proxy.example', port: 8080, scheme: 'http' },
      proxyForHttp: { host: 'http-proxy.example', port: 3128, scheme: 'https' },
      fallbackProxy: { host: 'fallback.example', port: null, scheme: 'socks5' },
      bypassList: ['localhost', '*.internal.example'],
    })
    expect(result.rules).not.toHaveProperty('proxyForHttps')
    expect(result.pacScript).toBeNull()
    expect(result.proxyCapableExtensions).toEqual([])
    expect(hasUndefinedValue(result)).toBe(false)
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  test('只有 proxyForFtp 时 hasRules 为 true、摘要正确且无 undefined 值键', async () => {
    const settings = makeSettings(
      {
        mode: 'fixed_servers',
        rules: { proxyForFtp: { host: 'ftp-proxy.local', port: 2121, scheme: 'http' } },
      },
      'controllable_by_this_extension',
    )
    const domain = createProxyDomain(createFakeApi({ settings }))

    const result = await domain.get()

    expect(result.hasRules).toBe(true)
    expect(result.rules).toEqual({
      proxyForFtp: { host: 'ftp-proxy.local', port: 2121, scheme: 'http' },
    })
    expect(hasUndefinedValue(result)).toBe(false)
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  })

  test('pac_script 只返回摘要，不回显 PAC 源码内容', async () => {
    const pacData =
      'function FindProxyForURL(url, host) { /* SECRET_PAC_MARKER */ return "DIRECT"; }' +
      'x'.repeat(5000)
    const settings = makeSettings(
      {
        mode: 'pac_script',
        pacScript: { url: 'https://pac.example/proxy.pac', data: pacData, mandatory: true },
      },
      'controlled_by_other_extensions',
    )
    const domain = createProxyDomain(createFakeApi({ settings }))

    const result = await domain.get()

    expect(result.mode).toBe('pac_script')
    expect(result.hasRules).toBe(false)
    expect(result.rules).toBeNull()
    expect(result.pacScript).toEqual({
      url: 'https://pac.example/proxy.pac',
      hasData: true,
      dataLength: pacData.length,
      mandatory: true,
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('SECRET_PAC_MARKER')
    expect(serialized).not.toContain(pacData)
  })

  test('proxyCapableExtensions 只含已启用、声明 proxy 权限且排除 selfId 的扩展', async () => {
    const settings = makeSettings({ mode: 'system' })
    const api = createFakeApi({
      settings,
      extensions: [
        makeExtension({
          id: 'self-ext',
          name: 'autobrowser bridge',
          version: '0.1.7',
          enabled: true,
          permissions: ['proxy'],
        }),
        makeExtension({
          id: 'other-enabled',
          name: 'Proxy Switchy',
          version: '1.0.0',
          enabled: true,
          permissions: ['storage', 'proxy'],
        }),
        makeExtension({
          id: 'disabled-ext',
          name: 'Disabled Proxy',
          version: '2.0.0',
          enabled: false,
          permissions: ['proxy'],
        }),
        makeExtension({
          id: 'no-permission',
          name: 'No Proxy Permission',
          version: '3.0.0',
          enabled: true,
          permissions: ['tabs'],
        }),
        makeExtension({ id: 'no-meta', enabled: true, permissions: ['proxy'] }),
      ],
    })
    const domain = createProxyDomain(api, { selfId: 'self-ext' })

    const result = await domain.get()

    expect(result.proxyCapableExtensions).toEqual([
      { id: 'other-enabled', name: 'Proxy Switchy', version: '1.0.0', enabled: true },
      { id: 'no-meta', name: '', version: '', enabled: true },
    ])
  })

  test('注入 fake root 时从 runtime.id 识别自身并排除，不碰全局 chrome', async () => {
    const settings = makeSettings({ mode: 'system' })
    const root = {
      runtime: { id: 'self-ext' },
      proxy: { settings: { get: async () => settings } },
      management: {
        getAll: async () => [
          makeExtension({ id: 'self-ext', name: 'self', enabled: true, permissions: ['proxy'] }),
          makeExtension({ id: 'other', name: 'other', enabled: true, permissions: ['proxy'] }),
        ],
      },
    }
    const domain = createProxyDomain(undefined, { root })

    const result = await domain.get()

    expect(result.proxyCapableExtensions).toEqual([
      { id: 'other', name: 'other', version: '', enabled: true },
    ])
  })

  test('getAllExtensions 失败时主结果仍成功且 proxyCapableExtensions 为 null', async () => {
    const settings = makeSettings({ mode: 'direct' })
    const api = createFakeApi({
      settings,
      extensions: async () => {
        throw new Error('management unavailable')
      },
    })

    const result = await createProxyDomain(api, { selfId: 'self-ext' }).get()

    expect(result.mode).toBe('direct')
    expect(result.proxyCapableExtensions).toBeNull()
    expect(result.note.length).toBeGreaterThan(0)
  })

  test('四种 levelOfControl 的 note 分支各不相同', async () => {
    const cases: Array<[string, string]> = [
      ['controlled_by_other_extensions', 'another extension'],
      ['controlled_by_this_extension', 'never writes proxy settings'],
      ['not_controllable', 'not controllable'],
      ['controllable_by_this_extension', 'only reads them'],
    ]
    const notes = new Set<string>()
    for (const [levelOfControl, expected] of cases) {
      const settings = makeSettings({ mode: 'system' }, levelOfControl)
      const result = await createProxyDomain(createFakeApi({ settings })).get()
      expect(result.levelOfControl).toBe(levelOfControl)
      expect(result.note).toContain(expected)
      notes.add(result.note)
    }
    expect(notes.size).toBe(cases.length)
  })

  test('缺少 proxy API 时报 PROXY_UNAVAILABLE，不误报读取失败', async () => {
    const emptyRoot = createProxyDomain(undefined, { root: {} })
    await expect(emptyRoot.get()).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' })

    const brokenRoot = createProxyDomain(undefined, {
      root: { proxy: { settings: { get: 'not-a-function' } } },
    })
    await expect(brokenRoot.get()).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' })
  })

  test('底层 reject 普通 Error 时报 PROXY_READ_FAILED 且 details.reason 为字符串', async () => {
    const api = createFakeApi({
      settings: async () => {
        throw new Error('boom')
      },
    })
    let caught: { code?: string; details?: Record<string, unknown> } | undefined
    try {
      await createProxyDomain(api).get()
    } catch (error) {
      caught = error as { code?: string; details?: Record<string, unknown> }
    }
    expect(caught?.code).toBe('PROXY_READ_FAILED')
    expect(typeof caught?.details?.['reason']).toBe('string')
    expect(caught?.details?.['reason']).toBe('boom')
  })

  test('已有 code 的错误原样透出；settings 形状异常报 PROXY_READ_FAILED', async () => {
    const coded = Object.assign(new Error('proxy api missing'), { code: 'PROXY_UNAVAILABLE' })
    const codedApi = createFakeApi({
      settings: async () => {
        throw coded
      },
    })
    await expect(createProxyDomain(codedApi).get()).rejects.toMatchObject({
      code: 'PROXY_UNAVAILABLE',
      message: 'proxy api missing',
    })

    const malformedApi: ProxyDomainApi = {
      getSettings: async () =>
        ({ levelOfControl: 'controllable_by_this_extension' }) as unknown as FakeSettings,
      getAllExtensions: async () => [],
    }
    await expect(createProxyDomain(malformedApi).get()).rejects.toMatchObject({
      code: 'PROXY_READ_FAILED',
      details: { reason: 'unexpected proxy settings shape' },
    })
  })
})

describe('proxy handler', () => {
  test('只接受 action=get；空 scope.action 时从 args 兜底，其它 action 报 INVALID_COMMAND_ARGS', async () => {
    const expected = await createProxyDomain(
      createFakeApi({ settings: makeSettings({ mode: 'system' }) }),
    ).get()
    const proxy: ProxyDomain = { get: async () => expected }
    const { handleProxyCommand } = createProxyCommandHandler({ proxy })

    const scope = stub<CommandRunScope>({
      command: 'proxy',
      action: '',
      args: { action: 'get' },
    })
    await expect(handleProxyCommand(scope)).resolves.toEqual(expected)

    const badScope = stub<CommandRunScope>({
      command: 'proxy',
      action: 'set',
      args: { action: 'set' },
    })
    await expect(handleProxyCommand(badScope)).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
    })
  })

  test('scope.action 与 args.action 不一致或 args 带写代理字段时拒绝且不调用 domain', async () => {
    let getCalls = 0
    const proxy: ProxyDomain = {
      get: async () => {
        getCalls += 1
        throw new Error('proxy.get should not be called')
      },
    }
    const { handleProxyCommand } = createProxyCommandHandler({ proxy })
    const cases: Array<{ action: string; args: Record<string, unknown> }> = [
      { action: 'get', args: { action: 'set' } },
      { action: '', args: { action: 'get', value: { mode: 'direct' } } },
      { action: 'set', args: { action: 'get' } },
    ]
    for (const entry of cases) {
      const scope = stub<CommandRunScope>({
        command: 'proxy',
        action: entry.action,
        args: entry.args,
      })
      await expect(handleProxyCommand(scope)).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }
    expect(getCalls).toBe(0)
  })
})

describe('proxy protocol validation', () => {
  test('只接受 { action: "get" }，拒绝 set 与任何写代理字段', () => {
    expect(() => validateCommandArgs('proxy', { action: 'get' })).not.toThrow()

    for (const args of [
      {},
      { action: 'set' },
      { action: 'get', value: { mode: 'direct' } },
      { action: 'get', mode: 'system' },
      { action: 'get', rules: { singleProxy: { host: 'proxy.example' } } },
    ]) {
      const error = captureValidationError('proxy', args)
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
    }
  })
})

describe('cli proxy command', () => {
  test('裸 proxy 与 proxy get 都下发 action=get', async () => {
    for (const argv of [['proxy'], ['proxy', 'get']]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'proxy',
        args: { action: 'get' },
      })
    }
  })

  test('proxy set 与多余参数下发失败、非 0 退出且不发请求', async () => {
    for (const argv of [
      ['proxy', 'set'],
      ['proxy', 'get', '--mode', 'direct'],
      ['proxy', 'get', 'extra'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).not.toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      const error = cliErrorPayload(result.stdout).error
      expect(error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('proxy --help 与 proxy get --help 打印帮助且不发请求', async () => {
    const bare = await runCli(['proxy', '--help'])
    expect(bare.exitCode).toBe(0)
    expect(bare.fetchCalls).toHaveLength(0)
    expect(bare.stdout).toContain('只读查看浏览器当前代理配置与控制权归属')
    expect(bare.stdout).toContain('autobrowser proxy [get]')

    const action = await runCli(['proxy', 'get', '--help'])
    expect(action.exitCode).toBe(0)
    expect(action.fetchCalls).toHaveLength(0)
    expect(action.stdout).toContain('读取当前代理模式、规则摘要、PAC 摘要与 levelOfControl')
    expect(action.stdout).toContain('autobrowser proxy get')
  })
})
