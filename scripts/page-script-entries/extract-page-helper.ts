import { extractPageItems } from '../../extension/background/extract-page-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { extractPageItems }
