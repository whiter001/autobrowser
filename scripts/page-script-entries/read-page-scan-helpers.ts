import { scanPageText } from '../../extension/background/page-read-scan-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { scanPageText }
