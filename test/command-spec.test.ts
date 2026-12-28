import { describe, expect, test } from 'bun:test'
import {
  commandSupportsFrameTarget,
  commandSupportsTabTarget,
  commandSupportsTabTargetForAction,
  validateCommandArgs,
} from '../src/core/command-spec.js'
import { createCommandHandlers } from '../extension/background/command-handlers.js'
import { COMMAND_CATALOG, getCommandDescriptor } from '../src/core/command-catalog.js'
import { FIND_MAX_TIMEOUT_MS } from '../src/core/timeouts.js'
import { stub } from './test-doubles.js'

interface CapturedCommandArgsError {
  code?: string
  message: string
  details?: Record<string, unknown>
}

function captureValidationError(command: string, args: unknown): CapturedCommandArgsError {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as CapturedCommandArgsError
  }
  throw new Error(`expected validateCommandArgs(${command}) to throw`)
}

describe('command specs', () => {
  test('validates media readiness as part of the media request', () => {
    expect(() =>
      validateCommandArgs('media', { action: 'list', waitFor: 'article', timeoutMs: 45000 }),
    ).not.toThrow()
    for (const args of [
      { timeoutMs: 1 },
      { waitFor: '' },
      { waitFor: 'article', timeoutMs: 0 },
      { waitFor: 'article', timeoutMs: 1.5 },
      { mediaEpoch: 0 },
      { mediaEpoch: 1.5 },
      { mediaEpoch: '1' },
    ]) {
      expect(() => validateCommandArgs('media', { action: 'list', ...args })).toThrow()
    }
  })

  test('exposes target capabilities for page commands', () => {
    expect(commandSupportsTabTarget('click')).toBe(true)
    expect(commandSupportsFrameTarget('click')).toBe(true)
    expect(commandSupportsTabTarget('frame')).toBe(true)
    expect(commandSupportsFrameTarget('frame')).toBe(false)
    expect(commandSupportsTabTarget('feed')).toBe(true)
    expect(commandSupportsFrameTarget('feed')).toBe(true)
    expect(commandSupportsTabTarget('cdp')).toBe(true)
    expect(commandSupportsFrameTarget('cdp')).toBe(false)
    expect(commandSupportsFrameTarget('drop')).toBe(true)
    expect(commandSupportsFrameTarget('mousemove')).toBe(false)
    expect(commandSupportsFrameTarget('locator')).toBe(true)
    expect(commandSupportsFrameTarget('highlight')).toBe(true)
  })

  test('validates navigation readiness without confusing the destination URL', () => {
    expect(commandSupportsFrameTarget('media')).toBe(true)
    expect(commandSupportsFrameTarget('goto')).toBe(false)
    expect(commandSupportsFrameTarget('reload')).toBe(false)
    for (const command of ['goto', 'open']) {
      expect(() =>
        validateCommandArgs(command, {
          url: 'https://example.com',
          waitFor: 'url',
          waitUrl: '#ready',
        }),
      ).not.toThrow()
      expect(() =>
        validateCommandArgs(command, {
          url: 'https://example.com',
          waitFor: 'selector',
          selector: 'article',
        }),
      ).not.toThrow()
      for (const options of [
        { waitFor: 'load' },
        { waitFor: 'url' },
        { waitFor: 'selector' },
        { waitFor: 'url', waitUrl: '' },
      ]) {
        expect(() =>
          validateCommandArgs(command, { url: 'https://example.com', ...options }),
        ).toThrow()
      }
    }
  })

  test('does not apply ambient page targets to tab management commands', () => {
    expect(getCommandDescriptor('tab.new')?.supportsTabTarget ?? false).toBe(false)
    expect(commandSupportsTabTarget('tab.select')).toBe(false)
    expect(commandSupportsFrameTarget('tab.close')).toBe(false)
  })

  test('validates the optional workspace groups enabled flag', () => {
    // 省略 enabled 是 status 查询；显式值只能是布尔，CLI 的 on/off 在本地就翻译好
    expect(() => validateCommandArgs('workspace', { action: 'groups' })).not.toThrow()
    expect(() =>
      validateCommandArgs('workspace', { action: 'groups', enabled: true }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('workspace', { action: 'groups', enabled: false }),
    ).not.toThrow()

    for (const enabled of ['on', 'off', 'true', 1, 0]) {
      expect(() => validateCommandArgs('workspace', { action: 'groups', enabled })).toThrow(
        'enabled must be a boolean',
      )
    }
  })

  test('validates extension actions without ambient tab or frame targeting', () => {
    expect(commandSupportsTabTarget('extension')).toBe(false)
    expect(commandSupportsFrameTarget('extension')).toBe(false)
    for (const action of ['list', 'info', 'reload', 'reconnect']) {
      expect(() => validateCommandArgs('extension', { action })).not.toThrow()
    }
    for (const action of ['reload', 'info']) {
      expect(() =>
        validateCommandArgs('extension', { action, extensionId: 'other-extension' }),
      ).not.toThrow()
      for (const extensionId of ['', '   ', 123]) {
        expect(() => validateCommandArgs('extension', { action, extensionId })).toThrow(
          'invalid command arguments for extension:',
        )
      }
    }
    expect(() => validateCommandArgs('extension', { action: 'info', extensionId: 123 })).toThrow(
      'extensionId must be a string',
    )
    for (const action of ['enable', 'disable', 'uninstall']) {
      expect(() =>
        validateCommandArgs('extension', { action, extensionId: 'other-extension' }),
      ).not.toThrow()
      // enable/disable/uninstall 必须带非空字符串 extensionId
      for (const extensionId of [undefined, null, '', '   ', 123]) {
        expect(() => validateCommandArgs('extension', { action, extensionId })).toThrow(
          'invalid command arguments for extension:',
        )
      }
    }
    expect(() => validateCommandArgs('extension', { action: 'enable', extensionId: 123 })).toThrow(
      'extensionId must be a string',
    )
    expect(() => validateCommandArgs('extension', { action: 'enable', extensionId: '  ' })).toThrow(
      'extensionId must be a non-empty string',
    )
    for (const action of [undefined, null, '', 123, 'restart', 'reload ']) {
      expect(() => validateCommandArgs('extension', { action })).toThrow(
        'invalid command arguments for extension:',
      )
    }
    expect(() => validateCommandArgs('extension', { action: 'restart' })).toThrow(
      'action must be list, info, reload, reconnect, enable, disable or uninstall',
    )
  })

  test('keeps command names unique', () => {
    const names = COMMAND_CATALOG.map((spec) => spec.name)
    expect(new Set(names).size).toBe(names.length)
  })

  test('keeps targetable command specs aligned with the extension handlers', () => {
    const routerCommands = createCommandHandlers(
      stub<Parameters<typeof createCommandHandlers>[0]>({}),
    ).commands
    const targetableRouterCommands = routerCommands
      .filter((command) => commandSupportsTabTarget(command))
      .sort()

    expect(
      COMMAND_CATALOG.filter((spec) => spec.supportsTabTarget)
        .map((spec) => spec.name)
        .sort(),
    ).toEqual(targetableRouterCommands)
  })

  test('keeps the command catalog complete for extension handlers', () => {
    const routerCommands = createCommandHandlers(
      stub<Parameters<typeof createCommandHandlers>[0]>({}),
    ).commands
    const catalogCommands = COMMAND_CATALOG.map((descriptor) => descriptor.name).sort()

    expect([...routerCommands].sort()).toEqual(catalogCommands)
  })

  test('validates common command argument shapes', () => {
    expect(() => validateCommandArgs('goto', { url: 123 })).toThrow(
      'invalid command arguments for goto: url must be a string',
    )
    expect(() => validateCommandArgs('feed', { selector: 123 })).toThrow(
      'invalid command arguments for feed: selector must be a string',
    )
    expect(() => validateCommandArgs('feed', { limit: -1 })).toThrow(
      'invalid command arguments for feed: limit must be a non-negative integer',
    )
    expect(() => validateCommandArgs('feed', { dedupe: 'time' })).toThrow(
      'invalid command arguments for feed: dedupe must be url, text, or none',
    )
    expect(() =>
      validateCommandArgs('batch', { steps: [{ command: 'goto', args: { url: 123 } }] }),
    ).toThrow(
      'invalid command arguments for batch: step 1: invalid command arguments for goto: url must be a string',
    )
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'goto', args: { url: 'https://example.com' } }],
        continueOnError: 'yes',
      }),
    ).toThrow('invalid command arguments for batch: continueOnError must be a boolean')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'goto', args: { url: 'https://example.com' } }],
        retries: -1,
      }),
    ).toThrow('invalid command arguments for batch: retries must be a non-negative integer')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'goto', args: { url: 'https://example.com' } }],
        retryDelayMs: -1,
      }),
    ).toThrow('invalid command arguments for batch: retryDelayMs must be a non-negative number')
    expect(() => validateCommandArgs('goto', { url: 'https://example.com' })).not.toThrow()
  })

  test('validates batch when conditions and step metadata', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', when: { step: 1 } }],
      }),
    ).toThrow(
      'invalid command arguments for batch: step 1: when must declare exactly one of equals, truthy, or exists',
    )
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', when: { step: 1, path: 5, truthy: true } }],
      }),
    ).toThrow('invalid command arguments for batch: step 1: when.path must be a string')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', when: { step: 0, path: 'x', truthy: true } }],
      }),
    ).toThrow(
      'invalid command arguments for batch: step 1: when.step must be a step id string or a positive integer',
    )
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', when: { step: 1, truthy: 'yes' } }],
      }),
    ).toThrow('invalid command arguments for batch: step 1: when.truthy must be a boolean')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', id: 123 }],
      }),
    ).toThrow('invalid command arguments for batch: step 1: id must be a non-empty string')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', skipRemainingOnFailure: 'yes' }],
      }),
    ).toThrow(
      'invalid command arguments for batch: step 1: skipRemainingOnFailure must be a boolean',
    )
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          { command: 'snapshot' },
          { command: 'snapshot' },
          { command: 'snapshot', when: { step: 3, path: 'x', truthy: true } },
        ],
      }),
    ).toThrow(
      'invalid command arguments for batch: step 3: when.step must reference an earlier step: 3',
    )
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          { command: 'snapshot', id: 'snap' },
          { command: 'snapshot', when: { step: 'snap', path: 'snapshotId', truthy: true } },
        ],
      }),
    ).not.toThrow()
  })

  test('validates script command arguments', () => {
    expect(() =>
      validateCommandArgs('script', { action: 'add', source: 'window.x = 1' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('script', { action: 'add', source: 'window.x = 1', global: true }),
    ).not.toThrow()
    expect(() => validateCommandArgs('script', { action: 'list' })).not.toThrow()
    expect(() => validateCommandArgs('script', { action: 'remove', id: 'script_1' })).not.toThrow()
    expect(() => validateCommandArgs('script', { action: 'remove', all: true })).not.toThrow()
    expect(() => validateCommandArgs('script', { action: 'add' })).toThrow(
      'invalid command arguments for script: source must be a non-empty string',
    )
    expect(() =>
      validateCommandArgs('script', { action: 'add', source: 'window.x = 1', global: 'yes' }),
    ).toThrow('invalid command arguments for script: global must be a boolean')
    expect(() => validateCommandArgs('script', { action: 'remove', all: 'yes' })).toThrow(
      'invalid command arguments for script: all must be a boolean',
    )
    expect(() => validateCommandArgs('script', { action: 'run' })).toThrow(
      'invalid command arguments for script: unsupported action',
    )
  })

  test('scopes the script tab target to the add action', () => {
    // 命令级仍是控制面（list/remove 不能被强制 attach），只有 add 需要 tab 目标
    expect(commandSupportsTabTarget('script')).toBe(false)
    expect(commandSupportsTabTargetForAction('script', 'add')).toBe(true)
    expect(commandSupportsTabTargetForAction('script', 'list')).toBe(false)
    expect(commandSupportsTabTargetForAction('script', 'remove')).toBe(false)
    expect(commandSupportsTabTargetForAction('script')).toBe(false)
    expect(commandSupportsTabTargetForAction('click', 'anything')).toBe(true)
  })

  test('validates fillform fields', () => {
    expect(() =>
      validateCommandArgs('fillform', {
        fields: [
          { selector: '#a', value: '1' },
          { selector: '#b', value: '2' },
        ],
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('fillform', { fields: [{ selector: '#a', value: '' }] }),
    ).not.toThrow()

    expect(() => validateCommandArgs('fillform', {})).toThrow(
      'invalid command arguments for fillform: fields must be an array',
    )
    expect(() => validateCommandArgs('fillform', { fields: 'x' })).toThrow(
      'invalid command arguments for fillform: fields must be an array',
    )
    expect(() => validateCommandArgs('fillform', { fields: [] })).toThrow(
      'invalid command arguments for fillform: fields must contain 1 to 50 items',
    )
    expect(() =>
      validateCommandArgs('fillform', {
        fields: Array.from({ length: 51 }, () => ({ selector: '#a', value: 'x' })),
      }),
    ).toThrow('invalid command arguments for fillform: fields must contain 1 to 50 items')
    expect(() => validateCommandArgs('fillform', { fields: ['#a'] })).toThrow(
      'invalid command arguments for fillform: fields[0] must be an object',
    )
    expect(() => validateCommandArgs('fillform', { fields: [{ value: 'x' }] })).toThrow(
      'invalid command arguments for fillform: fields[0].selector must be a non-empty string',
    )
    expect(() =>
      validateCommandArgs('fillform', { fields: [{ selector: ' ', value: 'x' }] }),
    ).toThrow(
      'invalid command arguments for fillform: fields[0].selector must be a non-empty string',
    )
    expect(() =>
      validateCommandArgs('fillform', { fields: [{ selector: '#a', value: 42 }] }),
    ).toThrow('invalid command arguments for fillform: fields[0].value must be a string')
  })

  test('validates download command arguments', () => {
    expect(() =>
      validateCommandArgs('download', {
        url: 'https://example.com/image.png',
        outputPath: '/tmp/image.png',
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('download', {
        url: 'https://example.com/image.png',
        outputPath: '/tmp/image.png',
        timeoutMs: 45_000,
      }),
    ).not.toThrow()
    expect(() => validateCommandArgs('download', { url: 'file:///etc/passwd' })).toThrow(
      'invalid command arguments for download: url must be an http or https URL',
    )
    expect(() => validateCommandArgs('download', { url: 'https://example.com/a.png' })).toThrow(
      'invalid command arguments for download: outputPath must be a non-empty string',
    )
    expect(() =>
      validateCommandArgs('download', { url: 'https://example.com/a.png', outputPath: 42 }),
    ).toThrow('outputPath must be a string')
    expect(() =>
      validateCommandArgs('download', {
        url: 'https://example.com/a.png',
        outputPath: '/tmp/a.png',
        timeoutMs: -1,
      }),
    ).toThrow('timeoutMs must be a non-negative number')
    for (const [key, max] of [
      ['retries', 5],
      ['retryDelayMs', 60_000],
    ] as const) {
      for (const value of [0, max]) {
        expect(() =>
          validateCommandArgs('download', {
            url: 'https://example.com/a',
            outputPath: '/tmp/a',
            [key]: value,
          }),
        ).not.toThrow()
      }
      for (const value of [-1, max + 1, 1.5, '2', Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() =>
          validateCommandArgs('download', {
            url: 'https://example.com/a',
            outputPath: '/tmp/a',
            [key]: value,
          }),
        ).toThrow(key)
      }
    }
    // download 支持 tab target，但不支持 frame target
    expect(commandSupportsTabTarget('download')).toBe(true)
    expect(commandSupportsFrameTarget('download')).toBe(false)
    // 文件直传需要独立的 relay 请求，不能作为 batch 步骤执行
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'download', args: { url: 'https://example.com/a.png' } }],
      }),
    ).toThrow('download cannot run as a batch step')
  })

  test('validates media list arguments and targets', () => {
    expect(() => validateCommandArgs('media', { action: 'list', resolve: true })).not.toThrow()
    expect(() =>
      validateCommandArgs('media', {
        action: 'list',
        selector: 'article[data-role="tweet"]',
        includeBackground: true,
      }),
    ).not.toThrow()
    expect(() => validateCommandArgs('media', { action: 'scan' })).toThrow('unsupported action')
    expect(() => validateCommandArgs('media', { action: 'list', resolve: 'yes' })).toThrow(
      'resolve must be a boolean',
    )
    expect(() => validateCommandArgs('media', { action: 'list', selector: 42 })).toThrow(
      'selector must be a string',
    )
    expect(() =>
      validateCommandArgs('media', { action: 'list', includeBackground: 'yes' }),
    ).toThrow('includeBackground must be a boolean')
    expect(commandSupportsTabTarget('media')).toBe(true)
    expect(commandSupportsFrameTarget('media')).toBe(true)
  })

  test('covers the remaining command schema gaps', () => {
    expect(() => validateCommandArgs('close', { all: 'yes' })).toThrow(
      'invalid command arguments for close: all must be a boolean',
    )
    for (const action of ['accept', 'dismiss', 'status', 'auto']) {
      expect(() => validateCommandArgs('dialog', { action })).not.toThrow()
    }
    expect(() => validateCommandArgs('dialog', { action: 'bogus' })).toThrow(
      'invalid command arguments for dialog: unsupported action',
    )
    expect(() => validateCommandArgs('scroll', { selector: 123 })).toThrow(
      'invalid command arguments for scroll: selector must be a string',
    )
    expect(() => validateCommandArgs('upload', { selector: '#file', files: [] })).toThrow(
      'invalid command arguments for upload: files must not be empty',
    )
    expect(() => validateCommandArgs('find', { strategy: 'role', query: 'button' })).toThrow(
      'invalid command arguments for find: role must be a non-empty string',
    )
    expect(() => validateCommandArgs('window', { action: 'bogus' })).toThrow(
      'invalid command arguments for window: unsupported action',
    )
    expect(() => validateCommandArgs('dialog', { action: 'auto' })).not.toThrow()
    expect(() => validateCommandArgs('dialog', { action: 'auto', enabled: false })).not.toThrow()
    expect(() => validateCommandArgs('downloads', { action: 'list' })).not.toThrow()
    expect(() => validateCommandArgs('downloads', { action: 'clear' })).not.toThrow()
    expect(() =>
      validateCommandArgs('downloads', { action: 'list', pageIdx: 1, pageSize: 50 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('downloads', { action: 'list', pageIdx: -1 })).toThrow(
      'invalid command arguments for downloads: pageIdx must be a non-negative integer',
    )
    expect(() => validateCommandArgs('downloads', { action: 'list', pageSize: -1 })).toThrow(
      'invalid command arguments for downloads: pageSize must be a non-negative integer',
    )
    expect(() =>
      validateCommandArgs('find', {
        strategy: 'text',
        query: 'submit',
        action: 'fill',
        value: 'ok',
      }),
    ).not.toThrow()
  })

  test('validates downloads actions and action-scoped fields', () => {
    expect(() => validateCommandArgs('downloads', {})).not.toThrow()
    expect(() =>
      validateCommandArgs('downloads', { action: 'list', limit: 5, cursor: 'abc' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('downloads', { action: 'list', pageIdx: 0, pageSize: 10 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('downloads', { action: 'list', id: 1 })).toThrow(
      'id is not allowed for downloads action list',
    )
    expect(() => validateCommandArgs('downloads', { action: 'destroy' })).toThrow(
      'invalid command arguments for downloads: unsupported action',
    )

    for (const action of ['pause', 'resume', 'cancel', 'remove-file']) {
      expect(() => validateCommandArgs('downloads', { action, id: 3 })).not.toThrow()
      expect(() => validateCommandArgs('downloads', { action })).toThrow(
        'invalid command arguments for downloads: id must be a positive integer',
      )
      for (const badId of [0, -1, 1.5, '3', Number.NaN, Number.POSITIVE_INFINITY, null]) {
        expect(() => validateCommandArgs('downloads', { action, id: badId })).toThrow()
      }
      for (const field of ['pageIdx', 'pageSize', 'limit', 'cursor']) {
        const value = field === 'cursor' ? 'abc' : 1
        expect(() => validateCommandArgs('downloads', { action, id: 3, [field]: value })).toThrow(
          `${field} is not allowed for downloads action ${action}`,
        )
      }
    }

    expect(() => validateCommandArgs('downloads', { action: 'clear', id: 1 })).toThrow(
      'id is not allowed for downloads action clear',
    )
    for (const field of ['pageIdx', 'pageSize', 'limit', 'cursor']) {
      const value = field === 'cursor' ? 'abc' : 1
      expect(() => validateCommandArgs('downloads', { action: 'clear', [field]: value })).toThrow(
        `${field} is not allowed for downloads action clear`,
      )
    }
    expect(() => validateCommandArgs('downloads', { action: 'list', pageIdx: -1 })).toThrow(
      'invalid command arguments for downloads: pageIdx must be a non-negative integer',
    )
    expect(() => validateCommandArgs('downloads', { action: 'list', pageSize: -1 })).toThrow(
      'invalid command arguments for downloads: pageSize must be a non-negative integer',
    )
  })

  test('accepts empty content values while keeping locators required', () => {
    // 清空字段/剪贴板/存储是合法语义：空串与纯空白都必须能通过参数校验
    expect(() => validateCommandArgs('fill', { selector: '#a', value: '' })).not.toThrow()
    expect(() => validateCommandArgs('fill', { selector: '#a', value: '   ' })).not.toThrow()
    expect(() => validateCommandArgs('type', { selector: '#a', value: '' })).not.toThrow()
    expect(() => validateCommandArgs('type', { selector: '#a', value: ' ' })).not.toThrow()
    expect(() => validateCommandArgs('select', { selector: '#a', value: '' })).not.toThrow()
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', action: 'fill', value: '' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', action: 'type', value: '  ' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('storage', { action: 'set', key: 'k', value: '' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('cookies', { action: 'set', name: 'n', value: '' }),
    ).not.toThrow()
    expect(() => validateCommandArgs('clipboard', { action: 'write', text: '' })).not.toThrow()
    expect(() => validateCommandArgs('keyboard', { action: 'type', text: '' })).not.toThrow()

    // 参数缺失与定位符仍按原契约报错
    expect(() => validateCommandArgs('fill', { selector: '#a' })).toThrow(
      'invalid command arguments for fill: value must be a non-empty string',
    )
    expect(() => validateCommandArgs('fill', { selector: ' ', value: 'x' })).toThrow(
      'invalid command arguments for fill: selector must be a non-empty string',
    )
    expect(() => validateCommandArgs('fill', { value: 'x' })).toThrow(
      'invalid command arguments for fill: selector must be a non-empty string',
    )
    expect(() => validateCommandArgs('select', { selector: '#a', value: 42 })).toThrow(
      'invalid command arguments for select: value must be a string',
    )
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', action: 'fill' }),
    ).toThrow('invalid command arguments for find: value must be a non-empty string')
    expect(() => validateCommandArgs('keyboard', { action: 'type' })).toThrow(
      'invalid command arguments for keyboard: text must be a non-empty string',
    )
    expect(() => validateCommandArgs('cookies', { action: 'set', name: '', value: 'x' })).toThrow(
      'invalid command arguments for cookies: name must be a non-empty string',
    )
  })

  test('requires explicit state write content while preserving empty strings', () => {
    for (const [command, args, field] of [
      ['cookies', { action: 'set', name: 'n' }, 'value'],
      ['storage', { action: 'set', key: 'k' }, 'value'],
      ['clipboard', { action: 'write' }, 'text'],
    ] as const) {
      expect(() => validateCommandArgs(command, args)).toThrow(field)
      for (const value of [undefined, null, 42]) {
        expect(() => validateCommandArgs(command, { ...args, [field]: value })).toThrow(field)
      }
      for (const value of ['', '   ']) {
        expect(() => validateCommandArgs(command, { ...args, [field]: value })).not.toThrow()
      }
    }
    for (const [command, field] of [
      ['cookies', 'name'],
      ['storage', 'key'],
    ] as const) {
      expect(() => validateCommandArgs(command, { action: 'set', value: '' })).toThrow(field)
      for (const value of [undefined, null, '', '   ', 42]) {
        expect(() =>
          validateCommandArgs(command, { action: 'set', value: '', [field]: value }),
        ).toThrow(field)
      }
    }
  })

  test('keeps non-write state shapes optional and rejects data-only storage writes', () => {
    for (const action of ['get', 'list', 'clear', 'delete']) {
      expect(() => validateCommandArgs('cookies', { action })).not.toThrow()
      expect(() => validateCommandArgs('cookies', { action, value: '' })).not.toThrow()
    }
    for (const action of ['get', 'clear', 'delete']) {
      expect(() => validateCommandArgs('storage', { action })).not.toThrow()
      expect(() => validateCommandArgs('storage', { action, value: '' })).not.toThrow()
    }
    expect(() => validateCommandArgs('clipboard', { action: 'read' })).not.toThrow()
    expect(() => validateCommandArgs('clipboard', { action: 'read', text: '' })).not.toThrow()
    for (const data of [{ k: 'v' }, []]) {
      expect(() => validateCommandArgs('storage', { action: 'set', data })).toThrow('key')
      expect(() => validateCommandArgs('storage', { action: 'set', key: 'k', data })).toThrow(
        'value',
      )
      expect(() =>
        validateCommandArgs('storage', { action: 'set', key: 'k', value: '', data }),
      ).not.toThrow()
    }
  })

  test('allows empty keyboard content only for text actions, never keys', () => {
    for (const action of ['type', 'inserttext', 'keydown', 'keyup']) {
      expect(() => validateCommandArgs('keyboard', { action })).toThrow()
      expect(() => validateCommandArgs('keyboard', { action, text: 'Enter' })).not.toThrow()
      for (const text of ['', '   ']) {
        const validate = () => validateCommandArgs('keyboard', { action, text })
        if (action === 'type' || action === 'inserttext') expect(validate).not.toThrow()
        else expect(validate).toThrow('text must be a non-empty string')
      }
    }
  })

  test('allows clearing every network route without a url', () => {
    expect(() => validateCommandArgs('network', { action: 'unroute' })).not.toThrow()
    expect(() => validateCommandArgs('network', { action: 'unroute', url: '**/api' })).not.toThrow()
    expect(() => validateCommandArgs('network', { action: 'route' })).toThrow(
      'invalid command arguments for network: url must be a non-empty string',
    )
  })

  test('validates timeouts for request detail and HAR stop or recover', () => {
    for (const args of [
      { action: 'request', requestId: '1:r1', timeoutMs: 60_000 },
      { action: 'har', subaction: 'stop', timeoutMs: 60_000 },
      { action: 'har', subaction: 'recover', timeoutMs: 60_000 },
    ]) {
      expect(() => validateCommandArgs('network', args)).not.toThrow()
    }
    expect(() =>
      validateCommandArgs('network', { action: 'har', subaction: 'stop', timeoutMs: '60s' }),
    ).toThrow('invalid command arguments for network: timeoutMs must be a finite number')
    expect(() =>
      validateCommandArgs('network', { action: 'requests', sort: 'newest' }),
    ).not.toThrow()
    expect(() => validateCommandArgs('network', { action: 'requests', sort: 'random' })).toThrow(
      'sort must be oldest or newest',
    )
  })

  test('validates extended find strategies, position, and candidates', () => {
    for (const strategy of ['placeholder', 'alt', 'title', 'test-id', 'exact-name']) {
      expect(() => validateCommandArgs('find', { strategy, query: 'x' })).not.toThrow()
    }

    expect(() => validateCommandArgs('find', { strategy: 'foo', query: 'x' })).toThrow(
      'invalid command arguments for find: strategy must be role, text, label, placeholder, alt, title, test-id, or exact-name',
    )

    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', position: 'middle' }),
    ).toThrow('invalid command arguments for find: position must be first, last, or nth=N')
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', position: 'nth=0' }),
    ).toThrow('invalid command arguments for find: position must be first, last, or nth=N')
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', position: 'last' }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', position: 'nth=2' }),
    ).not.toThrow()

    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', candidates: 0 }),
    ).toThrow('invalid command arguments for find: candidates must be a positive integer')
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', candidates: 3 }),
    ).not.toThrow()

    expect(() =>
      validateCommandArgs('find', {
        strategy: 'text',
        query: 'x',
        candidates: 3,
        position: 'last',
      }),
    ).toThrow('invalid command arguments for find: candidates cannot be combined with position')
    expect(() =>
      validateCommandArgs('find', {
        strategy: 'text',
        query: 'x',
        candidates: 3,
        action: 'click',
      }),
    ).toThrow('invalid command arguments for find: candidates only supports the locate action')
    expect(() =>
      validateCommandArgs('find', {
        strategy: 'text',
        query: 'x',
        candidates: 3,
        action: 'locate',
      }),
    ).not.toThrow()

    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', timeoutMs: 0 }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('find', {
        strategy: 'text',
        query: 'x',
        timeoutMs: FIND_MAX_TIMEOUT_MS,
      }),
    ).not.toThrow()
    const timeoutError = captureValidationError('find', {
      strategy: 'text',
      query: 'x',
      timeoutMs: FIND_MAX_TIMEOUT_MS + 1,
    })
    expect(timeoutError.message).toContain(`timeoutMs must be at most ${FIND_MAX_TIMEOUT_MS}`)
    expect(timeoutError.details).toMatchObject({
      field: 'timeoutMs',
      value: FIND_MAX_TIMEOUT_MS + 1,
      maxTimeoutMs: FIND_MAX_TIMEOUT_MS,
    })
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', timeoutMs: -1 }),
    ).toThrow('timeoutMs must be a non-negative integer')
  })

  test('validates diagnostics and automatic snapshot commands', () => {
    expect(commandSupportsTabTarget('actions')).toBe(true)
    expect(commandSupportsTabTarget('tracing')).toBe(true)
    expect(commandSupportsFrameTarget('tracing')).toBe(false)
    expect(() => validateCommandArgs('actions', { action: 'list' })).not.toThrow()
    expect(() => validateCommandArgs('tracing', { action: 'start' })).not.toThrow()
    expect(() => validateCommandArgs('tracing', { action: 'record' })).toThrow('unsupported action')
    expect(() =>
      validateCommandArgs('video', { action: 'start', maxDurationMs: 1000 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('video', { action: 'chapter', title: 'One' })).not.toThrow()
    expect(() => validateCommandArgs('video', { action: 'chapter' })).toThrow(
      'title must be a non-empty string',
    )
    expect(() => validateCommandArgs('set', { type: 'auto-snapshot', enabled: true })).not.toThrow()
  })

  test('validates element eval, locator and highlight options', () => {
    expect(() =>
      validateCommandArgs('eval', { script: 'el => el.textContent', element: '@e1' }),
    ).not.toThrow()
    expect(() => validateCommandArgs('eval', { script: '1', maxResultBytes: 1024 })).not.toThrow()
    expect(() => validateCommandArgs('eval', { script: '1', maxResultBytes: 0 })).toThrow(
      'maxResultBytes must be a positive integer',
    )
    expect(() => validateCommandArgs('locator', { selector: '@e1' })).not.toThrow()
    expect(() => validateCommandArgs('highlight', { selector: '@e1' })).not.toThrow()
    expect(() => validateCommandArgs('highlight', { hide: true })).not.toThrow()
    expect(() => validateCommandArgs('highlight', {})).toThrow(
      'selector is required unless hide is set',
    )
    expect(() => validateCommandArgs('highlight', { hide: true, style: '1px solid red' })).toThrow(
      'style cannot be combined with hide',
    )
  })

  test('validates eval args and pagination boundaries', () => {
    expect(() =>
      validateCommandArgs('eval', { script: 'args.keyword', args: { keyword: 'shoes' } }),
    ).not.toThrow()
    // args-json 允许嵌套 JSON 值，命令层只约束外层必须是对象、键可直接写成 args.key
    expect(() =>
      validateCommandArgs('eval', { script: 'args', args: { keyword: 'shoes', page: 2 } }),
    ).not.toThrow()
    expect(() => validateCommandArgs('eval', { script: '1', args: [] })).toThrow(
      'args must be an object',
    )
    // null 不等于"未提供"：显式传 null 仍按类型错误拒绝
    expect(() => validateCommandArgs('eval', { script: '1', args: null })).toThrow(
      'args must be an object',
    )
    expect(() => validateCommandArgs('eval', { script: '1', args: { '': 'x' } })).toThrow(
      'args keys must be non-empty strings',
    )
    expect(() => validateCommandArgs('eval', { script: '1', args: { 'a.b': 'x' } })).toThrow(
      'args keys must not contain "."',
    )

    expect(() => validateCommandArgs('eval', { script: 'text', offset: 0, limit: 1 })).not.toThrow()
    expect(() => validateCommandArgs('eval', { script: 'text', offset: -1 })).toThrow(
      'offset must be a non-negative integer',
    )
    expect(() => validateCommandArgs('eval', { script: 'text', offset: 1.5 })).toThrow(
      'offset must be a non-negative integer',
    )
    expect(() => validateCommandArgs('eval', { script: 'text', limit: 0 })).toThrow(
      'limit must be a positive integer',
    )
    expect(() => validateCommandArgs('eval', { script: 'text', limit: '10' })).toThrow(
      'limit must be a finite number',
    )
  })

  test('validates coordinate mouse and drop payloads', () => {
    expect(() => validateCommandArgs('mousemove', { x: 10, y: 20 })).not.toThrow()
    expect(() => validateCommandArgs('mousedown', { button: 'right' })).not.toThrow()
    expect(() => validateCommandArgs('mouseup', {})).not.toThrow()
    expect(() => validateCommandArgs('mousewheel', { deltaX: 0, deltaY: 100 })).not.toThrow()
    expect(() => validateCommandArgs('mousedown', { button: 'middle-right' })).toThrow(
      'unsupported mouse button',
    )
    expect(() => validateCommandArgs('mousemove', { x: NaN, y: 0 })).toThrow(
      'x must be a finite number',
    )
    expect(() =>
      validateCommandArgs('drop', {
        selector: '#drop',
        data: { 'text/plain': 'hello' },
        files: [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      }),
    ).not.toThrow()
    expect(() => validateCommandArgs('drop', { selector: '#drop' })).toThrow(
      'drop requires data or files',
    )
    expect(() =>
      validateCommandArgs('drop', { selector: '#drop', data: { 'text/plain': 1 } }),
    ).toThrow('data values must be strings')
    expect(() =>
      validateCommandArgs('drop', {
        selector: '#drop',
        files: [{ name: 'bad', mimeType: 'text/plain', dataBase64: 'not base64' }],
      }),
    ).toThrow('dataBase64 is invalid')
  })

  test('validates tab-scoped CDP methods and object params', () => {
    expect(() =>
      validateCommandArgs('cdp', {
        method: 'Runtime.evaluate',
        params: { expression: 'document.title', returnByValue: true },
      }),
    ).not.toThrow()
    for (const method of [
      'Browser.close',
      'Target.attachToTarget',
      'SystemInfo.getInfo',
      'Debugger.disable',
      'runtime.evaluate',
      'Runtime',
    ])
      expect(() => validateCommandArgs('cdp', { method })).toThrow(
        'invalid command arguments for cdp: method must be a tab-scoped CDP method',
      )
    expect(() => validateCommandArgs('cdp', { method: 'Runtime.evaluate', params: [] })).toThrow(
      'invalid command arguments for cdp: params must be an object',
    )
  })

  test('blocks debugger-domain disable methods unless allowDomainDisable is true', () => {
    for (const method of [
      'Runtime.disable',
      'Network.disable',
      'Page.disable',
      'Console.disable',
    ]) {
      const error = captureValidationError('cdp', { method })
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.message).toContain(method)
      expect(error.message).toContain('allowDomainDisable')
      expect(() => validateCommandArgs('cdp', { method, allowDomainDisable: true })).not.toThrow()
    }
    for (const method of [
      'Debugger.disable',
      'Browser.close',
      'Target.createTarget',
      'SystemInfo.getInfo',
    ]) {
      expect(() => validateCommandArgs('cdp', { method, allowDomainDisable: true })).toThrow(
        'invalid command arguments for cdp: method must be a tab-scoped CDP method',
      )
    }
    for (const method of [
      'Runtime.evaluate',
      'Page.enable',
      'Emulation.setFocusEmulationEnabled',
      'Page.setWebLifecycleState',
    ]) {
      expect(() => validateCommandArgs('cdp', { method })).not.toThrow()
    }
    expect(() =>
      validateCommandArgs('cdp', { method: 'Runtime.evaluate', allowDomainDisable: 'true' }),
    ).toThrow('invalid command arguments for cdp: allowDomainDisable must be a boolean')
  })

  test('validates WebMCP actions and object arguments', () => {
    expect(commandSupportsTabTarget('webmcp')).toBe(true)
    expect(commandSupportsFrameTarget('webmcp')).toBe(true)
    expect(() => validateCommandArgs('webmcp', { action: 'list' })).not.toThrow()
    expect(() =>
      validateCommandArgs('webmcp', { action: 'call', name: 'lookup', args: { id: 1 } }),
    ).not.toThrow()
    expect(() => validateCommandArgs('webmcp', { action: 'call', name: 'lookup' })).not.toThrow()
    expect(() => validateCommandArgs('webmcp', { action: 'call' })).toThrow(
      'name must be a non-empty string',
    )
    expect(() =>
      validateCommandArgs('webmcp', { action: 'call', name: 'lookup', args: [] }),
    ).toThrow('args must be an object')
  })

  test('validates media emulation values and device resets', () => {
    for (const [type, value] of [
      ['media-type', 'print'],
      ['reduced-motion', 'reduce'],
      ['forced-colors', 'active'],
      ['contrast', 'more'],
      ['device', 'iphone-15'],
    ])
      expect(() => validateCommandArgs('set', { type, value })).not.toThrow()
    expect(() => validateCommandArgs('set', { type: 'media-type', value: 'speech' })).toThrow(
      'media type must be print or screen',
    )
    expect(() => validateCommandArgs('set', { type: 'reduced-motion', value: 'always' })).toThrow(
      'unsupported reduced-motion value',
    )
    expect(() => validateCommandArgs('set', { type: 'device', value: '' })).not.toThrow()
  })

  test('validates HAR stop capture identity and URL options', () => {
    const args = { action: 'har', subaction: 'stop' }
    expect(() => validateCommandArgs('network', args)).not.toThrow()
    expect(() =>
      validateCommandArgs('network', { ...args, captureId: 'capture-1', includeUrls: true }),
    ).not.toThrow()
    for (const captureId of ['', '  ', 1, null]) {
      expect(() => validateCommandArgs('network', { ...args, captureId })).toThrow('captureId')
    }
    expect(() => validateCommandArgs('network', { ...args, includeUrls: 'true' })).toThrow(
      'includeUrls must be a boolean',
    )
  })

  test('reports the protocol field name and its CLI equivalent for mistyped args', () => {
    expect(() => validateCommandArgs('eval', {})).toThrow(
      'invalid command arguments for eval: script must be a non-empty string',
    )
    expect(() => validateCommandArgs('eval', {})).toThrow('args 键是 script')
    expect(() => validateCommandArgs('eval', {})).toThrow('--expr')
    expect(() => validateCommandArgs('get', { attr: 'text' })).toThrow('args 键是 selector')
    expect(() => validateCommandArgs('get', { attr: 'text' })).toThrow('get <attribute> <selector>')
  })

  test('requires a wait condition and lists the supported wait types', () => {
    expect(() => validateCommandArgs('wait', {})).toThrow(
      'one of ms, type, selector, url, text, fn is required',
    )
    expect(() => validateCommandArgs('wait', { timeout: 1000 })).toThrow(
      'one of ms, type, selector, url, text, fn is required',
    )
    expect(() => validateCommandArgs('wait', { type: 'foo' })).toThrow(
      'type must be one of time, selector, url, text, load, networkidle, fn',
    )
    expect(() => validateCommandArgs('wait', { ms: 300 })).not.toThrow()
    expect(() => validateCommandArgs('wait', { type: 'networkidle' })).not.toThrow()
    expect(() => validateCommandArgs('wait', { selector: '#done' })).not.toThrow()
  })

  test('validates search command arguments', () => {
    expect(() => validateCommandArgs('search', {})).toThrow(
      'invalid command arguments for search: query must be a non-empty string',
    )
    expect(() => validateCommandArgs('search', { query: 'Sign in' })).not.toThrow()
    expect(() => validateCommandArgs('search', { query: 'Sign in', context: -1 })).toThrow(
      'invalid command arguments for search: context must be a non-negative integer',
    )
    expect(() => validateCommandArgs('search', { query: 'Sign in', limit: 2.5 })).toThrow(
      'invalid command arguments for search: limit must be a non-negative integer',
    )
    expect(() => validateCommandArgs('search', { query: 'Sign in', limit: 20 })).not.toThrow()
    expect(() => validateCommandArgs('search', { query: '/foo[/' })).toThrow(
      'invalid command arguments for search: invalid search regex: /foo[/',
    )
    expect(() => validateCommandArgs('search', { query: '/foo/i' })).not.toThrow()
  })

  test('validates tab mark modes and keeps mark/unmark off the tab-target surface', () => {
    for (const mode of ['deliverable', 'handoff']) {
      expect(() => validateCommandArgs('tab.mark', { handle: 't1', mode })).not.toThrow()
    }
    for (const mode of [undefined, '']) {
      expect(() => validateCommandArgs('tab.mark', { handle: 't1', mode })).toThrow()
    }
    for (const mode of ['keep', 'DELIVERABLE']) {
      expect(() => validateCommandArgs('tab.mark', { handle: 't1', mode })).toThrow(
        'mode must be deliverable or handoff',
      )
    }
    expect(() => validateCommandArgs('tab.unmark', { handle: 't2' })).not.toThrow()
    // 两个命令只操作已有归属，不能像页面命令那样携带 tab 目标
    expect(commandSupportsTabTarget('tab.mark')).toBe(false)
    expect(commandSupportsTabTarget('tab.unmark')).toBe(false)
    expect(commandSupportsFrameTarget('tab.mark')).toBe(false)
    expect(getCommandDescriptor('tab.mark')?.supportsTabTarget ?? false).toBe(false)
  })
})

describe('strict protocol pre-validation (step 2)', () => {
  test('rejects unknown commands and unknown or non-step batch commands before execution', () => {
    for (const cmd of ['no-such-command', 'title', 'clik']) {
      expect(() => validateCommandArgs(cmd, {})).toThrow('invalid command arguments for')
      try {
        validateCommandArgs(cmd, {})
        throw new Error('expected validation to throw')
      } catch (error) {
        expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
      }
    }

    try {
      validateCommandArgs('batch', {
        steps: [
          { command: 'click', args: { selector: '#a' } },
          { command: 'clik', args: {} },
        ],
      })
      throw new Error('expected batch validation to throw')
    } catch (error) {
      const err = error as {
        code?: string
        details?: { stepIndex?: number; command?: string }
      }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details?.stepIndex).toBe(2)
      expect(err.details?.command).toBe('clik')
    }

    // 字符串简写与等价空 args 对象步骤走同一套严格预校验
    for (const invalid of [
      { steps: ['click'] },
      { steps: ['wait'] },
      { steps: ['batch'] },
      { steps: [{ command: 'click', args: {} }] },
      { steps: [{ command: 'run', args: { source: 'async () => 1' } }] },
      { steps: [{ command: 'download', args: {} }] },
    ]) {
      try {
        validateCommandArgs('batch', invalid)
        throw new Error('expected batch step validation to throw')
      } catch (error) {
        expect((error as { code?: string }).code).toBe('INVALID_COMMAND_ARGS')
      }
    }

    // 嵌套 batch 内部步骤的未知命令/多余字段同样被提前拒绝
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          {
            command: 'batch',
            args: { steps: [{ command: 'click', args: { selector: '#a', badField: 1 } }] },
          },
        ],
      }),
    ).toThrow('badField')

    expect(() => validateCommandArgs('batch', { steps: ['clik'] })).toThrow('clik')
    expect(() => validateCommandArgs('batch', { steps: ['download'] })).toThrow(
      'download cannot run as a batch step',
    )
    expect(() => validateCommandArgs('batch', { steps: ['run'] })).toThrow(
      'run cannot run as a batch step',
    )
    // 合法的字符串简写步骤仍可使用
    expect(() => validateCommandArgs('batch', { steps: ['status', 'snapshot'] })).not.toThrow()
  })

  test('rejects undeclared extra fields with allowed keys in details and specific hints', () => {
    try {
      validateCommandArgs('click', { selector: '#a', script: '1' })
      throw new Error('should reject')
    } catch (error) {
      const err = error as Error & {
        code?: string
        details?: { field?: string; allowed?: string[] }
      }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details?.field).toBe('script')
      expect(err.details?.allowed).toContain('selector')
      expect(err.details?.allowed).toContain('tabId')
      expect(err.details?.allowed).not.toContain('script')
    }

    expect(() => validateCommandArgs('wait', { selector: '#a', timeoutMs: 500 })).toThrow(
      'wait 的超时上限字段是 timeout',
    )
    expect(() => validateCommandArgs('wait', { selector: '#a', timeout: 500 })).not.toThrow()
    expect(() => validateCommandArgs('eval', { script: 'return 1', await: true })).toThrow(
      'eval 不支持 await 字段',
    )

    expect(() =>
      validateCommandArgs('tab.new', {
        url: 'https://example.com',
        waitFor: 'selector',
        selector: '#x',
      }),
    ).toThrow('协议 tab.new 只创建标签页')
    expect(() => validateCommandArgs('tab.new', { url: 'https://example.com' })).not.toThrow()

    for (const command of ['back', 'forward']) {
      expect(() => validateCommandArgs(command, {})).not.toThrow()
      expect(() => validateCommandArgs(command, { timeoutMs: 1000 })).toThrow('unexpected argument')
      expect(() => validateCommandArgs(command, { waitFor: 'selector' })).toThrow(
        'unexpected argument',
      )
    }
    // pdf 接受通用请求预算 timeoutMs，但仍不接受导航/等待参数
    expect(() => validateCommandArgs('pdf', {})).not.toThrow()
    expect(() => validateCommandArgs('pdf', { timeoutMs: 1000 })).not.toThrow()
    expect(() => validateCommandArgs('pdf', { waitFor: 'selector' })).toThrow('unexpected argument')
    expect(() =>
      validateCommandArgs('reload', { waitFor: 'selector', selector: '#a', timeoutMs: 2000 }),
    ).not.toThrow()
    expect(() => validateCommandArgs('reload', { waitFor: 'selector' })).toThrow('selector')

    // snapshot 没有协议 action 字段；click/fill 等字段严格按命令归属
    expect(() => validateCommandArgs('snapshot', { action: 'extract' })).toThrow(
      'unexpected argument: action',
    )
    expect(() =>
      validateCommandArgs('snapshot', { includeText: true, includeAllFields: true }),
    ).not.toThrow()
    expect(() => validateCommandArgs('fill', { selector: '#a', value: 'x', submit: true })).toThrow(
      'unexpected argument',
    )
    expect(() =>
      validateCommandArgs('fill', { selector: '#a', value: 'x', expectedValue: 'x' }),
    ).not.toThrow()

    // diagnose 保持自身更严的白名单（allowed 不是通用前导字段）
    try {
      validateCommandArgs('diagnose', { commandId: 'c1', tabId: 1 })
      throw new Error('should reject')
    } catch (error) {
      const details = (error as { details?: { allowed?: string[] } }).details
      expect(details?.allowed).toContain('commandId')
      expect(details?.allowed).not.toContain('tabId')
    }

    expect(() =>
      validateCommandArgs('network', { action: 'har', subaction: 'status', timeoutMs: 5000 }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('command', { action: 'list', pageIdx: 1, pageSize: 10 }),
    ).not.toThrow()
  })

  test('validates protocol action/subaction/type enums according to declared action fields', () => {
    try {
      validateCommandArgs('keyboard', { action: 'bogus', text: 'x' })
      throw new Error('should reject')
    } catch (error) {
      const err = error as { code?: string; details?: { allowedValues?: string[] } }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details?.allowedValues).toContain('keydown')
    }

    expect(() => validateCommandArgs('set', { type: 'bogus' })).toThrow('unsupported set type')
    expect(() =>
      validateCommandArgs('set', { type: 'viewport', width: 100, height: 200 }),
    ).not.toThrow()

    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', action: 'bogus' }),
    ).toThrow('unsupported action')
    expect(() => validateCommandArgs('find', { strategy: 'text', query: 'x' })).not.toThrow()

    expect(() => validateCommandArgs('network', { action: 'export' })).toThrow('unsupported action')
    expect(() => validateCommandArgs('network', { action: 'har' })).toThrow('subaction')
    expect(() => validateCommandArgs('network', { action: 'har', subaction: 'bogus' })).toThrow(
      'subaction must be one of',
    )
    expect(() => validateCommandArgs('network', { action: 'route', subaction: 'bogus' })).toThrow(
      'subaction must be one of',
    )
    expect(() => validateCommandArgs('network', { action: 'requests', subaction: 'list' })).toThrow(
      'subaction is not allowed',
    )

    expect(() =>
      validateCommandArgs('workspace', { action: 'assert', workspace: 'w1' }),
    ).not.toThrow()
    expect(() => validateCommandArgs('workspace', { action: 'bogus' })).toThrow(
      'unsupported action',
    )
  })
})

describe('batch step strictness and error details passthrough', () => {
  test('batch extra-field and bad-action errors preserve field/allowed/allowedValues without raw args bloat', () => {
    try {
      validateCommandArgs('batch', {
        steps: [{ command: 'click', args: { selector: '#a', script: 'x'.repeat(5000) } }],
      })
      throw new Error('expected batch field error')
    } catch (error) {
      const err = error as {
        code?: string
        details?: {
          stepIndex?: number
          field?: string
          allowed?: string[]
          value?: unknown
        }
      }
      expect(err.code).toBe('INVALID_COMMAND_ARGS')
      expect(err.details?.stepIndex).toBe(1)
      expect(err.details?.field).toBe('script')
      expect(err.details?.allowed).toContain('selector')
      expect(err.details && 'value' in err.details).toBe(false)
    }

    try {
      validateCommandArgs('batch', {
        steps: [{ command: 'keyboard', args: { action: 'bogus', text: 'x' } }],
      })
      throw new Error('expected batch action error')
    } catch (error) {
      const details = (error as { details?: { field?: string; allowedValues?: string[] } }).details
      expect(details?.field).toBe('action')
      expect(details?.allowedValues).toContain('keydown')
    }
  })

  test('rejects misspelled step-level keys and explicit empty dialog action', () => {
    for (const badKey of ['whenn', 'argss', 'foo']) {
      try {
        validateCommandArgs('batch', {
          steps: [
            { command: 'snapshot' },
            { command: 'snapshot', [badKey]: { step: 1, exists: true } },
          ],
        })
        throw new Error('expected unknown step field rejection')
      } catch (error) {
        const err = error as {
          code?: string
          details?: { stepIndex?: number; field?: string; allowed?: string[] }
        }
        expect(err.code).toBe('INVALID_COMMAND_ARGS')
        expect(err.details?.stepIndex).toBe(2)
        expect(err.details?.field).toBe(badKey)
        expect(err.details?.allowed).toContain('when')
      }
    }

    // 所有声明过的步骤级字段组合合法通过
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          { id: 's1', command: 'snapshot', args: { limit: 5 }, label: 'first' },
          {
            command: 'snapshot',
            skipRemainingOnFailure: true,
            when: { step: 's1', exists: true },
          },
        ],
      }),
    ).not.toThrow()

    expect(() => validateCommandArgs('dialog', { action: '', accept: true })).toThrow(
      'action must be a non-empty string',
    )
  })

  test('rejects frame arguments on goto and reload while leaving open and tab.new untouched', () => {
    for (const [command, args] of [
      ['goto', { url: 'https://example.com', frame: 'iframe' }],
      ['reload', { frame: 'iframe' }],
    ] as const) {
      const error = captureValidationError(command, args)
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.details).toMatchObject({ field: 'frame' })
      expect(error.message).toContain(`${command} does not support frame`)
    }
    expect(() => validateCommandArgs('goto', { url: 'https://example.com' })).not.toThrow()
    expect(() => validateCommandArgs('reload', {})).not.toThrow()
    // open 与 tab.new 不跟随导航命令拒绝 frame
    expect(() =>
      validateCommandArgs('open', { url: 'https://example.com', frame: 'iframe' }),
    ).not.toThrow()
    expect(() => validateCommandArgs('tab.new', { frame: 'iframe' })).not.toThrow()

    for (const step of [
      { command: 'goto', args: { url: 'https://example.com', frame: 'iframe' } },
      { command: 'reload', args: { frame: 'iframe' } },
    ]) {
      const error = captureValidationError('batch', { steps: [step] })
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.details).toMatchObject({ field: 'frame' })
    }
  })

  test('validates screenshot format enum and quality bounds while preserving zero', () => {
    const formatError = captureValidationError('screenshot', { format: 'webp' })
    expect(formatError.code).toBe('INVALID_COMMAND_ARGS')
    expect(formatError.details).toMatchObject({
      field: 'format',
      value: 'webp',
      allowedValues: ['png', 'jpeg'],
    })

    for (const quality of [-1, 101, 1.5]) {
      const error = captureValidationError('screenshot', { quality })
      expect(error.code).toBe('INVALID_COMMAND_ARGS')
      expect(error.details).toMatchObject({ field: 'quality', value: quality })
      expect(error.message).toContain('quality must be an integer between 0 and 100')
    }

    expect(() => validateCommandArgs('screenshot', { format: 'jpeg', quality: 0 })).not.toThrow()
    expect(() => validateCommandArgs('screenshot', { format: 'png' })).not.toThrow()
    expect(() =>
      validateCommandArgs('screenshot', {
        full: true,
        annotate: true,
        format: 'png',
        quality: 100,
      }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('screenshot', {
        annotate: true,
        format: 'jpeg',
        quality: 0,
        element: '#card',
      }),
    ).not.toThrow()
  })
})
