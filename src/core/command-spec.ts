import { parseSearchQueryRegex } from './search.js'
import { isRecord } from './record.js'
import { getCommandRequestBudgetMs } from './command-budget.js'
import { MAX_DOWNLOAD_RETRIES, MAX_DOWNLOAD_RETRY_DELAY_MS } from './file-transfer.js'
import {
  READ_PAGE_MAX_CHARS_LIMIT,
  READ_PAGE_MAX_SCREENS_LIMIT,
  READ_PAGE_MAX_TIMEOUT_MS,
  READ_PAGE_MIN_CHARS,
  READ_PAGE_MIN_SCREENS,
  READ_PAGE_MIN_TIMEOUT_MS,
} from './read-page.js'

import {
  COMMAND_ACTIONS,
  COMMAND_CATALOG,
  CONSOLE_ACTIONS,
  FIND_ACTIONS,
  FIND_STRATEGIES,
  getCommandDescriptor,
} from './command-definitions.js'

export {
  commandSupportsFrameTarget,
  commandSupportsTabTarget,
  commandSupportsTabTargetAction,
  commandSupportsTabTargetAction as commandSupportsTabTargetForAction,
} from './command-catalog.js'

/**
 * diagnose 允许的参数：命令 id 加上控制面内部字段。
 *
 * diagnose 是只读控制面，不绑定标签页、不透传任何参数；
 * 放行 tabId/handle/frame 会让它看起来像页面命令，实际只会带来误用。
 */
const DIAGNOSE_ALLOWED_ARGS = new Set(['commandId', 'workspace', 'autoAttach'])

// reading-list 的业务字段按 action 分区；workspace/autoAttach/responseFormat 等通用字段不在此列。
const READING_LIST_URL_ACTIONS: readonly string[] = ['get', 'add', 'update', 'remove']
const READING_LIST_QUERY_ACTIONS: readonly string[] = ['search']
const READING_LIST_TITLE_ACTIONS: readonly string[] = ['add', 'update']
const READING_LIST_HAS_BEEN_READ_ACTIONS: readonly string[] = ['list', 'search', 'add', 'update']
const READING_LIST_PAGINATION_ACTIONS: readonly string[] = ['list', 'search']
const READING_LIST_PAGINATION_FIELDS = ['pageIdx', 'pageSize', 'limit', 'cursor'] as const
// downloads 的控制类 action 只接受单个下载数字 id；分页字段仅 list 可用。
const DOWNLOAD_ID_ACTIONS: readonly string[] = ['pause', 'resume', 'cancel', 'remove-file']
const DOWNLOAD_PAGINATION_ACTIONS: readonly string[] = ['list']
const DOWNLOAD_PAGINATION_FIELDS = ['pageIdx', 'pageSize', 'limit', 'cursor'] as const

interface CommandArgsValidationError extends Error {
  code?: string
  details?: unknown
}

export const DROP_MAX_FILE_BYTES = 32 * 1024 * 1024
export const DROP_MAX_TOTAL_BYTES = 64 * 1024 * 1024

/** wait 支持的等待类型；协议字段 type 的合法取值。 */
const WAIT_TYPES = ['time', 'selector', 'url', 'text', 'load', 'networkidle', 'fn']

/** wait 的等待条件字段：出现任意一个即认为给出了等待目标。 */
const WAIT_CONDITION_KEYS = ['ms', 'type', 'selector', 'url', 'text', 'fn']

/** 扩展可执行的 wire 命令名集合；run 在 relay 本地执行，不在扩展 handler 表中，不能作为 batch 步骤。 */
const EXTENSION_WIRE_COMMANDS = new Set<string>(COMMAND_CATALOG.map((entry) => entry.name))

const BATCH_STEP_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'command',
  'args',
  'label',
  'id',
  'skipRemainingOnFailure',
  'when',
])

function commandActionValues(path: string): readonly string[] {
  return COMMAND_ACTIONS[path]?.actions ?? []
}

interface ProtocolActionRule {
  required: boolean
  values: readonly string[]
}

/**
 * 协议 action 枚举声明：只声明是否必填与白名单来源；action 字段位置由 CommandDescriptor.actionField 统一声明，
 * action 值统一引用 COMMAND_ACTIONS 或共享常量。
 * 未列入的命令分两类：extension/downloads/bookmark/reading-list 在各自 case 内按 action 做字段联动校验（含默认 action），
 * snapshot 等不接收协议 action 字段（export/extract 是 CLI 本地子命令而非 wire action）。
 */
const PROTOCOL_ACTION_RULES: Record<string, ProtocolActionRule> = {
  // extension 在自身 case 中校验 action 与 extensionId 联动，不在此重复
  keyboard: { required: true, values: commandActionValues('keyboard') },
  window: { required: true, values: commandActionValues('window') },
  webmcp: { required: true, values: commandActionValues('webmcp') },
  script: { required: true, values: commandActionValues('script') },
  tracing: { required: true, values: commandActionValues('tracing') },
  video: { required: true, values: commandActionValues('video') },
  cookies: { required: true, values: commandActionValues('cookies') },
  storage: { required: true, values: commandActionValues('storage') },
  clipboard: { required: true, values: commandActionValues('clipboard') },
  state: { required: true, values: commandActionValues('state') },
  set: { required: true, values: commandActionValues('set') },
  dialog: { required: false, values: commandActionValues('dialog') },
  find: { required: false, values: FIND_ACTIONS },
  workspace: {
    required: true,
    // assert 是 relay 为 run 做工作区目标断言的内部 action，不暴露在用户帮助树中
    values: [...commandActionValues('workspace'), 'assert'],
  },
  target: { required: true, values: commandActionValues('target') },
  command: { required: true, values: commandActionValues('command') },
  actions: { required: false, values: commandActionValues('actions') },
  console: { required: false, values: CONSOLE_ACTIONS },
  errors: { required: false, values: CONSOLE_ACTIONS },
  media: { required: true, values: commandActionValues('media') },
  network: {
    required: true,
    // export 由 CLI 本地拉 requests/request 组装 jsonl，扩展 wire handler 没有 export 分支
    values: commandActionValues('network').filter((action) => action !== 'export'),
  },
}

function validateProtocolActionArgs(command: string, args: Record<string, unknown>): void {
  const rule = PROTOCOL_ACTION_RULES[command]
  if (rule) {
    const field = getCommandDescriptor(command)?.actionField ?? 'action'
    const value = readStringField(args, field, command, { required: rule.required })
    if (value !== undefined && !rule.values.includes(value)) {
      const label = field === 'type' ? 'unsupported set type' : 'unsupported action'
      throw createCommandArgsValidationError(
        command,
        `${label}: ${value} (expected ${rule.values.join(', ')})`,
        { field, value, allowedValues: [...rule.values] },
        argCliHint(command, field),
      )
    }
  }

  if (command !== 'network') return
  const action = typeof args.action === 'string' ? args.action : ''
  const subaction = readStringField(args, 'subaction', command, { required: action === 'har' })
  if (subaction === undefined) return
  const allowed =
    action === 'har'
      ? commandActionValues('network.har')
      : action === 'route'
        ? commandActionValues('network.route')
        : null
  if (allowed === null) {
    throw createCommandArgsValidationError(
      command,
      `subaction is not allowed for network action ${action}`,
      { field: 'subaction', value: subaction, action },
    )
  }
  if (!allowed.includes(subaction)) {
    throw createCommandArgsValidationError(
      command,
      `subaction must be one of ${allowed.join(', ')} for network ${action}`,
      { field: 'subaction', value: subaction, action, allowedValues: [...allowed] },
    )
  }
}

/** 通过 Proxy get 把运行时动态键（循环变量、三元表达式字段名）也记入已声明字段集合。 */
function touchArgField(args: Record<string, unknown>, key: string): void {
  Reflect.get(args, key)
}

function unexpectedArgHint(command: string, key: string): string {
  if (command === 'wait' && key === 'timeoutMs') {
    return ' (wait 的超时上限字段是 timeout，ms 是固定等待时长；CLI wait --timeout-ms/--timeout 映射到 timeout)'
  }
  if (command === 'tab.new') {
    return ' (协议 tab.new 只创建标签页、只接受 url 等通用字段；--wait-for/--timeout-ms 由 CLI tab new 本地编排，batch 中请拆成 tab.new 与 goto/wait 步骤)'
  }
  return ''
}

/**
 * batch 传的是协议字段名，与 CLI 选项名不总是同名（eval 的字段是 script，
 * CLI 侧却是 --expr；get 的属性字段是 attr，CLI 侧是位置参数 <attribute>）。
 * 用户按 CLI 习惯猜键名时，报错里直接给出正确键名和等价 CLI 写法。
 */
const COMMAND_ARG_CLI_EQUIVALENTS: Record<string, Record<string, string>> = {
  eval: { script: "eval --expr '<script>'" },
  type: { value: 'type <selector> <value>' },
  fill: { value: 'fill <selector> <value>' },
  click: { selector: 'click <selector>' },
  press: { key: 'press <key>' },
  wait: {
    ms: 'wait --ms <ms>',
    type: 'wait --type <time|selector|url|text|load|networkidle|fn>',
  },
  get: { selector: 'get <attribute> <selector>', attr: 'get <attribute> [selector]' },
  run: { source: 'run <file.js>' },
  cdp: { method: 'cdp <Domain.method> [json]', params: "cdp <method> --params '<json>'" },
}

/** 字段名拼错时补一句等价 CLI 写法；表里没有的命令/字段保持原样报错。 */
function argCliHint(command: string, key: string): string {
  const cli = COMMAND_ARG_CLI_EQUIVALENTS[command]?.[key]
  return cli ? ` (args 键是 ${key}，等价 CLI：${cli})` : ''
}

function createCommandArgsValidationError(
  command: string,
  reason: string,
  details: Record<string, unknown> = {},
  hint = '',
): CommandArgsValidationError {
  const error = new Error(
    `invalid command arguments for ${command}: ${reason}${hint}`,
  ) as CommandArgsValidationError
  error.code = 'INVALID_COMMAND_ARGS'
  error.details = {
    command,
    reason,
    ...details,
  }
  return error
}

/** 某字段只属于指定 action：其它 action 显式带上该字段就直接拒绝，不静默忽略。 */
function rejectActionScopedField(
  args: Record<string, unknown>,
  command: string,
  action: string,
  key: string,
  allowedActions: readonly string[],
): void {
  if (allowedActions.includes(action)) return
  const value = args[key]
  if (value === undefined || value === null) return
  throw createCommandArgsValidationError(
    command,
    `${key} is not allowed for ${command} action ${action}`,
    { field: key, value, action, allowedActions: [...allowedActions] },
  )
}

/** reading-list 的 limit/pageSize 与 CLI 的 min: 1 对齐，0 不能被分页器静默改成 1。 */
function readOptionalPositiveIntegerField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): number | undefined {
  const value = readOptionalNonNegativeIntegerField(args, key, command)
  if (value !== undefined && value < 1) {
    throw createCommandArgsValidationError(command, `${key} must be a positive integer`, {
      field: key,
      value,
    })
  }
  return value
}

function requireRecordArgs(command: string, args: unknown): Record<string, unknown> {
  if (!isRecord(args)) {
    throw createCommandArgsValidationError(command, 'args must be an object')
  }

  return args
}

function readStringField(
  args: Record<string, unknown>,
  key: string,
  command: string,
  options: { required: boolean; allowEmpty?: boolean } = { required: true },
): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    if (options.required) {
      throw createCommandArgsValidationError(
        command,
        `${key} must be a non-empty string`,
        { field: key, value },
        argCliHint(command, key),
      )
    }

    return undefined
  }

  if (typeof value !== 'string') {
    throw createCommandArgsValidationError(
      command,
      `${key} must be a string`,
      { field: key, value },
      argCliHint(command, key),
    )
  }

  if (!options.allowEmpty && !value.trim()) {
    throw createCommandArgsValidationError(
      command,
      `${key} must be a non-empty string`,
      { field: key, value },
      argCliHint(command, key),
    )
  }

  return value
}

/** network requests 与 command 的 sort 字段共用同一合法性校验。 */
function validateSortField(normalizedArgs: Record<string, unknown>, command: string): void {
  const sort = readStringField(normalizedArgs, 'sort', command, { required: false })
  if (sort !== undefined && sort !== 'oldest' && sort !== 'newest') {
    throw createCommandArgsValidationError(command, 'sort must be oldest or newest', {
      field: 'sort',
      value: sort,
    })
  }
}

function readNumberField(
  args: Record<string, unknown>,
  key: string,
  command: string,
  options: { required: boolean } = { required: true },
): number | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    if (options.required) {
      throw createCommandArgsValidationError(
        command,
        `${key} must be a number`,
        { field: key, value },
        argCliHint(command, key),
      )
    }

    return undefined
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw createCommandArgsValidationError(
      command,
      `${key} must be a finite number`,
      { field: key, value },
      argCliHint(command, key),
    )
  }

  return value
}

function readOptionalNonNegativeIntegerField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): number | undefined {
  return readOptionalNonNegativeField(args, key, command, { integer: true })
}

function readOptionalNonNegativeNumberField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): number | undefined {
  return readOptionalNonNegativeField(args, key, command)
}

function readOptionalNonNegativeField(
  args: Record<string, unknown>,
  key: string,
  command: string,
  { integer = false }: { integer?: boolean } = {},
): number | undefined {
  const value = readNumberField(args, key, command, { required: false })
  if (value === undefined) {
    return undefined
  }

  const label = integer ? 'non-negative integer' : 'non-negative number'
  if ((integer && !Number.isInteger(value)) || value < 0) {
    throw createCommandArgsValidationError(command, `${key} must be a ${label}`, {
      field: key,
      value,
    })
  }

  return value
}

function readBooleanField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): boolean | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    return undefined
  }

  if (typeof value !== 'boolean') {
    throw createCommandArgsValidationError(command, `${key} must be a boolean`, {
      field: key,
      value,
    })
  }

  return value
}

function readStringArrayField(
  args: Record<string, unknown>,
  key: string,
  command: string,
  options: { required: boolean; allowEmptyItems?: boolean } = { required: true },
): string[] | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    if (options.required) {
      throw createCommandArgsValidationError(command, `${key} must be an array of strings`, {
        field: key,
        value,
      })
    }

    return undefined
  }

  if (!Array.isArray(value)) {
    throw createCommandArgsValidationError(command, `${key} must be an array of strings`, {
      field: key,
      value,
    })
  }

  if (value.some((item) => typeof item !== 'string')) {
    throw createCommandArgsValidationError(command, `${key} must be an array of strings`, {
      field: key,
      value,
    })
  }

  if (!options.allowEmptyItems && value.some((item) => !item.trim())) {
    throw createCommandArgsValidationError(command, `${key} must not contain empty strings`, {
      field: key,
      value,
    })
  }

  if (options.required && value.length === 0) {
    throw createCommandArgsValidationError(command, `${key} must not be empty`, {
      field: key,
      value,
    })
  }

  return value
}

/** find 的嵌套容器层数上限；与 CLI/扩展保持一致，避免三处各写一个数字。 */
const FIND_MAX_WITHIN_LAYERS = 6

/**
 * find 的 within 同时接受单个字符串和字符串数组；统一返回从外到内的层列表。
 * 空数组等同未提供（全文档定位），但空字符串层必须报错而不是静默丢弃。
 */
function readWithinField(args: Record<string, unknown>, command: string): string[] | undefined {
  const value = args.within
  if (value === undefined || value === null) {
    return undefined
  }

  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null
  if (!list || list.some((item) => typeof item !== 'string')) {
    throw createCommandArgsValidationError(
      command,
      'within must be a string or an array of strings',
      { field: 'within', value },
    )
  }
  if (list.length === 0) {
    return undefined
  }
  if (list.length > FIND_MAX_WITHIN_LAYERS) {
    throw createCommandArgsValidationError(
      command,
      `within accepts at most ${FIND_MAX_WITHIN_LAYERS} nested layers`,
      { field: 'within', value, expected: `1..${FIND_MAX_WITHIN_LAYERS}` },
    )
  }
  const layers = list.map((item) => item.trim())
  if (layers.some((layer) => !layer)) {
    throw createCommandArgsValidationError(
      command,
      'within layers must be non-empty selectors or @eN refs',
      { field: 'within', value },
    )
  }
  return layers
}

function readTabInputField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): string | number | null | undefined {
  const value = args[key]
  if (value === undefined || value === null) {
    return value
  }

  if (typeof value !== 'string' && typeof value !== 'number') {
    throw createCommandArgsValidationError(command, `${key} must be a string or number`, {
      field: key,
      value,
    })
  }

  return value
}

function readObjectOrArrayField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): unknown {
  const value = args[key]
  if (value === undefined || value === null) {
    return value
  }

  if (!isRecord(value) && !Array.isArray(value)) {
    throw createCommandArgsValidationError(command, `${key} must be an object or array`, {
      field: key,
      value,
    })
  }

  return value
}

// fillform 的 fields 约束：1-50 项，每项必须是非空 selector + 字符串 value。
// value 允许空串（fill 空值语义是清空字段），但字段本身必须存在
function validateFillFormFields(args: Record<string, unknown>, command: string): void {
  const fields = args.fields
  if (!Array.isArray(fields)) {
    throw createCommandArgsValidationError(command, 'fields must be an array', {
      field: 'fields',
      value: fields,
    })
  }

  if (fields.length < 1 || fields.length > 50) {
    throw createCommandArgsValidationError(command, 'fields must contain 1 to 50 items', {
      field: 'fields',
      value: fields,
    })
  }

  fields.forEach((field, index) => {
    if (!isRecord(field)) {
      throw createCommandArgsValidationError(command, `fields[${index}] must be an object`, {
        field: 'fields',
        value: field,
      })
    }

    const selector = field.selector
    if (typeof selector !== 'string' || !selector.trim()) {
      throw createCommandArgsValidationError(
        command,
        `fields[${index}].selector must be a non-empty string`,
        { field: 'selector', value: selector },
      )
    }

    if (typeof field.value !== 'string') {
      throw createCommandArgsValidationError(command, `fields[${index}].value must be a string`, {
        field: 'value',
        value: field.value,
      })
    }
  })
}

// eval 的 args 是注入到页面脚本里的局部变量。这里只拒绝空键和带点号的键，
// 避免把 a.b 静默当成字面量键；带连字符等非标识符的键仍允许，但脚本里只能用
// args[key] 读取，不能写成 args.key。
function validateEvalArgsField(args: Record<string, unknown>, command: string): void {
  const extra = args.args
  if (extra === undefined) {
    return
  }

  if (!isRecord(extra)) {
    throw createCommandArgsValidationError(command, 'args must be an object', {
      field: 'args',
      value: extra,
    })
  }

  for (const key of Object.keys(extra)) {
    if (!key) {
      throw createCommandArgsValidationError(command, 'args keys must be non-empty strings', {
        field: 'args',
        value: extra,
      })
    }
    if (key.includes('.')) {
      throw createCommandArgsValidationError(command, 'args keys must not contain "."', {
        field: 'args',
        key,
      })
    }
  }
}

function validateBatchWhen(value: unknown): void {
  if (!isRecord(value)) {
    throw new Error('when must be an object')
  }

  const stepRef = value.step
  const isStringRef = typeof stepRef === 'string' && stepRef.trim().length > 0
  const isIntegerRef = typeof stepRef === 'number' && Number.isInteger(stepRef) && stepRef >= 1
  if (!isStringRef && !isIntegerRef) {
    throw new Error('when.step must be a step id string or a positive integer')
  }

  if (value.path !== undefined && typeof value.path !== 'string') {
    throw new Error('when.path must be a string')
  }

  const declared = ['equals', 'truthy', 'exists'].filter((key) => key in value)
  if (declared.length !== 1) {
    throw new Error('when must declare exactly one of equals, truthy, or exists')
  }

  if (value.truthy !== undefined && typeof value.truthy !== 'boolean') {
    throw new Error('when.truthy must be a boolean')
  }

  if (value.exists !== undefined && typeof value.exists !== 'boolean') {
    throw new Error('when.exists must be a boolean')
  }
}

function validateBatchStep(value: unknown, index: number): void {
  const stepLabel = `step ${index + 1}`

  try {
    if (typeof value === 'string') {
      const stepCommand = value.trim()
      if (!stepCommand) {
        throw new Error('command must be a string')
      }
      if (stepCommand === 'download' || stepCommand === 'run') {
        throw new Error(`${stepCommand} cannot run as a batch step; run it as a separate command`)
      }
      if (!EXTENSION_WIRE_COMMANDS.has(stepCommand)) {
        throw new Error(`unknown command for batch step: ${stepCommand}`)
      }
      // 与对象步骤同一口径：用空 args 跑严格字段校验，提前拒绝缺少必填参数或纯拼错的步骤
      validateCommandArgsShape(stepCommand, {})
      return
    }

    if (!isRecord(value)) {
      throw new Error('expected a command string or object')
    }

    for (const key of Object.keys(value)) {
      if (!BATCH_STEP_ALLOWED_KEYS.has(key)) {
        throw createCommandArgsValidationError(
          'batch',
          `unexpected batch step field: ${key} (allowed: command, args, label, id, skipRemainingOnFailure, when)`,
          { field: key, allowed: [...BATCH_STEP_ALLOWED_KEYS] },
        )
      }
    }

    const command = typeof value.command === 'string' ? value.command.trim() : ''
    if (!command) {
      throw new Error('command must be a non-empty string')
    }

    // 文件直传要占用 relay 的 pending 请求来登记落盘路径，batch 步骤没有独立请求
    if (command === 'download' || command === 'run') {
      throw new Error(`${command} cannot run as a batch step; run it as a separate command`)
    }

    if (value.args !== undefined && !isRecord(value.args)) {
      throw new Error('args must be an object')
    }

    if (value.label !== undefined && value.label !== null && typeof value.label !== 'string') {
      throw new Error('label must be a string')
    }

    if (value.id !== undefined && value.id !== null) {
      if (typeof value.id !== 'string' || !value.id.trim()) {
        throw new Error('id must be a non-empty string')
      }
    }

    if (
      value.skipRemainingOnFailure !== undefined &&
      typeof value.skipRemainingOnFailure !== 'boolean'
    ) {
      throw new Error('skipRemainingOnFailure must be a boolean')
    }

    if (value.when !== undefined) {
      validateBatchWhen(value.when)
    }

    validateCommandArgsShape(command, value.args ?? {})
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const innerDetails = isRecord((error as { details?: unknown } | null)?.details)
      ? (error as { details: Record<string, unknown> }).details
      : {}
    // 透传可自纠的字段级诊断键，不带整包 value（避免脚本/大 base64 把错误详情撑爆）
    throw createCommandArgsValidationError('batch', `${stepLabel}: ${reason}`, {
      stepIndex: index + 1,
      ...(isRecord(value) && typeof value.command === 'string'
        ? { command: value.command.trim() }
        : typeof value === 'string'
          ? { command: value.trim() }
          : {}),
      ...(typeof innerDetails.field === 'string' ? { field: innerDetails.field } : {}),
      ...(Array.isArray(innerDetails.unexpected) ? { unexpected: innerDetails.unexpected } : {}),
      ...(Array.isArray(innerDetails.allowed) ? { allowed: innerDetails.allowed } : {}),
      ...(Array.isArray(innerDetails.allowedValues)
        ? { allowedValues: innerDetails.allowedValues }
        : {}),
      ...(typeof innerDetails.reason === 'string' ? { stepReason: innerDetails.reason } : {}),
    })
  }
}

/**
 * 命令下发前的统一校验入口：先算请求预算，再按各命令的 action 枚举与字段约束做严格校验，
 * 把未知命令、拼错的 action 与未声明的多余字段挡在本地（错误 details.allowed 列出合法字段），避免无意义的往返。
 */
export function validateCommandArgs(command: string, args: unknown): void {
  const normalizedArgs = requireRecordArgs(command, args)
  getCommandRequestBudgetMs(command, normalizedArgs)
  validateCommandArgsShape(command, normalizedArgs)
}

/**
 * 严格参数预校验入口：先按声明校验 action/subaction 枚举，再追踪字段校验过程实际读取的 args 键。
 * 校验正常完成后仍存在于 args 中但未被校验器读取的键视为该命令未声明的多余/拼错字段拒绝
 * （允许字段按命令级声明集合判定；同一命令内部按 action 细分字段的拒绝沿用 rejectActionScopedField 显式规则；
 * diagnose 有自身更严的白名单）。允许字段集合的唯一来源就是下方字段校验代码本身，不另维护平行字段表。
 */
function validateCommandArgsShape(command: string, args: unknown): void {
  const rawArgs = requireRecordArgs(command, args)
  validateProtocolActionArgs(command, rawArgs)

  const readKeys = new Set<string>()
  const normalizedArgs: Record<string, unknown> = new Proxy(rawArgs, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') readKeys.add(prop)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      if (typeof prop === 'string') readKeys.add(prop)
      return Reflect.has(target, prop)
    },
  })

  validateCommandArgsShapeFields(command, normalizedArgs)

  if (command === 'diagnose') return
  const unexpected = Object.keys(rawArgs).filter((key) => !readKeys.has(key))
  const firstKey = unexpected[0]
  if (firstKey === undefined) return
  throw createCommandArgsValidationError(
    command,
    `unexpected argument: ${unexpected.slice(0, 5).join(', ')}`,
    { field: firstKey, unexpected, allowed: [...readKeys].sort() },
    unexpectedArgHint(command, firstKey),
  )
}

/** goto/reload 的导航作用于整个标签页，frame 只影响事后等待，不接受显式 frame 造成在 iframe 内导航的错觉。 */
function rejectNavigationFrameField(
  normalizedArgs: Record<string, unknown>,
  command: string,
): void {
  const frame = readStringField(normalizedArgs, 'frame', command, { required: false })
  if (frame !== undefined && frame.trim() !== '') {
    throw createCommandArgsValidationError(
      command,
      `${command} does not support frame: navigation acts on the whole tab; run it first, then use wait or find with frame to wait inside a sub-frame`,
      { field: 'frame' },
    )
  }
}

function validateCommandArgsShapeFields(
  command: string,
  normalizedArgs: Record<string, unknown>,
): void {
  // 这些字段在多个命令之间共享，先做统一的浅层类型约束，避免把明显错误的值传到扩展侧。
  readTabInputField(normalizedArgs, 'tabId', command)
  readTabInputField(normalizedArgs, 'handle', command)
  readStringField(normalizedArgs, 'frame', command, { required: false })
  const responseFormat = readStringField(normalizedArgs, 'responseFormat', command, {
    required: false,
  })
  if (
    responseFormat !== undefined &&
    responseFormat !== 'concise' &&
    responseFormat !== 'detailed'
  ) {
    throw createCommandArgsValidationError(command, 'responseFormat must be concise or detailed')
  }
  readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
  readStringField(normalizedArgs, 'cursor', command, { required: false })
  readStringField(normalizedArgs, 'workspace', command, { required: false })
  // workspace 自动认领开关由 CLI --no-auto-attach 下发，batch 外层值会传播到每个 step.args
  readBooleanField(normalizedArgs, 'autoAttach', command)

  switch (command) {
    case 'extension': {
      const action = readStringField(normalizedArgs, 'action', command)
      if (action === 'enable' || action === 'disable') {
        readStringField(normalizedArgs, 'extensionId', command)
        return
      }
      if (action === 'reload') {
        readStringField(normalizedArgs, 'extensionId', command, { required: false })
        return
      }
      if (action !== 'list' && action !== 'info' && action !== 'reconnect') {
        throw createCommandArgsValidationError(
          command,
          'action must be list, info, reload, reconnect, enable or disable',
          {
            field: 'action',
            value: action,
          },
        )
      }
      return
    }
    case 'batch': {
      const steps = normalizedArgs.steps
      if (!Array.isArray(steps)) {
        throw createCommandArgsValidationError(command, 'steps must be an array', {
          field: 'steps',
          value: steps,
        })
      }

      steps.forEach((step, index) => validateBatchStep(step, index))

      const stepIds = new Map<string, number>()
      steps.forEach((step, index) => {
        if (isRecord(step) && typeof step.id === 'string' && step.id.trim()) {
          const id = step.id.trim()
          if (stepIds.has(id)) {
            throw createCommandArgsValidationError(
              command,
              `step ${index + 1}: duplicate step id: ${id}`,
              { stepIndex: index + 1, stepId: id },
            )
          }
          stepIds.set(id, index)
        }
      })

      steps.forEach((step, index) => {
        if (!isRecord(step) || !isRecord(step.when)) {
          return
        }
        const ref = step.when.step
        let referencedIndex: number | null = null
        if (typeof ref === 'number') {
          referencedIndex = ref >= 1 && ref <= steps.length ? ref - 1 : null
        } else if (typeof ref === 'string') {
          referencedIndex = stepIds.get(ref.trim()) ?? null
        }
        if (referencedIndex === null || referencedIndex >= index) {
          throw createCommandArgsValidationError(
            command,
            `step ${index + 1}: when.step must reference an earlier step: ${String(ref)}`,
            { stepIndex: index + 1, whenStep: ref },
          )
        }
      })

      readBooleanField(normalizedArgs, 'continueOnError', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'retries', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'retryDelayMs', command)
      return
    }
    case 'goto':
    case 'open':
    case 'tab.new':
      readStringField(normalizedArgs, 'url', command, { required: command !== 'tab.new' })
      if (command === 'goto') {
        rejectNavigationFrameField(normalizedArgs, command)
      }
      if (command !== 'tab.new') {
        readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
        readBooleanField(normalizedArgs, 'wait', command)
        readStringField(normalizedArgs, 'waitUntil', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'settleTimeoutMs', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'domQuietMs', command)
        const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
        const waitUrl = readStringField(normalizedArgs, 'waitUrl', command, { required: false })
        const waitSelector = readStringField(normalizedArgs, 'selector', command, {
          required: false,
        })
        if (waitFor !== undefined && waitFor !== 'url' && waitFor !== 'selector') {
          throw createCommandArgsValidationError(command, 'waitFor must be url or selector')
        }
        if (waitFor === 'url' && !waitUrl) {
          throw createCommandArgsValidationError(
            command,
            'waitUrl must be a non-empty string when waitFor is url',
            { field: 'waitUrl' },
          )
        }
        if (waitFor === 'selector' && !waitSelector) {
          throw createCommandArgsValidationError(
            command,
            'selector must be a non-empty string when waitFor is selector',
            { field: 'selector' },
          )
        }
      }
      return
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'focus':
    case 'scrollintoview':
    case 'frame':
    case 'check':
    case 'uncheck':
      readStringField(normalizedArgs, 'selector', command)
      if (command === 'click') {
        readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
        // 显式跟随新标签的意图标记：扩展侧只负责识别并报告新标签，
        // 真正接管由 CLI 的 --follow-new-tab 完成（复用 tab attach）。
        readBooleanField(normalizedArgs, 'followNewTab', command)
        // 送达验证：扩展侧会先等 ready、再装 trusted 事件探针，默认关闭
        readBooleanField(normalizedArgs, 'verifyDelivery', command)
      }
      return
    case 'scroll':
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readNumberField(normalizedArgs, 'deltaX', command, { required: false })
      readNumberField(normalizedArgs, 'deltaY', command, { required: false })
      return
    case 'fill':
    case 'type':
    case 'select':
      readStringField(normalizedArgs, 'selector', command)
      // 清空字段是 fill/select 的合法语义，value 必须存在但允许空串与纯空白
      readStringField(normalizedArgs, 'value', command, { required: true, allowEmpty: true })
      if (command === 'type') {
        readBooleanField(normalizedArgs, 'submit', command)
      }
      if (command === 'fill' || command === 'type') {
        readStringField(normalizedArgs, 'expectedValue', command, {
          required: false,
          allowEmpty: true,
        })
      }
      return
    case 'fillform':
      validateFillFormFields(normalizedArgs, command)
      return
    case 'upload':
      readStringField(normalizedArgs, 'selector', command)
      readStringArrayField(normalizedArgs, 'files', command)
      return
    case 'press':
      readStringField(normalizedArgs, 'key', command)
      return
    case 'keyboard': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'text', command, {
        required: true,
        allowEmpty: action === 'type' || action === 'inserttext',
      })
      return
    }

    case 'drag':
      readStringField(normalizedArgs, 'start', command)
      readStringField(normalizedArgs, 'end', command)
      return
    case 'mousemove':
      readNumberField(normalizedArgs, 'x', command)
      readNumberField(normalizedArgs, 'y', command)
      return
    case 'mousedown':
    case 'mouseup': {
      const button =
        readStringField(normalizedArgs, 'button', command, { required: false }) || 'left'
      if (!['left', 'right', 'middle', 'back', 'forward'].includes(button))
        throw createCommandArgsValidationError(command, 'unsupported mouse button', { button })
      return
    }
    case 'mousewheel':
      readNumberField(normalizedArgs, 'deltaX', command)
      readNumberField(normalizedArgs, 'deltaY', command)
      return
    case 'drop': {
      readStringField(normalizedArgs, 'selector', command)
      const data = normalizedArgs.data
      if (data !== undefined && !isRecord(data))
        throw createCommandArgsValidationError(command, 'data must be an object')
      if (isRecord(data) && Object.values(data).some((value) => typeof value !== 'string'))
        throw createCommandArgsValidationError(command, 'data values must be strings')
      const files = normalizedArgs.files
      if (files !== undefined && !Array.isArray(files))
        throw createCommandArgsValidationError(command, 'files must be an array')
      let totalBytes = 0
      for (const [index, file] of (Array.isArray(files) ? files : []).entries()) {
        if (!isRecord(file) || typeof file.name !== 'string' || !file.name.trim())
          throw createCommandArgsValidationError(command, `files[${index}].name must be non-empty`)
        if (typeof file.mimeType !== 'string' || !file.mimeType.trim())
          throw createCommandArgsValidationError(
            command,
            `files[${index}].mimeType must be non-empty`,
          )
        if (
          typeof file.dataBase64 !== 'string' ||
          file.dataBase64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(file.dataBase64)
        )
          throw createCommandArgsValidationError(command, `files[${index}].dataBase64 is invalid`)
        const bytes = Math.floor((file.dataBase64.length * 3) / 4)
        if (bytes > DROP_MAX_FILE_BYTES)
          throw createCommandArgsValidationError(command, `files[${index}] exceeds 32MiB`)
        totalBytes += bytes
      }
      if (totalBytes > DROP_MAX_TOTAL_BYTES)
        throw createCommandArgsValidationError(command, 'drop files exceed 64MiB')
      if (
        (!isRecord(data) || Object.keys(data).length === 0) &&
        (!Array.isArray(files) || !files.length)
      )
        throw createCommandArgsValidationError(command, 'drop requires data or files')
      return
    }
    case 'locator':
      readStringField(normalizedArgs, 'selector', command)
      return
    case 'highlight': {
      const selector = readStringField(normalizedArgs, 'selector', command, { required: false })
      const hide = readBooleanField(normalizedArgs, 'hide', command)
      const style = readStringField(normalizedArgs, 'style', command, { required: false })
      if (!selector && !hide)
        throw createCommandArgsValidationError(command, 'selector is required unless hide is set')
      if (hide && style)
        throw createCommandArgsValidationError(command, 'style cannot be combined with hide')
      return
    }
    case 'eval':
      readStringField(normalizedArgs, 'script', command)
      readStringField(normalizedArgs, 'element', command, { required: false })
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      validateEvalArgsField(normalizedArgs, command)
      {
        // 缺省不限制结果大小；显式设置时必须是正整数
        const maxResultBytes = readOptionalNonNegativeIntegerField(
          normalizedArgs,
          'maxResultBytes',
          command,
        )
        if (maxResultBytes !== undefined && maxResultBytes < 1) {
          throw createCommandArgsValidationError(
            command,
            'maxResultBytes must be a positive integer',
            { field: 'maxResultBytes', value: maxResultBytes },
          )
        }
      }
      {
        // 分页只在显式指定 offset/limit 时生效：offset 从 0 开始，limit 必须为正，
        // 避免 --limit 0 得到永远空页、还把 truncated 误判成 false。
        readOptionalNonNegativeIntegerField(normalizedArgs, 'offset', command)
        const limit = readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
        if (limit !== undefined && limit < 1) {
          throw createCommandArgsValidationError(command, 'limit must be a positive integer', {
            field: 'limit',
            value: limit,
          })
        }
      }
      return
    case 'run':
      readStringField(normalizedArgs, 'source', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      return
    case 'cdp': {
      const method = readStringField(normalizedArgs, 'method', command)
      if (
        !/^[A-Z][A-Za-z0-9]{0,63}\.[a-z][A-Za-z0-9]{0,127}$/.test(method as string) ||
        /^(?:Browser|Target|SystemInfo)\./.test(method as string) ||
        method === 'Debugger.disable'
      )
        throw createCommandArgsValidationError(command, 'method must be a tab-scoped CDP method')
      if (normalizedArgs.params !== undefined && !isRecord(normalizedArgs.params))
        throw createCommandArgsValidationError(command, 'params must be an object', {
          field: 'params',
          value: normalizedArgs.params,
        })
      return
    }
    case 'feed': {
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'maxScrolls', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pauseMs', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'stallRounds', command)

      const dedupe = readStringField(normalizedArgs, 'dedupe', command, { required: false })
      if (dedupe !== undefined && !['url', 'text', 'none'].includes(dedupe)) {
        throw createCommandArgsValidationError(command, 'dedupe must be url, text, or none', {
          field: 'dedupe',
          value: dedupe,
        })
      }

      return
    }
    case 'is':
      readStringField(normalizedArgs, 'selector', command)
      readStringField(normalizedArgs, 'state', command)
      return
    case 'find': {
      const strategy = readStringField(normalizedArgs, 'strategy', command)
      if (!strategy || !(FIND_STRATEGIES as readonly string[]).includes(strategy)) {
        throw createCommandArgsValidationError(
          command,
          'strategy must be role, text, label, placeholder, alt, title, test-id, or exact-name',
          {
            field: 'strategy',
            value: strategy,
          },
        )
      }

      if (strategy === 'role') {
        readStringField(normalizedArgs, 'role', command)
      } else {
        readStringField(normalizedArgs, 'query', command)
      }

      readStringField(normalizedArgs, 'name', command, { required: false })
      readBooleanField(normalizedArgs, 'exact', command)

      const position = readStringField(normalizedArgs, 'position', command, { required: false })
      if (
        position !== undefined &&
        !['first', 'last'].includes(position) &&
        !/^nth=[1-9]\d*$/.test(position)
      ) {
        throw createCommandArgsValidationError(command, 'position must be first, last, or nth=N', {
          field: 'position',
          value: position,
        })
      }

      const candidates = readOptionalNonNegativeIntegerField(normalizedArgs, 'candidates', command)
      if (candidates !== undefined && candidates < 1) {
        throw createCommandArgsValidationError(command, 'candidates must be a positive integer', {
          field: 'candidates',
          value: candidates,
        })
      }

      if (candidates !== undefined && position !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'candidates cannot be combined with position',
          {
            field: 'candidates',
            value: candidates,
          },
        )
      }

      // within 与 position/candidates 可共存：前者收窄搜索根，后者决定层内选哪个目标
      readWithinField(normalizedArgs, command)

      const action = readStringField(normalizedArgs, 'action', command, { required: false })
      if (action === undefined) {
        return
      }

      // action 枚举已由前置 validateProtocolActionArgs 按 FIND_ACTIONS 校验；此处保留字段级规则

      if (candidates !== undefined && action !== 'locate') {
        throw createCommandArgsValidationError(
          command,
          'candidates only supports the locate action',
          {
            field: 'action',
            value: action,
          },
        )
      }

      if (action === 'fill' || action === 'type') {
        // 与单字段 fill/type 一致：清空目标的空值合法
        readStringField(normalizedArgs, 'value', command, { required: true, allowEmpty: true })
      }

      return
    }
    case 'get':
      {
        const attr = readStringField(normalizedArgs, 'attr', command, { required: false }) || 'text'
        if (!['title', 'url', 'cdp-url'].includes(attr)) {
          readStringField(normalizedArgs, 'selector', command)
        } else {
          readStringField(normalizedArgs, 'selector', command, { required: false })
        }
      }
      return
    case 'wait': {
      const waitType = readStringField(normalizedArgs, 'type', command, { required: false })
      const waitSelector = readStringField(normalizedArgs, 'selector', command, {
        required: false,
      })
      readStringField(normalizedArgs, 'state', command, { required: false })
      const waitUrl = readStringField(normalizedArgs, 'url', command, { required: false })
      const waitText = readStringField(normalizedArgs, 'text', command, { required: false })
      const waitFn = readStringField(normalizedArgs, 'fn', command, { required: false })
      readNumberField(normalizedArgs, 'timeout', command, { required: false })
      const waitMs = readNumberField(normalizedArgs, 'ms', command, { required: false })
      readBooleanField(normalizedArgs, 'gone', command)
      // type 写错（如把 ms 写成 time）时直接列出合法取值，避免只看到空串错误
      if (waitType !== undefined && !WAIT_TYPES.includes(waitType)) {
        throw createCommandArgsValidationError(
          command,
          `type must be one of ${WAIT_TYPES.join(', ')}`,
          { field: 'type', value: waitType },
        )
      }
      // timeout/state/gone 单独出现不构成等待条件，报错时列出可用的键名
      if (
        waitMs === undefined &&
        waitType === undefined &&
        waitSelector === undefined &&
        waitUrl === undefined &&
        waitText === undefined &&
        waitFn === undefined
      ) {
        throw createCommandArgsValidationError(
          command,
          `one of ${WAIT_CONDITION_KEYS.join(', ')} is required`,
        )
      }
      return
    }
    case 'screenshot': {
      const full = readBooleanField(normalizedArgs, 'full', command)
      readBooleanField(normalizedArgs, 'annotate', command)
      const format = readStringField(normalizedArgs, 'format', command, { required: false })
      if (format !== undefined && format !== 'png' && format !== 'jpeg') {
        throw createCommandArgsValidationError(command, 'format must be png or jpeg', {
          field: 'format',
          value: format,
          allowedValues: ['png', 'jpeg'],
        })
      }
      const quality = readNumberField(normalizedArgs, 'quality', command, { required: false })
      if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
        throw createCommandArgsValidationError(
          command,
          'quality must be an integer between 0 and 100',
          {
            field: 'quality',
            value: quality,
          },
        )
      }
      const element = readStringField(normalizedArgs, 'element', command, { required: false })
      if (element !== undefined && full === true) {
        throw createCommandArgsValidationError(command, 'element cannot be combined with full', {
          field: 'element',
          value: element,
        })
      }
      return
    }
    case 'snapshot': {
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readStringArrayField(normalizedArgs, 'roles', command, { required: false })
      readBooleanField(normalizedArgs, 'changed', command)
      readBooleanField(normalizedArgs, 'includeText', command)
      readBooleanField(normalizedArgs, 'includeAllFields', command)
      const limit = readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      if (limit !== undefined && (limit < 1 || limit > 200)) {
        throw createCommandArgsValidationError(command, 'limit must be between 1 and 200', {
          field: 'limit',
          value: limit,
        })
      }
      return
    }
    case 'search': {
      const query = readStringField(normalizedArgs, 'query', command)
      const context = readOptionalNonNegativeIntegerField(normalizedArgs, 'context', command)
      if (context !== undefined && context > 50) {
        throw createCommandArgsValidationError(command, 'context must not exceed 50')
      }
      const startLine = readOptionalNonNegativeIntegerField(normalizedArgs, 'startLine', command)
      if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) {
        throw createCommandArgsValidationError(command, 'startLine must be a positive safe integer')
      }
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      try {
        // readStringField 保证 query 非空字符串，这里仅做正则语法校验
        parseSearchQueryRegex(query as string)
      } catch (error) {
        throw createCommandArgsValidationError(
          command,
          error instanceof Error ? error.message : 'invalid search regex',
          { field: 'query', value: query },
        )
      }
      return
    }
    case 'read_page': {
      const cursor = readStringField(normalizedArgs, 'cursor', command, { required: false })
      const maxChars = readOptionalNonNegativeIntegerField(normalizedArgs, 'maxChars', command)
      if (
        maxChars !== undefined &&
        (maxChars < READ_PAGE_MIN_CHARS || maxChars > READ_PAGE_MAX_CHARS_LIMIT)
      ) {
        throw createCommandArgsValidationError(
          command,
          `maxChars must be between ${READ_PAGE_MIN_CHARS} and ${READ_PAGE_MAX_CHARS_LIMIT}`,
          { field: 'maxChars', value: maxChars },
        )
      }
      const maxScreens = readOptionalNonNegativeIntegerField(normalizedArgs, 'maxScreens', command)
      if (
        maxScreens !== undefined &&
        (maxScreens < READ_PAGE_MIN_SCREENS || maxScreens > READ_PAGE_MAX_SCREENS_LIMIT)
      ) {
        throw createCommandArgsValidationError(
          command,
          `maxScreens must be between ${READ_PAGE_MIN_SCREENS} and ${READ_PAGE_MAX_SCREENS_LIMIT}`,
          { field: 'maxScreens', value: maxScreens },
        )
      }
      const timeoutMs = readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      if (
        timeoutMs !== undefined &&
        (timeoutMs < READ_PAGE_MIN_TIMEOUT_MS || timeoutMs > READ_PAGE_MAX_TIMEOUT_MS)
      ) {
        throw createCommandArgsValidationError(
          command,
          `timeoutMs must be between ${READ_PAGE_MIN_TIMEOUT_MS} and ${READ_PAGE_MAX_TIMEOUT_MS}`,
          { field: 'timeoutMs', value: timeoutMs },
        )
      }
      readBooleanField(normalizedArgs, 'includeCapturedText', command)
      // 续读只回放已捕获的缓存，不会重新滚动；让用户以为 maxScreens/timeoutMs 会重新生效
      // 会导致误判，所以直接拒绝这两个组合。
      if (cursor !== undefined && maxScreens !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'cursor cannot be combined with maxScreens',
          {
            field: 'maxScreens',
            value: maxScreens,
          },
        )
      }
      if (cursor !== undefined && timeoutMs !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'cursor cannot be combined with timeoutMs',
          {
            field: 'timeoutMs',
            value: timeoutMs,
          },
        )
      }
      return
    }
    case 'window':
      // action 枚举已由前置 PROTOCOL_ACTION_RULES 校验
      readStringField(normalizedArgs, 'action', command)
      return
    case 'dialog':
      {
        // action 省略时兼容 CLI 的 { accept, promptText } 形式；枚举由 validateProtocolActionArgs 校验
        readStringField(normalizedArgs, 'action', command, { required: false })
      }
      readBooleanField(normalizedArgs, 'accept', command)
      readBooleanField(normalizedArgs, 'enabled', command)
      readStringField(normalizedArgs, 'promptText', command, { required: false, allowEmpty: true })
      return
    case 'actions':
      readStringField(normalizedArgs, 'action', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readStringField(normalizedArgs, 'cursor', command, { required: false })
      return
    case 'tracing':
      readStringField(normalizedArgs, 'action', command)
      return
    case 'video': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'title', command, { required: action === 'chapter' })
      readStringField(normalizedArgs, 'description', command, { required: false })
      readOptionalNonNegativeIntegerField(normalizedArgs, 'durationMs', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'maxDurationMs', command)
      readStringField(normalizedArgs, 'position', command, { required: false })
      readStringField(normalizedArgs, 'highlightStyle', command, { required: false })
      return
    }
    case 'webmcp': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: action === 'call' })
      if (normalizedArgs.args !== undefined && !isRecord(normalizedArgs.args))
        throw createCommandArgsValidationError(command, 'args must be an object', {
          field: 'args',
          value: normalizedArgs.args,
        })
      return
    }
    case 'downloads': {
      // action 白名单从命令定义派生，省略/空串沿用默认 action（list）以兼容旧 agent 调用。
      const downloadsActions = COMMAND_ACTIONS.downloads?.actions ?? []
      const rawAction = readStringField(normalizedArgs, 'action', command, {
        required: false,
        allowEmpty: true,
      })
      const action = rawAction || COMMAND_ACTIONS.downloads?.defaultAction || 'list'
      if (!downloadsActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: downloadsActions.join('|'),
        })
      }
      if (DOWNLOAD_ID_ACTIONS.includes(action)) {
        const id = readNumberField(normalizedArgs, 'id', command, { required: false })
        if (id === undefined || !Number.isInteger(id) || id < 1) {
          throw createCommandArgsValidationError(command, 'id must be a positive integer', {
            field: 'id',
            value: normalizedArgs.id,
          })
        }
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'id', DOWNLOAD_ID_ACTIONS)
      }
      if (DOWNLOAD_PAGINATION_ACTIONS.includes(action)) {
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
        readStringField(normalizedArgs, 'cursor', command, { required: false })
      } else {
        for (const key of DOWNLOAD_PAGINATION_FIELDS) {
          rejectActionScopedField(normalizedArgs, command, action, key, DOWNLOAD_PAGINATION_ACTIONS)
        }
      }
      return
    }
    case 'download': {
      const url = readStringField(normalizedArgs, 'url', command)
      // 只允许 http/https，避免把 file:// 之类的本地协议当成远程资源去取
      if (!/^https?:\/\//i.test(url as string))
        throw createCommandArgsValidationError(command, 'url must be an http or https URL', {
          field: 'url',
          value: url,
        })
      readStringField(normalizedArgs, 'outputPath', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      for (const [key, max] of [
        ['retries', MAX_DOWNLOAD_RETRIES],
        ['retryDelayMs', MAX_DOWNLOAD_RETRY_DELAY_MS],
      ] as const) {
        const value = readOptionalNonNegativeIntegerField(normalizedArgs, key, command)
        if (value !== undefined && value > max) {
          throw createCommandArgsValidationError(command, `${key} must be <= ${max}`, {
            field: key,
            value,
          })
        }
      }
      return
    }
    case 'media': {
      readStringField(normalizedArgs, 'action', command)
      readBooleanField(normalizedArgs, 'resolve', command)
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readBooleanField(normalizedArgs, 'includeBackground', command)
      const mediaEpoch = readOptionalNonNegativeIntegerField(normalizedArgs, 'mediaEpoch', command)
      if (mediaEpoch === 0)
        throw createCommandArgsValidationError(command, 'mediaEpoch must be positive')
      const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
      const timeoutMs = readOptionalNonNegativeIntegerField(normalizedArgs, 'timeoutMs', command)
      if (timeoutMs === 0)
        throw createCommandArgsValidationError(command, 'timeoutMs must be positive')
      if (timeoutMs !== undefined && !waitFor) {
        throw createCommandArgsValidationError(command, 'timeoutMs requires waitFor')
      }
      return
    }
    case 'cookies': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: action === 'set' })
      readStringField(normalizedArgs, 'value', command, {
        required: action === 'set',
        allowEmpty: true,
      })
      readStringField(normalizedArgs, 'domain', command, { required: false })
      readStringField(normalizedArgs, 'path', command, { required: false })
      return
    }
    case 'storage': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'key', command, { required: action === 'set' })
      readStringField(normalizedArgs, 'value', command, {
        required: action === 'set',
        allowEmpty: true,
      })
      readBooleanField(normalizedArgs, 'session', command)
      readObjectOrArrayField(normalizedArgs, 'data', command)
      return
    }
    case 'set': {
      const type = readStringField(normalizedArgs, 'type', command)
      if (type === 'viewport') {
        readNumberField(normalizedArgs, 'width', command)
        readNumberField(normalizedArgs, 'height', command)
        readNumberField(normalizedArgs, 'deviceScaleFactor', command, { required: false })
        readBooleanField(normalizedArgs, 'mobile', command)
      } else if (type === 'offline' || type === 'auto-snapshot' || type === 'focus') {
        readBooleanField(normalizedArgs, 'enabled', command)
      } else if (type === 'headers') {
        readObjectOrArrayField(normalizedArgs, 'headers', command)
      } else if (type === 'geo') {
        readNumberField(normalizedArgs, 'latitude', command)
        readNumberField(normalizedArgs, 'longitude', command)
        readNumberField(normalizedArgs, 'accuracy', command, { required: false })
      } else if (type === 'media') {
        readStringField(normalizedArgs, 'media', command, { required: false })
      } else if (type === 'media-type') {
        const value = readStringField(normalizedArgs, 'value', command, {
          required: false,
          allowEmpty: true,
        })
        if (value && !['print', 'screen'].includes(value))
          throw createCommandArgsValidationError(command, 'media type must be print or screen')
      } else if (type === 'reduced-motion' || type === 'forced-colors' || type === 'contrast') {
        const value = readStringField(normalizedArgs, 'value', command, {
          required: false,
          allowEmpty: true,
        })
        const allowed =
          type === 'reduced-motion'
            ? ['reduce', 'no-preference']
            : type === 'forced-colors'
              ? ['active', 'none']
              : ['more', 'less', 'custom', 'no-preference']
        if (value && !allowed.includes(value))
          throw createCommandArgsValidationError(command, `unsupported ${type} value`, { value })
      } else if (type === 'device') {
        readStringField(normalizedArgs, 'value', command, { required: false, allowEmpty: true })
      } else if (type === 'permission') {
        readStringField(normalizedArgs, 'name', command)
        readBooleanField(normalizedArgs, 'reset', command)
      } else if (type === 'ua' || type === 'timezone' || type === 'locale') {
        // 空字符串表示恢复默认值，因此允许空串
        readStringField(normalizedArgs, 'value', command, { required: false, allowEmpty: true })
      }
      return
    }
    case 'network': {
      const action = readStringField(normalizedArgs, 'action', command)
      // network 预算模型整体读取 timeoutMs（CLI 的 har stop 预检 status 也会带 timeoutMs），统一在入口校验
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      if (action === 'route') {
        readStringField(normalizedArgs, 'subaction', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        if (normalizedArgs.subaction === 'list') {
          return
        }
        readStringField(normalizedArgs, 'url', command)
        readBooleanField(normalizedArgs, 'abort', command)
        // body 允许任意 JSON 值（字符串或对象），只追踪字段名不限制形状
        touchArgField(normalizedArgs, 'body')
        const status = readNumberField(normalizedArgs, 'status', command, { required: false })
        if (status !== undefined && (status < 100 || status > 599 || !Number.isInteger(status))) {
          throw createCommandArgsValidationError(command, 'status must be an integer 100-599', {
            field: 'status',
            value: status,
          })
        }
        readStringField(normalizedArgs, 'contentType', command, { required: false })
        readObjectOrArrayField(normalizedArgs, 'headers', command)
        readStringArrayField(normalizedArgs, 'removeHeaders', command, { required: false })
      } else if (action === 'unroute') {
        // 省略 url 表示移除当前目标 tab 的全部路由（与按 tab 作用域的扩展 unroute 一致）
        readStringField(normalizedArgs, 'url', command, { required: false })
      } else if (action === 'request') {
        readStringField(normalizedArgs, 'requestId', command)
      } else if (action === 'har') {
        const subaction = readStringField(normalizedArgs, 'subaction', command)
        if (subaction === 'start') {
          readNumberField(normalizedArgs, 'maxRequests', command, { required: false })
          readNumberField(normalizedArgs, 'maxBodyBytes', command, { required: false })
          readStringField(normalizedArgs, 'includePattern', command, { required: false })
          readStringField(normalizedArgs, 'excludePattern', command, { required: false })
        } else if (subaction === 'stop' || subaction === 'recover') {
          if (subaction === 'stop') {
            if (normalizedArgs.captureId !== undefined) {
              readStringField(normalizedArgs, 'captureId', command)
            }
            readBooleanField(normalizedArgs, 'includeUrls', command)
          }
        }
      } else if (action === 'requests') {
        readStringField(normalizedArgs, 'filter', command, { required: false })
        readStringField(normalizedArgs, 'type', command, { required: false })
        readStringField(normalizedArgs, 'method', command, { required: false })
        readStringField(normalizedArgs, 'status', command, { required: false })
        readStringField(normalizedArgs, 'resourceType', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readBooleanField(normalizedArgs, 'allTabs', command)
        readBooleanField(normalizedArgs, 'allEpochs', command)
        readBooleanField(normalizedArgs, 'includeDetails', command)
        validateSortField(normalizedArgs, command)
      }
      return
    }
    case 'clipboard': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'text', command, {
        required: action === 'write',
        allowEmpty: true,
      })
      return
    }
    case 'script': {
      const action = readStringField(normalizedArgs, 'action', command)
      if (action === 'add') {
        readStringField(normalizedArgs, 'source', command)
        readBooleanField(normalizedArgs, 'global', command)
      } else if (action === 'remove') {
        readStringField(normalizedArgs, 'id', command, { required: false })
        readBooleanField(normalizedArgs, 'all', command)
      }
      return
    }
    case 'state':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'name', command, { required: false })
      readObjectOrArrayField(normalizedArgs, 'data', command)
      return
    case 'bookmark': {
      // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      // 白名单从命令定义派生，不在这里另抄一份 action 列表。
      const bookmarkActions = COMMAND_ACTIONS.bookmark?.actions ?? []
      if (!bookmarkActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: bookmarkActions.join('|'),
        })
      }
      readStringField(normalizedArgs, 'id', command, {
        required: action === 'get' || action === 'update' || action === 'delete',
      })
      readStringField(normalizedArgs, 'query', command, { required: action === 'search' })
      readStringField(normalizedArgs, 'url', command, { required: action === 'add' })
      readStringField(normalizedArgs, 'title', command, { required: false, allowEmpty: true })
      readStringField(normalizedArgs, 'folderId', command, { required: false })
      readBooleanField(normalizedArgs, 'recursive', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      readStringField(normalizedArgs, 'cursor', command, { required: false })
      return
    }
    case 'reading-list': {
      // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      // 白名单从命令定义派生，不在这里另抄一份 action 列表。
      const readingListActions = COMMAND_ACTIONS['reading-list']?.actions ?? []
      if (!readingListActions.includes(action)) {
        throw createCommandArgsValidationError(command, 'unsupported action', {
          field: 'action',
          value: action,
          expected: readingListActions.join('|'),
        })
      }
      // 业务字段按 action 限定：不允许的字段显式传入时报错，避免 batch 里被 handler 静默忽略。
      if (READING_LIST_URL_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'url', command)
      } else {
        rejectActionScopedField(normalizedArgs, command, action, 'url', READING_LIST_URL_ACTIONS)
      }
      if (READING_LIST_QUERY_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'query', command)
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'query',
          READING_LIST_QUERY_ACTIONS,
        )
      }
      if (READING_LIST_TITLE_ACTIONS.includes(action)) {
        readStringField(normalizedArgs, 'title', command, { required: false, allowEmpty: true })
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'title',
          READING_LIST_TITLE_ACTIONS,
        )
      }
      if (READING_LIST_HAS_BEEN_READ_ACTIONS.includes(action)) {
        readBooleanField(normalizedArgs, 'hasBeenRead', command)
      } else {
        rejectActionScopedField(
          normalizedArgs,
          command,
          action,
          'hasBeenRead',
          READING_LIST_HAS_BEEN_READ_ACTIONS,
        )
      }
      if (READING_LIST_PAGINATION_ACTIONS.includes(action)) {
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'pageSize', command)
        readOptionalPositiveIntegerField(normalizedArgs, 'limit', command)
        readStringField(normalizedArgs, 'cursor', command, { required: false })
      } else {
        for (const key of READING_LIST_PAGINATION_FIELDS) {
          rejectActionScopedField(
            normalizedArgs,
            command,
            action,
            key,
            READING_LIST_PAGINATION_ACTIONS,
          )
        }
      }
      return
    }
    case 'close':
      readBooleanField(normalizedArgs, 'all', command)
      return
    case 'workspace':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'workspaceId', command, { required: false })
      // groups 省略 enabled 表示查询；显式传值必须是布尔，避免 'on'/'off' 这类字符串漏到扩展侧
      readBooleanField(normalizedArgs, 'enabled', command)
      return
    case 'tab.attach':
      readTabInputField(normalizedArgs, 'handle', command)
      readBooleanField(normalizedArgs, 'readonly', command)
      return
    case 'tab.mark': {
      readTabInputField(normalizedArgs, 'handle', command)
      const mode = readStringField(normalizedArgs, 'mode', command)
      if (mode !== 'deliverable' && mode !== 'handoff') {
        throw createCommandArgsValidationError(
          command,
          'mode must be deliverable or handoff',
          { field: 'mode', value: mode },
          argCliHint(command, 'mode'),
        )
      }
      return
    }
    case 'tab.unmark':
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'tab.detach':
    case 'tab.select':
    case 'tab.close':
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'tab.list':
    case 'status':
    case 'console':
    case 'errors':
      // tab.list 与 status/console/errors 共用分页字段校验
      if (command === 'tab.list') {
        readStringField(normalizedArgs, 'filter', command, { required: false })
        readBooleanField(normalizedArgs, 'active', command)
        readBooleanField(normalizedArgs, 'currentWindow', command)
      }
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalNonNegativeIntegerField(normalizedArgs, 'since', command)
      readBooleanField(normalizedArgs, 'allEpochs', command)
      readStringField(normalizedArgs, 'action', command, { required: false })
      if (command === 'console') {
        const level = readStringField(normalizedArgs, 'level', command, { required: false })
        if (level !== undefined && !['error', 'warning', 'info', 'debug'].includes(level)) {
          throw createCommandArgsValidationError(
            command,
            'level must be error, warning, info, or debug',
            { field: 'level', value: level },
          )
        }
      }
      return
    case 'target':
      readStringField(normalizedArgs, 'action', command)
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'diagnose': {
      // diagnose 只认一个命令 id：tab 目标、selector、脚本、请求头等一律拒绝。
      // workspace/autoAttach 是控制面内部字段（CLI 的 workspace 模式会带上），必须放行。
      readStringField(normalizedArgs, 'commandId', command)
      for (const key of Object.keys(normalizedArgs)) {
        if (!DIAGNOSE_ALLOWED_ARGS.has(key)) {
          throw createCommandArgsValidationError(command, `unexpected argument: ${key}`, {
            field: key,
            allowed: [...DIAGNOSE_ALLOWED_ARGS],
          })
        }
      }
      return
    }
    case 'command':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'commandId', command, { required: false })
      readStringField(normalizedArgs, 'queueKey', command, { required: false })
      readTabInputField(normalizedArgs, 'handle', command)
      {
        validateSortField(normalizedArgs, command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readStringField(normalizedArgs, 'forTab', command, { required: false })
        readStringField(normalizedArgs, 'forWorkspace', command, { required: false })
      }
      return
    case 'pdf':
      // PDF 导出只消费通用控制字段；不接收 reload 的导航/等待参数
      return
    case 'back':
    case 'forward':
      // 历史后退/前进只消费通用控制字段，不读取 timeoutMs/waitFor
      return
    case 'reload': {
      rejectNavigationFrameField(normalizedArgs, command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      readStringField(normalizedArgs, 'waitUntil', command, { required: false })
      const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
      readStringField(normalizedArgs, 'url', command, { required: false })
      readStringField(normalizedArgs, 'selector', command, { required: false })
      if (waitFor !== undefined && waitFor !== 'url' && waitFor !== 'selector') {
        throw createCommandArgsValidationError(command, 'waitFor must be url or selector', {
          field: 'waitFor',
          value: waitFor,
        })
      }
      if (waitFor === 'url' && normalizedArgs.url === undefined) {
        throw createCommandArgsValidationError(command, 'waitFor url requires url', {
          field: 'url',
        })
      }
      if (waitFor === 'selector' && normalizedArgs.selector === undefined) {
        throw createCommandArgsValidationError(command, 'waitFor selector requires selector', {
          field: 'selector',
        })
      }
      return
    }
    default:
      throw createCommandArgsValidationError(command, 'unsupported command', {
        field: 'command',
        command,
      })
  }
}
