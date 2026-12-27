import { parseOptionalNumberArg } from '../parse.js'
import { CliUsageError } from '../cli-error.js'
import { getCommandActions } from './actions.js'
import {
  helpRequested,
  requestAndWrite,
  resolveCommandAction,
  throwCommandError,
} from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

interface HistoryCliArgs {
  positionals: string[]
  /** 第一个位置参数来自 `--` 之后：`-- --help` 这类字面值不触发帮助。 */
  firstPositionalFromSeparator: boolean
  start?: string
  end?: string
  limit?: number
  pageIdx?: number
  pageSize?: number
  cursor?: string
  /** 解析到帮助旗标：后续参数不再校验，直接打印该 action 的帮助。 */
  help: boolean
}

/** 允许出现的选项名（只用于识别选项；具体取值在下方解析）。 */
const HISTORY_VALUE_OPTIONS = {
  '--start': 'start',
  '--end': 'end',
  '--limit': 'limit',
  '--page-idx': 'pageIdx',
  '--page-size': 'pageSize',
  '--cursor': 'cursor',
} as const

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'history' },
    suggestedAction: "Run 'autobrowser help history' to see the supported actions and options.",
  })
}

/**
 * 解析 history 的选项与位置参数。
 *
 * 支持 `--start=2026-12-01T00:00:00Z` 这类等号写法，时间参数以原始字符串下发，
 * 归一化与合法性校验由共享的协议校验器和扩展域完成。
 */
function parseHistoryArgs(rest: string[]): HistoryCliArgs {
  const result: HistoryCliArgs = {
    positionals: [],
    firstPositionalFromSeparator: false,
    help: false,
  }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!

    if (token === '--') {
      const trailing = rest.slice(index + 1)
      if (result.positionals.length === 0 && trailing.length > 0) {
        result.firstPositionalFromSeparator = true
      }
      result.positionals.push(...trailing)
      break
    }

    // 帮助旗标要抢在选项解析之前认出来：`history list --help` 里的 --help
    // 不带值，按未知选项会直接报错，用户反而看不到这条命令怎么用。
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
    if (!(name in HISTORY_VALUE_OPTIONS)) {
      throw usageError(`unsupported history option: ${name}`)
    }

    let value: string
    if (equalsIndex !== -1) {
      value = token.slice(equalsIndex + 1)
    } else {
      const next = rest[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw usageError(`missing value for ${name}`)
      }
      value = next
      index += 1
    }

    if (name === '--start') result.start = value
    else if (name === '--end') result.end = value
    else if (name === '--cursor') result.cursor = value
    else if (name === '--limit') {
      result.limit = parseOptionalNumberArg(value, 'limit', Number.NaN, { min: 1, integer: true })
    } else if (name === '--page-idx') {
      result.pageIdx = parseOptionalNumberArg(value, 'page idx', Number.NaN, {
        min: 0,
        integer: true,
      })
    } else {
      result.pageSize = parseOptionalNumberArg(value, 'page size', Number.NaN, {
        min: 1,
        integer: true,
      })
    }
  }

  return result
}

/** 时间过滤参数：只有真正给了才带上，扩展侧把原始字符串归一化成 epoch 毫秒。 */
function timeArgs(args: HistoryCliArgs): Record<string, unknown> {
  return {
    ...(args.start !== undefined ? { startTime: args.start } : {}),
    ...(args.end !== undefined ? { endTime: args.end } : {}),
  }
}

/** 分页参数：只有真正给了才带上，扩展侧据此选择页码或 cursor 口径。 */
function paginationArgs(args: HistoryCliArgs): Record<string, unknown> {
  return {
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(args.pageIdx !== undefined ? { pageIdx: args.pageIdx } : {}),
    ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
    ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
  }
}

/** 各动作允许的选项；出现别的选项直接报错，避免打错字后静默用错口径。 */
const ALLOWED_OPTIONS: Record<string, readonly string[]> = {
  list: ['--start', '--end', '--limit', '--page-idx', '--page-size', '--cursor'],
  search: ['--start', '--end', '--limit', '--page-idx', '--page-size', '--cursor'],
  visits: ['--limit', '--page-idx', '--page-size', '--cursor'],
  delete: [],
}

function assertAllowedOptions(action: string, args: HistoryCliArgs): void {
  const allowed = ALLOWED_OPTIONS[action] ?? []
  const used: string[] = []
  if (args.start !== undefined) used.push('--start')
  if (args.end !== undefined) used.push('--end')
  if (args.limit !== undefined) used.push('--limit')
  if (args.pageIdx !== undefined) used.push('--page-idx')
  if (args.pageSize !== undefined) used.push('--page-size')
  if (args.cursor !== undefined) used.push('--cursor')

  const unexpected = used.find((option) => !allowed.includes(option))
  if (unexpected) {
    throw usageError(`unsupported history ${action} option: ${unexpected}`)
  }
}

/**
 * 在解析参数之前扫描帮助旗标：遇到 `--` 即停止。
 *
 * 这样 `--bogus --help` 或 `--start --help` 也不会先抛解析期错误；
 * `--` 之后的 `--help` 只是普通位置参数。带值选项后面不以 `--` 开头的
 * token 是它的值（例如 `--cursor -h` 的 `-h`），不能当帮助旗标。
 */
function hasHelpFlagBeforeSeparator(tokens: string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
    if (token in HISTORY_VALUE_OPTIONS) {
      const next = tokens[index + 1]
      // 与解析器一致：`--` 开头的下一个 token 是另一个选项，不是本选项的值。
      if (next !== undefined && !next.startsWith('--')) index += 1
    }
  }
  return false
}

function assertPositionals(action: string, args: HistoryCliArgs, expected: number): void {
  if (args.positionals.length === expected) return
  throw usageError(
    `history ${action} expects ${expected} argument(s), got ${args.positionals.length}`,
  )
}

async function handleHistory(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'history', context, ['history'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind === 'missing') return context.writeHelp(['history'])
  if (resolution.kind === 'unsupported') {
    // 拼错的 action 必须报错：静默打印帮助会让 agent 以为已经执行过。
    throw usageError(
      `unsupported history action: ${resolution.token} (expected ${getCommandActions('history').join('|')})`,
    )
  }

  const action = resolution.action
  const actionTokens = rest.slice(1)
  // 帮助旗标优先于解析期与语义校验：`--bogus --help`、`--start --help` 都先打印帮助。
  if (hasHelpFlagBeforeSeparator(actionTokens)) {
    return context.writeHelp(['history', action])
  }
  const args = parseHistoryArgs(actionTokens)
  // 解析器识别到的帮助旗标同样优先于参数校验（保留兜底，避免预扫描与解析口径漂移）。
  if (args.help) return context.writeHelp(['history', action])
  // `-- --help` 是字面位置参数，不触发帮助；只对 `--` 之前的首位置参数检查 help 词。
  if (
    !args.firstPositionalFromSeparator &&
    helpRequested(args.positionals[0], context, ['history', action])
  ) {
    return 0
  }

  assertAllowedOptions(action, args)
  if (args.cursor !== undefined && args.pageIdx !== undefined) {
    throw usageError('--cursor cannot be combined with --page-idx')
  }

  if (action === 'list') {
    assertPositionals(action, args, 0)
    await requestAndWrite(context, 'history', {
      action,
      ...timeArgs(args),
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'search') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'history', {
      action,
      query: args.positionals[0]!,
      ...timeArgs(args),
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'visits') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'history', {
      action,
      url: args.positionals[0]!,
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'delete') {
    assertPositionals(action, args, 1)
    const url = args.positionals[0]!
    if (!url.trim()) throw usageError('history delete requires a non-empty exact url')
    await requestAndWrite(context, 'history', { action, url })
    return 0
  }

  return throwCommandError(`unsupported history action: ${action}`)
}

export const historyCommandRegistry: CommandRegistry = {
  history: handleHistory,
}
