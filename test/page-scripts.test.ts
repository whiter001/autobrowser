import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  assertValidScriptBindings,
  buildCorePageScriptsSource,
  buildPageScriptsSource,
  CORE_PAGE_SCRIPT_SOURCES_FILE,
  PAGE_SCRIPT_SOURCES_FILE,
} from '../scripts/lib/page-scripts.js'
import {
  EXTRACT_PAGE_HELPER_SOURCE,
  FEED_SIGNATURE_HELPER_SOURCE,
} from '../src/core/page-script-sources.generated.js'
import {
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
} from '../extension/background/page-script-sources.generated.js'

const GENERATED_SOURCES: Record<string, string> = {
  PAGE_CANCELLATION_HELPER_SOURCE,
  PAGE_CONTEXT_HELPERS_SOURCE,
  PAGE_ROLE_NAME_HELPER_SOURCE,
  FEED_ITEM_HELPERS_SOURCE,
  MEDIA_DOM_HELPERS_SOURCE,
  FILL_VALUE_HELPER_SOURCE,
  SEARCH_TEXT_MATCH_HELPERS_SOURCE,
  READ_PAGE_SCAN_HELPERS_SOURCE,
  PAGE_WAIT_CONDITION_HELPER_SOURCE,
  FEED_ADAPTERS_BUNDLE_SOURCE,
  EXTRACT_PAGE_HELPER_SOURCE,
  FEED_SIGNATURE_HELPER_SOURCE,
}

/** 以页面注入同样的方式执行生成的 helper 源码，返回解构后的名字对象。 */
function loadScriptExports<TExports>(source: string, exportNames: readonly string[]): TExports {
  const factory = new Function(
    `${source}\nreturn ({ ${exportNames.join(', ')} });`,
  ) as () => TExports
  return factory()
}

interface AttrNode {
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
}

interface PageContextHelpers {
  collapseWhitespace(value: unknown): string
  splitWhitespaceTokens(value: unknown): string[]
  parsePageContextElementRefIndex(value: unknown): number | null
  boundPageText(value: unknown, maxBytes?: number): string
  isPageContextVisible(value: unknown): boolean
  computeStableRefIndexes<TNode extends AttrNode>(
    refNodes: TNode[],
    candidates: TNode[],
    attribute: string,
    prefix: string,
    parseIndex: (value: string | null) => number | null,
    highWater?: Record<string, number>,
  ): Map<TNode, number>
  deepQuerySelector(root: unknown, selector: string): unknown
  deepQuerySelectorAll(root: unknown, selector: string): unknown[]
  deepGetElementById(root: unknown, id: string): unknown
  isDeepActiveElement(root: unknown, node: unknown): boolean
  deepCollectElements(root: unknown): unknown[]
  deepCollectElementsWithStats(root: unknown): {
    elements: unknown[]
    stats: { shadowRootsVisited: number; unvisitedShadowRoots: number }
  }
  deepTextIncludes(root: unknown, text: unknown): boolean
  createPageNameIndex(nodes: Iterable<Element>, coveredRoot?: object | null): unknown
  getPageObservationState(document: object, epoch: number): { id: string }
}

interface FeedItemHelpers {
  feedItemDedupeKey(
    strategy: 'url' | 'text' | 'none',
    item: { url: string | null; author: string | null; handle: string | null; text: string },
  ): string | null
  parseAuthorHandle(value: string): { author: string | null; handle: string | null }
  readTime(node: unknown): string | null
  readUrl(node: unknown): string | null
  readAuthor(node: unknown): string
  normalizeFeedTimelineContext(value: string): string | null
  isFeedAvatarUrl(url: string): boolean
  isFeedAvatarMarker(value: string): boolean
  isFeedAvatarImage(image: unknown): boolean
  readFeedItemMedia(
    node: unknown,
    isAvatarImage?: (image: unknown) => boolean,
  ): { mediaUrls: string[]; avatarUrls: string[] }
  readFeedItemTimelineContext(node: unknown): string | null
  parseFeedRepostBy(context: string | null): string | null
}

interface MediaDomHelpers {
  mediaToAbsolute(value: unknown, baseURI: string): string
  mediaParseSrcset(value: string | null): string[]
  mediaResolveScope(
    doc: unknown,
    selector: string | null,
  ): { scope: { selector: string | null; mode: string; matchedCount: number }; roots: unknown[] }
  mediaIsVisible(node: unknown, view: unknown): boolean
  mediaProbeTargets(doc: unknown, view: unknown, roots: unknown[], mode: string): unknown[]
}

interface FillValueHelpers {
  applyFillValue(
    node: unknown,
    value: string,
  ): { found: boolean; reason?: string; checked?: boolean }
}

interface SearchMatchHelpers {
  computeSearchPageTextMatches(
    rawText: string,
    query: string,
    pattern: string,
    regexFlags: string,
    context: number,
    limit: number,
    lineMax: number,
    readyState: string,
  ): { totalMatches: number; regex: boolean; empty: boolean; returned: number }
}

interface ReadScanHelpers {
  scanPageText(env: unknown, options: unknown): Promise<{ text: string }>
}

interface FeedAdapterBundle {
  xFeedAdapter: { id: string; matches(document: unknown): boolean; hosts: string[] }
  youtubeFeedAdapter: { id: string; matches(document: unknown): boolean; hosts: string[] }
  bilibiliFeedAdapter: {
    id: string
    matches(document: unknown): boolean
    readAuthor?: (node: unknown) => string | null
  }
}

describe('page script sources generation', () => {
  test('checked-in generated source matches codegen output', async () => {
    const root = path.resolve(import.meta.dir, '..')
    const [actual, expected, coreActual, coreExpected] = await Promise.all([
      readFile(path.join(root, PAGE_SCRIPT_SOURCES_FILE), 'utf8'),
      buildPageScriptsSource(root),
      readFile(path.join(root, CORE_PAGE_SCRIPT_SOURCES_FILE), 'utf8'),
      buildCorePageScriptsSource(root),
    ])
    expect(actual).toBe(expected)
    expect(coreActual).toBe(coreExpected)
  }, 30_000)

  test('generated sources are valid self-contained scripts', () => {
    for (const [name, source] of Object.entries(GENERATED_SOURCES)) {
      expect(source, name).not.toContain('import ')
      expect(source.length, name).toBeGreaterThan(100)
      expect(() => new Function(source)).not.toThrow()
    }
  })

  test('page context helpers execute after bundle injection', () => {
    const helpers = loadScriptExports<PageContextHelpers>(PAGE_CONTEXT_HELPERS_SOURCE, [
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
      'deepGetElementById',
      'isDeepActiveElement',
    ])

    expect(helpers.collapseWhitespace('  a\n\tb  ')).toBe('a b')
    expect(helpers.splitWhitespaceTokens(' a\tb ')).toEqual(['a', 'b'])
    expect(helpers.parsePageContextElementRefIndex(' e42 ')).toBe(42)
    expect(helpers.boundPageText('abcdef', 3)).toBe('abc')
    expect(typeof helpers.isPageContextVisible).toBe('function')

    const attributes = new Map<string, string>()
    const node: AttrNode = {
      getAttribute: (name) => attributes.get(name) ?? null,
      setAttribute: (name, value) => {
        attributes.set(name, value)
      },
    }
    const highWater: Record<string, number> = {}
    const indexes = helpers.computeStableRefIndexes(
      [],
      [node],
      'data-ref',
      'e',
      (value) => (value && /^e(\d+)$/.test(value) ? Number(value.slice(1)) : null),
      highWater,
    )
    expect(indexes.get(node)).toBe(1)
    expect(attributes.get('data-ref')).toBe('e1')
    expect(highWater.e).toBe(1)

    const matchedNode = { tagName: 'DIV', matches: (selector: string) => selector === '#hit' }
    const root = {
      querySelectorAll: (selector: string) => (selector === '*' ? [matchedNode] : []),
      childNodes: [],
    }
    expect(helpers.deepQuerySelectorAll(root, '#hit')).toEqual([matchedNode])
    expect(helpers.deepQuerySelector(root, '#hit')).toBe(matchedNode)
    expect(Object.prototype.hasOwnProperty.call(globalThis, '__autobrowserPageScriptExports')).toBe(
      false,
    )
  })

  test('feed item helpers execute after bundle injection', () => {
    const helpers = loadScriptExports<FeedItemHelpers>(FEED_ITEM_HELPERS_SOURCE, [
      'feedItemDedupeKey',
      'parseAuthorHandle',
      'readTime',
      'readUrl',
      'readAuthor',
      'normalizeFeedTimelineContext',
      'isFeedAvatarUrl',
      'isFeedAvatarMarker',
      'isFeedAvatarImage',
      'readFeedItemMedia',
      'readFeedItemTimelineContext',
      'parseFeedRepostBy',
    ])

    expect(
      helpers.feedItemDedupeKey('url', {
        url: null,
        author: 'Ada',
        handle: '@ada',
        text: 'hello',
      }),
    ).toBe('Ada|@ada|hello')
    expect(helpers.parseAuthorHandle('Ada @ada')).toEqual({ author: 'Ada', handle: '@ada' })
    expect(helpers.normalizeFeedTimelineContext('  Ada   reposted  ')).toBe('Ada reposted')
    expect(helpers.isFeedAvatarUrl('https://pbs.twimg.com/profile_images/1/a.jpg')).toBe(true)
    expect(helpers.isFeedAvatarMarker('Tweet-User-Avatar')).toBe(true)
    expect(helpers.parseFeedRepostBy('Hongbo Zhang 已转帖')).toBe('Hongbo Zhang')
    expect(typeof helpers.readTime).toBe('function')
    expect(typeof helpers.readUrl).toBe('function')
    expect(typeof helpers.readAuthor).toBe('function')
    expect(typeof helpers.isFeedAvatarImage).toBe('function')
    expect(typeof helpers.readFeedItemTimelineContext).toBe('function')

    const media = helpers.readFeedItemMedia({
      querySelectorAll: (selector: string) =>
        selector === 'img[src]'
          ? [{ currentSrc: 'https://pbs.twimg.com/profile_images/1/avatar.jpg' }]
          : [],
    })
    expect(media).toEqual({
      mediaUrls: [],
      avatarUrls: ['https://pbs.twimg.com/profile_images/1/avatar.jpg'],
    })
  })

  test('media/fill/search/scan helpers execute after bundle injection', () => {
    const media = loadScriptExports<MediaDomHelpers>(MEDIA_DOM_HELPERS_SOURCE, [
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
    ])
    expect(media.mediaToAbsolute('b.jpg', 'https://example.com/a/')).toBe(
      'https://example.com/a/b.jpg',
    )
    expect(media.mediaParseSrcset('a.png 1x, b.png 2x')).toEqual(['a.png', 'b.png'])
    const resolved = media.mediaResolveScope(
      { querySelectorAll: (selector: string) => (selector === 'article' ? [{ id: 'a' }] : []) },
      null,
    )
    expect(resolved.scope).toEqual({ selector: null, mode: 'default', matchedCount: 1 })
    expect(media.mediaProbeTargets).toBeFunction()

    const fill = loadScriptExports<FillValueHelpers>(FILL_VALUE_HELPER_SOURCE, ['applyFillValue'])
    const input = {
      tagName: 'INPUT',
      type: 'text',
      value: 'old',
      focus: () => undefined,
      dispatchEvent: () => true,
    }
    expect(fill.applyFillValue(input, 'new')).toEqual({ found: true })
    expect(input.value).toBe('new')

    const search = loadScriptExports<SearchMatchHelpers>(SEARCH_TEXT_MATCH_HELPERS_SOURCE, [
      'computeSearchPageTextMatches',
    ])
    expect(
      search.computeSearchPageTextMatches(
        'alpha\nbeta\nalpha',
        'alpha',
        'alpha',
        'i',
        0,
        10,
        240,
        'complete',
      ),
    ).toMatchObject({ totalMatches: 2, regex: false, empty: false, returned: 2 })

    const scan = loadScriptExports<ReadScanHelpers>(READ_PAGE_SCAN_HELPERS_SOURCE, ['scanPageText'])
    expect(scan.scanPageText).toBeFunction()
  })

  test('feed adapters bundle evaluates adapters without module scope', () => {
    const factory = new Function(
      `${FEED_ADAPTERS_BUNDLE_SOURCE}
const out = globalThis.__autobrowserPageScriptExports;
delete globalThis.__autobrowserPageScriptExports;
return out;`,
    ) as () => FeedAdapterBundle
    const adapters = factory()
    expect(adapters.xFeedAdapter.id).toBe('x')
    expect(adapters.youtubeFeedAdapter.id).toBe('youtube')
    expect(adapters.bilibiliFeedAdapter.id).toBe('bilibili')
    expect(adapters.bilibiliFeedAdapter.readAuthor?.({ querySelector: () => null })).toBeNull()
    expect(adapters.xFeedAdapter.matches({ querySelector: () => null })).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(globalThis, '__autobrowserPageScriptExports')).toBe(
      false,
    )
  })

  test('core page script helpers execute after bundle injection', () => {
    const extract = loadScriptExports<{
      extractPageItems(spec: Record<string, unknown>): unknown
    }>(EXTRACT_PAGE_HELPER_SOURCE, ['extractPageItems'])
    expect(typeof extract.extractPageItems).toBe('function')

    const feedSignature = loadScriptExports<{
      collectFeedListSignature(selector: string): string | null
    }>(FEED_SIGNATURE_HELPER_SOURCE, ['collectFeedListSignature'])
    expect(typeof feedSignature.collectFeedListSignature).toBe('function')
  })
})

describe('page script binding validation', () => {
  const LABEL = 'TEST_HELPER (scripts/page-script-entries/test-helper.ts)'

  function scriptWithExports(exportsSource: string): string {
    return `(() => { globalThis.__autobrowserPageScriptExports = ${exportsSource}; })()`
  }

  test('accepts matching direct and aliased bindings', () => {
    const bundle = scriptWithExports('{ foo: () => 1, bar: () => 2 }')
    expect(() => assertValidScriptBindings(bundle, ['foo', 'bar: renamedBar'], LABEL)).not.toThrow()
    expect(() => assertValidScriptBindings(bundle, ['foo: renamedFoo', 'bar'], LABEL)).not.toThrow()
  })

  test('rejects exports and bindings that differ in either direction', () => {
    const bundle = scriptWithExports('{ foo: () => 1 }')
    expect(() => assertValidScriptBindings(bundle, ['foo', 'missing'], LABEL)).toThrow(
      /missingInExports=\[missing\]/,
    )
    expect(() => assertValidScriptBindings(bundle, ['foo', 'missing'], LABEL)).toThrow(LABEL)
    expect(() => assertValidScriptBindings(bundle, [], LABEL)).toThrow(
      /extraExportsNotInBindings=\[foo\]/,
    )
  })

  test('rejects duplicate local names, malformed aliases and undefined exports', () => {
    const validBundle = scriptWithExports('{ foo: () => 1, bar: () => 2 }')
    expect(() => assertValidScriptBindings(validBundle, ['foo', 'bar: foo'], LABEL)).toThrow(
      /duplicate local binding name: foo/,
    )
    expect(() => assertValidScriptBindings(validBundle, ['foo', 'bar: foo'], LABEL)).toThrow(LABEL)
    expect(() => assertValidScriptBindings(validBundle, ['foo: a: b'], LABEL)).toThrow(
      /invalid binding: "foo: a: b"/,
    )
    expect(() => assertValidScriptBindings(validBundle, ['foo:'], LABEL)).toThrow(LABEL)

    const undefinedBundle = scriptWithExports('{ foo: () => 1, bar: undefined }')
    expect(() => assertValidScriptBindings(undefinedBundle, ['foo', 'bar'], LABEL)).toThrow(
      /export is undefined: bar/,
    )
    expect(() => assertValidScriptBindings(undefinedBundle, ['foo', 'bar'], LABEL)).toThrow(LABEL)
  })
})
