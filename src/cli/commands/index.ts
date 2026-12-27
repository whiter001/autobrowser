import type { CommandHandler, CommandRegistry } from './types.js'
import {
  COMMAND_LOADER_GROUPS,
  getTopLevelHelpNode,
  type CommandLoaderGroup,
} from '../../core/command-definitions.js'

/**
 * 命令实现按需加载。
 *
 * CLI 每次调用都是独立进程，静态引入全部命令组意味着每条命令都要加载 HAR 录制、
 * 下载链路等与本次无关的模块。实测整张注册表约 225ms。改成动态 import 后，
 * 只有真正执行的那个命令才付出加载成本。
 *
 * 命令名、别名与实现组统一由 src/core/commands/schema.ts 声明（兼容门面为 src/core/command-definitions.ts）；
 * 本文件只负责「实现组 → 动态 import」，test/command-registry.test.ts 会校验注册表键完全一致。
 */
type CommandLoader = () => Promise<CommandHandler>

type GroupLoader = () => Promise<CommandRegistry>

/**
 * 实现组 → 动态 import。组内命令与别名从命令定义派生，不在这里再抄一遍。
 * 打包器能对这些字面量 import 做静态分析。
 */
const GROUP_LOADERS: Record<CommandLoaderGroup, GroupLoader> = {
  batch: () => import('./batch.js').then((module) => module.batchCommandRegistry),
  bookmark: () => import('./bookmark.js').then((module) => module.bookmarkCommandRegistry),
  'browsing-data': () =>
    import('./browsing-data.js').then((module) => module.browsingDataCommandRegistry),
  collect: () => import('./collect.js').then((module) => module.collectCommandRegistry),
  diagnostics: () => import('./diagnostics.js').then((module) => module.diagnosticsCommandRegistry),
  elements: () => import('./elements.js').then((module) => module.elementCommandRegistry),
  extension: () => import('./extension.js').then((module) => module.extensionCommandRegistry),
  extract: () => import('./extract.js').then((module) => module.extractCommandRegistry),
  fillform: () => import('./fillform.js').then((module) => module.fillFormCommandRegistry),
  history: () => import('./history.js').then((module) => module.historyCommandRegistry),
  media: () => import('./media.js').then((module) => module.mediaCommandRegistry),
  notification: () =>
    import('./notification.js').then((module) => module.notificationCommandRegistry),
  page: () => import('./page.js').then((module) => module.pageCommandRegistry),
  proxy: () => import('./proxy.js').then((module) => module.proxyCommandRegistry),
  'reading-list': () =>
    import('./reading-list.js').then((module) => module.readingListCommandRegistry),
  readpage: () => import('./read-page.js').then((module) => module.readPageCommandRegistry),
  recipe: () => import('./recipe.js').then((module) => module.recipeCommandRegistry),
  server: () => import('./server.js').then((module) => module.serverCommandRegistry),
  skill: () => import('./skill.js').then((module) => module.skillCommandRegistry),
  state: () => import('./state.js').then((module) => module.stateCommandRegistry),
  'tab-group': () => import('./tab-group.js').then((module) => module.tabGroupCommandRegistry),
  tabs: () => import('./tabs.js').then((module) => module.tabCommandRegistry),
  version: () => import('./version.js').then((module) => module.versionCommandRegistry),
  webmcp: () => import('./webmcp.js').then((module) => module.webmcpCommandRegistry),
}

function createCommandLoaders(): Record<string, CommandLoader> {
  const loaders: Record<string, CommandLoader> = {}
  for (const group of Object.keys(COMMAND_LOADER_GROUPS) as CommandLoaderGroup[]) {
    const load = GROUP_LOADERS[group]
    for (const command of COMMAND_LOADER_GROUPS[group]) {
      const node = getTopLevelHelpNode(command)
      if (!node) {
        throw new Error(`命令 "${command}" 未在命令定义中声明`)
      }
      for (const key of [node.name, ...(node.aliases ?? [])]) {
        loaders[key] = async () => {
          const handler = (await load())[key]
          if (!handler) throw new Error(`命令 "${key}" 未在注册表 ${group} 中实现`)
          return handler
        }
      }
    }
  }
  return loaders
}

/** 命令名 → 实现加载器。键即命令名，供未知命令纠错与分发共用。 */
export const COMMAND_LOADERS: Record<string, CommandLoader> = createCommandLoaders()

/** 供测试校验用的实现组清单，避免命令名声明与实现漂移。 */
export const COMMAND_GROUP_NAMES: string[] = Object.keys(COMMAND_LOADER_GROUPS)
