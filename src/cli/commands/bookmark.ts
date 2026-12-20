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

interface BookmarkCliArgs {
  positionals: string[]
  folderId?: string
  title?: string
  url?: string
  limit?: number
  pageIdx?: number
  pageSize?: number
  cursor?: string
  recursive: boolean
  /** 解析到帮助旗标：后续参数不再校验，直接打印该 action 的帮助。 */
  help: boolean
}

/** 允许出现的选项与它们对应的协议字段名。 */
const BOOKMARK_VALUE_OPTIONS = {
  '--folder': 'folderId',
  '--title': 'title',
  '--url': 'url',
  '--limit': 'limit',
  '--page-idx': 'pageIdx',
  '--page-size': 'pageSize',
  '--cursor': 'cursor',
} as const

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'bookmark' },
    suggestedAction: "Run 'autobrowser help bookmark' to see the supported actions and options.",
  })
}

/**
 * 解析 bookmark 的选项与位置参数。
 *
 * 支持 `--title=x` 写法：标题本来就可能以 `--` 开头（`-- 教程` 之类），
 * 只用空格分隔时会被误判成选项。
 */
function parseBookmarkArgs(rest: string[]): BookmarkCliArgs {
  const result: BookmarkCliArgs = { positionals: [], recursive: false, help: false }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!

    if (token === '--') {
      result.positionals.push(...rest.slice(index + 1))
      break
    }

    // 帮助旗标要抢在选项解析之前认出来：`bookmark list --help` 里的 --help
    // 不带值，按未知选项会直接报错，用户反而看不到这条命令怎么用。
    if (token === '--help' || token === '-h') {
      result.help = true
      continue
    }

    if (!token.startsWith('--')) {
      result.positionals.push(token)
      continue
    }

    if (token === '--recursive') {
      result.recursive = true
      continue
    }

    const equalsIndex = token.indexOf('=')
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex)
    if (!(name in BOOKMARK_VALUE_OPTIONS)) {
      throw usageError(`unsupported bookmark option: ${name}`)
    }

    let value: string | undefined
    if (equalsIndex !== -1) {
      value = token.slice(equalsIndex + 1)
    } else {
      value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw usageError(`missing value for ${name}`)
      }
      index += 1
    }

    if (name === '--folder') result.folderId = value
    else if (name === '--title') result.title = value
    else if (name === '--url') result.url = value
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

/** 分页参数：只有真正给了才带上，扩展侧据此选择页码或 cursor 口径。 */
function paginationArgs(args: BookmarkCliArgs): Record<string, unknown> {
  return {
    ...(args.limit !== undefined ? { limit: args.limit } : {}),
    ...(args.pageIdx !== undefined ? { pageIdx: args.pageIdx } : {}),
    ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
    ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
  }
}

/** 各动作允许的选项；出现别的选项直接报错，避免打错字后静默用错口径。 */
const ALLOWED_OPTIONS: Record<string, readonly string[]> = {
  list: ['--folder', '--limit', '--page-idx', '--page-size', '--cursor'],
  search: ['--folder', '--limit', '--page-idx', '--page-size', '--cursor'],
  get: [],
  folders: ['--limit', '--page-idx', '--page-size', '--cursor'],
  add: ['--title', '--folder'],
  update: ['--title', '--url', '--folder'],
  delete: ['--recursive'],
}

function assertAllowedOptions(action: string, args: BookmarkCliArgs): void {
  const allowed = ALLOWED_OPTIONS[action] ?? []
  const used: string[] = []
  if (args.folderId !== undefined) used.push('--folder')
  if (args.title !== undefined) used.push('--title')
  if (args.url !== undefined) used.push('--url')
  if (args.limit !== undefined) used.push('--limit')
  if (args.pageIdx !== undefined) used.push('--page-idx')
  if (args.pageSize !== undefined) used.push('--page-size')
  if (args.cursor !== undefined) used.push('--cursor')
  if (args.recursive) used.push('--recursive')

  const unexpected = used.find((option) => !allowed.includes(option))
  if (unexpected) {
    throw usageError(`unsupported bookmark ${action} option: ${unexpected}`)
  }
}

function assertPositionals(action: string, args: BookmarkCliArgs, expected: number): void {
  if (args.positionals.length === expected) return
  throw usageError(
    `bookmark ${action} expects ${expected} argument(s), got ${args.positionals.length}`,
  )
}

async function handleBookmark(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'bookmark', context, ['bookmark'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind === 'missing') return context.writeHelp(['bookmark'])
  if (resolution.kind === 'unsupported') {
    // 拼错的 action 必须报错：静默打印帮助会让 agent 以为已经执行过。
    throw usageError(
      `unsupported bookmark action: ${resolution.token} (expected ${getCommandActions('bookmark').join('|')})`,
    )
  }

  const action = resolution.action
  const args = parseBookmarkArgs(rest.slice(1))
  // 帮助旗标优先于参数校验：`bookmark list --help` 不该报「未知选项」。
  if (args.help) return context.writeHelp(['bookmark', action])
  if (helpRequested(args.positionals[0], context, ['bookmark', action])) return 0

  assertAllowedOptions(action, args)

  if (action === 'list') {
    assertPositionals(action, args, 0)
    await requestAndWrite(context, 'bookmark', {
      action,
      ...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'search') {
    assertPositionals(action, args, 1)
    const query = args.positionals[0]!
    await requestAndWrite(context, 'bookmark', {
      action,
      query,
      ...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'get') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'bookmark', { action, id: args.positionals[0]! })
    return 0
  }

  if (action === 'folders') {
    assertPositionals(action, args, 0)
    await requestAndWrite(context, 'bookmark', {
      action,
      ...paginationArgs(args),
    })
    return 0
  }

  if (action === 'add') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'bookmark', {
      action,
      url: args.positionals[0]!,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
    })
    return 0
  }

  if (action === 'update') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'bookmark', {
      action,
      id: args.positionals[0]!,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.url !== undefined ? { url: args.url } : {}),
      ...(args.folderId !== undefined ? { folderId: args.folderId } : {}),
    })
    return 0
  }

  if (action === 'delete') {
    assertPositionals(action, args, 1)
    await requestAndWrite(context, 'bookmark', {
      action,
      id: args.positionals[0]!,
      ...(args.recursive ? { recursive: true } : {}),
    })
    return 0
  }

  return throwCommandError(`unsupported bookmark action: ${action}`)
}

export const bookmarkCommandRegistry: CommandRegistry = {
  bookmark: handleBookmark,
}
