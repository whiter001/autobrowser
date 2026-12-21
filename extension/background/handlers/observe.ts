import {
  FEED_DEFAULT_DEDUPE,
  FEED_DEFAULT_LIMIT,
  FEED_DEFAULT_MAX_SCROLLS,
  FEED_DEFAULT_PAUSE_MS,
  FEED_DEFAULT_SELECTOR,
  FEED_DEFAULT_STALL_ROUNDS,
} from '../../../src/core/feed.js'
import {
  readBooleanArg,
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
  readStringArrayArg,
} from '../command-router-context.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageObserveDomain } from '../command-domains.js'
import type { CollectFeedOptions } from '../page-observe.js'
import type { CommandRunScope } from '../command-router-context.js'
import { readScreenshotOptions } from './args.js'

interface ObserveCommandDependencies {
  pageObserve: PageObserveDomain
}

/**
 * 页面观察类命令（snapshot/feed/search/read_page/screenshot）：
 * 参数读取与默认值口径集中在同一模块，避免与 CLI 默认值漂移。
 */
export function createObserveCommandHandlers({ pageObserve }: ObserveCommandDependencies) {
  async function handleSnapshot(scope: CommandRunScope) {
    const roles = readStringArrayArg(scope.args, 'roles')
    const selector = readStringArg(scope.args, 'selector')
    // includeAllFields 是 CLI 本地 export/extract 的内部开关：它们需要完整字段重建 JSONL，
    // 而根级 --response-format 只描述用户可见的输出形态，不能由子命令覆盖。
    const detailed =
      scope.args.responseFormat === 'detailed' || scope.args.includeAllFields === true
    return await pageObserve.snapshotTab(scope.tabId, scope.frameSelector, {
      selector: selector.trim() || undefined,
      ...(roles.length > 0 ? { roles } : {}),
      ...(readBooleanArg(scope.args, 'changed') ? { changed: true } : {}),
      ...(scope.args.limit !== undefined
        ? { limit: readOptionalNumberArg(scope.args, 'limit') }
        : {}),
      ...(readBooleanArg(scope.args, 'includeText') ? { includeText: true } : {}),
      responseFormat: detailed ? 'detailed' : 'concise',
    })
  }

  async function handleFeed(scope: CommandRunScope, context?: CommandExecutionContext) {
    const { args } = scope
    return await pageObserve.collectFeed(
      scope.tabId,
      {
        selector: readOptionalStringArg(args, 'selector')?.trim() || FEED_DEFAULT_SELECTOR,
        limit: readNumberArg(args, 'limit', FEED_DEFAULT_LIMIT),
        dedupe: readStringArg(args, 'dedupe', FEED_DEFAULT_DEDUPE) as CollectFeedOptions['dedupe'],
        maxScrolls: readNumberArg(args, 'maxScrolls', FEED_DEFAULT_MAX_SCROLLS),
        pauseMs: readNumberArg(args, 'pauseMs', FEED_DEFAULT_PAUSE_MS),
        stallRounds: readNumberArg(args, 'stallRounds', FEED_DEFAULT_STALL_ROUNDS),
      },
      scope.frameSelector,
      context,
    )
  }

  async function handleSearch(scope: CommandRunScope) {
    const { args } = scope
    return await pageObserve.searchPageText(
      scope.tabId,
      {
        query: readStringArg(args, 'query'),
        context: readNumberArg(args, 'context', 3),
        limit: readNumberArg(args, 'limit', args.responseFormat === 'detailed' ? 20 : 10),
        responseFormat: args.responseFormat === 'detailed' ? 'detailed' : 'concise',
        ...(args.startLine !== undefined ? { startLine: readNumberArg(args, 'startLine', 1) } : {}),
      },
      scope.frameSelector,
    )
  }

  async function handleReadPage(scope: CommandRunScope, context?: CommandExecutionContext) {
    const { args } = scope
    const cursor = readOptionalStringArg(args, 'cursor')
    const maxChars = readOptionalNumberArg(args, 'maxChars')
    const maxScreens = readOptionalNumberArg(args, 'maxScreens')
    const timeoutMs = readOptionalNumberArg(args, 'timeoutMs')
    return await pageObserve.readPage(
      scope.tabId,
      {
        ...(cursor ? { cursor } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxScreens !== undefined ? { maxScreens } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(readBooleanArg(args, 'includeCapturedText') ? { includeCapturedText: true } : {}),
      },
      scope.frameSelector,
      context,
    )
  }

  async function handleScreenshot(scope: CommandRunScope, context?: CommandExecutionContext) {
    return await pageObserve.captureScreenshot(
      scope.tabId,
      readScreenshotOptions(scope.args),
      scope.frameSelector,
      context,
    )
  }

  return { handleSnapshot, handleFeed, handleSearch, handleReadPage, handleScreenshot }
}
