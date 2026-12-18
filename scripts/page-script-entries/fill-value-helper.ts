import { applyFillValue } from '../../extension/background/page-fill-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { applyFillValue }
