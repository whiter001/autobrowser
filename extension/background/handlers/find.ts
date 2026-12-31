import { createCodedError } from '../errors.js'
import { sleep } from '../timers.js'
import { createToolError } from '../../../src/core/tool-error.js'
import {
  FIND_DEFAULT_TIMEOUT_MS,
  FIND_MAX_TIMEOUT_MS,
  FIND_POLL_INTERVAL_MS,
} from '../../../src/core/timeouts.js'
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

type FindResult = Awaited<ReturnType<PageObserveDomain['findSemanticTarget']>>

const RETRYABLE_FIND_ERROR_CODES: ReadonlySet<string> = new Set([
  'ELEMENT_NOT_FOUND',
  'WITHIN_SCOPE_NOT_FOUND',
])

/** 读取并校验本次 find 重查总窗口；timeoutMs 缺省用默认值，0 表示只做单次即时查询。 */
function readFindTimeoutMs(args: CommandArgs): number {
  const raw = args.timeoutMs
  if (raw === undefined || raw === null) return FIND_DEFAULT_TIMEOUT_MS
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > FIND_MAX_TIMEOUT_MS) {
    throw createCodedError(
      `invalid timeoutMs: expected an integer between 0 and ${FIND_MAX_TIMEOUT_MS}`,
      'INVALID_COMMAND_ARGS',
      { details: { field: 'timeoutMs', value: raw, maxTimeoutMs: FIND_MAX_TIMEOUT_MS } },
    )
  }
  return raw
}

function readContextDeadlineMs(context?: CommandExecutionContext): number | null {
  const raw = context?.deadlineAt
  if (raw === undefined || raw === null) return null
  const parsed = typeof raw === 'number' ? raw : Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function isFindHit(result: FindResult | undefined): result is FindResult {
  // 正常协议命中是 found:true 且非 empty；stub 可能省略 found，此时有 match/candidates 仍视为命中
  if (!result || result.found === false || result.empty === true) return false
  if (result.match?.ref) return true
  return Array.isArray(result.candidates) && result.candidates.length > 0
}

function readErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/** 给超时后的 ELEMENT_NOT_FOUND 补上本次等待时长与延长提示，不改 code/retryable。 */
function withFindTimeoutDetails(error: unknown, timeoutMs: number): unknown {
  if (
    typeof error !== 'object' ||
    error === null ||
    readErrorCode(error) !== 'ELEMENT_NOT_FOUND' ||
    timeoutMs <= 0
  ) {
    return error
  }
  const target = error as { details?: unknown; suggestedAction?: unknown }
  if (
    typeof target.details === 'object' &&
    target.details !== null &&
    !Array.isArray(target.details)
  ) {
    target.details = { ...(target.details as Record<string, unknown>), timeoutMs }
  }
  if (typeof target.suggestedAction === 'string' && !target.suggestedAction.includes('--timeout')) {
    target.suggestedAction = `${target.suggestedAction} Waited ${timeoutMs}ms; pass --timeout <ms> to extend.`
  }
  return target
}

/** 可被 context signal 提前唤醒的等待：abort 时清理 listener/timer，由下一轮 throwIfCancelled 报告原因。 */
function waitForFindRetry(ms: number, context?: CommandExecutionContext): Promise<void> {
  const signal = context?.signal
  if (!signal) return sleep(ms)
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    const onAbort = () => finish()
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) finish()
  })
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
    // candidates 与协议共享字段 limit 同义（Top-N）：candidates 优先，缺省时回落 limit；
    // 上限截断（200）仍由 findSemanticTarget 内部统一处理。
    const rawCandidates = Math.floor(readNumberArg(args, 'candidates', 0))
    const rawLimit = Math.floor(readNumberArg(args, 'limit', 0))
    const candidatesCount = rawCandidates > 0 ? rawCandidates : rawLimit > 0 ? rawLimit : 0
    // within 优先走协议校验（batch 已在 relay 侧拦截），这里只做透传；
    // 直接调用扩展时由 findSemanticTarget 内部统一归一 string|string[]
    const within = args.within
    const timeoutMs = readFindTimeoutMs(args)
    const findOptions: FindSemanticTargetOptions = {
      strategy: readStringArg(args, 'strategy').trim(),
      role: readStringArg(args, 'role').trim(),
      query: readStringArg(args, 'query').trim(),
      name: readStringArg(args, 'name').trim(),
      exact: args.exact === true,
      requireUnique: action !== 'locate' && action !== 'text' && !position,
      allowNoMatch: action === 'locate',
      ...(within === undefined || within === null ? {} : { within: within as string | string[] }),
      // 显式 position=first 改写为等价的 nth=1：页面脚本把缺省的 first 当作「未显式指定
      // position」，会在多候选里优先中心可点的活跃分支；显式 position 必须继续按 DOM 顺序取值。
      ...(position ? { position: position === 'first' ? 'nth=1' : position } : {}),
      ...(candidatesCount > 0 ? { candidates: candidatesCount } : {}),
    }

    // 下拉/弹窗展开动画期间目标可能已在 DOM 但尚未可见；在 timeoutMs 内重查，
    // 命中立即返回，未命中保持原有 locate/动作错误协议，不放松歧义/参数错误的即时失败。
    const waitDeadline = Date.now() + timeoutMs
    const contextDeadline = readContextDeadlineMs(context)
    const effectiveDeadline =
      contextDeadline === null ? waitDeadline : Math.min(waitDeadline, contextDeadline)
    let result: FindResult | undefined
    let failure: unknown
    let hasFailure = false
    for (;;) {
      context?.throwIfCancelled()
      result = undefined
      failure = undefined
      hasFailure = false
      try {
        result = await pageObserve().findSemanticTarget(tabId, findOptions, frameSelector)
      } catch (error) {
        failure = error
        hasFailure = true
      }
      context?.throwIfCancelled()
      if (!hasFailure && isFindHit(result)) break
      if (hasFailure && !RETRYABLE_FIND_ERROR_CODES.has(readErrorCode(failure) ?? '')) {
        throw failure
      }
      const remainingMs = effectiveDeadline - Date.now()
      if (remainingMs <= 0) break
      await waitForFindRetry(Math.min(FIND_POLL_INTERVAL_MS, remainingMs), context)
    }
    context?.throwIfCancelled()
    if (hasFailure) {
      throw withFindTimeoutDetails(failure, timeoutMs)
    }
    if (!result) {
      throw createToolError('ELEMENT_NOT_FOUND', 'semantic target result missing')
    }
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
