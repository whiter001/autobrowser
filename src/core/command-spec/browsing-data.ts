/**
 * browsing-data 命令：按子命令校验字段（remove 校验 origins/types/since；settings 不接受业务字段）。
 */

import {
  BROWSING_DATA_TYPES,
  normalizeBrowsingDataOrigin,
  normalizeBrowsingDataTypes,
} from '../browsing-data.js'
import { parseHistoryTimeMs } from '../history-time.js'
import { createCommandArgsValidationError } from './helpers.js'

const BROWSING_DATA_COMMANDS: ReadonlySet<string> = new Set([
  'browsing-data.remove',
  'browsing-data.settings',
])

export function validateBrowsingDataArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!BROWSING_DATA_COMMANDS.has(command)) return false
  switch (command) {
    case 'browsing-data.settings':
      // settings 只读且不接受任何业务字段：不读取任何键，多传的 origins/types/since 会被 Proxy 判为 unexpected argument。
      return
    case 'browsing-data.remove': {
      // 显式读取三个业务键，确保 Proxy 记录已声明字段；非法形状直接拒绝。
      const originsValue = normalizedArgs['origins']
      if (!Array.isArray(originsValue) || originsValue.length < 1) {
        throw createCommandArgsValidationError(
          command,
          'origins must be a non-empty array of http(s) origins',
          { field: 'origins' },
        )
      }
      for (const raw of originsValue) {
        if (normalizeBrowsingDataOrigin(raw) === null) {
          throw createCommandArgsValidationError(
            command,
            'origins must be a non-empty array of http(s) origins',
            { field: 'origins' },
          )
        }
      }

      const typesValue = normalizedArgs['types']
      if (normalizeBrowsingDataTypes(typesValue) === null) {
        throw createCommandArgsValidationError(
          command,
          'types must be a non-empty array of allowed browsing data types',
          { field: 'types', allowed: [...BROWSING_DATA_TYPES] },
        )
      }

      const sinceValue = normalizedArgs['since']
      if (sinceValue !== undefined) {
        const parsed = parseHistoryTimeMs(sinceValue)
        if (!parsed.ok || parsed.ms === undefined) {
          throw createCommandArgsValidationError(
            command,
            'since must be an ISO 8601 timestamp or epoch milliseconds',
            { field: 'since' },
          )
        }
      }
      return
    }
  }
  return true
}
