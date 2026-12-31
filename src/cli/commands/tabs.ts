import { isRecord, shouldOpenInNewTab, type CommandResponse } from '../client.js'
import { CliUsageError } from '../cli-error.js'
import { DEFAULT_WAIT_STATE } from '../../core/wait.js'
import {
  isValidWaitUntil,
  parseCommandListArgs,
  parseNumberArg,
  parseOptionalNumberArg,
  parseTimeoutOption,
} from '../parse.js'
import { optionHintSuffix } from '../option-hints.js'
import { getCommandActions } from './actions.js'
import {
  helpRequested,
  helpRequestedIn,
  parseOrThrow,
  readRequiredArg,
  requestAndWrite,
  throwCommandError,
  resolveCommandAction,
  runActionCommand,
} from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

/**
 * 只在 `--` 分隔符之前查找帮助旗标：分隔符之后是字面量（例如
 * `workspace release -- --help` 的 --help 是 workspace id），不能当成帮助请求。
 */
function helpRequestedInArgs(args: string[], context: CommandContext, helpPath: string[]): boolean {
  const separator = args.indexOf('--')
  const visible = separator === -1 ? args : args.slice(0, separator)
  return helpRequestedIn(visible, context, helpPath)
}

/**
 * 可选 handle 的标签控制子命令（pin/unpin/mute/unmute/duplicate）：帮助优先于参数错误，
 * `--` 开头的 token 视为不支持的选项而不是 handle；不传位置 handle 时用全局 `--tab`
 * 兜底，再没有就用当前目标标签。
 */
async function handleTabControlAction(
  tabAction: string,
  tabArgs: string[],
  context: CommandContext,
): Promise<number> {
  const helpPath = ['tab', tabAction]
  if (helpRequestedInArgs(tabArgs, context, helpPath)) return 0
  const handle = tabArgs[0]
  if (handle !== undefined && handle.startsWith('--')) {
    throw new CliUsageError(`unsupported tab ${tabAction} option: ${handle}`, {
      details: { path: `tab ${tabAction}` },
    })
  }
  if (tabArgs.length > 1) {
    throw new CliUsageError(`unexpected extra argument for tab ${tabAction}: ${tabArgs[1]}`, {
      details: { path: `tab ${tabAction}` },
    })
  }
  // 控制面子命令的描述符没有 tab: true，connection-flow 不会注入 args.tabId；
  // 这里把全局 --tab 作为位置参数的兜底写进 handle（位置参数优先），不发 tabId。
  const target = handle || context.flags.tab || undefined
  await requestAndWrite(context, `tab.${tabAction}`, target ? { handle: target } : {})
  return 0
}

function tabClosedUsageError(message: string, helpPath: string[]): CliUsageError {
  const path = helpPath.join(' ')
  return new CliUsageError(message, {
    details: { path },
    suggestedAction: `Run 'autobrowser help ${path}' to see the supported actions and options.`,
  })
}

/** `tab closed list` 的带值选项；仅在识别选项名与帮助扫描时使用。 */
const TAB_CLOSED_LIST_VALUE_OPTIONS = {
  '--limit': 'limit',
  '--page-idx': 'pageIdx',
  '--page-size': 'pageSize',
  '--cursor': 'cursor',
} as const

/**
 * 在 `--` 分隔符之前扫描帮助旗标，带值选项的下一个 token 视为其值（如 `--cursor -h`）。
 * 这样 `--bad --help` 也能先打印帮助，且 `--` 之后的 `--help` 只当字面位置参数。
 */
function tabClosedHelpFlagBeforeSeparator(
  tokens: readonly string[],
  valueOptions: Readonly<Record<string, unknown>>,
): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
    if (token in valueOptions) {
      const next = tokens[index + 1]
      if (next !== undefined && !next.startsWith('--')) index += 1
    }
  }
  return false
}

interface TabClosedListArgs {
  positionals: string[]
  limit?: number
  pageIdx?: number
  pageSize?: number
  cursor?: string
}

function parseTabClosedListArgs(tokens: string[]): TabClosedListArgs {
  const result: TabClosedListArgs = { positionals: [] }
  const helpPath = ['tab', 'closed', 'list']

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
    if (!(name in TAB_CLOSED_LIST_VALUE_OPTIONS)) {
      throw tabClosedUsageError(`unsupported tab closed list option: ${name}`, helpPath)
    }

    let value: string
    if (equalsIndex !== -1) {
      value = token.slice(equalsIndex + 1)
    } else {
      const next = tokens[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw tabClosedUsageError(`missing value for ${name}`, helpPath)
      }
      value = next
      index += 1
    }

    if (name === '--cursor') result.cursor = value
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

async function handleTabClosedList(
  tokens: string[],
  context: CommandContext,
): Promise<number | void> {
  const helpPath = ['tab', 'closed', 'list']
  if (tabClosedHelpFlagBeforeSeparator(tokens, TAB_CLOSED_LIST_VALUE_OPTIONS)) {
    return context.writeHelp(helpPath)
  }
  const parsed = parseTabClosedListArgs(tokens)
  if (parsed.positionals.length > 0) {
    throw tabClosedUsageError(
      `tab closed list does not take positional arguments: ${parsed.positionals[0]}`,
      helpPath,
    )
  }
  if (parsed.cursor !== undefined && parsed.pageIdx !== undefined) {
    throw tabClosedUsageError('--cursor cannot be combined with --page-idx', helpPath)
  }
  await requestAndWrite(context, 'tab.closed.list', {
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
    ...(parsed.pageIdx !== undefined ? { pageIdx: parsed.pageIdx } : {}),
    ...(parsed.pageSize !== undefined ? { pageSize: parsed.pageSize } : {}),
    ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
  })
  return 0
}

async function handleTabClosedRestore(
  tokens: string[],
  context: CommandContext,
): Promise<number | void> {
  const helpPath = ['tab', 'closed', 'restore']
  if (tabClosedHelpFlagBeforeSeparator(tokens, {})) return context.writeHelp(helpPath)

  const positionals: string[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--') {
      positionals.push(...tokens.slice(index + 1))
      break
    }
    if (token.startsWith('--')) {
      throw tabClosedUsageError(`unsupported tab closed restore option: ${token}`, helpPath)
    }
    positionals.push(token)
  }
  if (positionals.length > 1) {
    throw tabClosedUsageError(
      `unexpected extra argument for tab closed restore: ${positionals[1]}`,
      helpPath,
    )
  }
  const sessionId = positionals[0]
  if (sessionId !== undefined && !sessionId.trim()) {
    throw tabClosedUsageError('tab closed restore sessionId must be a non-empty string', helpPath)
  }
  await requestAndWrite(context, 'tab.closed.restore', sessionId !== undefined ? { sessionId } : {})
  return 0
}

async function handleTab(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'tab', context, ['tab'])
  if (resolution.kind === 'help') return 0
  // 没有子命令时打印帮助；不认识的子命令当作 tab handle 处理（见下方 unsupported 分支）。
  if (resolution.kind === 'missing') return context.writeHelp(['tab'])
  if (resolution.kind === 'unsupported') {
    // 未识别的子命令当作 tab handle 处理：`autobrowser tab t3` 等价于 `tab select t3`。
    await requestAndWrite(context, 'tab.select', { handle: resolution.token })
    return 0
  }

  const tabAction = resolution.action
  const tabArgs = rest.slice(1)
  // switch 分支集合就是 tab 的实现面，测试会拿它和 action 表核对。
  switch (tabAction) {
    case 'list': {
      if (helpRequested(tabArgs[0], context, ['tab', 'list'])) {
        return 0
      }
      const args: Record<string, unknown> = {}
      for (let index = 0; index < tabArgs.length; index += 1) {
        const value = tabArgs[index]!
        if (value === '--active' || value === '--current-window') {
          args[value === '--active' ? 'active' : 'currentWindow'] = true
          continue
        }
        if (value === '--filter') {
          const filter = tabArgs[index + 1]
          if (filter === undefined) {
            throw new Error('missing value for --filter')
          }
          args.filter = filter
          index += 1
          continue
        }
        if (value === '--page' || value === '--page-idx') {
          args.pageIdx = parseNumberArg(tabArgs[++index], 'page idx', { min: 0, integer: true })
          continue
        }
        if (value === '--page-size' || value === '--limit') {
          const size = parseNumberArg(
            tabArgs[++index],
            value === '--limit' ? 'limit' : 'page size',
            {
              min: 1,
              max: 200,
              integer: true,
            },
          )
          if (value === '--limit') args.limit = size
          else args.pageSize = size
          continue
        }
        if (value === '--cursor') {
          args.cursor = readRequiredArg(tabArgs[++index], context, ['tab', 'list'])
          continue
        }
        // 未知参数此前会打印帮助并以 0 退出，调用方容易误以为列表已返回
        if (value.startsWith('--')) {
          return throwCommandError(
            `unsupported tab list option: ${value}` +
              optionHintSuffix(value, [
                '--active',
                '--current-window',
                '--filter',
                '--page',
                '--page-size',
              ]),
          )
        }
        return context.writeHelp(['tab', 'list'])
      }
      await requestAndWrite(context, 'tab.list', args)
      return 0
    }

    case 'new': {
      if (helpRequested(tabArgs[0], context, ['tab', 'new'])) {
        return 0
      }
      const parsed = parseOrThrow(() => {
        for (let index = 0; index < tabArgs.length; index += 1) {
          const value = tabArgs[index]!
          if (value === '--wait-for') index += 2
          else if (value === '--url') index += 1
          // --wait/--no-wait 是布尔开关，不消耗下一个 token
          else if (value === '--wait' || value === '--no-wait') continue
          else if (
            value === '--timeout-ms' ||
            value === '--timeout' ||
            value === '--wait-until' ||
            value === '--settle-timeout' ||
            value === '--dom-quiet-ms'
          ) {
            index += 1
          } else if (value.startsWith('--')) {
            throw new Error(`unsupported tab new option: ${value}`)
          }
        }
        const options = parseTabNewArgs(tabArgs)
        if (
          options.timeoutMs !== undefined &&
          options.wait !== true &&
          !options.waitFor &&
          options.waitUntil === undefined &&
          options.settleTimeoutMs === undefined &&
          options.domQuietMs === undefined
        ) {
          throw new Error('--timeout-ms/--timeout requires a wait option for tab new')
        }
        return options
      })
      const payload = await createTabAndWait(context, parsed.url || 'about:blank', parsed)
      context.writeResult(payload)
      return payload.ok === false ? 1 : 0
    }

    case 'attach': {
      const handle = readRequiredArg(tabArgs[0], context, ['tab', 'attach'])
      if (!handle) return 0
      const readonly = tabArgs.includes('--readonly')
      for (const value of tabArgs.slice(1)) {
        if (value !== '--readonly') throw new Error(`unsupported tab attach option: ${value}`)
      }
      await requestAndWrite(context, 'tab.attach', { handle, readonly })
      return 0
    }

    case 'detach': {
      const handle = tabArgs[0]
      if (helpRequested(handle, context, ['tab', 'detach'])) return 0
      if (handle?.startsWith('--')) throw new Error(`unsupported tab detach option: ${handle}`)
      const target = handle || context.flags.tab || undefined
      await requestAndWrite(context, 'tab.detach', target ? { handle: target } : {})
      return 0
    }

    case 'select': {
      const handle = readRequiredArg(tabArgs[0], context, ['tab', 'select'])
      if (!handle) {
        return 0
      }
      await requestAndWrite(context, 'tab.select', { handle })
      return 0
    }

    case 'close': {
      const handle = tabArgs[0]
      if (helpRequested(handle, context, ['tab', 'close'])) {
        return 0
      }
      const target = handle || context.flags.tab || undefined
      await requestAndWrite(context, 'tab.close', target ? { handle: target } : {})
      return 0
    }

    case 'closed': {
      const resolution = resolveCommandAction(tabArgs[0], 'tab.closed', context, ['tab', 'closed'])
      if (resolution.kind === 'help') return 0
      if (resolution.kind === 'unsupported') {
        throw new CliUsageError(
          `unsupported tab closed action: ${resolution.token} (expected ${getCommandActions('tab.closed').join('|')})`,
          { details: { path: 'tab closed' } },
        )
      }
      // tab.closed 配了默认 action=list；missing 时同样按 list 处理。
      const closedAction = resolution.kind === 'action' ? resolution.action : 'list'
      const closedArgs = tabArgs.slice(1)
      switch (closedAction) {
        case 'list':
          return await handleTabClosedList(closedArgs, context)
        case 'restore':
          return await handleTabClosedRestore(closedArgs, context)
        default:
          return throwCommandError(`tab closed action is not implemented: ${closedAction}`)
      }
    }

    case 'pin':
    case 'unpin':
    case 'mute':
    case 'unmute':
    case 'duplicate':
      return await handleTabControlAction(tabAction, tabArgs, context)

    case 'mark': {
      const handle = readRequiredArg(tabArgs[0], context, ['tab', 'mark'])
      if (!handle) return 0
      const mode = tabArgs[1]
      if (mode !== 'deliverable' && mode !== 'handoff') {
        throw new CliUsageError(
          `invalid tab mark mode: ${mode ?? '(missing)'} (expected deliverable|handoff)`,
          { details: { path: 'tab mark' } },
        )
      }
      if (tabArgs.length > 2) {
        throw new CliUsageError(`unexpected extra argument for tab mark: ${tabArgs[2]}`, {
          details: { path: 'tab mark' },
        })
      }
      await requestAndWrite(context, 'tab.mark', { handle, mode })
      return 0
    }

    case 'unmark': {
      const handle = readRequiredArg(tabArgs[0], context, ['tab', 'unmark'])
      if (!handle) return 0
      if (tabArgs.length > 1) {
        throw new CliUsageError(`unexpected extra argument for tab unmark: ${tabArgs[1]}`, {
          details: { path: 'tab unmark' },
        })
      }
      await requestAndWrite(context, 'tab.unmark', { handle })
      return 0
    }

    default: {
      // 表里声明了 action 但还没有实现分支：必须报错，不能静默当成功。
      return throwCommandError(`tab action is not implemented: ${tabAction}`)
    }
  }
}

async function handleWorkspace(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'workspace', context, ['workspace'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind !== 'action') return context.writeHelp(['workspace'])
  if (resolution.action === 'release') {
    // release 的 --help 可能出现在 action 之后，也可能出现在可选的 workspace id 之后。
    if (helpRequestedInArgs(rest.slice(1), context, ['workspace', 'release'])) return 0
    if (rest[1]?.startsWith('--')) {
      throw new Error(`unsupported workspace release option: ${rest[1]}`)
    }
  }
  if (resolution.action === 'finish') {
    if (helpRequested(rest[1], context, ['workspace', 'finish'])) return 0
    if (rest.length > 1) {
      throw new CliUsageError(`unexpected extra argument for workspace finish: ${rest[1]}`, {
        details: { path: 'workspace finish' },
      })
    }
    return await runActionCommand(context, 'workspace', { action: 'finish' })
  }
  if (resolution.action === 'groups') {
    if (helpRequested(rest[1], context, ['workspace', 'groups'])) return 0
    // 省略 mode 等同 status：查询是默认行为，切换显式使用 on/off。
    const mode = rest[1] ?? 'status'
    if (mode !== 'on' && mode !== 'off' && mode !== 'status') {
      throw new CliUsageError(`invalid workspace groups mode: ${mode} (expected on|off|status)`, {
        details: { path: 'workspace groups' },
      })
    }
    if (rest.length > 2) {
      throw new CliUsageError(`unexpected extra argument for workspace groups: ${rest[2]}`, {
        details: { path: 'workspace groups' },
      })
    }
    return await runActionCommand(context, 'workspace', {
      action: 'groups',
      ...(mode === 'status' ? {} : { enabled: mode === 'on' }),
    })
  }
  return await runActionCommand(context, 'workspace', {
    action: resolution.action,
    ...(resolution.action === 'release' && rest[1] ? { workspaceId: rest[1] } : {}),
  })
}

async function handleTarget(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'target', context, ['target'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind !== 'action') return context.writeHelp(['target'])

  const targetAction = resolution.action
  // switch 分支集合就是 target 的实现面，测试会拿它和 action 表核对。
  switch (targetAction) {
    case 'show':
    case 'clear':
    case 'active': {
      // 这些 action 没有参数：action 之后的帮助旗标必须拦截，否则 clear 会被直接执行。
      if (helpRequestedInArgs(rest.slice(1), context, ['target', targetAction])) return 0
      return await runActionCommand(context, 'target', { action: targetAction })
    }
    case 'set': {
      if (helpRequestedInArgs(rest.slice(1), context, ['target', 'set'])) return 0
      const handle = readRequiredArg(rest[1], context, ['target', 'set'])
      if (!handle) return 0
      return await runActionCommand(context, 'target', { action: 'set', handle })
    }
    default: {
      // 表里声明了 action 但还没有实现分支：必须报错，不能静默当成功。
      return throwCommandError(`target action is not implemented: ${targetAction}`)
    }
  }
}

async function handleCommandControl(
  rest: string[],
  context: CommandContext,
): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'command', context, ['command'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind !== 'action') return context.writeHelp(['command'])

  const commandAction = resolution.action
  // switch 分支集合就是 command 的实现面，测试会拿它和 action 表核对。
  switch (commandAction) {
    case 'list': {
      if (helpRequestedInArgs(rest.slice(1), context, ['command', 'list'])) return 0
      const pagination = parseOrThrow(() => parseCommandListArgs(rest.slice(1)))
      // 只有用户显式选择 workspace 时才收窄历史；默认 auto workspace 不改变原有全局视图
      if (
        pagination.forWorkspace === undefined &&
        context.flags.workspaceExplicitlySet &&
        context.flags.workspace
      ) {
        pagination.forWorkspace = context.flags.workspace
      }
      return await runActionCommand(context, 'command', { action: 'list', ...pagination })
    }
    case 'status': {
      // 不拦的话 --help 会被当成 commandId 发给扩展。
      if (helpRequestedInArgs(rest.slice(1), context, ['command', 'status'])) return 0
      return await runActionCommand(context, 'command', {
        action: 'status',
        ...(rest[1] ? { commandId: rest[1] } : {}),
      })
    }
    case 'cancel': {
      const commandId = readRequiredArg(rest[1], context, ['command', 'cancel'])
      if (!commandId) return 0
      return await runActionCommand(context, 'command', { action: 'cancel', commandId })
    }
    case 'reset': {
      if (helpRequestedInArgs(rest.slice(1), context, ['command', 'reset'])) return 0
      return await runActionCommand(context, 'command', {
        action: 'reset',
        ...(context.flags.tab ? { handle: context.flags.tab } : {}),
      })
    }
    default: {
      // 表里声明了 action 但还没有实现分支：必须报错，不能静默当成功。
      return throwCommandError(`command action is not implemented: ${commandAction}`)
    }
  }
}

interface GotoArgs {
  url?: string
  timeoutMs?: number
  wait?: boolean
  waitUntil?: string
  settleTimeoutMs?: number
  domQuietMs?: number
  waitFor?: 'url' | 'selector' | 'text'
  waitUrl?: string
  selector?: string
  waitText?: string
}

function responseMeta(payload: CommandResponse): Record<string, unknown> | null {
  if (!isRecord(payload.result)) return null
  return isRecord(payload.result.meta) ? payload.result.meta : null
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * 等待/导航成功后用 tab.list 的最新摘要刷新 result.tab。
 *
 * tab.new 返回的是创建瞬间的摘要（url 常为 about:blank），而导航发生在之后的请求里。
 * 这里只做"读回同一 tab"，不改变命令成败：tab.list 不可用时退化为用响应 meta 的
 * url/title 更新原摘要，因为等待本身已经成功，摘要不新不该让调用方重新执行导航。
 */
async function refreshTabSummary(
  context: CommandContext,
  target: string | number,
  originalTab: Record<string, unknown>,
  lastSuccess: CommandResponse,
): Promise<Record<string, unknown>> {
  const meta = responseMeta(lastSuccess)
  try {
    const listed = await context.requestCommand(context.flags.server, 'tab.list', { limit: 200 })
    const tabs =
      isRecord(listed.result) && Array.isArray(listed.result.tabs) ? listed.result.tabs : []
    const match = tabs.find(
      (candidate) =>
        isRecord(candidate) && (candidate.handle === target || candidate.id === target),
    )
    if (isRecord(match)) return match
  } catch {
    // 摘要刷新失败与等待结果无关，继续走下方兜底。
  }

  const fallback = { ...originalTab }
  if (meta && nonEmptyString(meta.url)) fallback.url = meta.url
  if (meta && nonEmptyString(meta.title)) fallback.title = meta.title
  return fallback
}

function buildWaitForArgs(options: GotoArgs): Record<string, unknown> {
  const args: Record<string, unknown> = { type: options.waitFor }
  if (options.waitFor === 'url') args.url = options.waitUrl
  else if (options.waitFor === 'text') args.text = options.waitText
  else {
    args.selector = options.selector
    args.state = DEFAULT_WAIT_STATE
  }
  if (options.timeoutMs !== undefined) args.timeout = options.timeoutMs
  return args
}

async function createTabAndWait(
  context: CommandContext,
  url: string,
  options: GotoArgs,
): Promise<CommandResponse> {
  // --no-wait 显式跳过导航等待（即使同时给了 --wait-until）；--wait 没写 wait-until 时按默认 domquiet 等导航。
  const waitForNavigation =
    options.wait !== false &&
    (options.wait === true ||
      (options.waitUntil !== undefined && options.waitUntil !== 'none') ||
      options.settleTimeoutMs !== undefined ||
      options.domQuietMs !== undefined)
  // 需要导航等待时只创建空白页，随后对同一新 handle goto 一次，避免重复导航。
  const created = await context.requestCommand(context.flags.server, 'tab.new', {
    url: waitForNavigation ? 'about:blank' : url,
  })
  if (!created.ok || (!waitForNavigation && !options.waitFor)) return created

  const result = isRecord(created.result) ? created.result : {}
  const tab = isRecord(result.tab) ? result.tab : {}
  const target = tab.handle ?? tab.id
  if (typeof target !== 'string' && typeof target !== 'number') {
    const failure: CommandResponse = {
      ok: false,
      error: { message: 'tab.new returned no handle or id; cannot safely wait for the new tab' },
    }
    return { ...failure, result: { ...result, wait: failure } }
  }

  let navigation: CommandResponse | null = null
  if (waitForNavigation) {
    try {
      navigation = await context.requestCommand(context.flags.server, 'goto', {
        tabId: target,
        url,
        ...(options.wait !== undefined ? { wait: options.wait } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.waitUntil !== undefined ? { waitUntil: options.waitUntil } : {}),
        ...(options.settleTimeoutMs !== undefined
          ? { settleTimeoutMs: options.settleTimeoutMs }
          : {}),
        ...(options.domQuietMs !== undefined ? { domQuietMs: options.domQuietMs } : {}),
      })
    } catch (error) {
      navigation = {
        ok: false,
        error: { message: error instanceof Error ? error.message : String(error) },
      }
    }
    if (!navigation.ok) {
      return { ...navigation, result: { ...result, wait: navigation } }
    }
    if (!options.waitFor) {
      // 纯导航等待：最后一次成功响应就是 goto，直接拿它的 meta 并刷新摘要。
      const meta = responseMeta(navigation)
      const refreshed = await refreshTabSummary(context, target, tab, navigation)
      return {
        ...navigation,
        result: {
          ...result,
          wait: navigation.result,
          tab: refreshed,
          ...(meta ? { meta } : {}),
        },
      }
    }
  }

  let waited: CommandResponse
  try {
    waited = await context.requestCommand(context.flags.server, 'wait', {
      tabId: target,
      ...buildWaitForArgs(options),
    })
  } catch (error) {
    waited = {
      ok: false,
      error: { message: error instanceof Error ? error.message : String(error) },
    }
  }
  if (!waited.ok) {
    // 失败路径保留创建时的摘要，不做任何额外请求：wait 的可见性失败不代表导航失败，
    // 但也不该用未验证的摘要冒充当前页面状态。
    return {
      ...waited,
      result: {
        ...result,
        ...(navigation ? { navigation: navigation.result } : {}),
        wait: waited,
      },
    }
  }
  const meta = responseMeta(waited)
  const refreshed = await refreshTabSummary(context, target, tab, waited)
  return {
    ...waited,
    result: {
      ...result,
      ...(navigation ? { navigation: navigation.result } : {}),
      tab: refreshed,
      ...(meta ? { meta } : {}),
      wait: waited.result,
    },
  }
}

/**
 * tab new 与 goto/open/navigate 共用 URL 解析：--url 与位置 URL 等价，但二者同时出现或重复 --url
 * 都会在创建标签或导航前报错，而不是让后出现的值静默覆盖先出现的值。
 */
function parseTabNewArgs(rest: string[]): GotoArgs {
  return parseGotoArgs(rest, { label: 'tab new' })
}

function parseGotoArgs(rest: string[], options: { label?: string } = {}): GotoArgs {
  const label = options.label ?? 'goto'
  const parsed: GotoArgs = {}
  // --url 与位置 URL 走同一字段；用独立标记区分来源，才能报出"重复 --url"还是"混用"
  let urlFromOption = false

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    // --timeout 是 --timeout-ms 的兼容别名；两个名字指向同一设置，
    // 重复出现（同名或跨名）说明调用方参数有冲突，必须报错而不是 last-wins。
    const timeoutOption = parseTimeoutOption(rest, index, { current: parsed.timeoutMs })
    if (timeoutOption.kind === 'duplicate') {
      throw new Error('duplicate goto timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      parsed.timeoutMs = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }

    if (value === '--wait-for') {
      if (parsed.waitFor !== undefined) throw new Error('duplicate goto option: --wait-for')
      const type = rest[index + 1]
      const waitValue = rest[index + 2]
      if (type !== 'url' && type !== 'selector' && type !== 'text')
        throw new Error('--wait-for must be url, selector or text')
      if (!waitValue || waitValue.startsWith('--'))
        throw new Error(`missing --wait-for ${type} value`)
      parsed.waitFor = type
      if (type === 'url') parsed.waitUrl = waitValue
      else if (type === 'text') parsed.waitText = waitValue
      else parsed.selector = waitValue
      index += 2
      continue
    }

    if (value === '--wait' || value === '--no-wait') {
      parsed.wait = value === '--wait'
      continue
    }

    if (value === '--wait-until') {
      const waitUntil = rest[index + 1]
      if (waitUntil === undefined || !isValidWaitUntil(waitUntil)) {
        throw new Error(
          'invalid --wait-until (expected none|commit|domcontentloaded|interactive|load|networkidle|domquiet)',
        )
      }
      parsed.waitUntil = waitUntil
      index += 1
      continue
    }

    if (value === '--settle-timeout') {
      parsed.settleTimeoutMs = parseNumberArg(rest[index + 1], 'settle timeout', {
        min: 1,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--dom-quiet-ms') {
      parsed.domQuietMs = parseNumberArg(rest[index + 1], 'dom quiet ms', { min: 1, integer: true })
      index += 1
      continue
    }

    if (value === '--url') {
      const urlValue = rest[index + 1]
      // 后续选项不是 URL 值，按缺值处理，避免把 --wait-until 之类当成 URL
      if (urlValue === undefined || urlValue.startsWith('--')) {
        throw new Error('missing value for --url')
      }
      if (urlFromOption) {
        throw new Error(`duplicate ${label} option: --url`)
      }
      if (parsed.url !== undefined) {
        throw new Error(`${label} accepts either a positional URL or --url, not both`)
      }
      parsed.url = urlValue
      urlFromOption = true
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported goto option: ${value}`)
    }

    if (urlFromOption) {
      throw new Error(`${label} accepts either a positional URL or --url, not both`)
    }

    if (parsed.url === undefined) {
      parsed.url = value
      continue
    }

    throw new Error(`unexpected extra argument for goto: ${value}`)
  }

  return parsed
}

async function handleOpenOrGoto(
  command: 'open' | 'goto',
  rest: string[],
  context: CommandContext,
): Promise<number | void> {
  if (helpRequested(rest[0], context, [command])) {
    return 0
  }

  if (command === 'goto' && context.flags.frame?.trim()) {
    return throwCommandError(
      new CliUsageError(
        'goto does not support --frame; navigation acts on the whole tab; run goto first, then use wait or find with --frame to wait inside a sub-frame',
      ),
    )
  }

  const parsedArgs = parseOrThrow(() => parseGotoArgs(rest))

  const url = readRequiredArg(parsedArgs.url, context, [command])
  if (!url) {
    return 0
  }

  const args: Record<string, unknown> = { url }
  if (parsedArgs.timeoutMs !== undefined) {
    args.timeoutMs = parsedArgs.timeoutMs
  }
  if (parsedArgs.wait !== undefined) {
    args.wait = parsedArgs.wait
  }
  if (parsedArgs.waitUntil !== undefined) args.waitUntil = parsedArgs.waitUntil
  if (parsedArgs.settleTimeoutMs !== undefined) args.settleTimeoutMs = parsedArgs.settleTimeoutMs
  if (parsedArgs.domQuietMs !== undefined) args.domQuietMs = parsedArgs.domQuietMs
  if (parsedArgs.waitFor !== undefined) {
    args.waitFor = parsedArgs.waitFor
    if (parsedArgs.waitFor === 'url') args.waitUrl = parsedArgs.waitUrl
    else if (parsedArgs.waitFor === 'text') args.text = parsedArgs.waitText
    else args.selector = parsedArgs.selector
  }

  const payload = await context.requestCommand(
    context.flags.server,
    command === 'open' && context.flags.workspace ? 'open' : 'goto',
    args,
  )

  if (shouldOpenInNewTab(payload)) {
    const fallbackPayload = await createTabAndWait(context, url, parsedArgs)
    context.writeResult(fallbackPayload)
    return fallbackPayload.ok === false ? 1 : 0
  }

  if (payload.ok && parsedArgs.waitFor) {
    const result = isRecord(payload.result) ? payload.result : {}
    const proof = isRecord(result.wait) ? result.wait : {}
    const value =
      parsedArgs.waitFor === 'url'
        ? parsedArgs.waitUrl
        : parsedArgs.waitFor === 'text'
          ? parsedArgs.waitText
          : parsedArgs.selector
    if (proof.completed !== true || proof.type !== parsedArgs.waitFor || proof.value !== value) {
      context.writeResult({
        ...payload,
        ok: false,
        error: {
          code: 'WAIT_NOT_CONFIRMED',
          message:
            'Extension did not confirm the requested navigation wait; the navigation itself may already have completed. Check the current page URL/snapshot before re-sending goto, and update the extension if this repeats.',
        },
      })
      return 1
    }
  }
  context.writeResult(payload)
  return payload.ok === false ? 1 : 0
}

export const tabCommandRegistry: CommandRegistry = {
  tab: handleTab,
  // 复数别名走同一处理函数：tabs list 等价 tab list，参数与请求完全一致
  tabs: handleTab,
  target: handleTarget,
  command: handleCommandControl,
  workspace: handleWorkspace,
  open: (rest, context) => handleOpenOrGoto('open', rest, context),
  goto: (rest, context) => handleOpenOrGoto('goto', rest, context),
  // navigate 只作为 goto 的别名：复用同一套参数解析与回执校验，不复制导航逻辑
  navigate: (rest, context) => handleOpenOrGoto('goto', rest, context),
}
