import * as pageScriptSources from './page-script-sources.generated.js'

/**
 * 页面注入 helper 源码的按需访问器。
 *
 * 以前这里把生成文件里的全部源码常量在模块顶层 re-export，任何模块只要 import 其中
 * 一个名字就会把全部导出面连接到调用方。改为函数取值：调用方只在真正拼装注入脚本时
 * 才读取对应常量，测试也能确认没有在模块初始化阶段提前展开。
 *
 * 注意：生成文件仍由 Bun.build 编译保留原导出（生成机制不变），因此单文件 IIFE 产物
 * 依旧包含这些字符串字面量；完整的运行时懒加载需要代码分割/动态导入，与扩展入口必须是
 * 经典脚本的约束冲突，收益由 scripts/measure-sw-startup.ts 实测评估。
 */
export function getFeedAdaptersBundleSource(): string {
  return pageScriptSources.FEED_ADAPTERS_BUNDLE_SOURCE
}

export function getFeedItemHelpersSource(): string {
  return pageScriptSources.FEED_ITEM_HELPERS_SOURCE
}

export function getFillValueHelperSource(): string {
  return pageScriptSources.FILL_VALUE_HELPER_SOURCE
}

export function getMediaDomHelpersSource(): string {
  return pageScriptSources.MEDIA_DOM_HELPERS_SOURCE
}

export function getPageCancellationHelperSource(): string {
  return pageScriptSources.PAGE_CANCELLATION_HELPER_SOURCE
}

export function getPageContextHelpersSource(): string {
  return pageScriptSources.PAGE_CONTEXT_HELPERS_SOURCE
}

export function getPageRoleNameHelperSource(): string {
  return pageScriptSources.PAGE_ROLE_NAME_HELPER_SOURCE
}

export function getPageWaitConditionHelperSource(): string {
  return pageScriptSources.PAGE_WAIT_CONDITION_HELPER_SOURCE
}

export function getIndexedDbStateHelperSource(): string {
  return pageScriptSources.INDEXEDDB_STATE_HELPER_SOURCE
}

export function getReadPageScanHelpersSource(): string {
  return pageScriptSources.READ_PAGE_SCAN_HELPERS_SOURCE
}

export function getSearchTextMatchHelpersSource(): string {
  return pageScriptSources.SEARCH_TEXT_MATCH_HELPERS_SOURCE
}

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
    getFeedAdaptersBundleSource(),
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

/** 组装 IndexedDB 快照导出表达式：helper 源码只活在 async IIFE 函数体内，不污染页面全局。 */
export function buildIndexedDbSnapshotExpression(options: Record<string, unknown> = {}): string {
  return `(async () => {\n${getIndexedDbStateHelperSource()}\nreturn await dumpIndexedDbSnapshot(${JSON.stringify(options)});\n})()`
}

/** 组装 IndexedDB 快照恢复表达式：目标库与 store 已由 helper 核对存在，不建库不改版本。 */
export function buildIndexedDbRestoreExpression(snapshotData: unknown): string {
  return `(async () => {\n${getIndexedDbStateHelperSource()}\nreturn await restoreIndexedDbSnapshot(${JSON.stringify(snapshotData)});\n})()`
}
