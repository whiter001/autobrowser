/**
 * extension 命令组：reload/info 可选 extensionId，enable/disable/uninstall 必填 extensionId，其余 action 不带 extensionId。
 */

import { COMMAND_ACTIONS } from '../commands/schema.js'
import { createCommandArgsValidationError, readStringField } from './helpers.js'

const EXTENSION_COMMANDS: ReadonlySet<string> = new Set(['extension'])

/** 与 CLI 帮助面的 action 列表同源；派生自共享 COMMAND_TREE，消息文案逐字一致。 */
const EXTENSION_ACTIONS = COMMAND_ACTIONS.extension?.actions ?? []

function formatActionChoices(actions: readonly string[]): string {
  if (actions.length <= 1) return actions.join('')
  return `${actions.slice(0, -1).join(', ')} or ${actions[actions.length - 1] ?? ''}`
}

export function validateExtensionArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!EXTENSION_COMMANDS.has(command)) return false
  switch (command) {
    case 'extension': {
      const action = readStringField(normalizedArgs, 'action', command)
      if (action === 'enable' || action === 'disable' || action === 'uninstall') {
        readStringField(normalizedArgs, 'extensionId', command)
        return
      }
      if (action === 'reload' || action === 'info') {
        readStringField(normalizedArgs, 'extensionId', command, { required: false })
        return
      }
      if (action === undefined || !EXTENSION_ACTIONS.includes(action)) {
        throw createCommandArgsValidationError(
          command,
          `action must be ${formatActionChoices(EXTENSION_ACTIONS)}`,
          {
            field: 'action',
            value: action,
          },
        )
      }
      return
    }
  }
  return true
}
