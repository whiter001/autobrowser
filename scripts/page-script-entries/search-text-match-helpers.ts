import { computeSearchPageTextMatches } from '../../extension/background/page-search-match-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { computeSearchPageTextMatches }
