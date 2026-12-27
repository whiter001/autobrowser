import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec/index.js'
import { createNotificationCommandHandler } from '../extension/background/command-router-notification.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import {
  createNotificationsDomain,
  type NotificationsApi,
  type NotificationsDomain,
} from '../extension/background/notifications.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

const DEFAULT_ICON = 'chrome-extension://test/icons/icon128.png'

type CreateImpl = (
  options: chrome.notifications.NotificationCreateOptions,
  notificationId?: string,
) => Promise<string>

interface FakeApiOptions {
  create?: CreateImpl
  clear?: (notificationId: string) => Promise<boolean>
  getAll?: () => Promise<{ [key: string]: true }>
  getPermissionLevel?: () => Promise<string>
}

function createFakeNotifications(options: FakeApiOptions = {}) {
  const createCalls: Array<
    [chrome.notifications.NotificationCreateOptions, (string | undefined)?]
  > = []
  const clearCalls: string[] = []
  let getAllCalls = 0
  let permissionCalls = 0

  const api: NotificationsApi = {
    create: async (...args) => {
      createCalls.push(args)
      const impl = options.create ?? (async (_options, notificationId) => notificationId ?? 'n1')
      return await impl(...args)
    },
    clear: async (notificationId) => {
      clearCalls.push(notificationId)
      const impl = options.clear ?? (async () => true)
      return await impl(notificationId)
    },
    getAll: async () => {
      getAllCalls += 1
      const impl = options.getAll ?? (async () => ({}))
      return await impl()
    },
    getPermissionLevel: async () => {
      permissionCalls += 1
      const impl = options.getPermissionLevel ?? (async () => 'granted')
      return await impl()
    },
  }

  return {
    api,
    createCalls,
    clearCalls,
    getAllCalls: () => getAllCalls,
    permissionCalls: () => permissionCalls,
    domain: createNotificationsDomain(api, DEFAULT_ICON),
  }
}

function validationError(command: string, args: unknown) {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as { code?: string; details?: Record<string, unknown> }
  }
  return undefined
}

describe('notifications domain create', () => {
  test('默认图标、固定 type basic、保留标题正文原文，未传 id 时单参调用', async () => {
    const fake = createFakeNotifications()

    const result = await fake.domain.create({ title: '  原始 标题 ', message: '正文 保留' })

    expect(result.created).toBe(true)
    expect(result.notificationId).toBe('n1')
    expect(result.note).toContain('macOS')
    expect(fake.createCalls).toHaveLength(1)
    expect(fake.createCalls[0]!.length).toBe(1)
    expect(fake.createCalls[0]![0]).toEqual({
      type: 'basic',
      title: '  原始 标题 ',
      message: '正文 保留',
      iconUrl: DEFAULT_ICON,
    })
  })

  test('传自定义 notificationId 与 iconUrl 时原样传给 Chrome', async () => {
    const fake = createFakeNotifications({
      create: async (_options, notificationId) => notificationId ?? 'generated',
    })

    const result = await fake.domain.create({
      title: 'T',
      message: 'M',
      iconUrl: 'https://example.com/icon.png',
      notificationId: 'my-id',
    })

    expect(result.notificationId).toBe('my-id')
    expect(fake.createCalls).toHaveLength(1)
    expect(fake.createCalls[0]!.length).toBe(2)
    expect(fake.createCalls[0]![1]).toBe('my-id')
    expect(fake.createCalls[0]![0]).toMatchObject({
      type: 'basic',
      title: 'T',
      message: 'M',
      iconUrl: 'https://example.com/icon.png',
    })
  })

  test('空白 title/message 抛 INVALID_COMMAND_ARGS 且不调用 api.create', async () => {
    const fake = createFakeNotifications()

    await expect(fake.domain.create({ title: '  ', message: 'M' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'title' },
    })
    await expect(fake.domain.create({ title: 'T', message: '\t' })).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'message' },
    })
    expect(fake.createCalls).toHaveLength(0)
  })

  test('notificationId 超过 500 字符抛 INVALID_COMMAND_ARGS', async () => {
    const fake = createFakeNotifications()

    await expect(
      fake.domain.create({ title: 'T', message: 'M', notificationId: 'a'.repeat(501) }),
    ).rejects.toMatchObject({
      code: 'INVALID_COMMAND_ARGS',
      details: { field: 'notificationId' },
    })
    expect(fake.createCalls).toHaveLength(0)
  })

  test('底层普通异常包装为 NOTIFICATION_CREATE_FAILED 且只调用一次（不自动重放）', async () => {
    const fake = createFakeNotifications({
      create: async () => {
        throw new Error('boom')
      },
    })

    await expect(fake.domain.create({ title: 'T', message: 'M' })).rejects.toMatchObject({
      code: 'NOTIFICATION_CREATE_FAILED',
      details: { reason: 'boom' },
    })
    expect(fake.createCalls).toHaveLength(1)
  })

  test('底层 coded error 原样透传，返回空 id 视为结果未确认', async () => {
    const coded = Object.assign(new Error('notification permission denied'), {
      code: 'NOTIFICATIONS_UNAVAILABLE',
    })
    const passthrough = createFakeNotifications({
      create: async () => {
        throw coded
      },
    })
    await expect(passthrough.domain.create({ title: 'T', message: 'M' })).rejects.toBe(coded)

    const emptyId = createFakeNotifications({ create: async () => '' })
    await expect(emptyId.domain.create({ title: 'T', message: 'M' })).rejects.toMatchObject({
      code: 'NOTIFICATION_CREATE_FAILED',
    })
  })
})

describe('notifications domain list', () => {
  test('返回排序后的 notificationIds、total 与 permissionLevel，不伪造标题正文', async () => {
    const fake = createFakeNotifications({
      getAll: async () => ({ n2: true, n1: true }),
      getPermissionLevel: async () => 'granted',
    })

    const result = await fake.domain.list()

    expect(result.notificationIds).toEqual(['n1', 'n2'])
    expect(result.total).toBe(2)
    expect(result.permissionLevel).toBe('granted')
    expect(result.note).toContain('notificationIds')
    expect(result).not.toHaveProperty('title')
    expect(result).not.toHaveProperty('message')
  })

  test('getPermissionLevel 失败时 permissionLevel 为 null 但 id 列表照常返回', async () => {
    const fake = createFakeNotifications({
      getAll: async () => ({ b: true, a: true }),
      getPermissionLevel: async () => {
        throw new Error('level failed')
      },
    })

    const result = await fake.domain.list()

    expect(result.notificationIds).toEqual(['a', 'b'])
    expect(result.total).toBe(2)
    expect(result.permissionLevel).toBeNull()
  })

  test('getAll 失败包装为 NOTIFICATION_LIST_FAILED', async () => {
    const fake = createFakeNotifications({
      getAll: async () => {
        throw new Error('getAll failed')
      },
    })

    await expect(fake.domain.list()).rejects.toMatchObject({
      code: 'NOTIFICATION_LIST_FAILED',
      details: { reason: 'getAll failed' },
    })
  })
})

describe('notifications domain clear', () => {
  test('单 id 的 clear 返回值原样反映在 cleared 回执', async () => {
    const cleared = createFakeNotifications({ clear: async () => true })
    await expect(cleared.domain.clear({ notificationId: 'n1' })).resolves.toEqual({
      cleared: true,
      notificationId: 'n1',
    })
    expect(cleared.clearCalls).toEqual(['n1'])

    const missing = createFakeNotifications({ clear: async () => false })
    await expect(missing.domain.clear({ notificationId: 'n2' })).resolves.toEqual({
      cleared: false,
      notificationId: 'n2',
    })
  })

  test('缺 id 且 all 未为 true、同给 id 与 all、all 非布尔都抛 INVALID_COMMAND_ARGS 且不调用 clear', async () => {
    const fake = createFakeNotifications()

    for (const input of [
      {},
      { all: false },
      { notificationId: 'n1', all: true },
      { all: 'true' },
      { notificationId: '   ' },
      { notificationId: 'a'.repeat(501) },
    ]) {
      await expect(fake.domain.clear(input)).rejects.toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
      })
    }
    expect(fake.clearCalls).toHaveLength(0)
  })

  test('all: true 部分成功部分失败时不中断，正确分类 clearedIds 与 failedIds', async () => {
    const fake = createFakeNotifications({
      getAll: async () => ({ d: true, b: true, a: true, c: true }),
      clear: async (id) => {
        if (id === 'a' || id === 'd') return true
        if (id === 'b') return false
        throw new Error('clear failed')
      },
    })

    const result = await fake.domain.clear({ all: true })

    expect(result).toMatchObject({
      scope: 'all',
      total: 4,
      clearedIds: ['a', 'd'],
      failedIds: ['b', 'c'],
    })
    if ('note' in result) {
      expect(result.note).toContain('failedIds')
    }
    expect(fake.clearCalls).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('notifications permission unavailable', () => {
  test('缺少 notifications 权限时调用任意方法抛 NOTIFICATIONS_UNAVAILABLE', async () => {
    const domain = createNotificationsDomain(undefined, undefined, {})

    for (const call of [
      () => domain.create({ title: 'T', message: 'M' }),
      () => domain.list(),
      () => domain.clear({ all: true }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        code: 'NOTIFICATIONS_UNAVAILABLE',
        details: { permission: 'notifications' },
      })
    }
  })

  test('默认工厂从 root 窄化 notifications 并用 runtime.getURL 生成默认图标', async () => {
    const calls: unknown[][] = []
    const root = {
      runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
      notifications: {
        create: async (...args: unknown[]) => {
          calls.push(args)
          return 'from-root'
        },
        clear: async () => true,
        getAll: async () => ({}),
        getPermissionLevel: async () => 'granted',
      },
    }
    const domain = createNotificationsDomain(undefined, undefined, root)

    const result = await domain.create({ title: 'T', message: 'M' })

    expect(result.notificationId).toBe('from-root')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toHaveLength(1)
    expect(calls[0]![0]).toMatchObject({ iconUrl: 'chrome-extension://test/icons/icon128.png' })
  })
})

describe('notification protocol validation', () => {
  test('合法 create/list/clear 通过校验', () => {
    for (const args of [
      { action: 'create', title: 'T', message: 'M' },
      {
        action: 'create',
        title: 'T',
        message: 'M',
        iconUrl: 'https://example.com/i.png',
        notificationId: 'n1',
      },
      { action: 'list' },
      { action: 'clear', notificationId: 'n1' },
      { action: 'clear', all: true },
    ]) {
      expect(() => validateCommandArgs('notification', args)).not.toThrow()
    }
  })

  test('非法 create/list/clear 被拒绝', () => {
    const cases: Array<{ args: unknown; field?: string }> = [
      { args: { action: 'create', message: 'M' }, field: 'title' },
      { args: { action: 'create', title: 'T' }, field: 'message' },
      { args: { action: 'create', title: '   ', message: 'M' }, field: 'title' },
      { args: { action: 'create', title: 'T', message: 'M', all: true }, field: 'all' },
      {
        args: { action: 'create', title: 'T', message: 'M', notificationId: null },
        field: 'notificationId',
      },
      { args: { action: 'create', title: 'T', message: 'M', iconUrl: null }, field: 'iconUrl' },
      { args: { action: 'list', title: 'T' }, field: 'title' },
      { args: { action: 'clear', notificationId: 'n1', all: true } },
      { args: { action: 'clear', notificationId: 'n1', all: null }, field: 'all' },
      { args: { action: 'clear', notificationId: null, all: true }, field: 'notificationId' },
      { args: { action: 'clear', all: 'true' }, field: 'all' },
      { args: { action: 'clear', all: 1 }, field: 'all' },
      { args: { action: 'clear', all: {} }, field: 'all' },
      { args: { action: 'clear' } },
      { args: { action: 'clear', all: false } },
      { args: { action: 'clear', notificationId: 'a'.repeat(501) }, field: 'notificationId' },
      { args: { action: 'remove' }, field: 'action' },
      { args: {} },
    ]
    for (const { args, field } of cases) {
      const error = validationError('notification', args)
      expect(error?.code).toBe('INVALID_COMMAND_ARGS')
      if (field) expect(error?.details?.field).toBe(field)
    }
  })
})

describe('notification command handler', () => {
  test('按 action 分发并映射可选字段', async () => {
    const calls: Array<{ method: string; input: unknown }> = []
    const notifications: NotificationsDomain = {
      create: async (input) => {
        calls.push({ method: 'create', input })
        return { created: true, notificationId: 'n1', note: '' }
      },
      list: async () => {
        calls.push({ method: 'list', input: null })
        return { notificationIds: [], total: 0, permissionLevel: null, note: '' }
      },
      clear: async (input) => {
        calls.push({ method: 'clear', input })
        return { cleared: true, notificationId: 'n1' }
      },
    }
    const { handleNotificationCommand } = createNotificationCommandHandler({ notifications })

    await handleNotificationCommand(
      stub<CommandRunScope>({
        command: 'notification',
        action: 'create',
        args: { action: 'create', title: 'T', message: 'M', iconUrl: 'u', notificationId: 'n1' },
      }),
    )
    await handleNotificationCommand(
      stub<CommandRunScope>({
        command: 'notification',
        action: 'list',
        args: { action: 'list' },
      }),
    )
    await handleNotificationCommand(
      stub<CommandRunScope>({
        command: 'notification',
        action: 'clear',
        args: { action: 'clear', all: true },
      }),
    )
    await handleNotificationCommand(
      stub<CommandRunScope>({
        command: 'notification',
        action: 'clear',
        args: { action: 'clear', notificationId: 'n2' },
      }),
    )

    expect(calls).toEqual([
      {
        method: 'create',
        input: { title: 'T', message: 'M', iconUrl: 'u', notificationId: 'n1' },
      },
      { method: 'list', input: null },
      { method: 'clear', input: { all: true } },
      { method: 'clear', input: { notificationId: 'n2' } },
    ])
  })

  test('显式 null 或非布尔 args 在 handler 入口被拒绝，不调用 domain', async () => {
    const calls: string[] = []
    const notifications: NotificationsDomain = {
      create: async () => {
        calls.push('create')
        return { created: true, notificationId: 'n1', note: '' }
      },
      list: async () => {
        calls.push('list')
        return { notificationIds: [], total: 0, permissionLevel: null, note: '' }
      },
      clear: async () => {
        calls.push('clear')
        return { cleared: true, notificationId: 'n1' }
      },
    }
    const { handleNotificationCommand } = createNotificationCommandHandler({ notifications })
    const invalid: Array<{ action: string; args: Record<string, unknown> }> = [
      {
        action: 'create',
        args: { action: 'create', title: 'T', message: 'M', notificationId: null },
      },
      { action: 'create', args: { action: 'create', title: 'T', message: 'M', iconUrl: null } },
      { action: 'clear', args: { action: 'clear', notificationId: 'n1', all: null } },
      { action: 'clear', args: { action: 'clear', notificationId: null, all: true } },
      { action: 'clear', args: { action: 'clear', all: 'true' } },
    ]
    for (const { action, args } of invalid) {
      await expect(
        handleNotificationCommand(stub<CommandRunScope>({ command: 'notification', action, args })),
      ).rejects.toMatchObject({ code: 'INVALID_COMMAND_ARGS' })
    }
    expect(calls).toHaveLength(0)
  })
})

describe('cli notification command', () => {
  test('notification 与 notification list 都发送 list 动作', async () => {
    for (const argv of [['notification'], ['notification', 'list']]) {
      const result = await runCli(argv, { ok: true, result: { notificationIds: [] } })
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(1)
      expect(result.fetchCalls[0]!.body).toEqual({
        command: 'notification',
        args: { action: 'list' },
      })
    }
  })

  test('create 映射 --title/--message/--icon-url/--id 与等号写法', async () => {
    const plain = await runCli(['notification', 'create', '--title', '完成', '--message', '好了'], {
      ok: true,
      result: { created: true, notificationId: 'n1' },
    })
    expect(plain.exitCode).toBe(0)
    expect(plain.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: { action: 'create', title: '完成', message: '好了' },
    })

    const full = await runCli(
      [
        'notification',
        'create',
        '--title=完成',
        '--message=好了',
        '--icon-url',
        'https://example.com/i.png',
        '--id',
        'task-done',
      ],
      { ok: true, result: { created: true, notificationId: 'task-done' } },
    )
    expect(full.exitCode).toBe(0)
    expect(full.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: {
        action: 'create',
        title: '完成',
        message: '好了',
        iconUrl: 'https://example.com/i.png',
        notificationId: 'task-done',
      },
    })
  })

  test('clear 支持单 id 与 --all 两种互斥形态', async () => {
    const byId = await runCli(['notification', 'clear', 'n1'], {
      ok: true,
      result: { cleared: true, notificationId: 'n1' },
    })
    expect(byId.exitCode).toBe(0)
    expect(byId.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: { action: 'clear', notificationId: 'n1' },
    })

    const all = await runCli(['notification', 'clear', '--all'], {
      ok: true,
      result: { scope: 'all', total: 0, clearedIds: [], failedIds: [] },
    })
    expect(all.exitCode).toBe(0)
    expect(all.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: { action: 'clear', all: true },
    })
  })

  test('--id=--task 能创建，clear -- --task 按字面量 id 清除', async () => {
    const created = await runCli(
      ['notification', 'create', '--title', 'T', '--message', 'M', '--id=--task'],
      { ok: true, result: { created: true, notificationId: '--task' } },
    )
    expect(created.exitCode).toBe(0)
    expect(created.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: { action: 'create', title: 'T', message: 'M', notificationId: '--task' },
    })

    const cleared = await runCli(['notification', 'clear', '--', '--task'], {
      ok: true,
      result: { cleared: true, notificationId: '--task' },
    })
    expect(cleared.exitCode).toBe(0)
    expect(cleared.fetchCalls[0]!.body).toEqual({
      command: 'notification',
      args: { action: 'clear', notificationId: '--task' },
    })
  })

  test('非法形态非 0 退出且不发请求', async () => {
    const invalid = [
      ['notification', 'create', '--title', 'T', '--message', 'M', '--title', 'T2'],
      ['notification', 'create', '--title', 'T'],
      ['notification', 'create', '--message', 'M'],
      ['notification', 'create', '--title=', '--message', 'M'],
      ['notification', 'create', '--title', 'T', '--message', 'M', '--id', 'a'.repeat(501)],
      ['notification', 'create', '--title', 'T', '--message', 'M', 'extra'],
      ['notification', 'create', '--title', 'T', '--message', 'M', '--', '--task'],
      ['notification', 'list', 'extra'],
      ['notification', 'clear'],
      ['notification', 'clear', 'a', 'b'],
      ['notification', 'clear', 'x', '--all'],
      ['notification', 'clear', '--all=true'],
      ['notification', 'clear', 'a'.repeat(501)],
      ['notification', 'clear', '--bogus'],
      ['notification', 'clear', '--bad-option'],
    ]
    for (const argv of invalid) {
      const result = await runCli(argv)
      expect(result.exitCode).toBe(1)
      expect(result.fetchCalls).toHaveLength(0)
      expect(cliErrorPayload(result.stdout).error.code).toBe('CLI_INVALID_ARGUMENT')
    }
  })

  test('三个子命令的 --help 退出 0 且不发请求', async () => {
    for (const action of ['create', 'list', 'clear']) {
      const result = await runCli(['notification', action, '--help'])
      expect(result.exitCode).toBe(0)
      expect(result.fetchCalls).toHaveLength(0)
      expect(result.stdout).toContain(`notification ${action}`)
    }
  })
})
