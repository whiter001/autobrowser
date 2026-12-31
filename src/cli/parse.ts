import { parseSearchQueryRegex } from '../core/search.js'
import { stripBom } from '../core/text.js'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../core/har.js'
import { AGENT_SNAPSHOT_MAX_ELEMENTS } from '../core/snapshot.js'
import { FIND_MAX_TIMEOUT_MS } from '../core/timeouts.js'
import {
  DEFAULT_WAIT_STATE,
  DEFAULT_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TYPE,
  type WaitType,
} from '../core/wait.js'
import {
  CONSOLE_ACTIONS,
  FIND_ACTIONS,
  FIND_MAX_WITHIN_LAYERS,
  FIND_STRATEGIES,
} from '../core/command-definitions.js'
import { optionHintSuffix } from './option-hints.js'
import type { MockResponseOptions } from '../core/mock-response.js'
import { PDF_FORMATS, normalizePdfFormat, type PdfPrintOptions } from '../core/pdf-options.js'
import {
  NETWORK_CONNECTION_TYPES,
  NETWORK_RESOURCE_TYPES,
  matchNetworkConnectionType,
  matchNetworkResourceType,
} from '../core/network-options.js'
import {
  COOKIE_SAME_SITE_VALUES,
  matchCookieSameSite,
  type CookieSameSite,
} from '../core/cookie-options.js'

// 参数白名单只用于"报错时给最近邻"，不参与校验本身
const NETWORK_REQUEST_OPTIONS = [
  '--all-tabs',
  '--all-epochs',
  '--cursor',
  '--filter',
  '--include-details',
  '--limit',
  '--method',
  '--page',
  '--page-idx',
  '--page-size',
  '--sort',
  '--status',
  '--type',
  '--url-contains',
] as const
const CONSOLE_OPTIONS = [
  '--level',
  '--cursor',
  '--limit',
  '--page',
  '--page-idx',
  '--page-size',
  '--since',
  '--all-epochs',
] as const

interface WaitArgs {
  timeout: number
  type?: WaitType
  selector?: string
  url?: string
  text?: string
  ms?: number
  state?: string
  fn?: string
  gone?: boolean
  /** 时长来自裸数字位置参数（如 `wait 3`），单位歧义由 CLI 侧据此提示；不属于扩展协议参数。 */
  bareDuration?: boolean
}

interface FindArgs {
  strategy: 'role' | 'text' | 'label' | 'placeholder' | 'alt' | 'title' | 'test-id' | 'exact-name'
  role?: string
  query?: string
  name?: string
  exact: boolean
  /** first / last / nth=N，缺省为 first */
  position?: string
  /** >0 时返回按质量排序的 Top-N 候选列表，而不是单个目标；协议字段 limit 是它的别名 */
  candidates?: number
  /** 从外到内逐层收窄的容器（CSS 或 @eN），最多 6 层，每层必须唯一 */
  within?: string[]
  /** 未命中/尚未可见时的自动重查总窗口（毫秒）；0 表示单次即时查询 */
  timeoutMs?: number
  action?: string
  value?: string
}

export interface ScreenshotArgs {
  path: string | null
  full: boolean
  annotate: boolean
  /** 元素级截图目标（selector 或 @eN ref），与 full 互斥 */
  element: string | null
  screenshotDir: string | null
  format: 'png' | 'jpeg'
  quality: number | null
}

interface SnapshotArgs {
  /** 子树截取目标（CSS selector 或 @eN ref） */
  target: string | null
  /** role 过滤列表；null 表示不过滤（保持默认行为） */
  roles: string[] | null
  /** 增量模式：只返回相对上次快照新增/变化的元素 */
  changed: boolean
  /** 返回元素数量上限；缺省时由扩展按 concise 50 / detailed 200 决定 */
  limit?: number
  /** concise 普通快照附带整页 text；changed 模式忽略 */
  includeText: boolean
}

interface SearchArgs {
  /** 查询串：纯文本子串或 /pattern/flags 正则 */
  query: string
  /** 每个匹配窗口包含的上下文行数 */
  context: number
  /** 返回的最大匹配窗口数，仍受总行数和字节预算限制 */
  limit: number
  /** 从此行继续搜索（1 起算）；省略时由 domain 默认从第 1 行开始 */
  startLine?: number
}

interface NetworkHarStartArgs {
  maxRequests: number | null
  maxBodyBytes: number | null
  includePattern?: string
  excludePattern?: string
}

interface NumberArgOptions {
  min?: number
  max?: number
  integer?: boolean
}

function validateNumberValue(
  numberValue: number,
  rawValue: unknown,
  label: string,
  options: NumberArgOptions,
): number {
  if (!Number.isFinite(numberValue)) {
    throw new Error(`invalid ${label} ${JSON.stringify(rawValue)}: expected a finite number`)
  }

  if (options.integer === true && !Number.isInteger(numberValue)) {
    throw new Error(`invalid ${label} ${JSON.stringify(rawValue)}: expected an integer`)
  }

  if (options.min !== undefined && numberValue < options.min) {
    throw new Error(`invalid ${label} ${JSON.stringify(rawValue)}: expected >= ${options.min}`)
  }

  if (options.max !== undefined && numberValue > options.max) {
    throw new Error(`invalid ${label} ${JSON.stringify(rawValue)}: expected <= ${options.max}`)
  }

  return numberValue
}

export function parseNumberArg(
  value: string | undefined,
  label: string,
  options: NumberArgOptions = {},
): number {
  if (value === undefined) {
    throw new Error(`missing ${label} value`)
  }

  if (value.trim() === '') {
    throw new Error(`invalid ${label} ${JSON.stringify(value)}: expected a finite number`)
  }

  const numberValue = Number(value)
  return validateNumberValue(numberValue, value, label, options)
}

export function parseOptionalNumberArg(
  value: string | undefined,
  label: string,
  fallback: number,
  options: NumberArgOptions = {},
): number {
  return value === undefined
    ? validateNumberValue(fallback, fallback, label, options)
    : parseNumberArg(value, label, options)
}

export type TimeoutOptionResult =
  | { kind: 'none' }
  | { kind: 'duplicate'; flag: string }
  | { kind: 'value'; timeoutMs: number; nextIndex: number }

export interface ParseTimeoutOptionConfig {
  current: number | undefined
  allowAlias?: boolean
  max?: number
  parseValue?: (raw: string | undefined) => number
}

/**
 * 解析 --timeout-ms（默认包含兼容别名 --timeout）并返回 none/duplicate/value 判别结果。
 * 重复与用法错误的包装由调用方决定，值解析失败沿用 parseNumberArg 或自定义 parser 抛出的异常。
 */
export function parseTimeoutOption(
  rest: readonly string[],
  index: number,
  config: ParseTimeoutOptionConfig,
): TimeoutOptionResult {
  const token = rest[index]
  if (token !== '--timeout-ms' && token !== '--timeout') {
    return { kind: 'none' }
  }
  if (token === '--timeout' && config.allowAlias === false) {
    return { kind: 'none' }
  }
  if (config.current !== undefined) {
    return { kind: 'duplicate', flag: token }
  }
  const raw = rest[index + 1]
  const timeoutMs = config.parseValue
    ? config.parseValue(raw)
    : parseNumberArg(raw, 'timeout ms', {
        min: 1,
        integer: true,
        ...(config.max !== undefined ? { max: config.max } : {}),
      })
  return { kind: 'value', timeoutMs, nextIndex: index + 1 }
}

function parseJsonValue(value: string): unknown {
  try {
    return JSON.parse(stripBom(value))
  } catch {
    throw new Error(`invalid JSON: ${value}`)
  }
}

interface PaginationFields {
  pageIdx?: number
  pageSize?: number
  limit?: number
}

/**
 * 解析 --page-idx/--page 与 --page-size/--limit；命中后写入 target 并返回 true，
 * 由调用方推进索引并 continue。
 */
function parsePaginationOption(
  target: PaginationFields,
  value: string,
  next: string | undefined,
): boolean {
  if (value === '--page-idx' || value === '--page') {
    target.pageIdx = parseNumberArg(next, 'page idx', { min: 0, integer: true })
    return true
  }
  if (value === '--page-size' || value === '--limit') {
    const size = parseNumberArg(next, value === '--limit' ? 'limit' : 'page size', {
      min: 1,
      max: value === '--limit' ? 100 : 200,
      integer: true,
    })
    if (value === '--limit') target.limit = size
    else target.pageSize = size
    return true
  }
  return false
}

export function parseNetworkRequestsArgs(rest: string[]): Record<string, unknown> {
  const result: Record<string, unknown> & PaginationFields = {}
  // --url-contains 是 --filter 的别名，两者写入同一个 filter 字段；同时出现或重复都直接报错
  let filterSet = false
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    if (value === '--filter' || value === '--url-contains') {
      const filterValue = rest[index + 1]
      if (filterValue === undefined) {
        throw new Error(`missing value for ${value}`)
      }
      if (filterSet) {
        throw new Error('duplicate network filter option: --filter/--url-contains')
      }

      result.filter = filterValue
      filterSet = true
      index += 1
      continue
    }

    if (value === '--type') {
      const typeValue = rest[index + 1]
      if (typeValue === undefined) {
        throw new Error('missing value for --type')
      }

      result.type = typeValue
      index += 1
      continue
    }

    if (value === '--method') {
      const methodValue = rest[index + 1]
      if (methodValue === undefined) {
        throw new Error('missing method value')
      }

      result.method = methodValue
      index += 1
      continue
    }

    if (value === '--status') {
      const statusValue = rest[index + 1]
      if (statusValue === undefined) {
        throw new Error('missing status value')
      }

      result.status = statusValue
      index += 1
      continue
    }

    if (parsePaginationOption(result, value, rest[index + 1])) {
      index += 1
      continue
    }

    if (value === '--all-tabs' || value === '--all-epochs' || value === '--include-details') {
      result[value.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = true
      continue
    }

    if (value === '--cursor') {
      result.cursor = rest[index + 1]
      if (!result.cursor) throw new Error('missing cursor value')
      index += 1
      continue
    }

    if (value === '--sort') {
      const sortValue = rest[index + 1]
      if (sortValue === undefined) {
        throw new Error('missing sort value')
      }

      if (sortValue !== 'oldest' && sortValue !== 'newest') {
        throw new Error(`unsupported network sort: ${sortValue} (expected oldest|newest)`)
      }

      result.sort = sortValue
      index += 1
      continue
    }

    // 这两个模式参数只属于 network har start；最近邻会把 --include-pattern 拐到 --include-details，
    // 而列表过滤的正确做法是 --filter <text>，所以这里直接给出可执行的替代方案。
    if (value === '--include-pattern' || value === '--exclude-pattern') {
      throw new Error(
        `${value} belongs to network har start; use network requests --filter <text> to narrow the list`,
      )
    }

    if (value.startsWith('--')) {
      throw new Error(
        `unsupported network option: ${value}${optionHintSuffix(value, NETWORK_REQUEST_OPTIONS)}`,
      )
    }

    throw new Error(`unexpected extra network argument: ${value}`)
  }

  return result
}

export function parseNetworkHarStartArgs(rest: string[]): NetworkHarStartArgs {
  const result: NetworkHarStartArgs = {
    maxRequests: DEFAULT_HAR_MAX_REQUESTS,
    maxBodyBytes: DEFAULT_HAR_MAX_BODY_BYTES,
  }

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--har-unlimited') {
      result.maxRequests = null
      result.maxBodyBytes = null
      continue
    }

    if (value === '--har-max-requests') {
      result.maxRequests = parseNumberArg(rest[index + 1], 'har max requests', {
        min: 1,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--har-max-body-bytes') {
      result.maxBodyBytes = parseNumberArg(rest[index + 1], 'har max body bytes', {
        min: 0,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--include-pattern' || value === '--exclude-pattern') {
      const pattern = rest[index + 1]
      if (!pattern) throw new Error(`missing value for ${value}`)
      if (value === '--include-pattern') result.includePattern = pattern
      else result.excludePattern = pattern
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported network option: ${value}`)
    }

    throw new Error(`unexpected extra network argument: ${value}`)
  }

  return result
}

interface NetworkRouteArgs extends MockResponseOptions {
  url: string
  abort: boolean
  body?: unknown
  /** 响应体 JSON 的文件路径；实际读取在命令层完成，解析层保持同步与无 I/O */
  bodyFile?: string
  resourceTypes?: string[]
}

export function parseNetworkRouteArgs(rest: string[]): NetworkRouteArgs {
  const result: NetworkRouteArgs = {
    url: '',
    abort: false,
  }

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    if (value === '--abort') {
      result.abort = true
      continue
    }

    if (value === '--body') {
      const rawBody = rest[index + 1]
      if (rawBody === undefined) {
        throw new Error('missing body value')
      }

      // 两种响应体来源语义相同，同时给会让"最终用哪份"取决于参数顺序
      if (result.bodyFile !== undefined) {
        throw new Error('--body and --body-file cannot be combined')
      }

      result.body = parseJsonValue(rawBody)
      index += 1
      continue
    }

    if (value === '--body-file') {
      const rawBodyFile = rest[index + 1]
      // 紧跟另一个选项说明路径漏了，直接按缺参报错，别把它当成文件名去读
      if (!rawBodyFile || rawBodyFile.startsWith('--')) {
        throw new Error('missing body-file value')
      }

      if (result.body !== undefined) {
        throw new Error('--body and --body-file cannot be combined')
      }

      result.bodyFile = rawBodyFile
      index += 1
      continue
    }

    if (value === '--status') {
      result.status = parseNumberArg(rest[index + 1], 'status', {
        min: 100,
        max: 599,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--content-type') {
      const rawContentType = rest[index + 1]
      if (rawContentType === undefined) {
        throw new Error('missing content-type value')
      }

      result.contentType = rawContentType
      index += 1
      continue
    }

    if (value === '--header') {
      const rawHeader = rest[index + 1]
      if (rawHeader === undefined) {
        throw new Error('missing header value')
      }

      // 值里可能带冒号（如 Date 头），只按第一个冒号拆分
      const separator = rawHeader.indexOf(':')
      if (separator <= 0) {
        throw new Error(`invalid header ${JSON.stringify(rawHeader)}: expected "Name: Value"`)
      }

      const headerName = rawHeader.slice(0, separator).trim()
      if (!headerName) {
        throw new Error(`invalid header ${JSON.stringify(rawHeader)}: expected "Name: Value"`)
      }

      result.headers = {
        ...result.headers,
        [headerName]: rawHeader.slice(separator + 1).trim(),
      }
      index += 1
      continue
    }

    if (value === '--resource-type') {
      const rawType = rest[index + 1]
      if (rawType === undefined || rawType.startsWith('--')) {
        throw new Error('missing resource-type value')
      }
      const matchedType = matchNetworkResourceType(rawType)
      if (!matchedType) {
        throw new Error(
          `invalid resource type ${JSON.stringify(rawType)}: expected one of ${NETWORK_RESOURCE_TYPES.join(', ')}`,
        )
      }
      result.resourceTypes = result.resourceTypes ?? []
      if (!result.resourceTypes.includes(matchedType)) {
        result.resourceTypes.push(matchedType)
      }
      index += 1
      continue
    }

    if (value === '--remove-headers') {
      const rawRemoveHeaders = rest[index + 1]
      if (rawRemoveHeaders === undefined) {
        throw new Error('missing remove-headers value')
      }

      const names = rawRemoveHeaders
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
      if (names.length === 0) {
        throw new Error(`invalid remove-headers ${JSON.stringify(rawRemoveHeaders)}`)
      }

      result.removeHeaders = [...(result.removeHeaders || []), ...names]
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported network option: ${value}`)
    }

    if (!result.url) {
      result.url = value
      continue
    }

    throw new Error(`unexpected extra network argument: ${value}`)
  }

  if (
    result.resourceTypes !== undefined &&
    result.resourceTypes.length > 0 &&
    !result.abort &&
    result.body === undefined &&
    result.bodyFile === undefined
  ) {
    throw new Error(
      '--resource-type requires --abort or --body/--body-file so matched requests have an action',
    )
  }

  return result
}

const CONSOLE_ACTION_SET: ReadonlySet<string> = new Set(CONSOLE_ACTIONS)
const CONSOLE_LEVELS = ['error', 'warning', 'info', 'debug'] as const
type ConsoleLevel = (typeof CONSOLE_LEVELS)[number]

export function parseConsoleArgs(rest: string[]): {
  level: ConsoleLevel | null
  pageIdx?: number
  pageSize?: number
  limit?: number
  cursor?: string
  action?: 'list' | 'clear'
  since?: number
  allEpochs?: boolean
} {
  let level: ConsoleLevel | null = null
  const pagination: PaginationFields = {}
  let cursor: string | undefined
  let action: 'list' | 'clear' | undefined
  let since: number | undefined
  let allEpochs = false

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    // list 是默认子命令：显式写出来应与省略等价，而不是被当成多余参数。
    if (CONSOLE_ACTION_SET.has(value) && index === 0) {
      action = value as 'list' | 'clear'
      continue
    }

    if (value === '--level') {
      const rawLevel = rest[index + 1]
      if (rawLevel === undefined) {
        throw new Error('missing level value')
      }

      if (!CONSOLE_LEVELS.includes(rawLevel as ConsoleLevel)) {
        throw new Error(
          `unsupported console level: ${rawLevel} (expected ${CONSOLE_LEVELS.join('|')})`,
        )
      }

      level = rawLevel as ConsoleLevel
      index += 1
      continue
    }

    if (parsePaginationOption(pagination, value, rest[index + 1])) {
      index += 1
      continue
    }

    if (value === '--since') {
      since = parseNumberArg(rest[index + 1], 'since', { min: 0 })
      index += 1
      continue
    }

    if (value === '--all-epochs') {
      allEpochs = true
      continue
    }

    if (value === '--cursor') {
      cursor = rest[index + 1]
      if (!cursor) throw new Error('missing cursor value')
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(
        `unsupported console option: ${value}${optionHintSuffix(value, CONSOLE_OPTIONS)}`,
      )
    }

    throw new Error(`unexpected extra console argument: ${value}`)
  }

  return {
    level,
    ...(action ? { action } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(allEpochs ? { allEpochs: true } : {}),
    ...(pagination.pageIdx !== undefined ? { pageIdx: pagination.pageIdx } : {}),
    ...(pagination.pageSize !== undefined ? { pageSize: pagination.pageSize } : {}),
    ...(pagination.limit !== undefined ? { limit: pagination.limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

export function parsePaginationArgs(rest: string[]): {
  pageIdx?: number
  pageSize?: number
  limit?: number
  cursor?: string
} {
  const result: ReturnType<typeof parsePaginationArgs> = {}
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    if (parsePaginationOption(result, value, rest[index + 1])) {
      index += 1
      continue
    }
    if (value === '--cursor') {
      const cursor = rest[++index]
      if (!cursor) throw new Error('missing cursor value')
      result.cursor = cursor
      continue
    }
    throw new Error(`unsupported list option: ${value}${optionHintSuffix(value, CONSOLE_OPTIONS)}`)
  }
  return result
}

// 命令历史由所有 AI 共用一份，默认按最旧优先，翻页才能看到最近的记录；
// --sort newest 把最近的排到前面，--for-tab 只看某个标签页的命令
const COMMAND_LIST_OPTIONS = [
  '--cursor',
  '--for-tab',
  '--for-workspace',
  '--limit',
  '--page',
  '--page-idx',
  '--page-size',
  '--sort',
] as const

interface CommandListArgs {
  pageIdx?: number
  pageSize?: number
  limit?: number
  cursor?: string
  sort?: 'oldest' | 'newest'
  /** 只保留该标签页的命令；接受 tN 句柄或裸 tabId */
  forTab?: string
  /** 只保留该 workspace 的命令 */
  forWorkspace?: string
}

export function parseCommandListArgs(rest: string[]): CommandListArgs {
  const result: CommandListArgs = {}
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    if (value === '--sort') {
      const sortValue = rest[index + 1]
      if (sortValue === undefined) throw new Error('missing sort value')
      if (sortValue !== 'oldest' && sortValue !== 'newest') {
        throw new Error(`unsupported command list sort: ${sortValue} (expected oldest|newest)`)
      }
      result.sort = sortValue
      index += 1
      continue
    }
    if (value === '--for-tab') {
      const tabValue = rest[index + 1]
      if (!tabValue) throw new Error('missing value for --for-tab')
      result.forTab = tabValue
      index += 1
      continue
    }
    if (value === '--for-workspace') {
      const workspaceValue = rest[index + 1]
      if (!workspaceValue) throw new Error('missing value for --for-workspace')
      result.forWorkspace = workspaceValue
      index += 1
      continue
    }
    if (parsePaginationOption(result, value, rest[index + 1])) {
      index += 1
      continue
    }
    if (value === '--cursor') {
      const cursor = rest[++index]
      if (!cursor) throw new Error('missing cursor value')
      result.cursor = cursor
      continue
    }
    if (value.startsWith('--')) {
      throw new Error(
        `unsupported command list option: ${value}${optionHintSuffix(value, COMMAND_LIST_OPTIONS)}`,
      )
    }
    throw new Error(`unexpected extra command list argument: ${value}`)
  }
  return result
}

const WAIT_DURATION_UNIT_PATTERN = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(ms|s)$/

/**
 * 解析带单位后缀的 wait 时长（`3s` / `1.5s` / `500ms`），无单位后缀时返回 null 交给调用方按原有规则处理。
 * `s` 允许小数并四舍五入到整数毫秒；`ms` 必须是非负整数，避免 `1.5ms` 这类值被悄悄截断。
 */
function parseWaitDurationWithUnit(value: string): number | null {
  const match = WAIT_DURATION_UNIT_PATTERN.exec(value)
  if (!match) return null

  // 正则命中即保证两个捕获组存在
  const amount = match[1]!
  const unit = match[2]!
  const numeric = Number(amount)

  if (unit === 'ms') {
    if (!Number.isInteger(numeric) || numeric < 0) {
      throw new Error(
        `invalid wait time ${JSON.stringify(value)}: expected a non-negative integer for the "ms" unit`,
      )
    }
    return numeric
  }

  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new Error(
      `invalid wait time ${JSON.stringify(value)}: expected a non-negative number for the "s" unit`,
    )
  }
  return Math.round(numeric * 1000)
}

/** `wait time <duration>` / `wait ms <duration>` 的显式时长：无后缀按毫秒整数，带后缀按单位换算。 */
function parseExplicitWaitDuration(value: string | undefined): number {
  if (value !== undefined) {
    const suffixed = parseWaitDurationWithUnit(value)
    if (suffixed !== null) return suffixed
  }
  return parseNumberArg(value, 'wait time', { min: 0, integer: true })
}

export function parseWaitArgs(rest: string[]): WaitArgs {
  const waitArgs: WaitArgs = {
    timeout: DEFAULT_WAIT_TIMEOUT_MS,
    state: DEFAULT_WAIT_STATE,
  }

  const positionals: string[] = []
  // waitArgs.timeout 自带默认超时，单独记录显式值才能识别重复的 --timeout-ms/--timeout。
  let explicitTimeout: number | undefined
  const setType = (type: WaitType): void => {
    if (waitArgs.type && waitArgs.type !== type) {
      throw new Error(`wait modes cannot be combined: ${waitArgs.type} and ${type}`)
    }
    waitArgs.type = type
  }

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    const timeoutOption = parseTimeoutOption(rest, index, { current: explicitTimeout })
    if (timeoutOption.kind === 'duplicate') {
      throw new Error('duplicate wait timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      waitArgs.timeout = timeoutOption.timeoutMs
      explicitTimeout = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }

    if (value === '--state') {
      const rawState = rest[index + 1]
      if (rawState === undefined) {
        throw new Error('missing state value')
      }
      waitArgs.state = rawState
      index += 1
      continue
    }

    if (value === '--text') {
      const rawText = rest[index + 1]
      if (rawText === undefined) {
        throw new Error('missing text value')
      }
      setType('text')
      waitArgs.text = rawText
      index += 1
      continue
    }

    if (value === '--gone') {
      waitArgs.gone = true
      continue
    }

    if (value === '--url') {
      const rawUrl = rest[index + 1]
      if (rawUrl === undefined) {
        throw new Error('missing url value')
      }
      setType('url')
      waitArgs.url = rawUrl
      index += 1
      continue
    }

    if (value === '--fn') {
      const rawFn = rest[index + 1]
      if (rawFn === undefined) {
        throw new Error('missing fn value')
      }
      setType('fn')
      waitArgs.fn = rawFn
      index += 1
      continue
    }

    if (value === '--load') {
      const rawLoadState = rest[index + 1]
      if (rawLoadState && !rawLoadState.startsWith('--')) {
        if (rawLoadState !== 'load' && rawLoadState !== DEFAULT_WAIT_TYPE) {
          throw new Error(
            `unsupported --load value: ${rawLoadState} (expected load or networkidle)`,
          )
        }
        setType(rawLoadState)
        index += 1
      } else {
        setType(DEFAULT_WAIT_TYPE)
      }
      continue
    }

    if (value === '--ms') {
      const rawMs = rest[index + 1]
      setType('time')
      waitArgs.ms = parseNumberArg(rawMs, 'ms', { min: 0, integer: true })
      index += 1
      continue
    }

    if (value === '--') {
      positionals.push(...rest.slice(index + 1))
      break
    }

    // 选择器没有选项写法（--selector 会让用户以为能像 --text/--url 那样传值），
    // 与 snapshot 的引导保持一致，直接指向位置参数形式。
    if (value === '--selector') {
      throw new Error(
        'wait does not accept --selector: pass the selector positionally (autobrowser wait <selector>)',
      )
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported wait option: ${value}`)
    }
    positionals.push(value)
  }

  if (waitArgs.type && positionals.length > 0) {
    throw new Error(
      `unexpected positional argument with wait --${waitArgs.type}: ${positionals[0]}`,
    )
  }

  if (!waitArgs.type && positionals.length > 0) {
    const first = positionals[0]!
    const second = positionals[1]
    // 只有单个位置参数才按时长解释（`wait 3s`），多个位置参数仍按选择器处理，与裸数字的既有规则一致。
    const suffixedDuration = positionals.length === 1 ? parseWaitDurationWithUnit(first) : null

    if (first === 'selector') {
      waitArgs.type = 'selector'
      waitArgs.selector = second || ''
    } else if (first === 'url') {
      waitArgs.type = 'url'
      waitArgs.url = second || ''
    } else if (first === 'text') {
      waitArgs.type = 'text'
      waitArgs.text = second || ''
    } else if (first === 'time' || first === 'ms') {
      waitArgs.type = 'time'
      waitArgs.ms = parseExplicitWaitDuration(second)
    } else if (first === 'load') {
      waitArgs.type = second === DEFAULT_WAIT_TYPE ? DEFAULT_WAIT_TYPE : 'load'
    } else if (first === DEFAULT_WAIT_TYPE) {
      waitArgs.type = DEFAULT_WAIT_TYPE
    } else if (suffixedDuration !== null) {
      // `wait 3s` / `wait 500ms` 已显式带单位，不再有秒/毫秒歧义，不需要 bareDuration 提示。
      waitArgs.type = 'time'
      waitArgs.ms = suffixedDuration
    } else if (!isNaN(Number(first)) && positionals.length === 1) {
      waitArgs.type = 'time'
      waitArgs.ms = parseNumberArg(first, 'wait time', { min: 0, integer: true })
      // 裸数字的单位只有毫秒一种解释，但调用方几乎都会当成秒；标记出来供 CLI 侧提示。
      waitArgs.bareDuration = true
    } else {
      waitArgs.type = 'selector'
      waitArgs.selector = first
    }
  }

  if (!waitArgs.type) {
    waitArgs.type = DEFAULT_WAIT_TYPE
  }

  if (waitArgs.type === 'selector' && !waitArgs.selector && positionals.length > 0) {
    waitArgs.selector = positionals[0]!
  }

  if (waitArgs.type === 'url' && !waitArgs.url && positionals.length > 0) {
    waitArgs.url = positionals[0]!
  }

  if (waitArgs.type === 'text' && !waitArgs.text && positionals.length > 0) {
    waitArgs.text = positionals[0]!
  }

  // --gone 只适用于文本等待（对齐 Playwright textGone），其它类型给了属于误用
  if (waitArgs.gone && waitArgs.type !== 'text') {
    throw new Error('--gone requires --text <text>')
  }

  return waitArgs
}

const FIND_ACTION_SET: ReadonlySet<string> = new Set(FIND_ACTIONS)
const FIND_STRATEGY_SET: ReadonlySet<string> = new Set(FIND_STRATEGIES)

function isValidFindPosition(value: string): boolean {
  return value === 'first' || value === 'last' || /^nth=[1-9]\d*$/.test(value)
}

export function parseFindArgs(rest: string[]): FindArgs {
  const strategy = String(rest[0] || '').trim()
  const queryOrRole = rest[1]

  if (!FIND_STRATEGY_SET.has(strategy)) {
    throw new Error(`unsupported find strategy: ${strategy || '(empty)'}`)
  }

  // 定位串仍要求非空白；fill/type 的内容值改用存在性校验，空串即"清空目标"
  if (queryOrRole === undefined || !queryOrRole.trim()) {
    throw new Error(`missing ${strategy} value`)
  }

  const findArgs: FindArgs = {
    strategy: strategy as FindArgs['strategy'],
    exact: false,
  }

  if (strategy === 'role') {
    findArgs.role = queryOrRole
  } else {
    findArgs.query = queryOrRole
  }

  const positionals: string[] = []
  // --candidates 与 --limit 语义相同（Top-N）；记录来源只用于报错文案，两者同时出现直接报冲突
  let topNOption: '--candidates' | '--limit' | undefined

  for (let index = 2; index < rest.length; index += 1) {
    const value = rest[index]!

    const timeoutOption = parseTimeoutOption(rest, index, {
      current: findArgs.timeoutMs,
      max: FIND_MAX_TIMEOUT_MS,
      parseValue: (raw) =>
        parseNumberArg(raw, 'timeout ms', {
          min: 0,
          max: FIND_MAX_TIMEOUT_MS,
          integer: true,
        }),
    })
    if (timeoutOption.kind === 'duplicate') {
      throw new Error('duplicate find timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      findArgs.timeoutMs = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }

    if (value === '--name') {
      const rawName = rest[index + 1]
      if (rawName === undefined) {
        throw new Error('missing name value')
      }
      findArgs.name = rawName
      index += 1
      continue
    }

    if (value === '--exact') {
      findArgs.exact = true
      continue
    }

    if (value === '--position') {
      const rawPosition = rest[index + 1]
      if (rawPosition === undefined) {
        throw new Error('missing position value')
      }
      if (!isValidFindPosition(rawPosition)) {
        throw new Error(`unsupported find position: ${rawPosition} (use first, last, or nth=N)`)
      }
      findArgs.position = rawPosition
      index += 1
      continue
    }

    if (value === '--candidates' || value === '--limit') {
      if (topNOption !== undefined) {
        throw new Error(`find ${topNOption} cannot be combined with ${value}`)
      }
      const rawCount = rest[index + 1]
      if (rawCount === undefined) {
        throw new Error(`missing ${value.slice(2)} value`)
      }
      const count = Number(rawCount)
      if (!Number.isInteger(count) || count < 1) {
        throw new Error(`${value.slice(2)} must be a positive integer`)
      }
      topNOption = value
      findArgs.candidates = count
      index += 1
      continue
    }

    if (value === '--within') {
      const rawWithin = rest[index + 1]
      if (rawWithin === undefined || !rawWithin.trim()) {
        throw new Error('--within requires a non-empty container selector or @eN ref')
      }
      const layers = findArgs.within ?? []
      if (layers.length >= FIND_MAX_WITHIN_LAYERS) {
        throw new Error(`find --within accepts at most ${FIND_MAX_WITHIN_LAYERS} nested layers`)
      }
      // 重复 --within 按出现顺序从外到内嵌套，与协议层的 within 数组一致
      layers.push(rawWithin.trim())
      findArgs.within = layers
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported find option: ${value}`)
    }

    positionals.push(value)
  }

  if (findArgs.candidates !== undefined && findArgs.position !== undefined) {
    throw new Error(`find ${topNOption ?? '--candidates'} cannot be combined with --position`)
  }

  if (positionals.length === 0) {
    return findArgs
  }

  const action = positionals[0]!
  if (!FIND_ACTION_SET.has(action)) {
    throw new Error(`unsupported find action: ${action}`)
  }

  if (findArgs.candidates !== undefined && action !== 'locate') {
    throw new Error(
      `find ${topNOption ?? '--candidates'} only supports the locate action: ${action}`,
    )
  }

  findArgs.action = action

  if (['fill', 'type'].includes(action)) {
    if (positionals.length < 2) {
      throw new Error(`missing value for find ${action}`)
    }

    findArgs.value = positionals.slice(1).join(' ')
    return findArgs
  }

  if (positionals.length > 1) {
    throw new Error(`unexpected extra arguments for find ${action}`)
  }

  return findArgs
}

export function parseScreenshotArgs(rest: string[]): ScreenshotArgs {
  const screenshotArgs: ScreenshotArgs = {
    path: null,
    full: false,
    annotate: false,
    element: null,
    screenshotDir: null,
    format: 'png',
    quality: null,
  }

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--full') {
      screenshotArgs.full = true
      continue
    }

    if (value === '--annotate') {
      screenshotArgs.annotate = true
      continue
    }

    if (value === '--element') {
      const rawElement = rest[index + 1]
      if (rawElement === undefined) {
        throw new Error('missing element value')
      }
      if (screenshotArgs.element) {
        throw new Error('element target specified more than once')
      }
      screenshotArgs.element = rawElement
      index += 1
      continue
    }

    if (value === '--screenshot-dir') {
      const rawDir = rest[index + 1]
      if (rawDir === undefined) {
        throw new Error('missing screenshot dir value')
      }
      screenshotArgs.screenshotDir = rawDir
      index += 1
      continue
    }

    if (value === '--screenshot-format') {
      const rawFormat = rest[index + 1]
      if (rawFormat === undefined) {
        throw new Error('missing screenshot format value')
      }
      if (rawFormat !== 'png' && rawFormat !== 'jpeg') {
        throw new Error(`unsupported screenshot format: ${rawFormat}`)
      }
      screenshotArgs.format = rawFormat
      index += 1
      continue
    }

    if (value === '--screenshot-quality') {
      const rawQuality = rest[index + 1]
      screenshotArgs.quality = parseNumberArg(rawQuality, 'screenshot quality', {
        min: 0,
        max: 100,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--path') {
      throw new Error(
        'unsupported screenshot option --path: pass the output path as a positional argument: autobrowser screenshot [path]',
      )
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported screenshot option: ${value}`)
    }

    // @eN 形式的 agent ref 不可能是文件路径，直接识别为元素目标；
    // 其余位置参数按惯例第一个是输出路径、第二个是元素 selector
    if (value.startsWith('@') && !screenshotArgs.element) {
      screenshotArgs.element = value
      continue
    }

    if (!screenshotArgs.path) {
      screenshotArgs.path = value
      continue
    }

    if (!screenshotArgs.element) {
      screenshotArgs.element = value
      continue
    }

    throw new Error(`unexpected extra argument for screenshot: ${value}`)
  }

  if (screenshotArgs.element && screenshotArgs.full) {
    throw new Error('--element cannot be combined with --full')
  }

  return screenshotArgs
}

export function parseSnapshotArgs(rest: string[]): SnapshotArgs {
  let target: string | null = null
  let roles: string[] | null = null
  let changed = false
  let includeText = false
  let limit: number | undefined

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--limit') {
      // 与扩展侧共享同一硬上限，避免 CLI 先接受再被扩展静默收缩
      limit = parseNumberArg(rest[index + 1], 'limit', {
        min: 1,
        max: AGENT_SNAPSHOT_MAX_ELEMENTS,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--target') {
      const rawTarget = rest[index + 1]
      if (rawTarget === undefined) {
        throw new Error('missing target value')
      }

      if (target) {
        throw new Error('target specified more than once')
      }

      target = rawTarget
      index += 1
      continue
    }

    if (value === '--role') {
      const rawRoles = rest[index + 1]
      if (rawRoles === undefined) {
        throw new Error('missing role value')
      }

      if (roles) {
        throw new Error('role specified more than once')
      }

      roles = rawRoles
        .split(',')
        .map((role) => role.trim())
        .filter((role) => role.length > 0)
      if (roles.length === 0) {
        throw new Error('missing role value')
      }

      index += 1
      continue
    }

    if (value === '--changed') {
      changed = true
      continue
    }

    if (value === '--include-text') {
      includeText = true
      continue
    }

    if (value === '--selector') {
      throw new Error(
        'snapshot does not accept --selector: pass the target positionally (autobrowser snapshot <selector>) or use --target <css>',
      )
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported snapshot option: ${value}`)
    }

    if (!target) {
      target = value
      continue
    }

    throw new Error(`unexpected extra argument for snapshot: ${value}`)
  }

  return {
    target,
    roles,
    changed,
    includeText,
    ...(limit !== undefined ? { limit } : {}),
  }
}

export function parseSearchArgs(rest: string[], defaultLimit = 20): SearchArgs {
  let query = ''
  let context = 3
  let limit = defaultLimit
  let startLine: number | undefined

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--context') {
      const rawContext = rest[index + 1]
      if (rawContext === undefined) {
        throw new Error('missing context value')
      }

      context = parseNumberArg(rawContext, 'context', { min: 0, max: 50, integer: true })
      index += 1
      continue
    }

    if (value === '--limit') {
      const rawLimit = rest[index + 1]
      if (rawLimit === undefined) {
        throw new Error('missing limit value')
      }

      limit = parseNumberArg(rawLimit, 'limit', {
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
        integer: true,
      })
      index += 1
      continue
    }

    if (value === '--start-line') {
      startLine = parseNumberArg(rest[index + 1], 'start line', {
        min: 1,
        max: Number.MAX_SAFE_INTEGER,
        integer: true,
      })
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported search option: ${value}`)
    }

    if (!query) {
      query = value
      continue
    }

    throw new Error(`unexpected extra search argument: ${value}`)
  }

  const trimmedQuery = query.trim()
  if (!trimmedQuery) {
    throw new Error('missing search query')
  }

  // 提前校验正则，把无效模式挡在 CLI 侧，避免发给扩展后再失败
  parseSearchQueryRegex(trimmedQuery)

  return { query: trimmedQuery, context, limit, ...(startLine !== undefined ? { startLine } : {}) }
}

/** goto/tab new/reload 共用的 --wait-until 合法取值表。 */
export const WAIT_UNTIL_VALUES = [
  'none',
  'commit',
  'domcontentloaded',
  'interactive',
  'load',
  'networkidle',
  'domquiet',
] as const

export function isValidWaitUntil(value: string | undefined): boolean {
  return WAIT_UNTIL_VALUES.some((allowed) => allowed === value)
}

function readOptionValue(rest: string[], index: number, flag: string): string {
  const raw = rest[index + 1]
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error(`missing value for ${flag}`)
  }
  return raw
}

function parsePositiveNumber(value: string | undefined, label: string): number {
  const parsed = parseNumberArg(value, label, { min: 0 })
  if (parsed <= 0) {
    throw new Error(`invalid ${label} ${JSON.stringify(value)}: expected > 0`)
  }
  return parsed
}

/** `--offline`/`--bypass-service-worker` 支持裸 flag=true 或紧跟 true|false 显式布尔值。 */
function readBooleanSwitch(
  rest: string[],
  index: number,
  flag: string,
): { value: boolean; nextIndex: number } {
  const next = rest[index + 1]
  if (next === 'true' || next === 'false') {
    return { value: next === 'true', nextIndex: index + 1 }
  }
  if (next !== undefined && !next.startsWith('--')) {
    throw new Error(
      `invalid value for ${flag}: expected true or false, got ${JSON.stringify(next)}`,
    )
  }
  return { value: true, nextIndex: index }
}

export interface SetUaCliArgs {
  value: string
  platform?: string
  acceptLanguage?: string
}

export function parseSetUaArgs(rest: string[]): SetUaCliArgs {
  const seen = new Set<string>()
  const uaTokens: string[] = []
  let platform: string | undefined
  let acceptLanguage: string | undefined
  let reset = false
  let literalOnly = false

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (literalOnly) {
      uaTokens.push(token)
      continue
    }
    if (token === '--') {
      literalOnly = true
      continue
    }
    if (token === '--reset') {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`)
      seen.add(token)
      reset = true
      continue
    }
    if (token === '--platform' || token === '--accept-language') {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`)
      seen.add(token)
      const raw = readOptionValue(rest, index, token)
      if (!raw.trim()) throw new Error(`missing value for ${token}`)
      if (token === '--platform') platform = raw
      else acceptLanguage = raw
      index += 1
      continue
    }
    if (token.startsWith('--')) {
      throw new Error(`unsupported set ua option: ${token}`)
    }
    uaTokens.push(token)
  }

  if (reset) {
    if (uaTokens.length > 0 || platform !== undefined || acceptLanguage !== undefined) {
      throw new Error('--reset cannot be combined with user agent text or other set ua options')
    }
    return { value: '' }
  }

  return {
    value: uaTokens.join(' ').trim(),
    ...(platform !== undefined ? { platform } : {}),
    ...(acceptLanguage !== undefined ? { acceptLanguage } : {}),
  }
}

export interface SetNetworkCliArgs {
  offline?: boolean
  latency?: number
  downloadThroughput?: number
  uploadThroughput?: number
  connectionType?: string
  bypassServiceWorker?: boolean
  reset?: boolean
}

export function parseSetNetworkArgs(rest: string[]): SetNetworkCliArgs {
  const seen = new Set<string>()
  const result: SetNetworkCliArgs = {}
  const markSeen = (key: string, token: string): void => {
    if (seen.has(key)) throw new Error(`duplicate option: ${token}`)
    seen.add(key)
  }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--latency') {
      markSeen('latency', token)
      result.latency = parseNumberArg(readOptionValue(rest, index, token), 'latency', { min: 0 })
      index += 1
      continue
    }
    if (token === '--download-throughput' || token === '--download') {
      markSeen('downloadThroughput', token)
      result.downloadThroughput = parseNumberArg(
        readOptionValue(rest, index, token),
        'download throughput',
        { min: -1 },
      )
      index += 1
      continue
    }
    if (token === '--upload-throughput' || token === '--upload') {
      markSeen('uploadThroughput', token)
      result.uploadThroughput = parseNumberArg(
        readOptionValue(rest, index, token),
        'upload throughput',
        { min: -1 },
      )
      index += 1
      continue
    }
    if (token === '--connection-type') {
      markSeen('connectionType', token)
      const raw = readOptionValue(rest, index, token)
      const matched = matchNetworkConnectionType(raw)
      if (!matched) {
        throw new Error(
          `invalid connection type ${JSON.stringify(raw)}: expected one of ${NETWORK_CONNECTION_TYPES.join(', ')}`,
        )
      }
      result.connectionType = matched
      index += 1
      continue
    }
    if (token === '--offline' || token === '--bypass-service-worker') {
      const key = token === '--offline' ? 'offline' : 'bypassServiceWorker'
      markSeen(key, token)
      const parsedSwitch = readBooleanSwitch(rest, index, token)
      if (key === 'offline') result.offline = parsedSwitch.value
      else result.bypassServiceWorker = parsedSwitch.value
      index = parsedSwitch.nextIndex
      continue
    }
    if (token === '--reset') {
      markSeen('reset', token)
      result.reset = true
      continue
    }
    if (token.startsWith('--')) {
      throw new Error(`unsupported set network option: ${token}`)
    }
    throw new Error(`unexpected argument for set network: ${token}`)
  }

  if (
    result.reset === true &&
    (result.offline !== undefined ||
      result.latency !== undefined ||
      result.downloadThroughput !== undefined ||
      result.uploadThroughput !== undefined ||
      result.connectionType !== undefined ||
      result.bypassServiceWorker !== undefined)
  ) {
    throw new Error('--reset cannot be combined with other set network options')
  }

  return result
}

export interface SetCacheCliArgs {
  enabled?: boolean
}

export function parseSetCacheArgs(rest: string[]): SetCacheCliArgs {
  if (rest.length === 0) return {}
  if (rest.length > 1) {
    throw new Error(`unexpected extra arguments for set cache: ${rest.slice(1).join(' ')}`)
  }
  const token = rest[0]!
  if (token === 'on' || token === 'true' || token === 'reset' || token === '--reset') {
    return { enabled: true }
  }
  if (token === 'off' || token === 'false') {
    return { enabled: false }
  }
  throw new Error(`invalid set cache value ${JSON.stringify(token)}: expected on|off|--reset`)
}

export interface SetBlockUrlsCliArgs {
  urls?: string[]
}

export function parseSetBlockUrlsArgs(rest: string[]): SetBlockUrlsCliArgs {
  const patterns: string[] = []
  let reset = false
  let literalOnly = false

  for (const token of rest) {
    if (!literalOnly && token === '--') {
      literalOnly = true
      continue
    }
    if (!literalOnly && token === '--reset') {
      if (reset) throw new Error('duplicate option: --reset')
      reset = true
      continue
    }
    if (!literalOnly && token.startsWith('--')) {
      throw new Error(`unsupported set block-urls option: ${token}`)
    }
    if (!token.trim()) throw new Error('blocked URL pattern must not be empty')
    if (!patterns.includes(token)) patterns.push(token)
  }

  if (reset && patterns.length > 0) {
    throw new Error('--reset cannot be combined with URL patterns')
  }
  if (reset) return { urls: [] }
  if (patterns.length === 0) return {}
  return { urls: patterns }
}

export interface PdfCliArgs {
  outputPath: string | null
  options: PdfPrintOptions
}

export function parsePdfArgs(rest: string[]): PdfCliArgs {
  const seen = new Set<string>()
  const markSeen = (flag: string): void => {
    if (seen.has(flag)) throw new Error(`duplicate option: ${flag}`)
    seen.add(flag)
  }

  let outputPath: string | null = null
  let literalOnly = false
  let format: string | undefined
  let paperWidth: number | undefined
  let paperHeight: number | undefined
  let scale: number | undefined
  let marginAll: number | undefined
  let marginTop: number | undefined
  let marginBottom: number | undefined
  let marginLeft: number | undefined
  let marginRight: number | undefined
  let pageRanges: string | undefined
  let printBackground: boolean | undefined
  let landscape: boolean | undefined
  let preferCSSPageSize: boolean | undefined
  let displayHeaderFooter: boolean | undefined
  let headerTemplate: string | undefined
  let footerTemplate: string | undefined

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (!literalOnly && token === '--') {
      literalOnly = true
      continue
    }
    if (literalOnly || !token.startsWith('--')) {
      if (outputPath !== null) throw new Error(`unexpected extra argument for pdf: ${token}`)
      if (!token.trim()) throw new Error('pdf output path must not be empty')
      outputPath = token
      continue
    }

    markSeen(token)
    switch (token) {
      case '--path':
        throw new Error(
          'unsupported pdf option --path: pass output path as positional argument: autobrowser pdf [output-path]',
        )
      case '--format': {
        const raw = readOptionValue(rest, index, token)
        const normalized = normalizePdfFormat(raw)
        if (!normalized) {
          throw new Error(
            `invalid pdf format ${JSON.stringify(raw)}: expected one of ${PDF_FORMATS.join(', ')}`,
          )
        }
        format = normalized
        index += 1
        break
      }
      case '--paper-width':
        paperWidth = parsePositiveNumber(readOptionValue(rest, index, token), 'paper width')
        index += 1
        break
      case '--paper-height':
        paperHeight = parsePositiveNumber(readOptionValue(rest, index, token), 'paper height')
        index += 1
        break
      case '--scale':
        scale = parseNumberArg(readOptionValue(rest, index, token), 'scale', { min: 0.1, max: 2 })
        index += 1
        break
      case '--margin':
        marginAll = parseNumberArg(readOptionValue(rest, index, token), 'margin', { min: 0 })
        index += 1
        break
      case '--margin-top':
        marginTop = parseNumberArg(readOptionValue(rest, index, token), 'margin-top', { min: 0 })
        index += 1
        break
      case '--margin-bottom':
        marginBottom = parseNumberArg(readOptionValue(rest, index, token), 'margin-bottom', {
          min: 0,
        })
        index += 1
        break
      case '--margin-left':
        marginLeft = parseNumberArg(readOptionValue(rest, index, token), 'margin-left', { min: 0 })
        index += 1
        break
      case '--margin-right':
        marginRight = parseNumberArg(readOptionValue(rest, index, token), 'margin-right', {
          min: 0,
        })
        index += 1
        break
      case '--page-ranges': {
        const raw = readOptionValue(rest, index, token)
        if (!raw.trim()) throw new Error('page-ranges value must not be blank')
        pageRanges = raw
        index += 1
        break
      }
      case '--landscape':
        landscape = true
        break
      case '--print-background':
        if (seen.has('--no-print-background')) {
          throw new Error('--print-background cannot be combined with --no-print-background')
        }
        printBackground = true
        break
      case '--no-print-background':
        if (seen.has('--print-background')) {
          throw new Error('--no-print-background cannot be combined with --print-background')
        }
        printBackground = false
        break
      case '--prefer-css-page-size':
        preferCSSPageSize = true
        break
      case '--display-header-footer':
        displayHeaderFooter = true
        break
      case '--header-template':
        headerTemplate = readOptionValue(rest, index, token)
        index += 1
        break
      case '--footer-template':
        footerTemplate = readOptionValue(rest, index, token)
        index += 1
        break
      default:
        throw new Error(`unsupported pdf option: ${token}`)
    }
  }

  if (format !== undefined && (paperWidth !== undefined || paperHeight !== undefined)) {
    throw new Error('--format cannot be combined with --paper-width or --paper-height')
  }

  const options: PdfPrintOptions = {}
  if (format !== undefined) options.format = format
  if (paperWidth !== undefined) options.paperWidth = paperWidth
  if (paperHeight !== undefined) options.paperHeight = paperHeight
  if (scale !== undefined) options.scale = scale
  const effectiveMarginTop = marginTop ?? marginAll
  const effectiveMarginBottom = marginBottom ?? marginAll
  const effectiveMarginLeft = marginLeft ?? marginAll
  const effectiveMarginRight = marginRight ?? marginAll
  if (effectiveMarginTop !== undefined) options.marginTop = effectiveMarginTop
  if (effectiveMarginBottom !== undefined) options.marginBottom = effectiveMarginBottom
  if (effectiveMarginLeft !== undefined) options.marginLeft = effectiveMarginLeft
  if (effectiveMarginRight !== undefined) options.marginRight = effectiveMarginRight
  if (pageRanges !== undefined) options.pageRanges = pageRanges
  if (printBackground !== undefined) options.printBackground = printBackground
  if (landscape !== undefined) options.landscape = landscape
  if (preferCSSPageSize !== undefined) options.preferCSSPageSize = preferCSSPageSize
  if (displayHeaderFooter !== undefined) options.displayHeaderFooter = displayHeaderFooter
  if (headerTemplate !== undefined) options.headerTemplate = headerTemplate
  if (footerTemplate !== undefined) options.footerTemplate = footerTemplate

  return { outputPath, options }
}

function isHttpUrlValue(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null'
  } catch {
    return false
  }
}

/** --expires 接受 Unix 秒（纯数字）或 ISO 8601 时间，统一换算成秒级时间戳。 */
function parseCookieExpiresValue(raw: string): number {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(
      `invalid expires ${JSON.stringify(raw)}: expected Unix seconds or an ISO 8601 time`,
    )
  }
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(
        `invalid expires ${JSON.stringify(raw)}: expected a positive Unix timestamp in seconds`,
      )
    }
    return seconds
  }
  const parsedMs = Date.parse(trimmed)
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
    throw new Error(
      `invalid expires ${JSON.stringify(raw)}: expected Unix seconds or an ISO 8601 time`,
    )
  }
  return Math.floor(parsedMs / 1000)
}

export interface CookiesGetCliArgs {
  domain?: string
  path?: string
  all?: true
}

/** cookies get/list 的过滤参数：--domain/--path 过滤结果，--all 读取整个 profile 的 cookie。 */
export function parseCookiesGetArgs(rest: string[], action = 'get'): CookiesGetCliArgs {
  const result: CookiesGetCliArgs = {}
  const seen = new Set<string>()
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--domain' || token === '--path') {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`)
      seen.add(token)
      const raw = readOptionValue(rest, index, token)
      if (token === '--domain') result.domain = raw
      else result.path = raw
      index += 1
      continue
    }
    if (token === '--all') {
      if (seen.has('--all')) throw new Error('duplicate option: --all')
      seen.add('--all')
      result.all = true
      continue
    }
    throw new Error(`unexpected cookies ${action} argument: ${token}`)
  }
  return result
}

export interface CookiesSetCliArgs {
  name?: string
  value?: string
  domain?: string
  path?: string
  url?: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: CookieSameSite
  partitionKey?: { topLevelSite: string }
}

/**
 * cookies set 的位置参数 [name] [value] [domain] 与选项混合解析：选项顺序无关，
 * -- 之后全部按位置字面量处理；位置 domain 与 --domain 同时给出时要求值一致。
 */
export function parseCookiesSetArgs(rest: string[]): CookiesSetCliArgs {
  const result: CookiesSetCliArgs = {}
  const seen = new Set<string>()
  const positionals: string[] = []
  let literalOnly = false
  const markSeen = (key: string, token: string): void => {
    if (seen.has(key)) throw new Error(`duplicate option: ${token}`)
    seen.add(key)
  }

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (!literalOnly && token === '--') {
      literalOnly = true
      continue
    }
    if (literalOnly || !token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    if (token === '--domain' || token === '--path') {
      markSeen(token, token)
      const raw = readOptionValue(rest, index, token)
      if (token === '--domain') result.domain = raw
      else result.path = raw
      index += 1
      continue
    }
    if (token === '--url') {
      markSeen('url', token)
      const raw = readOptionValue(rest, index, token)
      if (!isHttpUrlValue(raw)) {
        throw new Error(`invalid url ${JSON.stringify(raw)}: expected an http(s) URL`)
      }
      result.url = raw
      index += 1
      continue
    }
    if (token === '--expires') {
      markSeen('expires', token)
      result.expires = parseCookieExpiresValue(readOptionValue(rest, index, token))
      index += 1
      continue
    }
    if (token === '--http-only') {
      markSeen('httpOnly', token)
      result.httpOnly = true
      continue
    }
    if (token === '--secure') {
      markSeen('secure', token)
      result.secure = true
      continue
    }
    if (token === '--same-site') {
      markSeen('sameSite', token)
      const raw = readOptionValue(rest, index, token)
      const matched = matchCookieSameSite(raw)
      if (!matched) {
        throw new Error(
          `invalid same-site ${JSON.stringify(raw)}: expected one of ${COOKIE_SAME_SITE_VALUES.join(', ')}`,
        )
      }
      result.sameSite = matched
      index += 1
      continue
    }
    if (token === '--partition-key') {
      markSeen('partitionKey', token)
      const raw = readOptionValue(rest, index, token)
      if (!raw.trim()) throw new Error('missing value for --partition-key')
      result.partitionKey = { topLevelSite: raw }
      index += 1
      continue
    }
    throw new Error(`unexpected cookies set argument: ${token}`)
  }

  if (result.sameSite === 'None' && result.secure !== true) {
    throw new Error('--same-site None requires --secure')
  }

  const [name, value, positionalDomain, ...extra] = positionals
  if (extra.length > 0) {
    throw new Error(`unexpected cookies set argument: ${extra[0]}`)
  }
  if (name !== undefined) result.name = name
  if (value !== undefined) result.value = value
  if (positionalDomain !== undefined) {
    if (result.domain !== undefined && result.domain !== positionalDomain) {
      throw new Error(
        `conflicting domain: positional ${JSON.stringify(positionalDomain)} and --domain ${JSON.stringify(result.domain)}`,
      )
    }
    result.domain = positionalDomain
  }
  return result
}

export interface SetPermissionCliArgs {
  name?: string
  reset?: true
  deny?: true
  query?: true
  origin?: string
}

export function parseSetPermissionArgs(rest: string[]): SetPermissionCliArgs {
  const result: SetPermissionCliArgs = {}
  const seen = new Set<string>()
  const positionals: string[] = []
  let grant = false
  const markSeen = (key: string, token: string): void => {
    if (seen.has(key)) throw new Error(`duplicate option: ${token}`)
    seen.add(key)
  }
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--deny') {
      markSeen('deny', token)
      result.deny = true
      continue
    }
    if (token === '--grant' || token === '--allow') {
      markSeen('grant', token)
      grant = true
      continue
    }
    if (token === '--query') {
      markSeen('query', token)
      result.query = true
      continue
    }
    if (token === '--reset') {
      markSeen('reset', token)
      result.reset = true
      continue
    }
    if (token === '--origin') {
      markSeen('origin', token)
      const raw = readOptionValue(rest, index, token)
      if (!isHttpUrlValue(raw)) {
        throw new Error(`invalid origin ${JSON.stringify(raw)}: expected an http(s) origin or URL`)
      }
      result.origin = raw
      index += 1
      continue
    }
    if (token.startsWith('--')) {
      throw new Error(`unsupported set permission option: ${token}`)
    }
    positionals.push(token)
  }
  if (positionals.length > 1) {
    throw new Error(`unexpected extra argument for set permission: ${positionals[1]}`)
  }
  if (positionals[0] !== undefined) result.name = positionals[0]
  if (result.deny && grant) throw new Error('--deny cannot be combined with --grant')
  if (result.deny && result.reset) throw new Error('--deny cannot be combined with --reset')
  if (result.query && result.deny) throw new Error('--query cannot be combined with --deny')
  if (result.query && result.reset) throw new Error('--query cannot be combined with --reset')
  if (grant && result.reset) throw new Error('--grant cannot be combined with --reset')
  if (grant && result.query) throw new Error('--grant cannot be combined with --query')
  return result
}

export interface StateSaveCliArgs {
  name?: string
  allCookies?: true
  indexedDB?: true
}

/** state save 的可选位置参数 name 与 --all-cookies/--indexeddb 布尔开关；-- 后按字面量处理。 */
export function parseStateSaveArgs(rest: string[]): StateSaveCliArgs {
  const result: StateSaveCliArgs = {}
  const seen = new Set<string>()
  let literalOnly = false
  for (const token of rest) {
    if (!literalOnly && token === '--') {
      literalOnly = true
      continue
    }
    if (!literalOnly && (token === '--all-cookies' || token === '--indexeddb')) {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`)
      seen.add(token)
      if (token === '--all-cookies') result.allCookies = true
      else result.indexedDB = true
      continue
    }
    if (!literalOnly && token.startsWith('--')) {
      throw new Error(`unsupported state save option: ${token}`)
    }
    if (result.name !== undefined) {
      throw new Error(`unexpected state save argument: ${token}`)
    }
    result.name = token
  }
  return result
}
