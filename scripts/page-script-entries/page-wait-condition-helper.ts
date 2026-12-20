import {
  matchesWaitUrlPattern,
  waitForPageCondition,
} from '../../extension/background/page-wait-condition-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { matchesWaitUrlPattern, waitForPageCondition }
