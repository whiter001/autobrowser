import type { CommandHandler, CommandRegistry } from './types.js'

/**
 * 命令实现按需加载。
 *
 * CLI 每次调用都是独立进程，静态引入全部命令组意味着每条命令都要加载 HAR 录制、
 * 下载链路等与本次无关的模块。实测整张注册表约 225ms。改成动态 import 后，
 * 只有真正执行的那个命令才付出加载成本。
 *
 * 命令名集中在这里声明，它仍是「哪些命令真的能跑」的唯一事实来源：
 * test/command-registry.test.ts 会校验它与各实现模块导出的注册表键完全一致。
 */
type CommandLoader = () => Promise<CommandHandler>

type GroupLoader = () => Promise<CommandRegistry>

interface CommandGroup {
  commands: string[]
  load: GroupLoader
}

/**
 * 实现组 → 命令名与动态 import。同一组的多个命令共享同一次模块加载，
 * 打包器也能对这些字面量 import 做静态分析。
 *
 * 命令名 → 所属实现组。组内注册表的键就是命令名。
 */
const COMMAND_GROUPS: Record<string, CommandGroup> = {
  batch: {
    commands: ['batch'],
    load: () => import('./batch.js').then((module) => module.batchCommandRegistry),
  },
  collect: {
    commands: ['collect'],
    load: () => import('./collect.js').then((module) => module.collectCommandRegistry),
  },
  diagnostics: {
    commands: ['tracing', 'video', 'actions', 'diagnose'],
    load: () => import('./diagnostics.js').then((module) => module.diagnosticsCommandRegistry),
  },
  elements: {
    commands: [
      'click',
      'dblclick',
      'fill',
      'find',
      'locator',
      'generate-locator',
      'highlight',
      'hover',
      'press',
      'focus',
      'select',
      'check',
      'uncheck',
      'scroll',
      'drag',
      'drop',
      'mousemove',
      'mousedown',
      'mouseup',
      'mousewheel',
      'upload',
      'type',
      'keyboard',
      'scrollintoview',
    ],
    load: () => import('./elements.js').then((module) => module.elementCommandRegistry),
  },
  extension: {
    commands: ['extension'],
    load: () => import('./extension.js').then((module) => module.extensionCommandRegistry),
  },
  extract: {
    commands: ['extract'],
    load: () => import('./extract.js').then((module) => module.extractCommandRegistry),
  },
  fillform: {
    commands: ['fillform'],
    load: () => import('./fillform.js').then((module) => module.fillFormCommandRegistry),
  },
  media: {
    commands: ['download', 'media'],
    load: () => import('./media.js').then((module) => module.mediaCommandRegistry),
  },
  page: {
    commands: [
      'eval',
      'run',
      'cdp',
      'script',
      'snapshot',
      'search',
      'feed',
      'screenshot',
      'back',
      'forward',
      'reload',
      'close',
      'quit',
      'exit',
      'window',
      'frame',
      'is',
      'get',
      'dialog',
      'downloads',
      'wait',
      'console',
      'errors',
      'pdf',
    ],
    load: () => import('./page.js').then((module) => module.pageCommandRegistry),
  },
  readpage: {
    commands: ['read_page'],
    load: () => import('./read-page.js').then((module) => module.readPageCommandRegistry),
  },
  recipe: {
    commands: ['recipe'],
    load: () => import('./recipe.js').then((module) => module.recipeCommandRegistry),
  },
  server: {
    commands: [
      'help',
      '--help',
      '-h',
      'server',
      'connect',
      'status',
      'doctor',
      'replay',
      'config',
      'session',
      'attach',
      'detach',
      'close-all',
      'kill-all',
      'delete-data',
    ],
    load: () => import('./server.js').then((module) => module.serverCommandRegistry),
  },
  skill: {
    commands: ['skill'],
    load: () => import('./skill.js').then((module) => module.skillCommandRegistry),
  },
  state: {
    commands: ['cookies', 'storage', 'set', 'clipboard', 'state', 'network'],
    load: () => import('./state.js').then((module) => module.stateCommandRegistry),
  },
  // tabs 是 tab 的复数别名：同一实现，子命令与参数完全一致。
  // navigate 是 goto 的语义别名：多数自动化框架都叫 navigate，避免用户先撞 unknown command。
  tabs: {
    commands: ['tab', 'tabs', 'target', 'command', 'workspace', 'open', 'goto', 'navigate'],
    load: () => import('./tabs.js').then((module) => module.tabCommandRegistry),
  },
  version: {
    commands: ['version'],
    load: () => import('./version.js').then((module) => module.versionCommandRegistry),
  },
  webmcp: {
    commands: ['webmcp'],
    load: () => import('./webmcp.js').then((module) => module.webmcpCommandRegistry),
  },
}

function createCommandLoaders(): Record<string, CommandLoader> {
  const loaders: Record<string, CommandLoader> = {}
  for (const [group, { commands, load }] of Object.entries(COMMAND_GROUPS)) {
    for (const command of commands) {
      loaders[command] = async () => {
        const handler = (await load())[command]
        if (!handler) throw new Error(`命令 "${command}" 未在注册表 ${group} 中实现`)
        return handler
      }
    }
  }
  return loaders
}

/** 命令名 → 实现加载器。键即命令名，供未知命令纠错与分发共用。 */
export const COMMAND_LOADERS: Record<string, CommandLoader> = createCommandLoaders()

/** 供测试校验用的实现组清单，避免命令名声明与实现漂移。 */
export const COMMAND_GROUP_NAMES: string[] = Object.keys(COMMAND_GROUPS)
