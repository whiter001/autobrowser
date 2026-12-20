import { collectFeedListSignature } from '../../extension/background/feed-signature-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { collectFeedListSignature }
