import { CliUsageError } from '../cli-error.js'
import { TAB_GROUP_COLORS, normalizeGroupColor } from '../../core/tab-group.js'
import { getCommandActions } from './actions.js'
import { requestAndWrite, resolveCommandAction, throwCommandError } from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

/** 带值选项（用于帮助预扫描跳过选项值；具体取值在下方解析）。 */
const VALUE_OPTIONS = new Set(['--title', '--color'])

/** 各子命令允许的带值选项：list/add/ungroup 没有带值选项。 */
function valueOptionsFor(action: string): ReadonlySet<string> {
  return action === 'create' || action === 'update' ? VALUE_OPTIONS : new Set<string>()
}

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'tab-group' },
    suggestedAction: "Run 'autobrowser help tab-group' to see the supported actions and options.",
  })
}

/**
 * 下一个 token 是否可作为带值选项的值：帮助旗标（-h/--help）与 -- 开头的 token 不算值。
 * 预扫描与正式解析共用这条规则，避免 `--title -h` 被误吞成值而错过帮助。
 */
function isOptionValueToken(token: string): boolean {
  return token !== '-h' && token !== '--help' && !token.startsWith('--')
}

/**
 * 在解析参数之前扫描帮助旗标：遇到 `--` 即停止。
 *
 * 帮助旗标优先于解析期与语义校验；带值选项后面符合 isOptionValueToken 的 token 是它的值，
 * `-h`/`--help` 与长选项不算值，因此 `--title -h`、`--color --help` 也会打印帮助。
 */
function hasHelpFlagBeforeSeparator(tokens: string[], valueOptions: ReadonlySet<string>): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
    if (valueOptions.has(token)) {
      const next = tokens[index + 1]
      if (next !== undefined && isOptionValueToken(next)) index += 1
    }
  }
  return false
}

function parsePositiveIntegerArg(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw usageError(`invalid ${label}: ${raw} (expected a positive integer)`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw usageError(`invalid ${label}: ${raw} (expected a positive integer)`)
  }
  return value
}

function validateColorOption(raw: string): string {
  const normalized = normalizeGroupColor(raw)
  if (normalized === null) {
    throw usageError(`invalid --color ${raw} (allowed: ${TAB_GROUP_COLORS.join('|')})`)
  }
  return normalized
}

/**
 * 读取 `--flag value` 或 `--flag=value` 的选项值。
 * 返回值时同时把 index 推进到已消费的位置（通过返回值返回新 index）。
 */
function readOptionValue(
  tokens: string[],
  index: number,
  name: string,
  equalsIndex: number,
): { value: string; nextIndex: number } {
  if (equalsIndex !== -1) {
    return { value: tokens[index]!.slice(equalsIndex + 1), nextIndex: index }
  }
  const next = tokens[index + 1]
  if (next === undefined || !isOptionValueToken(next)) {
    throw usageError(`missing value for ${name}`)
  }
  return { value: next, nextIndex: index + 1 }
}

interface ParsedOptionsArgs {
  positionals: string[]
  title?: string
  color?: string
  collapsedFlag: boolean
  expandedFlag: boolean
}

/**
 * 解析 create/update 共用的选项（--title/--color/--collapsed/--expanded）与位置参数。
 * `--` 之后的 token 只作为位置参数；未知选项与缺值在本地报错。
 */
function parseTabGroupArgs(action: 'create' | 'update', tokens: string[]): ParsedOptionsArgs {
  const allowExpanded = action === 'update'
  const seenOptions = new Set<string>()
  const result: ParsedOptionsArgs = {
    positionals: [],
    collapsedFlag: false,
    expandedFlag: false,
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!

    if (token === '--') {
      result.positionals.push(...tokens.slice(index + 1))
      break
    }

    if (!token.startsWith('--')) {
      result.positionals.push(token)
      continue
    }

    const equalsIndex = token.indexOf('=')
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex)
    if (seenOptions.has(name)) {
      throw usageError(`duplicate tab-group option: ${name}`)
    }
    seenOptions.add(name)

    if (name === '--collapsed' || (allowExpanded && name === '--expanded')) {
      if (equalsIndex !== -1) {
        throw usageError(`${name} does not take a value`)
      }
      if (name === '--collapsed') result.collapsedFlag = true
      else result.expandedFlag = true
      continue
    }

    if (!VALUE_OPTIONS.has(name)) {
      throw usageError(`unsupported tab-group ${action} option: ${name}`)
    }

    const { value, nextIndex } = readOptionValue(tokens, index, name, equalsIndex)
    index = nextIndex
    if (name === '--title') {
      result.title = value
    } else {
      result.color = validateColorOption(value)
    }
  }

  return result
}

/** 丢给调用方的错误统一收口（未知 action 等解析层不会走到）。 */
const UNSUPPORTED_ACTION_FALLBACK = 'unsupported tab-group action'

async function handleTabGroup(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'tab-group', context, ['tab-group'])
  if (resolution.kind === 'help') return 0
  // 无默认 action：裸 tab-group 只打印帮助，尽力避免误操作标签组。
  if (resolution.kind === 'missing') return context.writeHelp(['tab-group'])
  if (resolution.kind === 'unsupported') {
    throw usageError(
      `unsupported tab-group action: ${resolution.token} (expected ${getCommandActions('tab-group').join('|')})`,
    )
  }

  const action = resolution.action
  const actionTokens = rest.slice(1)
  if (hasHelpFlagBeforeSeparator(actionTokens, valueOptionsFor(action))) {
    return context.writeHelp(['tab-group', action])
  }

  if (action === 'list') {
    if (actionTokens.length > 0) {
      throw usageError(`unexpected argument for tab-group list: ${actionTokens[0]}`)
    }
    await requestAndWrite(context, 'tab-group.list', {})
    return 0
  }

  if (action === 'create') {
    const parsed = parseTabGroupArgs('create', actionTokens)
    if (parsed.positionals.length === 0) {
      throw usageError('tab-group create requires at least one tab handle (tN)')
    }
    await requestAndWrite(context, 'tab-group.create', {
      handles: parsed.positionals,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      ...(parsed.color !== undefined ? { color: parsed.color } : {}),
      ...(parsed.collapsedFlag ? { collapsed: true } : {}),
    })
    return 0
  }

  if (action === 'update') {
    const parsed = parseTabGroupArgs('update', actionTokens)
    if (parsed.positionals.length !== 1) {
      throw usageError('tab-group update requires exactly one <group-id> positional argument')
    }
    const groupId = parsePositiveIntegerArg(parsed.positionals[0]!, 'group-id')
    if (parsed.collapsedFlag && parsed.expandedFlag) {
      throw usageError('tab-group update accepts only one of --collapsed or --expanded')
    }
    const collapsed = parsed.collapsedFlag ? true : parsed.expandedFlag ? false : undefined
    if (parsed.title === undefined && parsed.color === undefined && collapsed === undefined) {
      throw usageError(
        'tab-group update requires at least one of --title, --color, --collapsed or --expanded',
      )
    }
    await requestAndWrite(context, 'tab-group.update', {
      groupId,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      ...(parsed.color !== undefined ? { color: parsed.color } : {}),
      ...(collapsed !== undefined ? { collapsed } : {}),
    })
    return 0
  }

  if (action === 'add' || action === 'ungroup') {
    const positionals: string[] = []
    for (let index = 0; index < actionTokens.length; index += 1) {
      const token = actionTokens[index]!
      if (token === '--') {
        positionals.push(...actionTokens.slice(index + 1))
        break
      }
      if (token.startsWith('--')) {
        throw usageError(`unsupported tab-group ${action} option: ${token.split('=')[0]}`)
      }
      positionals.push(token)
    }
    if (action === 'add') {
      if (positionals.length < 2) {
        throw usageError('tab-group add requires <group-id> and at least one tab handle (tN)')
      }
      const groupId = parsePositiveIntegerArg(positionals[0]!, 'group-id')
      await requestAndWrite(context, 'tab-group.add', {
        groupId,
        handles: positionals.slice(1),
      })
      return 0
    }
    if (positionals.length === 0) {
      throw usageError('tab-group ungroup requires at least one tab handle (tN)')
    }
    await requestAndWrite(context, 'tab-group.ungroup', { handles: positionals })
    return 0
  }

  return throwCommandError(`${UNSUPPORTED_ACTION_FALLBACK}: ${action}`)
}

export const tabGroupCommandRegistry: CommandRegistry = {
  'tab-group': handleTabGroup,
}
