import { computeSearchPageTextMatches } from '../../extension/background/page-search-match-helper.js'
import { collectOpenShadowText } from '../../extension/background/shadow-text.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { computeSearchPageTextMatches, collectOpenShadowText }
