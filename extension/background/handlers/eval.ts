import {
  readObjectArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
} from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageInputDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'

interface EvalCommandDependencies {
  pageInput: PageInputDomain
}

/**
 * eval 命令：组装脚本、可选参数与分页参数后交给页面求值实现。
 * maxResultBytes 的默认值取决于输出形态：detailed 不做本地截断，其余默认 32 KiB。
 */
export function createEvalCommandHandler({ pageInput }: EvalCommandDependencies) {
  return async function handleEvalCommand(
    scope: CommandRunScope,
    context?: CommandExecutionContext,
  ) {
    const { args, tabId, frameSelector } = scope
    const evalArgs = readObjectArg(args, 'args')
    const offset = readOptionalNumberArg(args, 'offset')
    const limit = readOptionalNumberArg(args, 'limit')
    return await pageInput.evaluateScript(
      tabId,
      readStringArg(args, 'script', 'document.title'),
      frameSelector,
      readOptionalNumberArg(args, 'timeoutMs'),
      readOptionalStringArg(args, 'element'),
      readOptionalNumberArg(args, 'maxResultBytes') ??
        (args.responseFormat === 'detailed' ? undefined : 32_768),
      {
        ...(evalArgs ? { args: evalArgs } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      context,
    )
  }
}
