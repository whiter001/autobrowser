import { parseSearchQueryRegex } from '../../src/core/search.js'
import type { SearchPageTextResult } from './page-search-match-helper.js'
import { getSearchTextMatchHelpersSource } from './page-script-sources.js'
export { computeSearchPageTextMatches } from './page-search-match-helper.js'
export type {
  SearchMatchLine,
  SearchWindow,
  SearchPageTextResult,
} from './page-search-match-helper.js'
import { boundPageText } from './page-context-helpers.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { getPageEpoch, withFrameSelectorOptions } from './targeting.js'
import type { FrameSelector, TabInput } from './types.js'

const SEARCH_LINE_MAX_LENGTH = 240
const SEARCH_MAX_LIMIT = 200

export interface SearchPageTextOptions {
  query?: string
  context?: number
  limit?: number
  startLine?: number
  responseFormat?: 'concise' | 'detailed'
}

/**
 * 创建页面文本搜索域，支持分页游标与正则匹配。
 */
export function createSearchFeature({
  state,
  getTargetTab,
  evaluateInTabContext,
}: PageObserveDependencies) {
  async function searchPageText(
    tabId: TabInput,
    options: SearchPageTextOptions = {},
    frameSelector: FrameSelector,
  ): Promise<SearchPageTextResult> {
    const query = String(options.query ?? '').trim()
    const context =
      typeof options.context === 'number' && Number.isFinite(options.context)
        ? Math.min(50, Math.max(0, Math.floor(options.context)))
        : 3
    const limit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.min(SEARCH_MAX_LIMIT, Math.max(0, Math.floor(options.limit)))
        : options.responseFormat === 'detailed'
          ? 20
          : 10
    const startLine =
      typeof options.startLine === 'number' && Number.isFinite(options.startLine)
        ? Math.max(1, Math.floor(options.startLine))
        : 1
    const tab = await getTargetTab(tabId)
    const pageEpoch = getPageEpoch(state, tab.id)
    const openDialog = state.session.dialogs.get(tab.id)
    if (openDialog || !query) {
      return {
        pageEpoch,
        query: boundPageText(query, 1024),
        regex: false,
        pattern: '',
        context,
        limit,
        startLine,
        readyState: openDialog ? 'blocked' : 'complete',
        totalMatches: 0,
        returned: 0,
        truncated: query.length > 1024,
        windows: [],
        ...(openDialog
          ? {
              modal: {
                open: true,
                type: openDialog.type,
                message: boundPageText(openDialog.message, 1024),
                defaultPrompt: boundPageText(openDialog.defaultPrompt, 1024),
              },
            }
          : {}),
      }
    }
    const spec = parseSearchQueryRegex(query)
    const { value } = await evaluateInTabContext<Partial<SearchPageTextResult>>(
      tab.id,
      `(() => {
        const query = ${JSON.stringify(query)};
        const pattern = ${JSON.stringify(spec.pattern)};
        const regexFlags = ${JSON.stringify(spec.flags)};
        const context = ${context};
        const limit = ${limit};
        const lineMax = ${SEARCH_LINE_MAX_LENGTH};
        const readyState = document.readyState;
${getSearchTextMatchHelpersSource()}
        const lightText = document.body?.innerText ?? '';
        const shadowText = collectOpenShadowText(document);
        const rawText = lightText && shadowText ? lightText + '\\n' + shadowText : lightText || shadowText;
        return computeSearchPageTextMatches(rawText, query, pattern, regexFlags,
          context, limit, lineMax, readyState, ${startLine},
          ${options.responseFormat === 'detailed' ? 100_000 : 32_768},
          ${options.responseFormat === 'detailed' ? 200 : 100});
      })()`,
      withFrameSelectorOptions(frameSelector),
    )
    const matches = value ?? {}
    return {
      pageEpoch,
      query: matches.query ?? boundPageText(query, 1024),
      regex: !spec.literal,
      pattern: matches.pattern ?? boundPageText(spec.pattern, 1024),
      context,
      limit,
      startLine,
      ...(matches.nextStartLine !== undefined ? { nextStartLine: matches.nextStartLine } : {}),
      readyState: matches.readyState ?? 'complete',
      totalMatches: matches.totalMatches ?? 0,
      ...(matches.empty !== undefined ? { empty: matches.empty } : {}),
      ...(matches.emptyReason !== undefined ? { emptyReason: matches.emptyReason } : {}),
      ...(matches.hint !== undefined ? { hint: matches.hint } : {}),
      returned: matches.returned ?? 0,
      truncated: matches.truncated ?? false,
      windows: matches.windows ?? [],
    }
  }

  return { searchPageText }
}
