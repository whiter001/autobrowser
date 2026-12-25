/**
 * 命令参数形状校验的共享工具：错误工厂、字段读取器与 CLI 提示。
 * 各命令域校验模块只组合这些读取器，保证报错文案与字段追踪口径一致。
 */

import { isRecord } from '../record.js'
import { FIND_MAX_WITHIN_LAYERS } from '../commands/schema.js'

interface CommandArgsValidationError extends Error {
  code?: string
  details?: unknown
}

/** 通过 Proxy get 把运行时动态键（循环变量、三元表达式字段名）也记入已声明字段集合。 */
export function touchArgField(args: Record<string, unknown>, key: string): void {
  Reflect.get(args, key)
}

export function unexpectedArgHint(command: string, key: string): string {
  if (command === 'wait' && key === 'timeoutMs') {
    return ' (wait 的超时上限字段是 timeout，ms 是固定等待时长；CLI wait --timeout-ms/--timeout 映射到 timeout)'
  }
  if (command === 'eval' && key === 'await') {
    return ' (eval 不支持 await 字段：Promise 返回值始终会被 await；脚本内直接用顶层 await 与 return，超时字段是 timeoutMs)'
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
export function argCliHint(command: string, key: string): string {
  const cli = COMMAND_ARG_CLI_EQUIVALENTS[command]?.[key]
  return cli ? ` (args 键是 ${key}，等价 CLI：${cli})` : ''
}

export function createCommandArgsValidationError(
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
export function rejectActionScopedField(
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
export function readOptionalPositiveIntegerField(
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

export function requireRecordArgs(command: string, args: unknown): Record<string, unknown> {
  if (!isRecord(args)) {
    throw createCommandArgsValidationError(command, 'args must be an object')
  }

  return args
}

export function readStringField(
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
export function validateSortField(normalizedArgs: Record<string, unknown>, command: string): void {
  const sort = readStringField(normalizedArgs, 'sort', command, { required: false })
  if (sort !== undefined && sort !== 'oldest' && sort !== 'newest') {
    throw createCommandArgsValidationError(command, 'sort must be oldest or newest', {
      field: 'sort',
      value: sort,
    })
  }
}

export function readNumberField(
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

export function readOptionalNonNegativeIntegerField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): number | undefined {
  return readOptionalNonNegativeField(args, key, command, { integer: true })
}

export function readOptionalNonNegativeNumberField(
  args: Record<string, unknown>,
  key: string,
  command: string,
): number | undefined {
  return readOptionalNonNegativeField(args, key, command)
}

export function readOptionalNonNegativeField(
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

export function readBooleanField(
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

export function readStringArrayField(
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

/**
 * find 的 within 同时接受单个字符串和字符串数组；统一返回从外到内的层列表。
 * 空数组等同未提供（全文档定位），但空字符串层必须报错而不是静默丢弃。
 */
export function readWithinField(
  args: Record<string, unknown>,
  command: string,
): string[] | undefined {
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

export function readTabInputField(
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

export function readObjectOrArrayField(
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
export function validateFillFormFields(args: Record<string, unknown>, command: string): void {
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
export function validateEvalArgsField(args: Record<string, unknown>, command: string): void {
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
