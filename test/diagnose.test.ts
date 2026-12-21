import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  COMMAND_CATALOG,
  commandSupportsTabTarget,
  getCommandDescriptor,
} from '../src/core/command-catalog.js'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { utf8ByteLength } from '../src/core/text.js'
import {
  DIAGNOSE_COMMAND_NOT_FOUND,
  DIAGNOSE_MAX_REPORT_BYTES,
  DIAGNOSE_MAX_SHORT_TEXT_LENGTH,
  DIAGNOSE_MAX_TEXT_LENGTH,
  DIAGNOSE_MAX_URL_LENGTH,
  DIAGNOSE_MAX_WORKSPACE_LENGTH,
  mapDiagnoseCause,
  sanitizeDiagnoseUrl,
  truncateDiagnoseText,
  withDiagnosePointer,
} from '../src/core/diagnose.js'
import { createRuntime } from '../src/node/runtime.js'
import { createStaleTabHandleError } from '../extension/background/targeting.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { stub } from './test-doubles.js'

interface DiagnoseReport {
  command: Record<string, unknown>
  atFailure: {
    window: { start: string; end: string }
    actions: Array<Record<string, unknown>>
    consoleErrors: Array<Record<string, unknown>>
    pageErrors: Array<Record<string, unknown>>
    networkErrors: Array<Record<string, unknown>>
  }
  current: Record<string, unknown>
  truncated: Record<string, unknown>
}

const TAB_LIST = [
  {
    id: 1,
    handle: 't1',
    title: 'Example page',
    url: 'https://example.com/app?token=secret#section',
    active: true,
    pinned: false,
    status: 'complete',
    windowId: 1,
  },
]

/** 扩展侧的网络缓冲在最小 router 里不存在，diagnose 需要它来取失败请求。 */
function attachNetworkBuffer(state: unknown, requests: Array<Record<string, unknown>>): void {
  ;(state as { network: { requests: Array<Record<string, unknown>> } }).network = { requests }
}

describe('diagnose 命令目录与参数校验', () => {
  test('diagnose 是控制面命令：不接受 tab 目标', () => {
    const descriptor = getCommandDescriptor('diagnose')
    expect(descriptor).toBeDefined()
    expect(descriptor?.supportsTabTarget).toBeUndefined()
    expect(commandSupportsTabTarget('diagnose')).toBe(false)
    expect(COMMAND_CATALOG.map((entry) => entry.name)).toContain('diagnose')
  })

  test('只接受一个非空 commandId', () => {
    expect(() => validateCommandArgs('diagnose', { commandId: 'cmd_1' })).not.toThrow()
    expect(() => validateCommandArgs('diagnose', {})).toThrow(/commandId/)
    expect(() => validateCommandArgs('diagnose', { commandId: '  ' })).toThrow(/commandId/)
    expect(() => validateCommandArgs('diagnose', { commandId: 42 })).toThrow(/commandId/)
  })

  test('拒绝 tab 目标、参数透传与任何未知字段', () => {
    for (const args of [
      { commandId: 'cmd_1', tabId: 1 },
      { commandId: 'cmd_1', handle: 't1' },
      { commandId: 'cmd_1', frame: 'top' },
      { commandId: 'cmd_1', args: { script: 'document.cookie' } },
      { commandId: 'cmd_1', headers: { authorization: 'Bearer x' } },
      { commandId: 'cmd_1', body: 'x' },
      { commandId: 'cmd_1', selector: '#pay' },
      { commandId: 'cmd_1', responseFormat: 'detailed' },
    ]) {
      expect(() => validateCommandArgs('diagnose', args)).toThrow(/unexpected argument/)
    }
  })

  test('放行控制面内部字段，正常的 CLI 请求不受影响', () => {
    expect(() =>
      validateCommandArgs('diagnose', { commandId: 'cmd_1', workspace: 'ai-a' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('diagnose', { commandId: 'cmd_1', workspace: 'ai-a', autoAttach: false }),
    ).not.toThrow()
  })
})

describe('diagnose CLI 路由', () => {
  test('把命令 id 原样发给 relay 的根级 diagnose 命令', async () => {
    const result = await runCli(['diagnose', 'cmd_1'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'diagnose',
      args: { commandId: 'cmd_1' },
    })
  })

  test('缺少命令 id、多余参数与未知旗标都是用法错误', async () => {
    for (const argv of [
      ['diagnose'],
      ['diagnose', 'cmd_1', 'cmd_2'],
      ['diagnose', 'cmd_1', '--verbose'],
      ['diagnose', '--output'],
    ]) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('--output 把完整诊断写进文件，stdout 只回摘要', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-diagnose-'))
    const outputPath = path.join(dir, 'diagnose.json')
    const diagnostics = {
      command: { id: 'cmd_1', command: 'click', state: 'failed' },
      atFailure: { actions: [], consoleErrors: [], pageErrors: [], networkErrors: [] },
      current: { available: true, tabId: 1 },
      truncated: { actions: false, consoleErrors: false, pageErrors: false, networkErrors: false },
    }

    const result = await runCli(['diagnose', 'cmd_1', '--output', outputPath], {
      ok: true,
      result: diagnostics,
    })

    expect(result.exitCode).toBe(0)
    const stdout = JSON.parse(result.stdout)
    expect(stdout.ok).toBe(true)
    expect(stdout.result).toMatchObject({
      path: outputPath,
      format: 'json',
      commandId: 'cmd_1',
    })
    expect(stdout.result.bytes).toBeGreaterThan(0)
    // stdout 只是摘要，不重复整份诊断
    expect(result.stdout).not.toContain('atFailure')

    const content = await readFile(outputPath, 'utf8')
    expect(JSON.parse(content)).toEqual(diagnostics)
    // 2 空格缩进
    expect(content).toContain('\n  "command": {')
    expect(Buffer.byteLength(content, 'utf8')).toBe(stdout.result.bytes)
  })

  test('诊断失败时不落盘', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-diagnose-fail-'))
    const outputPath = path.join(dir, 'diagnose.json')

    const result = await runCli(['diagnose', 'cmd_missing', '--output', outputPath], {
      ok: false,
      error: {
        message: 'command not found: cmd_missing',
        code: DIAGNOSE_COMMAND_NOT_FOUND,
        details: { commandId: 'cmd_missing', evicted: false },
      },
    })

    expect(result.exitCode).toBe(1)
    expect(existsSync(outputPath)).toBe(false)
    expect(cliErrorPayload(result.stdout).error.code).toBe(DIAGNOSE_COMMAND_NOT_FOUND)
  })
})

describe('diagnose 失败原因映射', () => {
  test('只从确定的错误码映射原因', () => {
    expect(mapDiagnoseCause('EVAL_CONTEXT_DESTROYED')).toBe('page_changed')
    expect(mapDiagnoseCause('STALE_TAB_HANDLE')).toBe('page_changed')
    expect(mapDiagnoseCause('STALE_REFERENCE')).toBe('page_changed')
    expect(mapDiagnoseCause('MODAL_OPEN')).toBe('dialog_open')
    expect(mapDiagnoseCause('ELEMENT_NOT_FOUND')).toBe('not_rendered')
    expect(mapDiagnoseCause('AMBIGUOUS_TARGET')).toBe('ambiguous_target')
    // 命令级 deadline 与 legacy alias 都显式映射为 unknown：结果未知，不猜原因
    expect(mapDiagnoseCause('COMMAND_DEADLINE_EXCEEDED')).toBe('unknown')
    expect(mapDiagnoseCause('COMMAND_TIMEOUT')).toBe('unknown')
    expect(mapDiagnoseCause('SOMETHING_ELSE')).toBe('unknown')
    expect(mapDiagnoseCause(undefined)).toBe('unknown')
  })

  test('CLICK_NOT_DELIVERED 只有在有遮挡证据时才算 obstructed', () => {
    expect(
      mapDiagnoseCause('CLICK_NOT_DELIVERED', {
        delivery: { blocker: { tag: 'div', id: 'overlay' } },
      }),
    ).toBe('obstructed')
    expect(mapDiagnoseCause('CLICK_NOT_DELIVERED', { delivery: { status: 'not_delivered' } })).toBe(
      'unknown',
    )
  })

  test('绝不猜 auth_required', () => {
    for (const code of ['UNAUTHORIZED', 'AUTH_REQUIRED', 'LOGIN_REQUIRED', 'ELEMENT_NOT_FOUND']) {
      expect(mapDiagnoseCause(code)).not.toBe('auth_required')
    }
  })

  test('URL 去掉 query 与 hash，文本按 500 字符截断', () => {
    expect(sanitizeDiagnoseUrl('https://example.com/a?token=1#frag')).toBe('https://example.com/a')
    expect(sanitizeDiagnoseUrl('https://example.com/a')).toBe('https://example.com/a')
    expect(sanitizeDiagnoseUrl(undefined)).toBeNull()

    const long = 'x'.repeat(900)
    const truncated = truncateDiagnoseText(long)
    expect(truncated.length).toBe(500)
  })
})

describe('relay 在失败详情里给出 diagnose 指针', () => {
  async function createTestRuntime(requestTimeoutMs = 500) {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-diagnose-runtime-'))
    const runtime = await createRuntime({ homeDir, requestTimeoutMs })
    let currentId = ''
    runtime.attachExtension(
      stub<Bun.ServerWebSocket<{}>>({
        readyState: WebSocket.OPEN,
        send(payload: string) {
          const message = JSON.parse(payload) as { id?: string }
          if (message.id) {
            currentId = message.id
          }
          return 1
        },
      }),
    )
    return {
      homeDir,
      runtime,
      respond: (body: Record<string, unknown>) =>
        runtime.handleExtensionMessage({ type: 'response', id: currentId, ...body }),
    }
  }

  test('扩展返回的普通错误保留原字段并补上指针与原因', async () => {
    const { runtime, respond } = await createTestRuntime()
    const outcome = runtime
      .dispatchCommand('click', { selector: '#submit' })
      .catch((error) => error)

    await Promise.resolve()
    respond({
      ok: false,
      error: {
        message: 'element not found',
        code: 'ELEMENT_NOT_FOUND',
        details: { selector: '#submit', ref: '@e1' },
      },
    })

    const error = (await outcome) as { code?: string; details?: Record<string, unknown> }
    expect(error.code).toBe('ELEMENT_NOT_FOUND')
    expect(error.details).toMatchObject({
      selector: '#submit',
      ref: '@e1',
      commandId: expect.any(String),
      diagnoseCommand: expect.stringMatching(/^autobrowser diagnose cmd_/),
      cause: 'not_rendered',
    })
    expect(error.details?.diagnoseCommand).toBe(`autobrowser diagnose ${error.details?.commandId}`)
    runtime.detachExtension()
  })

  test('超时同样带上指针', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-diagnose-timeout-'))
    const runtime = await createRuntime({ homeDir, requestTimeoutMs: 50 })
    runtime.attachExtension(
      stub<Bun.ServerWebSocket<{}>>({
        readyState: WebSocket.OPEN,
        send: () => 1,
      }),
    )

    const error = (await runtime
      .dispatchCommand('goto', { url: 'https://example.com' })
      .catch((caught) => caught)) as { code?: string; details?: Record<string, unknown> }

    expect(error.code).toBe('COMMAND_DEADLINE_EXCEEDED')
    expect(error.details).toMatchObject({
      commandId: expect.any(String),
      command: 'goto',
      deadlineAt: expect.any(String),
      deadlineSource: 'relay',
      diagnoseCommand: expect.stringContaining('autobrowser diagnose '),
      cause: 'unknown',
    })
    runtime.detachExtension()
  })

  test('本地参数校验失败不伪造 diagnose 指针', async () => {
    const { runtime } = await createTestRuntime()
    const error = (await runtime
      .dispatchCommand('click', { selector: 42 })
      .catch((caught) => caught)) as { code?: string; details?: Record<string, unknown> }

    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.details?.commandId).toBeUndefined()
    expect(error.details?.diagnoseCommand).toBeUndefined()
    runtime.detachExtension()
  })

  test('diagnose 自身的错误不再附 diagnose 指针', async () => {
    const details = { commandId: 'cmd_missing', evicted: false }
    const enriched = withDiagnosePointer(details, {
      commandId: 'cmd_missing',
      code: DIAGNOSE_COMMAND_NOT_FOUND,
      command: 'diagnose',
    })

    expect(enriched).toEqual(details)
    expect((enriched as Record<string, unknown>).diagnoseCommand).toBeUndefined()
  })
})

describe('扩展侧 diagnose 报告', () => {
  test('未知命令 id 返回 DIAGNOSE_COMMAND_NOT_FOUND 并区分淘汰', async () => {
    const { router } = createMinimalRouter({ listTabs: async () => TAB_LIST })

    await expect(
      router.handleCommand({ command: 'diagnose', args: { commandId: 'cmd_missing' } }),
    ).rejects.toMatchObject({
      code: DIAGNOSE_COMMAND_NOT_FOUND,
      details: { commandId: 'cmd_missing', evicted: false },
    })
  })

  test('被上限淘汰的 id 会标记 evicted', async () => {
    const now = '2026-01-01T00:00:00.000Z'
    const commands = Array.from({ length: 501 }, (_, index) => ({
      id: `hist-${index}`,
      key: 'tab:1',
      command: 'snapshot',
      workspace: null,
      state: 'completed',
      enqueuedAt: now,
      startedAt: now,
      deadlineAt: null,
      finishedAt: now,
      error: null,
    }))
    const storage = {
      get: async () => ({ 'autobrowser.command-history.v1': { commands } }),
      set: async () => {},
    }
    const { router } = createMinimalRouter({
      commandQueueStorage: storage,
      listTabs: async () => [],
    })

    await expect(
      router.handleCommand({ command: 'diagnose', args: { commandId: 'hist-0' } }),
    ).rejects.toMatchObject({
      code: DIAGNOSE_COMMAND_NOT_FOUND,
      details: { commandId: 'hist-0', evicted: true },
    })
  })

  test('报告只含安全元数据，并按 tab 与时间窗过滤现场', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    attachNetworkBuffer(state, [])

    await router.handleCommand({ command: 'snapshot', id: 'cmd-1', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-1' },
    })) as DiagnoseReport

    // 原命令元数据不含参数/脚本/cookie
    expect(report.command).toMatchObject({ id: 'cmd-1', command: 'snapshot', state: 'completed' })
    expect(report.command.args).toBeUndefined()
    expect(report.command.key).toBeUndefined()

    // 动作时间线优先同命令 id
    expect(report.atFailure.actions[0]).toMatchObject({ id: 'cmd-1', command: 'snapshot' })
    expect(report.current).toMatchObject({
      available: true,
      tabId: 1,
      // url 去掉 query 与 hash
      url: 'https://example.com/app',
      title: 'Example page',
      pageEpoch: 1,
    })
    expect(report.current.observedAt).toBeString()
  })

  test('console 只保留 error 级、文本截断，页面错误与网络错误按 tab 与时间窗过滤', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    const now = Date.now()
    attachNetworkBuffer(state, [
      {
        ref: 'r1',
        method: 'GET',
        url: 'https://example.com/api?token=secret',
        status: 500,
        statusText: 'Internal Server Error',
        tabId: 1,
        startedAt: new Date(now).toISOString(),
        finishedAt: new Date(now).toISOString(),
        requestHeaders: { authorization: 'Bearer secret' },
        responseBody: 'super secret body',
      },
      {
        ref: 'r2',
        method: 'GET',
        url: 'https://example.com/ok',
        status: 200,
        tabId: 1,
        startedAt: new Date(now).toISOString(),
      },
      {
        ref: 'r3',
        method: 'GET',
        url: 'https://example.com/other-tab',
        status: 404,
        tabId: 2,
        startedAt: new Date(now).toISOString(),
      },
      {
        ref: 'r4',
        method: 'GET',
        url: 'https://example.com/old',
        status: 500,
        tabId: 1,
        startedAt: new Date(now - 600_000).toISOString(),
      },
    ])

    state.session.consoleMessages.push(
      { type: 'error', text: 'boom', timestamp: now, tabId: 1 },
      { type: 'log', text: 'noise', timestamp: now, tabId: 1 },
      { type: 'error', text: 'other tab', timestamp: now, tabId: 2 },
      { type: 'error', text: 'too early', timestamp: now - 600_000, tabId: 1 },
    )
    state.session.pageErrors.push(
      {
        error: 'x'.repeat(900),
        url: 'https://example.com/app?token=secret#x',
        timestamp: now,
        tabId: 1,
      },
      { error: 'other tab', url: null, timestamp: now, tabId: 2 },
    )

    await router.handleCommand({ command: 'snapshot', id: 'cmd-2', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-2' },
    })) as DiagnoseReport

    expect(report.atFailure.consoleErrors).toHaveLength(1)
    expect(report.atFailure.consoleErrors[0]).toMatchObject({ type: 'error', text: 'boom' })

    expect(report.atFailure.pageErrors).toHaveLength(1)
    const pageError = report.atFailure.pageErrors[0] as { error: string; url: string | null }
    expect(pageError.error.length).toBe(500)
    expect(pageError.url).toBe('https://example.com/app')

    expect(report.atFailure.networkErrors).toHaveLength(1)
    const networkError = report.atFailure.networkErrors[0] as Record<string, unknown>
    expect(networkError).toMatchObject({
      ref: 'r1',
      method: 'GET',
      status: 500,
      statusText: 'Internal Server Error',
      url: 'https://example.com/api',
    })
    // 不带 headers 与 body
    expect(networkError.requestHeaders).toBeUndefined()
    expect(networkError.responseBody).toBeUndefined()
    expect(Object.keys(networkError).sort()).toEqual(
      ['finishedAt', 'method', 'ref', 'startedAt', 'status', 'statusText', 'url'].sort(),
    )
  })

  test('动作时间线优先同命令 id，再补充同 tab 同时间窗的动作', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    attachNetworkBuffer(state, [])

    await router.handleCommand({ command: 'snapshot', id: 'cmd-6', args: { tabId: 1 } })
    const now = new Date().toISOString()
    state.session.actionLog.push(
      {
        id: 'cmd-6',
        command: 'snapshot',
        tabId: 1,
        frame: null,
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        ok: true,
        error: null,
      },
      {
        id: 'cmd-neighbour',
        command: 'click',
        tabId: 1,
        frame: null,
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        ok: false,
        error: 'ELEMENT_NOT_FOUND',
      },
      {
        id: 'cmd-other-tab',
        command: 'click',
        tabId: 2,
        frame: null,
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        ok: false,
        error: 'ELEMENT_NOT_FOUND',
      },
    )

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-6' },
    })) as DiagnoseReport

    const ids = report.atFailure.actions.map((action) => action.id)
    expect(ids[0]).toBe('cmd-6')
    expect(ids).toContain('cmd-neighbour')
    // 其它 tab 的动作不属于这个命令的现场
    expect(ids).not.toContain('cmd-other-tab')
  })

  test('数组有界并标 truncated', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    const now = Date.now()
    attachNetworkBuffer(state, [])

    for (let index = 0; index < 9; index += 1) {
      state.session.consoleMessages.push({
        type: 'error',
        text: `boom ${index}`,
        timestamp: now,
        tabId: 1,
      })
    }

    await router.handleCommand({ command: 'snapshot', id: 'cmd-3', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-3' },
    })) as DiagnoseReport

    expect(report.atFailure.consoleErrors).toHaveLength(5)
    expect(report.truncated.consoleErrors).toBe(true)
    expect(report.truncated.pageErrors).toBe(false)
  })

  test('目标标签已关闭时降级为 available:false，诊断本身不失败', async () => {
    const { router } = createMinimalRouter({ listTabs: async () => [] })

    await router.handleCommand({ command: 'snapshot', id: 'cmd-4', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-4' },
    })) as DiagnoseReport

    expect(report.current).toMatchObject({ available: false, tabId: 1 })
    expect(String(report.current.error)).toContain('tab')
  })

  test('查询标签列表失败时降级为 available:false', async () => {
    const { router } = createMinimalRouter({
      listTabs: async () => {
        throw new Error('tabs unavailable')
      },
    })

    await router.handleCommand({ command: 'snapshot', id: 'cmd-5', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-5' },
    })) as DiagnoseReport

    expect(report.current).toMatchObject({ available: false, tabId: 1 })
    expect(report.current.error).toBe('tabs unavailable')
  })

  test('入队前的对话框阻塞也能被 diagnose 查到', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    state.session.dialogs.set(1, {
      open: true,
      type: 'confirm',
      message: 'Continue?',
      defaultPrompt: '',
      url: null,
      openedAt: new Date().toISOString(),
    })

    await expect(
      router.handleCommand({
        command: 'click',
        id: 'cmd-modal',
        args: { tabId: 1, selector: '#ok' },
      }),
    ).rejects.toMatchObject({ code: 'MODAL_OPEN' })

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-modal' },
    })) as DiagnoseReport

    expect(report.command).toMatchObject({
      id: 'cmd-modal',
      command: 'click',
      state: 'failed',
      errorCode: 'MODAL_OPEN',
    })
    expect(String(report.command.error)).toContain('dialog')
    expect(report.current).toMatchObject({
      available: true,
      dialog: { open: true, type: 'confirm' },
    })
  })

  test('控制面命令的失败也能被 diagnose 查到', async () => {
    const { router } = createMinimalRouter({
      listTabs: async () => TAB_LIST,
      getTargetTab: async () => {
        throw createStaleTabHandleError('t99')
      },
    })

    await expect(
      router.handleCommand({ command: 'tab.select', id: 'cmd-control', args: { handle: 't99' } }),
    ).rejects.toMatchObject({ code: 'STALE_TAB_HANDLE' })

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-control' },
    })) as DiagnoseReport

    expect(report.command).toMatchObject({
      id: 'cmd-control',
      command: 'tab.select',
      state: 'failed',
      errorCode: 'STALE_TAB_HANDLE',
    })
    expect(report.command.finishedAt).toBeString()
  })

  test('已入队的失败由命令历史负责，不在失败历史里重复', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    attachNetworkBuffer(state, [])

    await expect(
      router.handleCommand({
        command: 'click',
        id: 'cmd-queued',
        args: { tabId: 1, selector: '#missing' },
      }),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-queued' },
    })) as DiagnoseReport

    // 命令历史负责已入队的命令：原时间线保持不变（失败历史不覆盖它）
    expect(report.command).toMatchObject({ id: 'cmd-queued', command: 'click', state: 'failed' })
    expect(report.command.errorCode).toBeNull()
    expect(report.command.enqueuedAt).toBeString()
    expect(report.command.finishedAt).toBeString()
  })

  test('网络时间窗优先 finishedAt，缺失时间不算窗内', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    const now = Date.now()
    attachNetworkBuffer(state, [
      {
        ref: 'r-early-start',
        method: 'GET',
        url: 'https://example.com/early',
        status: 500,
        tabId: 1,
        // 早于窗口开始，但结束时间落在窗口内：按 finishedAt 判定，属于现场
        startedAt: new Date(now - 600_000).toISOString(),
        finishedAt: new Date(now).toISOString(),
      },
      {
        ref: 'r-late',
        method: 'GET',
        url: 'https://example.com/late',
        status: 500,
        tabId: 1,
        startedAt: new Date(now).toISOString(),
        // 窗口结束之后才失败：不属于现场
        finishedAt: new Date(now + 600_000).toISOString(),
      },
      {
        ref: 'r-no-time',
        method: 'GET',
        url: 'https://example.com/no-time',
        status: 500,
        tabId: 1,
      },
      {
        ref: 'r-invalid-time',
        method: 'GET',
        url: 'https://example.com/invalid-time',
        status: 500,
        tabId: 1,
        startedAt: 'not-a-date',
        finishedAt: 'not-a-date',
      },
    ])

    await router.handleCommand({ command: 'snapshot', id: 'cmd-window', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-window' },
    })) as DiagnoseReport

    const refs = report.atFailure.networkErrors.map((error) => error.ref)
    expect(refs).toEqual(['r-early-start'])
  })

  test('每个字段都有长度上限，整份报告不会因为长文本膨胀', async () => {
    const huge = 'x'.repeat(20_000)
    const longUrl = `https://example.com/${'p'.repeat(20_000)}?token=secret`
    const { router, state } = createMinimalRouter({
      listTabs: async () => [
        {
          ...TAB_LIST[0]!,
          title: huge,
          url: longUrl,
        },
      ],
    })
    attachNetworkBuffer(state, [
      {
        ref: huge,
        method: huge,
        url: longUrl,
        status: 500,
        statusText: huge,
        errorText: huge,
        tabId: 1,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        requestHeaders: { authorization: 'Bearer secret' },
        responseBody: huge,
      },
    ])
    state.session.consoleMessages.push({
      type: 'error',
      text: huge,
      timestamp: Date.now(),
      tabId: 1,
    })
    state.session.pageErrors.push({
      error: huge,
      url: longUrl,
      timestamp: Date.now(),
      tabId: 1,
    })
    state.session.dialogs.set(1, {
      open: true,
      type: 'confirm',
      message: huge,
      defaultPrompt: '',
      url: null,
      openedAt: new Date().toISOString(),
    })

    await router.handleCommand({ command: 'snapshot', id: 'cmd-huge', args: { tabId: 1 } })
    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-huge' },
    })) as DiagnoseReport

    expect(String(report.atFailure.consoleErrors[0]?.text).length).toBe(DIAGNOSE_MAX_TEXT_LENGTH)
    expect(String(report.atFailure.pageErrors[0]?.error).length).toBe(DIAGNOSE_MAX_TEXT_LENGTH)
    expect(String(report.atFailure.pageErrors[0]?.url).length).toBe(DIAGNOSE_MAX_URL_LENGTH)

    const networkError = report.atFailure.networkErrors[0] as Record<string, unknown>
    expect(String(networkError.statusText).length).toBe(DIAGNOSE_MAX_SHORT_TEXT_LENGTH)
    expect(String(networkError.errorText).length).toBe(DIAGNOSE_MAX_SHORT_TEXT_LENGTH)
    expect(String(networkError.ref).length).toBe(DIAGNOSE_MAX_SHORT_TEXT_LENGTH)
    expect(String(networkError.method).length).toBe(DIAGNOSE_MAX_SHORT_TEXT_LENGTH)
    expect(String(networkError.url).length).toBe(DIAGNOSE_MAX_URL_LENGTH)

    expect(String(report.current.title).length).toBe(DIAGNOSE_MAX_SHORT_TEXT_LENGTH)
    expect(String(report.current.url).length).toBe(DIAGNOSE_MAX_URL_LENGTH)
    expect(String((report.current.dialog as { message: string }).message).length).toBe(
      DIAGNOSE_MAX_SHORT_TEXT_LENGTH,
    )

    // 脱敏仍然生效：query 不进报告
    expect(String(networkError.url)).not.toContain('token=')
    expect(String(report.current.url)).not.toContain('token=')

    expect(utf8ByteLength(JSON.stringify(report))).toBeLessThanOrEqual(DIAGNOSE_MAX_REPORT_BYTES)
  })

  test('失败命令的超长错误信息也有上限', async () => {
    const huge = 'boom '.repeat(5_000)
    const { router, state } = createMinimalRouter({
      listTabs: async () => TAB_LIST,
      clickSelector: async () => {
        throw new Error(huge)
      },
    })
    attachNetworkBuffer(state, [])

    await expect(
      router.handleCommand({
        command: 'click',
        id: 'cmd-long-error',
        args: { tabId: 1, selector: '#x' },
      }),
    ).rejects.toThrow()

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-long-error' },
    })) as DiagnoseReport

    expect(String(report.command.error).length).toBe(DIAGNOSE_MAX_TEXT_LENGTH)
  })

  test('workspace 这类元数据也有上限', async () => {
    const { router, state } = createMinimalRouter({
      listTabs: async () => TAB_LIST,
      getTargetTab: async () => {
        throw createStaleTabHandleError('t99')
      },
    })
    attachNetworkBuffer(state, [])
    const workspace = 'w'.repeat(400)

    await expect(
      router.handleCommand({
        command: 'tab.select',
        id: 'cmd-workspace',
        args: { handle: 't99', workspace },
      }),
    ).rejects.toThrow()

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-workspace' },
    })) as DiagnoseReport

    expect(String(report.command.workspace).length).toBe(DIAGNOSE_MAX_WORKSPACE_LENGTH)
  })

  test('diagnose 请求自身的 workspace 不会绕过整份报告上限', async () => {
    const { router, state } = createMinimalRouter({ listTabs: async () => TAB_LIST })
    attachNetworkBuffer(state, [])
    await router.handleCommand({ command: 'snapshot', id: 'cmd-meta', args: { tabId: 1 } })

    const report = await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'cmd-meta', workspace: 'w'.repeat(100_000) },
    })

    expect(utf8ByteLength(JSON.stringify(report))).toBeLessThanOrEqual(DIAGNOSE_MAX_REPORT_BYTES)
    expect(report).not.toHaveProperty('meta')
  })

  test('控制面：diagnose 不进页面 FIFO，也不解析或认领标签页', async () => {
    let targetCalls = 0
    const { router } = createMinimalRouter({
      getTargetTab: async () => {
        targetCalls += 1
        return { id: 1 }
      },
      listTabs: async () => TAB_LIST,
      navigateTo: async () => await new Promise(() => {}),
    })

    const stuck = router
      .handleCommand({ command: 'goto', id: 'stuck', args: { tabId: 1, url: 'https://stuck' } })
      .catch(() => undefined)
    await Bun.sleep(5)
    const callsBefore = targetCalls

    const report = (await router.handleCommand({
      command: 'diagnose',
      args: { commandId: 'stuck' },
    })) as DiagnoseReport

    expect(report.command.id).toBe('stuck')
    expect(targetCalls).toBe(callsBefore)

    router.cancelCommand('stuck')
    await stuck
  })
})
