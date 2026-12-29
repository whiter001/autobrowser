import { createToolError } from '../../../src/core/tool-error.js'
import { DEFAULT_WAIT_STATE } from '../../../src/core/wait.js'
import { NAVIGATION_DEFAULT_TIMEOUT_MS } from '../../../src/core/timeouts.js'
import { WAIT_NOT_CONFIRMED_DIAGNOSTIC_HINT } from '../page-observe-wait-condition.js'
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
    const { command, args, tabId, url, frameSelector } = scope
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
    const value = readStringArg(
      args,
      waitFor === 'url' ? 'waitUrl' : waitFor === 'text' ? 'text' : 'selector',
    )
    const timeout = readNumberArg(args, 'timeoutMs', NAVIGATION_DEFAULT_TIMEOUT_MS)
    try {
      const waited = await wait(
        tabId,
        {
          type: waitFor,
          timeout,
          ...(waitFor === 'url'
            ? { url: value }
            : waitFor === 'text'
              ? { text: value }
              : { selector: value, state: DEFAULT_WAIT_STATE }),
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
      const existingDetails = isRecord(failure.details) ? failure.details : {}
      const waitResult = { type: waitFor, value, completed: false }
      if (failure.code !== 'WAIT_NOT_CONFIRMED') {
        failure.details = {
          ...existingDetails,
          result: {
            ...(navigationResult as Record<string, unknown>),
            navigationResult,
            wait: waitResult,
          },
        }
        throw failure
      }
      // 等待条件超时 ≠ 导航失败：导航已经跑过，agent 最需要知道的是"页面已返回，别盲目 reload"。
      // 这里按 navigateTo 的真实字段如实反映提交/完成状态，而不是一律写成已提交。
      const outcome =
        typeof navigationResult.outcome === 'string' ? navigationResult.outcome : undefined
      const navigationCommitted =
        navigationResult.committed === true ||
        (navigationResult.committed === undefined && outcome === 'completed')
      const observedUrl =
        typeof navigationResult.observedUrl === 'string' ? navigationResult.observedUrl : undefined
      const observedTitle =
        typeof navigationResult.observedTitle === 'string'
          ? navigationResult.observedTitle
          : undefined
      const timeoutMs =
        typeof existingDetails.timeoutMs === 'number' ? existingDetails.timeoutMs : timeout
      const originalMessage = failure.message
      const navigationState = navigationCommitted
        ? 'the navigation committed and the page returned'
        : 'the navigation was dispatched but has not committed yet'
      const alternative =
        waitFor === 'selector'
          ? `try --wait-for text "<visible text>" or find text <text> instead`
          : waitFor === 'text'
            ? `try --wait-for selector "<css>" or find text <text> instead`
            : `check the actual URL and try --wait-for text "<visible text>" instead`
      failure.message =
        `${command}: ${navigationState}, but --wait-for ${waitFor} "${value}" was not satisfied within ${timeoutMs}ms ` +
        `(${originalMessage}); do not re-run goto/reload blindly — inspect the page URL/snapshot first, then ${alternative}.`
      failure.suggestedAction =
        `The page may already be loaded: check error.details.observedUrl/observedTitle (or run 'get url' and 'snapshot') ` +
        `before re-running ${command}${observedUrl ? ` (observed ${observedUrl})` : ''}${observedTitle ? `, title "${observedTitle}"` : ''}; ` +
        `if it is on the target page, wait for a different condition instead (${alternative}) or raise --timeout-ms only if the content is genuinely slow. ` +
        WAIT_NOT_CONFIRMED_DIAGNOSTIC_HINT
      failure.details = {
        ...existingDetails,
        navigationCommitted,
        ...(outcome !== undefined
          ? { navigationOutcome: outcome, navigationCompleted: outcome === 'completed' }
          : {}),
        ...(observedUrl !== undefined ? { observedUrl } : {}),
        ...(observedTitle !== undefined ? { observedTitle } : {}),
        waitType: waitFor,
        waitValue: value,
        result: {
          ...(navigationResult as Record<string, unknown>),
          navigationResult,
          wait: waitResult,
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
    const timeout = readNumberArg(args, 'timeoutMs', NAVIGATION_DEFAULT_TIMEOUT_MS)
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
