import path from 'node:path'
import { runInNewContext } from 'node:vm'

/** 页面注入 helper 的构建产物；由 scripts/build-page-scripts.ts 写入。 */
export const PAGE_SCRIPT_SOURCES_FILE = 'extension/background/page-script-sources.generated.ts'
/** CLI/Node 侧也要注入页面的脚本产物；src/node 不能反向导入 extension/，因此单独写到 src/core。 */
export const CORE_PAGE_SCRIPT_SOURCES_FILE = 'src/core/page-script-sources.generated.ts'

const DEFAULT_ROOT_DIR = path.resolve(import.meta.dir, '../..')

interface WrappedScriptSpec {
  constant: string
  entry: string
  /** 生成源码中从 bundle 解构到页面脚本作用域的绑定，使用 JS 解构别名语法 `导出名: 本地名`。 */
  bindings: readonly string[]
  /** extension 侧页面脚本源码的运行时访问器名（core 侧直接读生成常量）。 */
  accessor?: string
}

/**
 * 页面脚本构建入口的结构化清单项：测试通过它校验 bindings、生成常量与运行时访问器，
 * 不再扫描源码里的 JS 模板字符串。
 */
export interface PageScriptSpec {
  constant: string
  entry: string
  bindings: readonly string[]
  /** extension 运行时访问器名；core 侧脚本直接读生成常量，没有访问器 */
  accessor?: string
  target: 'extension' | 'core'
  /** true 表示生成的源码是顶层 `const { bindings } = (() => {...})();` 声明式 helper */
  declaresBindings: boolean
}

const WRAPPED_SCRIPTS: readonly WrappedScriptSpec[] = [
  {
    constant: 'PAGE_CANCELLATION_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/page-cancellation-helper.ts',
    accessor: 'getPageCancellationHelperSource',
    bindings: [
      'installPageCancellation',
      'createPageCancellationWaiter',
      'throwIfPageCancelled',
      'sleepWithPageCancellation',
      'cancelPageCancellation',
      'cleanupPageCancellation',
    ],
  },
  {
    constant: 'PAGE_CONTEXT_HELPERS_SOURCE',
    entry: 'scripts/page-script-entries/page-context-helpers.ts',
    accessor: 'getPageContextHelpersSource',
    bindings: [
      'collapseWhitespace',
      'splitWhitespaceTokens',
      'parsePageContextElementRefIndex',
      'getPageObservationState',
      'createPageNameIndex',
      'isPageContextVisible',
      'boundPageText',
      'computeStableRefIndexes',
      'truncateSnapshotToByteLimit',
      'toArray',
      'normalizeMaxDepth',
      'normalizeMaxNodes',
      'walkDeepDomRoots',
      'collectDeepElements',
      'deepCollectElements',
      'deepCollectElementsWithStats',
      'deepTextIncludes',
      'deepQuerySelectorAll',
      'deepQuerySelector',
      'deepQuerySelectorPreferVisible',
      'deepGetElementById',
      'isDeepActiveElement',
    ],
  },
  {
    constant: 'FEED_ITEM_HELPERS_SOURCE',
    entry: 'scripts/page-script-entries/feed-item-helpers.ts',
    accessor: 'getFeedItemHelpersSource',
    bindings: [
      'feedItemDedupeKey',
      'parseFeedAuthorHandle: parseAuthorHandle',
      'readFeedItemTime: readTime',
      'readFeedItemUrl: readUrl',
      'readFeedItemAuthor: readAuthor',
      'normalizeFeedTimelineContext',
      'isFeedAvatarUrl',
      'isFeedAvatarMarker',
      'isFeedAvatarImage',
      'readFeedItemMedia',
      'readFeedItemTimelineContext',
      'parseFeedRepostBy',
    ],
  },
  {
    constant: 'MEDIA_DOM_HELPERS_SOURCE',
    entry: 'scripts/page-script-entries/media-dom-helpers.ts',
    accessor: 'getMediaDomHelpersSource',
    bindings: [
      'mediaToAbsolute',
      'mediaIsVisible',
      'mediaParseSrcset',
      'mediaResolveScope',
      'mediaCollectMediaElements',
      'mediaScopedVideos',
      'mediaHasFetchableSource',
      'mediaProbeTargets',
      'mediaElementRegistry',
      'mediaVideoIdentity',
      'mediaCollectBackgroundElements',
      'mediaReadBackgroundUrl',
      'mediaNearestArticle',
      'mediaReadContainerPermalink',
      'mediaReadPermalink',
      'mediaReadScopeRoot',
      'mediaHighResolutionCandidate',
    ],
  },
  {
    constant: 'FILL_VALUE_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/fill-value-helper.ts',
    accessor: 'getFillValueHelperSource',
    bindings: ['applyFillValue'],
  },
  {
    constant: 'SEARCH_TEXT_MATCH_HELPERS_SOURCE',
    entry: 'scripts/page-script-entries/search-text-match-helpers.ts',
    accessor: 'getSearchTextMatchHelpersSource',
    bindings: ['computeSearchPageTextMatches', 'collectOpenShadowText'],
  },
  {
    constant: 'READ_PAGE_SCAN_HELPERS_SOURCE',
    entry: 'scripts/page-script-entries/read-page-scan-helpers.ts',
    accessor: 'getReadPageScanHelpersSource',
    bindings: ['scanPageText'],
  },
  {
    constant: 'PAGE_ROLE_NAME_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/page-role-name-helper.ts',
    accessor: 'getPageRoleNameHelperSource',
    bindings: ['createRoleNameResolver'],
  },
  {
    constant: 'PAGE_WAIT_CONDITION_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/page-wait-condition-helper.ts',
    accessor: 'getPageWaitConditionHelperSource',
    bindings: ['matchesWaitUrlPattern', 'waitForPageCondition', 'watchPageUrlChanges'],
  },
  {
    constant: 'INDEXEDDB_STATE_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/indexeddb-state-helper.ts',
    accessor: 'getIndexedDbStateHelperSource',
    bindings: ['dumpIndexedDbSnapshot', 'restoreIndexedDbSnapshot'],
  },
]

/**
 * 由 CLI/Node 侧（extract、collect）注入页面的 helper。
 * 与扩展侧共用同一套编译与包装流程，但产物写到 src/core 以遵守模块边界。
 */
const CORE_WRAPPED_SCRIPTS: readonly WrappedScriptSpec[] = [
  {
    constant: 'EXTRACT_PAGE_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/extract-page-helper.ts',
    bindings: ['extractPageItems'],
  },
  {
    constant: 'FEED_SIGNATURE_HELPER_SOURCE',
    entry: 'scripts/page-script-entries/feed-signature-helper.ts',
    bindings: ['collectFeedListSignature'],
  },
]

const FEED_ADAPTERS_ENTRY = 'scripts/page-script-entries/feed-adapters.ts'
const FEED_ADAPTERS_CONSTANT = 'FEED_ADAPTERS_BUNDLE_SOURCE'

/**
 * 供测试使用的结构化入口清单：扩展侧声明式 helper、core 侧 helper 与 feed adapters bundle
 * 都在这里列出 constant / entry / bindings / accessor，测试据此断言生成结果与访问器形态，
 * 无需扫描源码文本。
 */
export const PAGE_SCRIPT_SPECS: readonly PageScriptSpec[] = [
  ...WRAPPED_SCRIPTS.map((spec): PageScriptSpec => ({
    constant: spec.constant,
    entry: spec.entry,
    bindings: spec.bindings,
    ...(spec.accessor ? { accessor: spec.accessor } : {}),
    target: 'extension',
    declaresBindings: true,
  })),
  ...CORE_WRAPPED_SCRIPTS.map((spec): PageScriptSpec => ({
    constant: spec.constant,
    entry: spec.entry,
    bindings: spec.bindings,
    ...(spec.accessor ? { accessor: spec.accessor } : {}),
    target: 'core',
    declaresBindings: true,
  })),
  {
    constant: FEED_ADAPTERS_CONSTANT,
    entry: FEED_ADAPTERS_ENTRY,
    bindings: [],
    accessor: 'getFeedAdaptersBundleSource',
    target: 'extension',
    declaresBindings: false,
  },
]

/**
 * Bun 在 IIFE 输出里插入 `// 相对路径.ts` 模块注释；注释随 cwd 变化会让产物漂移，
 * 校验/重新生成就不可复现，所以这里统一剔除路径注释。
 */
function stripModulePathComments(code: string): string {
  return code.replace(/^[ \t]*\/\/ [^\n]*\.(?:ts|tsx|js|jsx|mjs|cjs)[ \t]*$/gm, '')
}

async function compilePageScriptEntry(rootDir: string, entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [path.resolve(rootDir, entry)],
    target: 'browser',
    format: 'iife',
    minify: true,
  })
  if (!result.success) {
    const details = result.logs.map((log) => String(log)).join('\n')
    throw new Error(`failed to compile page script entry ${entry}${details ? `:\n${details}` : ''}`)
  }
  const output = result.outputs[0]
  if (!output) {
    throw new Error(`page script entry ${entry} produced no output`)
  }
  const code = stripModulePathComments(await output.text()).trim()
  if (!code) {
    throw new Error(`page script entry ${entry} produced empty output`)
  }
  return code
}

/**
 * 把编译后的 IIFE bundle 包装成页面脚本可直接插值的语句：
 * bundle 把导出挂到 globalThis，这里读回并立刻删除全局键，再解构成预期名称。
 */
function wrapScriptSource(bundle: string, bindings: readonly string[]): string {
  return [
    `const { ${bindings.join(', ')} } = (() => {`,
    bundle,
    'const __autobrowserResult = globalThis.__autobrowserPageScriptExports;',
    'delete globalThis.__autobrowserPageScriptExports;',
    'return __autobrowserResult;',
    '})();',
  ].join('\n')
}

function toSingleQuotedString(value: string): string {
  let escaped = ''
  for (const char of value) {
    if (char === '\\') escaped += '\\\\'
    else if (char === "'") escaped += "\\'"
    else if (char === '\r') escaped += '\\r'
    else if (char === '\n') escaped += '\\n'
    else if (char === '\t') escaped += '\\t'
    else if (char === '\u2028') escaped += '\\u2028'
    else if (char === '\u2029') escaped += '\\u2029'
    else {
      const code = char.charCodeAt(0)
      escaped += code < 0x20 ? `\\x${code.toString(16).padStart(2, '0')}` : char
    }
  }
  return `'${escaped}'`
}

function renderConstant(name: string, value: string): string {
  return `export const ${name} =\n  ${toSingleQuotedString(value)}`
}

/**
 * 构建期校验 bundle 实际导出的名字与解构 bindings 双向一致：
 * 生成代码会在页面脚本顶层直接解构，名称漂移或导出未定义到运行期才暴露会让整段页面脚本失效。
 */
export function assertValidScriptBindings(
  bundle: string,
  bindings: readonly string[],
  label: string,
): void {
  const sandbox: Record<string, unknown> = {}
  runInNewContext(bundle, sandbox)
  const rawExports = sandbox.__autobrowserPageScriptExports
  if (rawExports === null || typeof rawExports !== 'object' || Array.isArray(rawExports)) {
    throw new Error(`page script ${label} did not export a plain exports object`)
  }
  const exportsRecord = rawExports as Record<string, unknown>
  const exportNames = Object.keys(exportsRecord)
  const exportNameSet = new Set(exportNames)
  const boundExportNames = new Set<string>()
  const localNames = new Set<string>()
  const parsedBindings: Array<{ exportName: string; localName: string }> = []
  for (const binding of bindings) {
    const parts = binding.split(':').map((part) => part.trim())
    const exportName = parts[0] ?? ''
    let localName: string
    if (parts.length === 1) {
      localName = exportName
    } else if (parts.length === 2) {
      localName = parts[1] ?? ''
    } else {
      throw new Error(`page script ${label} has invalid binding: ${JSON.stringify(binding)}`)
    }
    if (!exportName || !localName) {
      throw new Error(`page script ${label} has invalid binding: ${JSON.stringify(binding)}`)
    }
    if (localNames.has(localName)) {
      throw new Error(
        `page script ${label} has duplicate local binding name: ${localName} (binding: ${binding})`,
      )
    }
    localNames.add(localName)
    boundExportNames.add(exportName)
    parsedBindings.push({ exportName, localName })
  }
  const missingInExports = [...boundExportNames].filter((name) => !exportNameSet.has(name))
  const extraExportsNotInBindings = exportNames.filter((name) => !boundExportNames.has(name))
  if (missingInExports.length > 0 || extraExportsNotInBindings.length > 0) {
    throw new Error(
      `page script ${label} bindings mismatch: missingInExports=[${missingInExports.join(', ')}], extraExportsNotInBindings=[${extraExportsNotInBindings.join(', ')}]`,
    )
  }
  for (const { exportName } of parsedBindings) {
    if (exportsRecord[exportName] === undefined) {
      throw new Error(`page script ${label} export is undefined: ${exportName}`)
    }
  }
}

async function compileWrappedSections(
  rootDir: string,
  specs: readonly WrappedScriptSpec[],
): Promise<string[]> {
  const sections: string[] = []
  for (const spec of specs) {
    const bundle = await compilePageScriptEntry(rootDir, spec.entry)
    assertValidScriptBindings(bundle, spec.bindings, `${spec.constant} (${spec.entry})`)
    sections.push(renderConstant(spec.constant, wrapScriptSource(bundle, spec.bindings)))
  }
  return sections
}

function renderGeneratedSource(sections: readonly string[]): string {
  return [
    '/**',
    ' * 由 scripts/build-page-scripts.ts 生成，不要手改。',
    ' * 页面注入 helper 由 Bun.build 编译成自包含 IIFE 源码；修改后运行 `bun run build:page-scripts` 重新生成。',
    ' */',
    '',
    sections.join('\n\n'),
    '',
  ].join('\n')
}

/**
 * 重新编译全部页面注入 helper，并渲染 `page-script-sources.generated.ts` 的完整内容。
 */
export async function buildPageScriptsSource(rootDir: string = DEFAULT_ROOT_DIR): Promise<string> {
  const sections = await compileWrappedSections(rootDir, WRAPPED_SCRIPTS)
  const adaptersBundle = await compilePageScriptEntry(rootDir, FEED_ADAPTERS_ENTRY)
  sections.push(renderConstant(FEED_ADAPTERS_CONSTANT, adaptersBundle))
  return renderGeneratedSource(sections)
}

/**
 * 重新编译 CLI/Node 侧使用的页面注入 helper，并渲染 `src/core/page-script-sources.generated.ts`。
 */
export async function buildCorePageScriptsSource(
  rootDir: string = DEFAULT_ROOT_DIR,
): Promise<string> {
  const sections = await compileWrappedSections(rootDir, CORE_WRAPPED_SCRIPTS)
  return renderGeneratedSource(sections)
}

export interface PageScriptBuildTarget {
  file: string
  buildSource: (rootDir: string) => Promise<string>
}

/**
 * 生成目标清单：生成脚本与发布前校验共用这一份，避免目标文件名与对应 builder
 * 在多个脚本里各写一遍后漂移（写错文件名会静默生成/校验错位置）。
 */
export const PAGE_SCRIPT_BUILD_TARGETS: readonly PageScriptBuildTarget[] = [
  { file: PAGE_SCRIPT_SOURCES_FILE, buildSource: buildPageScriptsSource },
  { file: CORE_PAGE_SCRIPT_SOURCES_FILE, buildSource: buildCorePageScriptsSource },
]
