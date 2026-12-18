import {
  bilibiliFeedAdapter,
  xFeedAdapter,
  youtubeFeedAdapter,
} from '../../extension/background/feed-adapter-definitions.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = {
  xFeedAdapter,
  youtubeFeedAdapter,
  bilibiliFeedAdapter,
}
