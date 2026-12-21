import { createCodedError } from '../errors.js'
import { getPageEpoch } from '../targeting.js'
import { DEFAULT_WAIT_STATE, DEFAULT_WAIT_TIMEOUT_MS } from '../../../src/core/wait.js'
import {
  readBooleanArg,
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
} from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { MediaDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'
import type { ExtensionState, FrameSelector } from '../types.js'
import type { WaitHandler } from './wait.js'

interface MediaCommandDependencies {
  state: ExtensionState
  mediaDomain: MediaDomain
  wait: WaitHandler
}

/**
 * media 命令：可选的 selector 就绪等待 + mediaEpoch 过期检查 + 媒体列表采集。
 * epoch 检查放在等待之后、列表之前：等待期间页面可能已经换了文档，必须用最新的 pageEpoch 判定。
 */
export function createMediaCommandHandler({ state, mediaDomain, wait }: MediaCommandDependencies) {
  return async function handleMediaCommand(
    scope: CommandRunScope,
    executionFrame: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { args, tabId } = scope
    if (typeof tabId !== 'number') throw new Error('media list requires a resolved tab')
    const waitFor = readOptionalStringArg(args, 'waitFor')
    const waitResult = waitFor
      ? {
          selector: waitFor,
          completed: true,
          result: await wait(
            tabId,
            {
              type: 'selector',
              selector: waitFor,
              state: DEFAULT_WAIT_STATE,
              timeout: readNumberArg(args, 'timeoutMs', DEFAULT_WAIT_TIMEOUT_MS),
            },
            executionFrame,
            context,
          ),
        }
      : undefined
    const mediaEpoch = readOptionalNumberArg(args, 'mediaEpoch')
    if (mediaEpoch !== undefined && mediaEpoch !== getPageEpoch(state, tabId)) {
      throw createCodedError('media epoch changed; collect again', 'STALE_MEDIA_STATE')
    }
    const result = await mediaDomain.list(
      tabId,
      executionFrame,
      {
        resolve: readBooleanArg(args, 'resolve'),
        selector: readOptionalStringArg(args, 'selector') ?? null,
        includeBackground: readBooleanArg(args, 'includeBackground'),
      },
      context,
    )
    return { ...result, ...(waitResult ? { wait: waitResult } : {}) }
  }
}
