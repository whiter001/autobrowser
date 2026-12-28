import {
  dumpIndexedDbSnapshot,
  restoreIndexedDbSnapshot,
} from '../../extension/background/indexeddb-state-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { dumpIndexedDbSnapshot, restoreIndexedDbSnapshot }
