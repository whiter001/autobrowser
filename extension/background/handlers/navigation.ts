import { createToolError } from '../../../src/core/tool-error.js'
import { DEFAULT_WAIT_STATE, DEFAULT_WAIT_TIMEOUT_MS } from '../../../src/core/wait.js'
import { NAVIGATION_DEFAULT_TIMEOUT_MS } from '../../../src/core/timeouts.js'
import { isRecord } from '../../../src/core/record.js'
import {
  readBooleanArg,
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
} from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageInputDomain, PageObserveDomain } from '../command-domains.js'
import type { CommandRunScope } from '../command-router-context.js'
import type { ErrorWithCode } from '../types.js'
import type { WaitHandler } from './wait.js'

interface NavigationCommandDependencies {
  pageInput: PageInputDomain
  pageObserve: PageObserveDomain
  wait: WaitHandler
}

/**
 * 导航类命令（goto/open、reload）：导航/重载本身 + 可选的组合等待。
 *
 * 组合等待失败时把导航结果挂在错误 details.result 里，保证 agent 即使等待超时也能拿到
 * 已发生的导航结果，而不是只看到一条失败。
 */
export function createNavigationCommandHandlers({
  pageInput,
  pageObserve,
  wait,
}: NavigationCommandDependencies) {
  async function handleNavigate(scope: CommandRunScope, context?: CommandExecutionContext) {
    const { args, tabId, url, frameSelector } = scope
    const navigationResult = await pageInput.navigateTo(tabId, url, {
      timeoutMs: readNumberArg(args, 'timeoutMs', NAVIGATION_DEFAULT_TIMEOUT_MS),
      wait: readBooleanArg(args, 'wait', true),
      waitUntil: readStringArg(args, 'waitUntil', 'domquiet'),
      settleTimeoutMs: readOptionalNumberArg(args, 'settleTimeoutMs'),
      domQuietMs: readOptionalNumberArg(args, 'domQuietMs'),
      commandContext: context,
    })
    const waitFor = readOptionalStringArg(args, 'waitFor')
    if (!waitFor) return navigationResult
    const value = readStringArg(args, waitFor === 'url' ? 'waitUrl' : 'selector')
    try {
      const waited = await wait(
        tabId,
        {
          type: waitFor,
          timeout: readNumberArg(args, 'timeoutMs', DEFAULT_WAIT_TIMEOUT_MS),
          ...(waitFor === 'url' ? { url: value } : { selector: value, state: DEFAULT_WAIT_STATE }),
        },
        frameSelector,
        context,
      )
      return {
        ...(navigationResult as Record<string, unknown>),
        wait: { ...(waited as Record<string, unknown>), type: waitFor, value, completed: true },
      }
    } catch (error) {
      const failure =
        error instanceof Error
          ? (error as ErrorWithCode)
          : (new Error(String(error)) as ErrorWithCode)
      failure.details = {
        ...(isRecord(failure.details) ? failure.details : {}),
        result: {
          ...(navigationResult as Record<string, unknown>),
          navigationResult,
          wait: { type: waitFor, value, completed: false },
        },
      }
      throw failure
    }
  }

  async function handleReload(scope: CommandRunScope, context?: CommandExecutionContext) {
    const { args, tabId, frameSelector } = scope
    const reloadResult = await pageInput.reloadPage(tabId, {
      timeoutMs: readOptionalNumberArg(args, 'timeoutMs'),
      waitUntil: readOptionalStringArg(args, 'waitUntil'),
      commandContext: context,
    })
    const waitFor = readOptionalStringArg(args, 'waitFor')
    const timeout = readNumberArg(args, 'timeoutMs', DEFAULT_WAIT_TIMEOUT_MS)
    if (waitFor === 'url') {
      return {
        ...(reloadResult as Record<string, unknown>),
        wait: await pageObserve.waitForUrl(
          tabId,
          readStringArg(args, 'url'),
          timeout,
          frameSelector,
          context,
        ),
      }
    }
    if (waitFor === 'selector') {
      return {
        ...(reloadResult as Record<string, unknown>),
        wait: await pageObserve.waitForSelectorState(
          tabId,
          readStringArg(args, 'selector'),
          DEFAULT_WAIT_STATE,
          timeout,
          frameSelector,
          context,
        ),
      }
    }
    if (waitFor) {
      throw createToolError('INVALID_COMMAND_ARGS', 'reload waitFor must be url or selector')
    }
    return reloadResult
  }

  return { handleNavigate, handleReload }
}
