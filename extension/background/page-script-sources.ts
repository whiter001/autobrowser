import { FEED_ADAPTERS_BUNDLE_SOURCE } from './page-script-sources.generated.js'

export {
  FEED_ADAPTERS_BUNDLE_SOURCE,
  FEED_ITEM_HELPERS_SOURCE,
  FILL_VALUE_HELPER_SOURCE,
  MEDIA_DOM_HELPERS_SOURCE,
  PAGE_CANCELLATION_HELPER_SOURCE,
  PAGE_CONTEXT_HELPERS_SOURCE,
  PAGE_ROLE_NAME_HELPER_SOURCE,
  PAGE_WAIT_CONDITION_HELPER_SOURCE,
  READ_PAGE_SCAN_HELPERS_SOURCE,
  SEARCH_TEXT_MATCH_HELPERS_SOURCE,
} from './page-script-sources.generated.js'

const FEED_ADAPTER_BUNDLE_EXPORT_KEYS: Record<string, string> = {
  x: 'xFeedAdapter',
  youtube: 'youtubeFeedAdapter',
  bilibili: 'bilibiliFeedAdapter',
}

function feedAdapterExportKey(adapterId: string): string {
  const key = FEED_ADAPTER_BUNDLE_EXPORT_KEYS[adapterId]
  if (!key) {
    throw new Error(`unsupported feed adapter: ${adapterId}`)
  }
  return key
}

function wrapFeedAdapterBundle(returnExpression: string): string {
  return [
    '(() => {',
    FEED_ADAPTERS_BUNDLE_SOURCE,
    'const __autobrowserResult = globalThis.__autobrowserPageScriptExports;',
    'delete globalThis.__autobrowserPageScriptExports;',
    `return ${returnExpression};`,
    '})()',
  ].join('\n')
}

/** 生成求值为指定适配器对象的自包含表达式（bundle 构建期已包含纯适配器定义）。 */
export function buildFeedAdapterExpression(adapterId: string): string {
  return wrapFeedAdapterBundle(`__autobrowserResult.${feedAdapterExportKey(adapterId)}`)
}

/** 生成求值为匹配适配器数组的自包含表达式；空候选保持字面量 `[]`。 */
export function buildFeedAdaptersExpression(adapterIds: readonly string[]): string {
  if (adapterIds.length === 0) return '[]'
  const selections = adapterIds.map((id) => `__autobrowserResult.${feedAdapterExportKey(id)}`)
  return wrapFeedAdapterBundle(`[${selections.join(', ')}]`)
}
