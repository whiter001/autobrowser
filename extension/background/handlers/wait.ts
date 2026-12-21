import {
  DEFAULT_WAIT_STATE,
  DEFAULT_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TYPE,
  WAIT_CONDITION_KEYS,
  WAIT_TYPES,
} from '../../../src/core/wait.js'
import { createToolError } from '../../../src/core/tool-error.js'
import { readBooleanArg, readNumberArg, readStringArg } from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageObserveDomain } from '../command-domains.js'
import type { CommandArgs, FrameSelector, TabInput } from '../types.js'

interface WaitDependencies {
  pageObserve: PageObserveDomain
}

export type WaitHandler = ReturnType<typeof createWaitHandler>

/**
 * wait 命令：按条件类型分发到对应的页面观察等待实现。
 * 同时被 goto/open、reload、media 复用（组合等待），因此独立成模块而不是内嵌在注册表里。
 */
export function createWaitHandler({ pageObserve }: WaitDependencies) {
  return async function handleWait(
    tabId: TabInput,
    args: CommandArgs,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const timeout = readNumberArg(args, 'timeout', DEFAULT_WAIT_TIMEOUT_MS)
    const waitType = readStringArg(args, 'type')
    const waitMs = readNumberArg(args, 'ms', 0)
    const waitSelector = readStringArg(args, 'selector')
    const waitState = readStringArg(args, 'state', DEFAULT_WAIT_STATE)
    const waitUrl = readStringArg(args, 'url')
    const waitText = readStringArg(args, 'text')
    const waitFn = readStringArg(args, 'fn')
    const waitGone = readBooleanArg(args, 'gone', false)

    if (waitGone && waitType !== 'text' && !waitText) {
      throw createToolError('INVALID_COMMAND_ARGS', 'wait --gone requires --text <text>')
    }
    if (waitType === 'time' || waitMs > 0) {
      if (waitMs <= 0) {
        throw createToolError(
          'INVALID_COMMAND_ARGS',
          'wait type "time" requires a positive ms duration (pass --ms <ms>)',
        )
      }
      return await pageObserve.waitWithTimeout(tabId, waitMs, context)
    }
    if (waitType === 'selector' || waitSelector) {
      return await pageObserve.waitForSelectorState(
        tabId,
        waitSelector,
        waitState,
        timeout,
        frameSelector,
        context,
      )
    }
    if (waitType === 'url' || waitUrl) {
      return await pageObserve.waitForUrl(tabId, waitUrl, timeout, frameSelector, context)
    }
    if (waitType === 'text' || waitText) {
      return await pageObserve.waitForText(
        tabId,
        waitText,
        timeout,
        frameSelector,
        waitGone,
        context,
      )
    }
    if (waitType === 'load') return await pageObserve.waitForLoadEvent(tabId, timeout, context)
    if (waitType === DEFAULT_WAIT_TYPE) {
      return await pageObserve.waitForNetworkIdle(tabId, timeout, context)
    }
    if (waitType === 'fn' || waitFn) {
      return await pageObserve.waitForExpression(tabId, waitFn, timeout, frameSelector, context)
    }
    // 兜底路径：等待条件缺失或类型拼错时给出可用类型清单，避免只抛出空串错误
    const waitTypeLabel = waitType.trim() ? waitType : '(empty)'
    throw createToolError(
      'INVALID_COMMAND_ARGS',
      `unsupported wait type: ${waitTypeLabel} (valid types: ${WAIT_TYPES.join(', ')})` +
        (waitType.trim() ? '' : `; pass one of ${WAIT_CONDITION_KEYS.join(', ')}`),
    )
  }
}
