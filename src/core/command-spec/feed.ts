/**
 * feed 命令：卡片选择器、滚动次数与去重策略字段。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readOptionalNonNegativeIntegerField,
} from './helpers.js'
import { FEED_DEDUPE_OPTIONS } from '../feed.js'

const FEED_COMMANDS: ReadonlySet<string> = new Set(['feed'])

export function validateFeedArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!FEED_COMMANDS.has(command)) return false
  switch (command) {
    case 'feed': {
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'maxScrolls', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pauseMs', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'stallRounds', command)

      const dedupe = readStringField(normalizedArgs, 'dedupe', command, { required: false })
      if (dedupe !== undefined && !(FEED_DEDUPE_OPTIONS as readonly string[]).includes(dedupe)) {
        throw createCommandArgsValidationError(command, 'dedupe must be url, text, or none', {
          field: 'dedupe',
          value: dedupe,
        })
      }

      return
    }
  }
  return true
}
