import { CliUsageError } from '../cli-error.js'
import {
  BROWSING_DATA_TYPES,
  normalizeBrowsingDataOrigin,
  normalizeBrowsingDataTypes,
} from '../../core/browsing-data.js'
import { parseHistoryTimeMs } from '../../core/history-time.js'
import { getCommandActions } from './actions.js'
import { requestAndWrite, resolveCommandAction, throwCommandError } from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

interface BrowsingDataRemoveCliArgs {
  origins: string[]
  types?: string[]
  since?: string
  positionals: string[]
  /** 解析到帮助旗标：后续参数不再校验，直接打印该 action 的帮助。 */
  help: boolean
}

/** 允许出现的带值选项（用于识别选项；具体取值在下方解析）。 */
const REMOVE_VALUE_OPTIONS = {
  '--origin': 'origin',
  '--types': 'types',
  '--since': 'since',
} as const

/**
 * 下一个 token 是否可作为带值选项的值：帮助旗标（-h/--help）与其它长选项不算值。
 * 预扫描与正式解析共用这条规则，避免 `--origin -h` 被误吞成值而错过帮助。
 */
function isOptionValueToken(token: string): boolean {
  return token !== '-h' && token !== '--help' && !token.startsWith('--')
}

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'browsing-data' },
    suggestedAction:
      "Run 'autobrowser help browsing-data' to see the supported actions and options.",
  })
}

/**
 * 在解析参数之前扫描帮助旗标：遇到 `--` 即停止。
 *
 * 帮助旗标优先于解析期与语义校验：`--bogus --help`、`--types --help` 都先打印帮助。
 * 带值选项后面符合 isOptionValueToken 的 token 是它的值；`-h`/`--help` 与长选项不算值，
 * 因此 `--origin -h`、`--since -h` 也会把 `-h` 当帮助旗标打印帮助。
 */
function hasHelpFlagBeforeSeparator(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
    if (token in REMOVE_VALUE_OPTIONS) {
      const next = tokens[index + 1]
      if (next !== undefined && isOptionValueToken(next)) index += 1
    }
  }
  return false
}

/**
 * 解析 browsing-data remove 的选项与位置参数。
 *
 * 支持 `--origin=https://a.com`、`--types=localStorage,cache` 等等号写法；
 * `--origin` 可重复出现，且每个值还可按逗号拆成多个 origin。
 */
function parseRemoveArgs(rest: string[]): BrowsingDataRemoveCliArgs {
  const result: BrowsingDataRemoveCliArgs = { origins: [], positionals: [], help: false }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!

    if (token === '--') {
      // 本命令只接受选项，`--` 之后没有位置参数可用，全部按意外参数处理。
      result.positionals.push(...rest.slice(index + 1))
      break
    }

    if (token === '--help' || token === '-h') {
      result.help = true
      continue
    }

    if (!token.startsWith('--')) {
      result.positionals.push(token)
      continue
    }

    const equalsIndex = token.indexOf('=')
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex)
    if (!(name in REMOVE_VALUE_OPTIONS)) {
      throw usageError(`unsupported browsing-data remove option: ${name}`)
    }

    let value: string
    if (equalsIndex !== -1) {
      value = token.slice(equalsIndex + 1)
    } else {
      const next = rest[index + 1]
      if (next === undefined || !isOptionValueToken(next)) {
        throw usageError(`missing value for ${name}`)
      }
      value = next
      index += 1
    }

    if (name === '--origin') {
      for (const part of value.split(',')) {
        const trimmed = part.trim()
        const normalized = normalizeBrowsingDataOrigin(trimmed)
        if (normalized === null) {
          throw usageError(`invalid origin: ${trimmed}`)
        }
        result.origins.push(normalized)
      }
    } else if (name === '--types') {
      const normalizedTypes = normalizeBrowsingDataTypes(value.split(','))
      if (normalizedTypes === null) {
        throw usageError(`invalid --types ${value} (allowed: ${BROWSING_DATA_TYPES.join('|')})`)
      }
      result.types = normalizedTypes
    } else {
      const parsed = parseHistoryTimeMs(value)
      if (!parsed.ok || parsed.ms === undefined) {
        throw usageError(
          `invalid --since ${value} (expected an ISO 8601 timestamp or epoch milliseconds)`,
        )
      }
      result.since = value
    }
  }

  return result
}

async function handleBrowsingData(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'browsing-data', context, ['browsing-data'])
  if (resolution.kind === 'help') return 0
  // 无默认 action：裸 browsing-data 只打印帮助，绝不默认执行删除。
  if (resolution.kind === 'missing') return context.writeHelp(['browsing-data'])
  if (resolution.kind === 'unsupported') {
    throw usageError(
      `unsupported browsing-data action: ${resolution.token} (expected ${getCommandActions('browsing-data').join('|')})`,
    )
  }

  const action = resolution.action
  const actionTokens = rest.slice(1)
  if (hasHelpFlagBeforeSeparator(actionTokens)) {
    return context.writeHelp(['browsing-data', action])
  }

  if (action === 'settings') {
    if (actionTokens.length > 0) {
      throw usageError(`unexpected argument for browsing-data settings: ${actionTokens[0]}`)
    }
    await requestAndWrite(context, 'browsing-data.settings', {})
    return 0
  }

  if (action === 'remove') {
    const args = parseRemoveArgs(actionTokens)
    if (args.help) return context.writeHelp(['browsing-data', 'remove'])
    if (args.positionals.length > 0) {
      throw usageError(`unexpected argument for browsing-data remove: ${args.positionals[0]}`)
    }
    if (args.origins.length === 0) {
      throw usageError('browsing-data remove requires --origin')
    }
    if (args.types === undefined || args.types.length === 0) {
      throw usageError('browsing-data remove requires --types')
    }
    const origins = [...new Set(args.origins)]
    await requestAndWrite(context, 'browsing-data.remove', {
      origins,
      types: args.types,
      ...(args.since !== undefined ? { since: args.since } : {}),
    })
    return 0
  }

  // 防御：resolveCommandAction 只返回 COMMAND_ACTIONS 里的 action，到这里说明 action 表与实现漂移。
  return throwCommandError(`unsupported browsing-data action: ${action}`)
}

export const browsingDataCommandRegistry: CommandRegistry = {
  'browsing-data': handleBrowsingData,
}
