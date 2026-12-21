import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { COMMAND_CATALOG, commandBlockedByDialog } from '../src/core/command-definitions.js'
import { createCommandRouter } from '../extension/background/command-router.js'
import type { ExtensionState } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

/**
 * 目标 tab 有未处理 JS 对话框时的命令守卫。
 *
 * 未处理的 confirm/prompt 会冻结该 tab 的页面主线程：DOM 遍历、脚本求值、CDP attach
 * 全都拿不到回执，命令只会挂到预算耗尽。所以这些命令必须在执行前用 MODAL_OPEN 拒绝。
 *
 * 这份清单过去硬编码在 extension/background/command-router.ts 里，与命令定义各维护一份，
 * 新增命令时容易漏改。现在守卫集合由 src/core/command-definitions.ts 单点派生，
 * 这里的测试负责盯住两件事：
 * - 派生关系没被悄悄改回去（扩展侧不再自带清单）；
 * - 所有会碰页面主线程的命令都声明了守卫。
 */

/**
 * 会在目标页面里执行脚本、或依赖页面渲染结果的命令。
 *
 * 这些命令在对话框打开时要么挂死、要么拿不到有效结果，必须被守卫拦下。
 * snapshot / search 不在此列：它们自带降级路径，页面被冻结时返回 readyState:'blocked'
 * 与 modal 描述，agent 能看到「被对话框挡住」而不是挂死。
 */
const PAGE_EXECUTING_COMMANDS = [
  'click',
  'dblclick',
  'fill',
  'fillform',
  'type',
  'press',
  'keyboard',
  'focus',
  'select',
  'check',
  'uncheck',
  'scroll',
  'scrollintoview',
  'drag',
  'drop',
  'mousemove',
  'mousedown',
  'mouseup',
  'mousewheel',
  'hover',
  'highlight',
  'locator',
  'upload',
  'find',
  'eval',
  'feed',
  'get',
  'is',
  'wait',
  'media',
  'frame',
  'read_page',
  'storage',
  'clipboard',
  'state',
  'pdf',
  'set',
] as const

/** 纯内存/纯 CDP 事件读取，对话框打开时照常可用，不应被守卫拦下。 */
const DIALOG_SAFE_COMMANDS = [
  'console',
  'errors',
  'actions',
  'network',
  'downloads',
  'video',
  'tracing',
  'cookies',
] as const

describe('dialog blocking guard', () => {
  test('the guard set is derived from the command catalog', () => {
    const guarded = COMMAND_CATALOG.filter((descriptor) => descriptor.blockedByDialog).map(
      (descriptor) => descriptor.name,
    )
    expect(guarded.length).toBeGreaterThan(0)
    for (const name of guarded) {
      expect(commandBlockedByDialog(name)).toBe(true)
    }
  })

  test('every command that touches the page main thread declares the guard', () => {
    const missing = PAGE_EXECUTING_COMMANDS.filter((name) => !commandBlockedByDialog(name))
    expect(missing).toEqual([])
  })

  test('read-only commands stay usable while a dialog is open', () => {
    const wronglyGuarded = DIALOG_SAFE_COMMANDS.filter((name) => commandBlockedByDialog(name))
    expect(wronglyGuarded).toEqual([])
  })

  test('snapshot and search keep their own degraded path instead of being guarded', () => {
    // 这两个命令在页面被冻结时返回 readyState:'blocked' 与 modal 描述，
    // agent 能据此知道「被对话框挡住了」，不需要再走 MODAL_OPEN。
    expect(commandBlockedByDialog('snapshot')).toBe(false)
    expect(commandBlockedByDialog('search')).toBe(false)
  })

  test('the extension router no longer keeps its own copy of the guard list', async () => {
    const source = await readFile(
      path.resolve(import.meta.dir, '../extension/background/command-router/guards.ts'),
      'utf8',
    )
    expect(source).not.toContain('DIALOG_BLOCKED_COMMANDS')
    expect(source).toContain('commandBlockedByDialog')
  })
})

/** 守卫行为回归：这些命令在对话框打开时必须立刻失败，而不是挂到预算耗尽。 */
const GUARDED_COMMANDS_WITH_ARGS: ReadonlyArray<{
  command: string
  args: Record<string, unknown>
}> = [
  { command: 'read_page', args: {} },
  { command: 'storage', args: { action: 'get' } },
  { command: 'clipboard', args: { action: 'read' } },
  { command: 'state', args: { action: 'save' } },
  { command: 'pdf', args: {} },
  { command: 'set', args: { type: 'viewport', width: 800, height: 600 } },
]

describe('command router rejects page commands while a dialog is open', () => {
  for (const { command, args } of GUARDED_COMMANDS_WITH_ARGS) {
    test(`${command} is rejected with MODAL_OPEN instead of hanging`, async () => {
      const state = stub<ExtensionState>({
        targeting: stub<ExtensionState['targeting']>({
          targetTabId: null as number | null,
          tabIdsByHandle: new Map<string, number>(),
          tabHandles: new Map<number, string>(),
          selectedFrames: new Map<number, string>(),
          pageEpochs: new Map<number, number>(),
        }),
        session: stub<ExtensionState['session']>({
          dialogs: new Map([
            [
              1,
              {
                open: true,
                type: 'confirm',
                message: 'Continue?',
                defaultPrompt: '',
                url: 'https://example.com',
                openedAt: new Date().toISOString(),
              },
            ],
          ]),
          lastDialog: null,
          consoleMessages: [],
          pageErrors: [],
          emulation: new Map(),
          actionLog: [],
          autoSnapshot: false,
        }),
      })

      const router = createCommandRouter(
        stub<Parameters<typeof createCommandRouter>[0]>({
          state,
          getTargetTab: async () => stubTab(1),
          listTabs: async () => [],
        }),
      )

      await expect(
        router.handleCommand({ command, args: { ...args, tabId: 1 } }),
      ).rejects.toMatchObject({
        code: 'MODAL_OPEN',
        suggestedAction: expect.stringContaining("run 'dialog accept'"),
      })
    })
  }
})
