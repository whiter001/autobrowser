import { CliUsageError } from '../cli-error.js'
import { getCommandActions } from './actions.js'
import {
  helpRequested,
  requestAndWrite,
  resolveCommandAction,
  throwCommandError,
} from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

const MAX_NOTIFICATION_ID_LENGTH = 500

interface NotificationCreateCliArgs {
  positionals: string[]
  firstPositionalFromSeparator: boolean
  title?: string
  message?: string
  iconUrl?: string
  id?: string
  /** 解析到帮助旗标：后续参数不再校验，直接打印该 action 的帮助。 */
  help: boolean
}

interface NotificationClearCliArgs {
  positionals: string[]
  firstPositionalFromSeparator: boolean
  all: boolean
  help: boolean
}

/** create 允许的带值选项；用于帮助旗标预扫描与解析。 */
const CREATE_VALUE_OPTIONS = {
  '--title': 'title',
  '--message': 'message',
  '--icon-url': 'iconUrl',
  '--id': 'id',
} as const

const CREATE_VALUE_OPTION_NAMES: ReadonlySet<string> = new Set(Object.keys(CREATE_VALUE_OPTIONS))

const NO_VALUE_OPTIONS: ReadonlySet<string> = new Set()

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'notification' },
    suggestedAction:
      "Run 'autobrowser help notification' to see the supported actions and options.",
  })
}

/**
 * 在解析参数之前扫描帮助旗标：遇到 `--` 即停止。
 *
 * 帮助旗标优先于解析期与语义校验：`--bogus --help`、`--title --help` 都先打印帮助。
 * 带值选项后面不以 `--` 开头的 token 是它的值（例如 `--title -h` 的 `-h`）。
 */
function hasHelpFlagBeforeSeparator(tokens: string[], valueOptions: ReadonlySet<string>): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
    if (valueOptions.has(token)) {
      const next = tokens[index + 1]
      if (next !== undefined && !next.startsWith('--')) index += 1
    }
  }
  return false
}

function parseNotificationCreateArgs(rest: string[]): NotificationCreateCliArgs {
  const result: NotificationCreateCliArgs = {
    positionals: [],
    firstPositionalFromSeparator: false,
    help: false,
  }
  const seen = new Set<string>()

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
    if (!(name in CREATE_VALUE_OPTIONS)) {
      throw usageError(`unsupported notification create option: ${name}`)
    }
    if (seen.has(name)) {
      throw usageError(`duplicate option for notification create: ${name}`)
    }
    seen.add(name)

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

    if (name === '--title') result.title = value
    else if (name === '--message') result.message = value
    else if (name === '--icon-url') result.iconUrl = value
    else result.id = value
  }

  return result
}

function parseNotificationClearArgs(rest: string[]): NotificationClearCliArgs {
  const result: NotificationClearCliArgs = {
    positionals: [],
    firstPositionalFromSeparator: false,
    all: false,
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

    if (token === '--help' || token === '-h') {
      result.help = true
      continue
    }

    if (token === '--all') {
      result.all = true
      continue
    }

    if (token.startsWith('--')) {
      const equalsIndex = token.indexOf('=')
      const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex)
      if (name === '--all') {
        throw usageError('--all does not take a value')
      }
      throw usageError(`unsupported notification clear option: ${name}`)
    }

    result.positionals.push(token)
  }

  return result
}

function assertNoPositionals(action: string, positionals: string[]): void {
  if (positionals.length === 0) return
  throw usageError(`unexpected argument for notification ${action}: ${positionals[0]}`)
}

async function handleNotification(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'notification', context, ['notification'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind === 'missing') return context.writeHelp(['notification'])
  if (resolution.kind === 'unsupported') {
    // 拼错的 action 必须报错：静默打印帮助会让 agent 以为已经执行过。
    throw usageError(
      `unsupported notification action: ${resolution.token} (expected ${getCommandActions('notification').join('|')})`,
    )
  }

  const action = resolution.action
  const actionTokens = rest.slice(1)

  if (action === 'list') {
    if (hasHelpFlagBeforeSeparator(actionTokens, NO_VALUE_OPTIONS)) {
      return context.writeHelp(['notification', 'list'])
    }
    if (actionTokens.length === 1 && actionTokens[0] === 'help') {
      return context.writeHelp(['notification', 'list'])
    }
    assertNoPositionals('list', actionTokens)
    await requestAndWrite(context, 'notification', { action: 'list' })
    return 0
  }

  if (action === 'create') {
    if (hasHelpFlagBeforeSeparator(actionTokens, CREATE_VALUE_OPTION_NAMES)) {
      return context.writeHelp(['notification', 'create'])
    }
    const args = parseNotificationCreateArgs(actionTokens)
    if (args.help) return context.writeHelp(['notification', 'create'])
    if (
      !args.firstPositionalFromSeparator &&
      helpRequested(args.positionals[0], context, ['notification', 'create'])
    ) {
      return 0
    }
    assertNoPositionals('create', args.positionals)

    if (args.title === undefined) {
      throw usageError('notification create requires --title')
    }
    if (!args.title.trim()) {
      throw usageError('notification create --title must be a non-empty string')
    }
    if (args.message === undefined) {
      throw usageError('notification create requires --message')
    }
    if (!args.message.trim()) {
      throw usageError('notification create --message must be a non-empty string')
    }
    if (args.iconUrl !== undefined && !args.iconUrl.trim()) {
      throw usageError('notification create --icon-url must be a non-empty string')
    }
    if (args.id !== undefined) {
      if (!args.id.trim()) {
        throw usageError('notification create --id must be a non-empty string')
      }
      if (args.id.length > MAX_NOTIFICATION_ID_LENGTH) {
        throw usageError(
          `notification create --id must be at most ${MAX_NOTIFICATION_ID_LENGTH} characters`,
        )
      }
    }

    await requestAndWrite(context, 'notification', {
      action: 'create',
      title: args.title,
      message: args.message,
      ...(args.iconUrl !== undefined ? { iconUrl: args.iconUrl } : {}),
      ...(args.id !== undefined ? { notificationId: args.id } : {}),
    })
    return 0
  }

  if (action === 'clear') {
    if (hasHelpFlagBeforeSeparator(actionTokens, NO_VALUE_OPTIONS)) {
      return context.writeHelp(['notification', 'clear'])
    }
    const args = parseNotificationClearArgs(actionTokens)
    if (args.help) return context.writeHelp(['notification', 'clear'])
    if (
      !args.firstPositionalFromSeparator &&
      helpRequested(args.positionals[0], context, ['notification', 'clear'])
    ) {
      return 0
    }

    if (args.all) {
      if (args.positionals.length > 0) {
        throw usageError('notification clear --all does not take a notification id')
      }
      await requestAndWrite(context, 'notification', { action: 'clear', all: true })
      return 0
    }
    if (args.positionals.length === 0) {
      throw usageError('notification clear requires a notification id or --all')
    }
    if (args.positionals.length > 1) {
      throw usageError(
        `notification clear expects exactly 1 notification id, got ${args.positionals.length}`,
      )
    }
    const notificationId = args.positionals[0]!
    if (!notificationId.trim()) {
      throw usageError('notification clear requires a non-empty notification id')
    }
    if (notificationId.length > MAX_NOTIFICATION_ID_LENGTH) {
      throw usageError(
        `notification clear notification id must be at most ${MAX_NOTIFICATION_ID_LENGTH} characters`,
      )
    }
    await requestAndWrite(context, 'notification', { action: 'clear', notificationId })
    return 0
  }

  return throwCommandError(`unsupported notification action: ${action}`)
}

export const notificationCommandRegistry: CommandRegistry = {
  notification: handleNotification,
}
