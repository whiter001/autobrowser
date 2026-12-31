import {
  boundPageText,
  collapseWhitespace,
  createPageNameIndex,
  getPageObservationState,
  isPageContextVisible,
  parsePageContextElementRefIndex,
  splitWhitespaceTokens,
} from '../../extension/background/page-context-helpers.js'
import {
  collectDeepElements,
  deepCollectElements,
  deepCollectElementsWithStats,
  deepGetElementById,
  deepQuerySelector,
  deepQuerySelectorAll,
  deepQuerySelectorPreferVisible,
  deepTextIncludes,
  isDeepActiveElement,
  normalizeMaxDepth,
  normalizeMaxNodes,
  toArray,
  walkDeepDomRoots,
} from '../../extension/background/deep-dom.js'
import {
  computeStableRefIndexes,
  truncateSnapshotToByteLimit,
} from '../../extension/background/page-observe-ref-helpers.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = {
  collapseWhitespace,
  splitWhitespaceTokens,
  parsePageContextElementRefIndex,
  getPageObservationState,
  createPageNameIndex,
  isPageContextVisible,
  boundPageText,
  computeStableRefIndexes,
  truncateSnapshotToByteLimit,
  toArray,
  normalizeMaxDepth,
  normalizeMaxNodes,
  walkDeepDomRoots,
  collectDeepElements,
  deepCollectElements,
  deepCollectElementsWithStats,
  deepTextIncludes,
  deepQuerySelectorAll,
  deepQuerySelector,
  deepQuerySelectorPreferVisible,
  deepGetElementById,
  isDeepActiveElement,
}
