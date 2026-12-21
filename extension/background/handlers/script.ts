import { createToolError } from '../../../src/core/tool-error.js'
import { readBooleanArg, readStringArg } from '../command-router-context.js'
import type { InitScriptDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'
import type { GetTargetTab } from '../types.js'

interface ScriptCommandDependencies {
  initScripts: InitScriptDomain
  getTargetTab: GetTargetTab
}

/** script 命令：初始化脚本的 add/list/remove 分发；add 默认绑定本次解析出的目标 tab */
export function createScriptCommandHandler({
  initScripts,
  getTargetTab,
}: ScriptCommandDependencies) {
  return async function handleScriptCommand(scope: CommandRunScope) {
    const { action, args } = scope
    if (action === 'add') {
      const source = readStringArg(args, 'source')
      if (readBooleanArg(args, 'global', false)) {
        return await initScripts.addScript(source, { global: true })
      }
      // 默认只绑定本次命令解析出的目标 tab；解析不出目标时直接报错，
      // 不能退化成 global 把脚本注入到其他 workspace 的页面。
      const tab = await getTargetTab(scope.tabId)
      return await initScripts.addScript(source, { targetTabId: tab.id })
    }
    if (action === 'list') return await initScripts.listScripts()
    if (action === 'remove') {
      if (readBooleanArg(args, 'all')) return await initScripts.removeAllScripts()
      const scriptId = readStringArg(args, 'id')
      if (!scriptId) {
        throw createToolError('INVALID_COMMAND_ARGS', 'script remove requires an id or --all')
      }
      return await initScripts.removeScript(scriptId)
    }
    throw createToolError('INVALID_COMMAND_ARGS', `unsupported script action: ${action}`)
  }
}
