import {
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
} from '../../extension/background/feed-item-helpers.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = {
  feedItemDedupeKey,
  parseFeedAuthorHandle,
  readFeedItemTime,
  readFeedItemUrl,
  readFeedItemAuthor,
  normalizeFeedTimelineContext,
  isFeedAvatarUrl,
  isFeedAvatarMarker,
  isFeedAvatarImage,
  readFeedItemMedia,
  readFeedItemTimelineContext,
  parseFeedRepostBy,
}
