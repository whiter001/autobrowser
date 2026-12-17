import { createActionCommand, requestAndWrite, throwCommandError } from './shared.js'
import { COMMAND_ACTIONS } from './actions.js'
import type { CommandRegistry } from './types.js'

const handleExtension = createActionCommand({
  helpPath: ['extension'],
  allowed: COMMAND_ACTIONS.extension.actions,
  handle: async (rest, context, action) => {
    // enable/disable 必须带单个非空位置参数 extensionId；reload 可选同一位置参数；其余 action 仍不带参数。
    if (action === 'enable' || action === 'disable') {
      const extensionId = rest[0]
      if (!extensionId) {
        return throwCommandError(`missing extension id for extension ${action}`)
      }
      if (rest.length > 1) {
        return throwCommandError(`unexpected argument for extension ${action}: ${rest[1]}`)
      }
      await requestAndWrite(context, 'extension', { action, extensionId })
      return 0
    }
    if (action === 'reload') {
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
