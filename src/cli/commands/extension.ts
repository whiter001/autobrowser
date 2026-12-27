import {
  createActionCommand,
  helpRequestedIn,
  requestAndWrite,
  throwCommandError,
} from './shared.js'
import { getCommandActions } from './actions.js'
import type { CommandContext, CommandRegistry } from './types.js'

/**
 * 只在 `--` 分隔符之前查找帮助旗标：分隔符之后是字面量，
 * 例如 `extension enable -- --help` 的 --help 不能当成帮助请求。
 */
function helpRequestedInArgs(args: string[], context: CommandContext, helpPath: string[]): boolean {
  const separator = args.indexOf('--')
  const visible = separator === -1 ? args : args.slice(0, separator)
  return helpRequestedIn(visible, context, helpPath)
}

const handleExtension = createActionCommand({
  helpPath: ['extension'],
  allowed: getCommandActions('extension'),
  handle: async (rest, context, action) => {
    // 二级帮助必须在参数校验之前截住，否则 `extension reload --help` 会被当成 extensionId。
    if (helpRequestedInArgs(rest, context, ['extension', action])) return 0
    // enable/disable/uninstall 必须带单个非空位置参数 extensionId；reload/info 可选同一位置参数；其余 action 仍不带参数。
    if (action === 'enable' || action === 'disable' || action === 'uninstall') {
      const extensionId = rest[0]
      if (!extensionId?.trim()) {
        return throwCommandError(`missing extension id for extension ${action}`)
      }
      if (rest.length > 1) {
        return throwCommandError(`unexpected argument for extension ${action}: ${rest[1]}`)
      }
      await requestAndWrite(context, 'extension', { action, extensionId })
      return 0
    }
    if (action === 'reload' || action === 'info') {
      if (rest.length > 1) {
        return throwCommandError(`unexpected argument for extension ${action}: ${rest[1]}`)
      }
      const extensionId = rest[0]
      if (extensionId !== undefined && !extensionId.trim()) {
        return throwCommandError(`missing extension id for extension ${action}`)
      }
      await requestAndWrite(
        context,
        'extension',
        extensionId === undefined ? { action } : { action, extensionId },
      )
      return 0
    }
    if (rest.length)
      return throwCommandError(`unexpected argument for extension ${action}: ${rest[0]}`)
    await requestAndWrite(context, 'extension', { action })
    return 0
  },
})

export const extensionCommandRegistry: CommandRegistry = {
  extension: handleExtension,
}
