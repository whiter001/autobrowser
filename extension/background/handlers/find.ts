import { createCodedError } from '../errors.js'
import { createToolError } from '../../../src/core/tool-error.js'
import { getProtocolActionValues } from '../../../src/core/command-spec/protocol-actions.js'
import { readNumberArg, readStringArg } from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageInputDomain, PageObserveDomain } from '../command-domains.js'
import type { Lazy } from '../lazy.js'
import type { FindSemanticTargetOptions } from '../page-observe.js'
import type { CommandArgs, FrameSelector, TabInput } from '../types.js'

interface FindCommandDependencies {
  pageInput: Lazy<PageInputDomain>
  pageObserve: Lazy<PageObserveDomain>
}

/**
 * find 命令：语义定位命中元素后按 action 分发到对应的页面输入动作。
 * action 白名单来自协议层，避免扩展侧再维护一份与 CLI 漂移的清单。
 */
export function createFindCommandHandler({ pageInput, pageObserve }: FindCommandDependencies) {
  const findActions = getProtocolActionValues('find')

  return async function handleFindCommand(
    tabId: TabInput,
    args: CommandArgs,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const action = readStringArg(args, 'action', 'locate').trim()
    if (!findActions.includes(action)) {
      const err = createCodedError(`unsupported find action: ${action}`, 'INVALID_ACTION', {
        suggestedAction: `Supported actions are: ${findActions.join(', ')}.`,
      })
      throw err
    }
    const actionValue = readStringArg(args, 'value')
    const position = readStringArg(args, 'position').trim()
    const candidatesCount = Math.floor(readNumberArg(args, 'candidates', 0))
    // within 优先走协议校验（batch 已在 relay 侧拦截），这里只做透传；
    // 直接调用扩展时由 findSemanticTarget 内部统一归一 string|string[]
    const within = args.within
    const findOptions: FindSemanticTargetOptions = {
      strategy: readStringArg(args, 'strategy').trim(),
      role: readStringArg(args, 'role').trim(),
      query: readStringArg(args, 'query').trim(),
      name: readStringArg(args, 'name').trim(),
      exact: args.exact === true,
      requireUnique: action !== 'locate' && action !== 'text' && !position,
      allowNoMatch: action === 'locate',
      ...(within === undefined || within === null ? {} : { within: within as string | string[] }),
      ...(position ? { position } : {}),
      ...(candidatesCount > 0 ? { candidates: candidatesCount } : {}),
    }
    const result = await pageObserve().findSemanticTarget(tabId, findOptions, frameSelector)
    context?.throwIfCancelled()
    if (findOptions.candidates && Array.isArray(result.candidates)) return result
    if (action === 'locate' && result.empty === true) return result
    const ref = result.match?.ref
    if (!ref) {
      throw createToolError('ELEMENT_NOT_FOUND', result.reason || 'semantic target ref missing', {
        ...(Array.isArray(result.candidates) && result.candidates.length > 0
          ? { details: { candidates: result.candidates.slice(0, 10) } }
          : {}),
        suggestedAction:
          'Change the query or inspect the limited candidates in details; use snapshot to refresh the current page state.',
      })
    }
    if (action === 'locate') return result
    if (action === 'click') {
      return {
        ...result,
        action,
        result: await pageInput().clickSelector(tabId, ref, frameSelector, undefined, context),
      }
    }
    if (action === 'fill') {
      return {
        ...result,
        action,
        result: await pageInput().fillSelector(tabId, ref, actionValue, frameSelector, context),
      }
    }
    if (action === 'type') {
      return {
        ...result,
        action,
        result: await pageInput().typeIntoSelector(
          tabId,
          ref,
          actionValue,
          frameSelector,
          undefined,
          context,
        ),
      }
    }
    if (action === 'hover') {
      return {
        ...result,
        action,
        result: await pageInput().hoverElement(tabId, ref, frameSelector, context),
      }
    }
    if (action === 'focus') {
      return {
        ...result,
        action,
        result: await pageInput().focusElement(tabId, ref, frameSelector, context),
      }
    }
    if (action === 'check' || action === 'uncheck') {
      return {
        ...result,
        action,
        result: await pageInput().checkElement(tabId, ref, action === 'check', frameSelector),
      }
    }
    if (action === 'text') {
      const textResult = await pageInput().getAttribute(tabId, ref, 'text', frameSelector)
      return { ...result, action, result: { found: true, value: textResult.value } }
    }
    throw createToolError('INVALID_COMMAND_ARGS', `unsupported find action: ${action}`)
  }
}
