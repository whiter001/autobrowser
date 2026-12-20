import {
  cancelPageCancellation,
  cleanupPageCancellation,
  createPageCancellationWaiter,
  installPageCancellation,
  sleepWithPageCancellation,
  throwIfPageCancelled,
} from '../../extension/background/page-cancellation-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = {
  installPageCancellation,
  createPageCancellationWaiter,
  throwIfPageCancelled,
  sleepWithPageCancellation,
  cancelPageCancellation,
  cleanupPageCancellation,
}
