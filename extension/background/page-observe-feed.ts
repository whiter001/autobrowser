import type { CommandExecutionContext } from './command-queue.js'
import { getFeedAdapterCandidates, serializeFeedAdapters } from './feed-adapters.js'
import type { FeedDedupeStrategy } from './feed-item-helpers.js'
import { evaluateWithPageCancellation } from './page-observe-cancellation.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { normalizeFeedCount } from './page-observe-helpers.js'
import { getFeedItemHelpersSource, getPageContextHelpersSource } from './page-script-sources.js'
import { getPageEpoch } from './targeting.js'
import { createCodedError } from './errors.js'
import {
  FEED_DEFAULT_LIMIT,
  FEED_DEFAULT_MAX_SCROLLS,
  FEED_DEFAULT_PAUSE_MS,
  FEED_DEFAULT_SELECTOR,
  FEED_DEFAULT_STALL_ROUNDS,
  FEED_MAX_ITEMS,
  FEED_MAX_SCROLLS,
  getFeedScrollExecutionMs,
} from '../../src/core/feed.js'
import type { FrameSelector, TabInput } from './types.js'

export type { FeedDedupeStrategy } from './feed-item-helpers.js'
export {
  feedItemDedupeKey,
  isFeedAvatarImage,
  isFeedAvatarMarker,
  isFeedAvatarUrl,
  normalizeFeedTimelineContext,
  parseFeedAuthorHandle,
  parseFeedRepostBy,
  readFeedItemAuthor,
  readFeedItemMedia,
  readFeedItemTime,
  readFeedItemTimelineContext,
  readFeedItemUrl,
} from './feed-item-helpers.js'

export interface FeedCollectionItem extends Record<string, unknown> {
  index: number
  pageEpoch: number
  selector: string
  author: string | null
  handle: string | null
  time: string | null
  text: string
  url: string | null
  mediaUrls: string[]
  /** 头像图片地址；与正文媒体分开，避免把头像当成正文配图。 */
  avatarUrls: string[]
  /** 时间线上下文（如 "Hongbo Zhang 已转帖"）；没有则为 null。 */
  timelineContext: string | null
  /** 转帖人；不是转帖或识别不出时为 null，作者字段不受影响。 */
  repostBy: string | null
  /** 生效的站点适配器 id（如 "youtube"）；未启用适配层时为 null。 */
  adapter: string | null
  /** 是否是广告推广条目；普通条目为 false。 */
  promoted: boolean
  /** 作者主页地址；站点没有作者主页语义时为 null。 */
  authorUrl: string | null
  /** 广告跟踪链接；与条目链接分开，避免用跟踪参数当条目身份。 */
  trackingUrl: string | null
}

export interface FeedCollectionResult extends Record<string, unknown> {
  pageEpoch: number
  selector: string
  limit: number
  dedupe: FeedDedupeStrategy
  maxScrolls: number
  pauseMs: number
  stallRounds: number
  scrolls: number
  stopReason: 'limit' | 'maxScrolls' | 'stalled'
  count: number
  items: FeedCollectionItem[]
}

export interface CollectFeedOptions {
  selector: string
  limit: number
  dedupe: FeedDedupeStrategy
  maxScrolls: number
  pauseMs: number
  stallRounds: number
}

interface FeedCollectionExpressionParams {
  operationId: string
  selector: string
  limit: number
  maxScrolls: number
  pauseMs: number
  stallRounds: number
  dedupe: FeedDedupeStrategy
  pageEpoch: number
  serializedFeedAdapters: string
}

/** 构造 feed 采集的页面内脚本：只做参数插值，脚本本体不依赖任何闭包状态。 */
function buildFeedCollectionExpression(params: FeedCollectionExpressionParams): string {
  return `(async () => {
        const operationId = ${JSON.stringify(params.operationId)};
        const selector = ${JSON.stringify(params.selector)};
        const limit = ${params.limit};
        const maxScrolls = ${params.maxScrolls};
        const pauseMs = ${params.pauseMs};
        const stallRounds = ${params.stallRounds};
        const dedupe = ${JSON.stringify(params.dedupe)};
        const pageEpoch = ${params.pageEpoch};
        const feedAdapterCandidates = ${params.serializedFeedAdapters};

${getPageContextHelpersSource()}
${getFeedItemHelpersSource()}

        const normalize = (value) => collapseWhitespace(value || '').trim();

        const readText = (node) => normalize(node.querySelector("[data-testid='tweetText']")?.innerText || node.innerText || node.textContent || '');


        // host 命中的候选还要再过一遍 DOM 特征，host 与 DOM 都命中才启用适配层。
        const pickFeedAdapter = () => {
          for (const candidate of feedAdapterCandidates) {
            try {
              if (typeof candidate.matches === 'function' && candidate.matches(document)) {
                return candidate;
              }
            } catch (error) {
              // 单个适配器判定失败不应影响通用采集
            }
          }
          return null;
        };

        const activeFeedAdapter = pickFeedAdapter();
        const adapterIsAvatar = activeFeedAdapter && typeof activeFeedAdapter.isAvatar === 'function'
          ? (image) => activeFeedAdapter.isAvatar(image)
          : undefined;

        const items = [];
        const seen = new Set();
        let stopReason = 'limit';

        const collectVisibleItems = () => {
          let added = 0;
          throwIfPageCancelled(operationId);

          for (const node of deepQuerySelectorAll(document, selector)) {
            throwIfPageCancelled(operationId);
            if (items.length >= limit) {
              break;
            }

            if (!(node instanceof HTMLElement) || !isPageContextVisible(node)) {
              continue;
            }

            const text = readText(node);
            const authorInfo = parseAuthorHandle(readAuthor(node));
            // 适配器提供对应方法时以它为准：站点语义比通用启发式可靠，
            // 识别不出就留 null，不与通用结果混搭（时间尤其不能回落：通用实现会从整段描述里猜日期）。
            const hasAdapterAuthor = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readAuthor === 'function',
            );
            const hasAdapterHandle = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readHandle === 'function',
            );
            const hasAdapterTime = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readTime === 'function',
            );
            const hasAdapterUrl = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readUrl === 'function',
            );
            const hasAdapterAuthorUrl = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readAuthorUrl === 'function',
            );
            const hasAdapterTrackingUrl = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readTrackingUrl === 'function',
            );
            const hasAdapterPromoted = Boolean(
              activeFeedAdapter && typeof activeFeedAdapter.readPromoted === 'function',
            );
            const author = hasAdapterAuthor
              ? activeFeedAdapter.readAuthor(node)
              : authorInfo.author;
            const handle = hasAdapterHandle
              ? activeFeedAdapter.readHandle(node)
              : authorInfo.handle;
            const time = hasAdapterTime ? activeFeedAdapter.readTime(node) : readTime(node);
            // 条目链接同样以适配器为准：广告跟踪链接不能当条目身份，
            // 只有广告链接没有真实内容链接时 url 为 null，去重回退到作者+正文。
            const url = hasAdapterUrl ? activeFeedAdapter.readUrl(node) : readUrl(node);
            const authorUrl = hasAdapterAuthorUrl ? activeFeedAdapter.readAuthorUrl(node) : null;
            const trackingUrl = hasAdapterTrackingUrl ? activeFeedAdapter.readTrackingUrl(node) : null;
            const promoted = hasAdapterPromoted ? activeFeedAdapter.readPromoted(node) === true : false;
            const media = readFeedItemMedia(node, adapterIsAvatar);
            const timelineContext = readFeedItemTimelineContext(node);
            const repostBy = parseFeedRepostBy(timelineContext);
            const dedupeKey = normalize(feedItemDedupeKey(dedupe, {
              url,
              author,
              handle,
              text
            }) || '');

            if (dedupeKey) {
              if (seen.has(dedupeKey)) {
                continue;
              }

              seen.add(dedupeKey);
            }

            items.push({
              index: items.length + 1,
              pageEpoch,
              selector,
              author,
              handle,
              time,
              text: text.slice(0, 2400),
              url,
              mediaUrls: media.mediaUrls,
              avatarUrls: media.avatarUrls,
              timelineContext,
              repostBy,
              adapter: activeFeedAdapter ? activeFeedAdapter.id : null,
              promoted,
              authorUrl,
              trackingUrl,
            });
            added += 1;
          }

          return added;
        };

        const scrollAndWait = async () => {
          throwIfPageCancelled(operationId);
          const beforeScrollY = window.scrollY || 0;
          window.scrollBy(0, Math.max(200, Math.floor((window.innerHeight || 0) * 0.9)));
          await sleepWithPageCancellation(operationId, pauseMs);
          throwIfPageCancelled(operationId);
          return (window.scrollY || 0) !== beforeScrollY;
        };

        let scrolls = 0;
        let stalledRounds = 0;

        while (items.length < limit && scrolls < maxScrolls) {
          throwIfPageCancelled(operationId);
          const added = collectVisibleItems();
          if (items.length >= limit) {
            stopReason = 'limit';
            break;
          }

          if (added === 0) {
            stalledRounds += 1;
          } else {
            stalledRounds = 0;
          }

          if (stalledRounds > stallRounds) {
            stopReason = 'stalled';
            break;
          }

          const moved = await scrollAndWait();
          scrolls += 1;

          // 仅在本轮 added > 0 时才追加：避免与上面 added===0 分支双重计数
          if (!moved && added > 0) {
            stalledRounds += 1;
            if (stalledRounds > stallRounds) {
              stopReason = 'stalled';
              break;
            }
          }
        }

        if (items.length < limit && scrolls >= maxScrolls && stopReason === 'limit') {
          stopReason = 'maxScrolls';
        }

        collectVisibleItems();

        return {
          pageEpoch,
          selector,
          limit,
          dedupe,
          maxScrolls,
          pauseMs,
          stallRounds,
          scrolls,
          stopReason,
          count: items.length,
          items,
        };
      })()`
}

/**
 * 创建 feed 采集域：滚动收集条目、按策略去重并维护翻页状态。
 */
export function createFeedFeature({
  state,
  getTargetTab,
  evaluateInTabContext,
}: PageObserveDependencies) {
  async function collectFeed(
    tabId: TabInput,
    options: CollectFeedOptions,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<FeedCollectionResult> {
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    const pageEpoch = getPageEpoch(state, tab.id)
    const selector = String(options.selector || '').trim() || FEED_DEFAULT_SELECTOR
    const limit = Math.min(FEED_MAX_ITEMS, normalizeFeedCount(options.limit, FEED_DEFAULT_LIMIT))
    const maxScrolls = Math.min(
      FEED_MAX_SCROLLS,
      normalizeFeedCount(options.maxScrolls, FEED_DEFAULT_MAX_SCROLLS),
    )
    const pauseMs = normalizeFeedCount(options.pauseMs, FEED_DEFAULT_PAUSE_MS)
    const stallRounds = normalizeFeedCount(options.stallRounds, FEED_DEFAULT_STALL_ROUNDS)
    const dedupe = options.dedupe
    // 先按 host 粗筛候选；真正启用还要看页面 DOM 是否命中适配器特征。
    const adapterCandidates = getFeedAdapterCandidates(tab.url)

    // 适配器序列化在扩展侧完成，页面脚本只接收注入后的源码字符串。
    const serializedFeedAdapters = serializeFeedAdapters(adapterCandidates)
    const { value } = await evaluateWithPageCancellation<FeedCollectionResult>({
      evaluateInTabContext,
      tabId: tab.id,
      frameSelector,
      ...(context ? { context } : {}),
      buildExpression: (operationId) =>
        buildFeedCollectionExpression({
          operationId,
          selector,
          limit,
          maxScrolls,
          pauseMs,
          stallRounds,
          dedupe,
          pageEpoch,
          serializedFeedAdapters,
        }),
      // 滚动采集可能远超默认 60s（maxScrolls * pauseMs），显式放宽 evaluate 上限避免被掐断
      options: { timeoutMs: getFeedScrollExecutionMs(maxScrolls, pauseMs) },
    })
    context?.throwIfCancelled()

    // 长滚动可能跨越导航；旧 document 的卡片不能作为新 epoch 的采集结果交付。
    if (getPageEpoch(state, tab.id) !== pageEpoch) {
      const error = createCodedError(
        `feed collection became stale: expected page epoch ${pageEpoch}, current page epoch ${getPageEpoch(state, tab.id)}`,
        'STALE_FEED_STATE',
      )
      error.suggestedAction =
        'Run feed collect again on the current page without navigating during collection.'
      throw error
    }

    // evaluate 抛异常时上层已 throw；这里只对空结果做结构兜底
    if (value && Array.isArray(value.items)) {
      return value
    }

    return {
      pageEpoch,
      selector,
      limit,
      dedupe,
      maxScrolls,
      pauseMs,
      stallRounds,
      scrolls: 0,
      stopReason: 'stalled',
      count: 0,
      items: [],
    }
  }

  return { collectFeed }
}
