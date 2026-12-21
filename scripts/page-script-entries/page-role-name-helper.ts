import { createRoleNameResolver } from '../../extension/background/page-role-name-helper.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = { createRoleNameResolver }
