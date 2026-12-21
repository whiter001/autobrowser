import { createToolError } from '../../../src/core/tool-error.js'
import { readObjectArg, readStringArg } from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { WebMcpDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'

interface WebMcpCommandDependencies {
  webmcp: WebMcpDomain
}

/** webmcp 命令：工具清单与调用分发 */
export function createWebMcpCommandHandler({ webmcp }: WebMcpCommandDependencies) {
  return async function handleWebMcpCommand(
    scope: CommandRunScope,
    context?: CommandExecutionContext,
  ) {
    const { action, tabId, frameSelector, args } = scope
    if (action === 'list') return await webmcp.list(tabId, frameSelector, context)
    if (action === 'call') {
      return await webmcp.call(
        tabId,
        frameSelector,
        readStringArg(args, 'name'),
        readObjectArg(args, 'args') || {},
        context,
      )
    }
    throw createToolError('INVALID_COMMAND_ARGS', `unsupported webmcp action: ${action}`)
  }
}
