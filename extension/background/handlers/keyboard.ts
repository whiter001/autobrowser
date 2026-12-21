import { createToolError } from '../../../src/core/tool-error.js'
import { readStringArg } from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageInputDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'

interface KeyboardCommandDependencies {
  pageInput: PageInputDomain
}

/** keyboard 命令：按 action 分发到逐字符输入 / 单次插入 / 按下 / 抬起 */
export function createKeyboardCommandHandler({ pageInput }: KeyboardCommandDependencies) {
  return async function handleKeyboardCommand(
    scope: CommandRunScope,
    context?: CommandExecutionContext,
  ) {
    const text = readStringArg(scope.args, 'text')
    if (scope.action === 'type') {
      return await pageInput.insertTextSequentially(scope.tabId, text, context)
    }
    if (scope.action === 'inserttext') {
      return await pageInput.insertTextOnce(scope.tabId, text, context)
    }
    if (scope.action === 'keydown') return await pageInput.keyDownOnly(scope.tabId, text, context)
    if (scope.action === 'keyup') return await pageInput.keyUpOnly(scope.tabId, text, context)
    throw createToolError('INVALID_COMMAND_ARGS', `unsupported keyboard action: ${scope.action}`)
  }
}
