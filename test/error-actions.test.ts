import { describe, expect, test } from 'bun:test'
import { ERROR_ACTIONS, describeErrorCode } from '../src/core/error-actions.js'

const SOURCE_DIRS = ['src', 'extension']
const REPO_ROOT = `${import.meta.dir}/..`

/** 错误码字面量必须是全大写；`Enter` / `KeyA` 这类键盘 code 与大小写混合的字面量不会命中。 */
const UPPER_CODE_LITERAL = /'([A-Z][A-Z0-9_]+)'|"([A-Z][A-Z0-9_]+)"/g

/** `code: 'X'`、`code = 'X'`、`error.code = 'X'` 与 `fallbackCode: 'X'`（`===` 比较不算赋值）。 */
const CODE_ASSIGNMENT = /(?<![\w$])(?:fallbackCode|code)\s*(?::|=(?!=))(?!=)/g

/**
 * 位置参数传错误码的 helper（下标为 code 所在参数的 0 基序号，均已对照函数签名核对）：
 * - createCodedError(message, code, extras?)
 * - createToolError(code, message, options?)
 * - webmcpError(message, code, suggestedAction?, details?)
 * - sessionError(message, code, suggestedAction?)
 * - webDriverError(message, code, suggestedAction?, details?)
 * - commandError(message, code, suggestedAction?) —— 仅 src/cli/commands/collect.ts 的这一份；
 *   src/cli/commands/media.ts 的同名 helper 第二参是 fallback 文案，不能按 arg1 扫。
 * - runError(message, code, details?)
 * - transferError(message, code, details, suggestedAction) —— 仅 extension/background/file-transfer.ts；
 *   src/node 下的同名 transferError 第二参是 HTTP 状态码。
 * - workspaceError(code, message, suggestedAction, details?)
 * - createDeliveryError(message, code, selector, delivery, suggestedAction)
 * - paginationError(code, message)
 * - failureCode(error, fallback) —— 只产出持久化诊断码，见 DIAGNOSTIC_ONLY_CODES
 * - setConnectionError(message, code?) —— 只产出连接诊断码，见 DIAGNOSTIC_ONLY_CODES
 */
const POSITIONAL_CODE_HELPERS: ReadonlyArray<{
  name: string
  codeArgIndex: number
  pathSuffix?: string
}> = [
  { name: 'createCodedError', codeArgIndex: 1 },
  { name: 'createToolError', codeArgIndex: 0 },
  { name: 'webmcpError', codeArgIndex: 1 },
  { name: 'sessionError', codeArgIndex: 1 },
  { name: 'webDriverError', codeArgIndex: 1 },
  { name: 'commandError', codeArgIndex: 1, pathSuffix: 'src/cli/commands/collect.ts' },
  { name: 'runError', codeArgIndex: 1 },
  { name: 'transferError', codeArgIndex: 1, pathSuffix: 'extension/background/file-transfer.ts' },
  { name: 'workspaceError', codeArgIndex: 0 },
  { name: 'createDeliveryError', codeArgIndex: 1 },
  { name: 'paginationError', codeArgIndex: 0 },
  { name: 'failureCode', codeArgIndex: 1 },
  { name: 'setConnectionError', codeArgIndex: 1 },
]

/**
 * 这 6 个码只出现在连接诊断 / 持久化诊断字段（如 lastErrorCode / lastPersistErrorCode），
 * 不作为命令失败响应的 code，没有「下一步动作」语义，因此不登记进 ERROR_ACTIONS。
 * 扫描器会在 failureCode / setConnectionError 的实参里看到它们，这里显式排除。
 */
const DIAGNOSTIC_ONLY_CODES = new Set([
  'SOCKET_CLOSED',
  'HEARTBEAT_SEND_FAILED',
  'HEARTBEAT_TIMEOUT',
  'STARTUP_ERROR',
  'PERSISTENCE_WRITE_FAILED',
  'PERSISTENCE_RESTORE_FAILED',
])

/**
 * 既有表里在 src/extension 找不到产出点的唯一条目：NOT_FOUND 只在测试里被构造，
 * 生产代码已不再产出。本波不允许改既有 85 条，所以只豁免反向检查、不删除。
 */
const KNOWN_UNREFERENCED_ACTIONS = new Set(['NOT_FOUND'])

interface SourceFile {
  path: string
  text: string
}

interface ConstantTable {
  scalar: Map<string, string>
  qualified: Map<string, string>
}

async function readSourceFiles(): Promise<SourceFile[]> {
  const paths: Array<{ relative: string; absolute: string }> = []
  const glob = new Bun.Glob('**/*.ts')
  for (const dir of SOURCE_DIRS) {
    const root = `${REPO_ROOT}/${dir}`
    for await (const file of glob.scan({ cwd: root })) {
      if (file.includes('node_modules')) continue
      const relative = `${dir}/${file.replaceAll('\\', '/')}`
      if (relative.endsWith('.generated.ts')) continue
      paths.push({ relative, absolute: `${root}/${file}` })
    }
  }
  return await Promise.all(
    paths.map(async ({ relative, absolute }) => ({
      path: relative,
      text: await Bun.file(absolute).text(),
    })),
  )
}

let sourceFilesPromise: Promise<SourceFile[]> | null = null

function loadSourceFiles(): Promise<SourceFile[]> {
  sourceFilesPromise ??= readSourceFiles()
  return sourceFilesPromise
}

/** 解析 `const NAME = 'VALUE'` 与 `const OBJ = { KEY: 'VALUE' } as const`，供 `code: NAME`/`code: OBJ.KEY` 取值。 */
function collectConstants(files: SourceFile[]): ConstantTable {
  const scalarCandidates = new Map<string, Set<string>>()
  const qualified = new Map<string, string>()
  for (const { text } of files) {
    for (const match of text.matchAll(
      /\bconst\s+([A-Z][A-Z0-9_]+)\s*(?::[^=\n]+)?=\s*'([A-Z][A-Z0-9_]+)'/g,
    )) {
      const name = match[1]!
      const values = scalarCandidates.get(name) ?? new Set<string>()
      values.add(match[2]!)
      scalarCandidates.set(name, values)
    }
    for (const match of text.matchAll(
      /\bconst\s+([A-Z][A-Z0-9_]+)\s*=\s*\{([^}]*)\}\s*(?:as const)?/gs,
    )) {
      const objectName = match[1]!
      for (const property of match[2]!.matchAll(/([A-Z][A-Z0-9_]+)\s*:\s*'([A-Z][A-Z0-9_]+)'/g)) {
        qualified.set(`${objectName}.${property[1]}`, property[2]!)
      }
    }
  }
  const scalar = new Map<string, string>()
  for (const [name, values] of scalarCandidates) {
    // 同名常量若在不同文件里取值不一致就不猜，宁可漏解析也不误报
    if (values.size === 1) scalar.set(name, [...values][0]!)
  }
  return { scalar, qualified }
}

/** 从 `code:` 后面的值表达式里取错误码：字符串字面量、常量标识符与 `OBJ.KEY` 常量。 */
function codesInExpression(expression: string, constants: ConstantTable): string[] {
  const codes: string[] = []
  for (const match of expression.matchAll(UPPER_CODE_LITERAL)) {
    codes.push(match[1] ?? match[2]!)
  }
  for (const match of expression.matchAll(/\b([A-Z][A-Z0-9_]*)\.([A-Z][A-Z0-9_]*)\b/g)) {
    const resolved = constants.qualified.get(`${match[1]}.${match[2]}`)
    if (resolved) codes.push(resolved)
  }
  for (const match of expression.matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)) {
    const name = match[1]!
    const index = match.index ?? 0
    // 成员访问里的名字不当独立常量解析（OBJ.KEY 已由上面的 qualified 分支处理）
    if (expression[index - 1] === '.' || expression[index + name.length] === '.') continue
    const resolved = constants.scalar.get(name)
    if (resolved) codes.push(resolved)
  }
  return codes
}

/**
 * 读取赋值右侧/冒号后的值表达式，用于同时覆盖字面量、类型联合（`'A' | 'B'`）、
 * 三元与 `err.code || 'FALLBACK'` 形态；在顶层逗号/分号/换行处结束。
 */
function readValueExpression(text: string, start: number): string {
  let i = start
  while (i < text.length && /\s/.test(text[i]!)) i += 1
  const begin = i
  let parens = 0
  let brackets = 0
  let braces = 0
  let quote: string | null = null
  let escaped = false
  for (; i < text.length; i += 1) {
    const ch = text[i]!
    const next = text[i + 1]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '/') {
      const lineEnd = text.indexOf('\n', i)
      if (lineEnd < 0) return text.slice(begin, i)
      i = lineEnd - 1
      continue
    }
    if (ch === '/' && next === '*') {
      const commentEnd = text.indexOf('*/', i + 2)
      if (commentEnd < 0) return text.slice(begin, i)
      i = commentEnd + 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      parens += 1
      continue
    }
    if (ch === ')') {
      if (parens === 0 && brackets === 0 && braces === 0) break
      parens = Math.max(0, parens - 1)
      continue
    }
    if (ch === '[') {
      brackets += 1
      continue
    }
    if (ch === ']') {
      if (brackets === 0 && parens === 0 && braces === 0) break
      brackets = Math.max(0, brackets - 1)
      continue
    }
    if (ch === '{') {
      braces += 1
      continue
    }
    if (ch === '}') {
      if (braces === 0 && parens === 0 && brackets === 0) break
      braces = Math.max(0, braces - 1)
      continue
    }
    if (parens !== 0 || brackets !== 0 || braces !== 0) continue
    if (ch === ',' || ch === ';') break
    if (ch === '\n') {
      let prev = i - 1
      while (prev >= begin && /[ \t\r]/.test(text[prev]!)) prev -= 1
      const prevChar = prev >= begin ? text[prev]! : ''
      let nextIndex = i + 1
      while (nextIndex < text.length && /\s/.test(text[nextIndex]!)) nextIndex += 1
      const nextChar = text[nextIndex]
      const continuesBefore =
        prevChar === '|' ||
        prevChar === '&' ||
        prevChar === '?' ||
        prevChar === ':' ||
        prevChar === '.'
      const continuesAfter =
        nextChar === '?' ||
        nextChar === ':' ||
        nextChar === '|' ||
        nextChar === '&' ||
        nextChar === '.'
      if (!continuesBefore && !continuesAfter) break
    }
  }
  return text.slice(begin, i)
}

/** 解析一次函数调用的顶层实参（跳过字符串/注释/嵌套括号里的逗号）。 */
function readCallArguments(text: string, openParen: number): string[] {
  const args: string[] = []
  let argStart = openParen + 1
  let parens = 0
  let brackets = 0
  let braces = 0
  let quote: string | null = null
  let escaped = false
  for (let i = openParen + 1; i < text.length; i += 1) {
    const ch = text[i]!
    const next = text[i + 1]
    if (quote !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '/') {
      const lineEnd = text.indexOf('\n', i)
      if (lineEnd < 0) break
      i = lineEnd - 1
      continue
    }
    if (ch === '/' && next === '*') {
      const commentEnd = text.indexOf('*/', i + 2)
      if (commentEnd < 0) break
      i = commentEnd + 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '(') {
      parens += 1
      continue
    }
    if (ch === ')') {
      if (parens === 0 && brackets === 0 && braces === 0) {
        args.push(text.slice(argStart, i))
        return args
      }
      parens = Math.max(0, parens - 1)
      continue
    }
    if (ch === '[') {
      brackets += 1
      continue
    }
    if (ch === ']') {
      brackets = Math.max(0, brackets - 1)
      continue
    }
    if (ch === '{') {
      braces += 1
      continue
    }
    if (ch === '}') {
      braces = Math.max(0, braces - 1)
      continue
    }
    if (ch === ',' && parens === 0 && brackets === 0 && braces === 0) {
      args.push(text.slice(argStart, i))
      argStart = i + 1
    }
  }
  return args
}

async function scanSourceCodes(): Promise<string[]> {
  const files = await loadSourceFiles()
  const constants = collectConstants(files)
  const codes = new Set<string>()
  const add = (code: string): void => {
    if (!DIAGNOSTIC_ONLY_CODES.has(code)) codes.add(code)
  }
  const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const { path, text } of files) {
    for (const match of text.matchAll(CODE_ASSIGNMENT)) {
      const expression = readValueExpression(text, (match.index ?? 0) + match[0].length)
      for (const code of codesInExpression(expression, constants)) add(code)
    }
    for (const helper of POSITIONAL_CODE_HELPERS) {
      if (helper.pathSuffix && !path.endsWith(helper.pathSuffix)) continue
      const callPattern = new RegExp(`(?<![\\w$.])${escapeRegExp(helper.name)}\\s*\\(`, 'g')
      for (const match of text.matchAll(callPattern)) {
        const openParen = (match.index ?? 0) + match[0].length - 1
        const codeArg = readCallArguments(text, openParen)[helper.codeArgIndex]
        if (!codeArg) continue
        for (const code of codesInExpression(codeArg, constants)) add(code)
      }
    }
  }
  return [...codes].sort()
}

let sourceCodesPromise: Promise<string[]> | null = null

function collectSourceCodes(): Promise<string[]> {
  sourceCodesPromise ??= scanSourceCodes()
  return sourceCodesPromise
}

describe('error action table', () => {
  test('every statically assigned error code has a next step', async () => {
    // 新增错误码却忘了给动作时，这条会失败——这正是"单一事实来源"要挡住的漂移
    const missing = (await collectSourceCodes()).filter((code) => !(code in ERROR_ACTIONS))
    if (missing.length > 0) {
      // 直接点名缺失的码，而不是只说"缺了 N 个"
      throw new Error(`ERROR_ACTIONS is missing next steps for: ${missing.join(', ')}`)
    }
    expect(missing).toEqual([])
  })

  test('connection and persistence diagnostics codes stay out of the error action table', () => {
    // 这些码只写入诊断字段，不能作为命令失败响应的 code，也不该被凑数登记
    for (const code of DIAGNOSTIC_ONLY_CODES) {
      expect(code in ERROR_ACTIONS).toBe(false)
    }
  })

  test('every registered error action code is still used by production source', async () => {
    const literals = new Set<string>()
    for (const file of await loadSourceFiles()) {
      if (file.path === 'src/core/error-actions.ts') continue
      for (const match of file.text.matchAll(UPPER_CODE_LITERAL)) {
        literals.add(match[1] ?? match[2]!)
      }
    }
    const unused = Object.keys(ERROR_ACTIONS)
      .filter((code) => !KNOWN_UNREFERENCED_ACTIONS.has(code) && !literals.has(code))
      .sort()
    if (unused.length > 0) {
      throw new Error(`ERROR_ACTIONS entries no longer referenced by source: ${unused.join(', ')}`)
    }
    expect(unused).toEqual([])
  })

  test('describes known codes and falls back generically for unknown ones', () => {
    expect(describeErrorCode('STALE_ELEMENT_REF')?.action).toContain('snapshot')
    expect(describeErrorCode('MODAL_OPEN')?.action).toContain('dialog')
    expect(describeErrorCode('SOME_FUTURE_CODE')).toMatchObject({ retryable: false })
    expect(describeErrorCode('SOME_FUTURE_CODE')?.action).toContain('status')
    expect(describeErrorCode(null)).toBeNull()
    expect(describeErrorCode('')).toBeNull()
  })

  test('marks genuinely retryable failures so callers do not treat them as fatal', () => {
    expect(describeErrorCode('PLAYWRIGHT_SCRIPT_TIMEOUT')?.retryable).toBe(true)
    // 命令级 deadline 超时结果未知，绝不能自动重放
    expect(describeErrorCode('COMMAND_DEADLINE_EXCEEDED')?.retryable).toBe(false)
    expect(describeErrorCode('COMMAND_DEADLINE_EXCEEDED')?.action).toContain('command status')
    expect(describeErrorCode('EXTENSION_DISCONNECTED')?.retryable).toBe(true)
    expect(describeErrorCode('DEBUGGER_DOMAIN_INIT_FAILED')?.retryable).toBe(true)
    expect(describeErrorCode('INIT_SCRIPT_REPLAY_FAILED')?.retryable).toBe(true)
    expect(describeErrorCode('STALE_TAB_HANDLE')?.retryable).toBe(false)
    expect(describeErrorCode('COMMAND_EXECUTION_UNKNOWN')?.retryable).toBe(false)
    expect(describeErrorCode('DOWNLOAD_INVALID_STATE')?.action).toContain('canResume')
    expect(describeErrorCode('DOWNLOAD_FILE_ERROR')?.action).toContain('exists')
  })

  test('registers VIDEO_TAB_NOT_INVOKED as retryable with a click-the-extension-icon next step', () => {
    // 该错误在录制开始前抛出：用户点一次扩展图标后重试即可，所以 retryable=true；
    // 文案必须给出「在目标标签页点击扩展图标」这个唯一可行动作，而不是透传 Chromium 原文。
    const entry = describeErrorCode('VIDEO_TAB_NOT_INVOKED')
    expect(entry).not.toBeNull()
    expect(entry?.retryable).toBe(true)
    expect(entry?.action).toContain('toolbar icon')
    expect(entry?.action).toContain('activeTab')
    expect(entry?.action).toContain('retry')
    expect(ERROR_ACTIONS.VIDEO_TAB_NOT_INVOKED).toBeDefined()
  })

  test('keeps COMMAND_TIMEOUT as a non-retryable legacy alias aligned with COMMAND_DEADLINE_EXCEEDED', () => {
    const legacy = describeErrorCode('COMMAND_TIMEOUT')
    const deadline = describeErrorCode('COMMAND_DEADLINE_EXCEEDED')
    expect(legacy).not.toBeNull()
    expect(legacy?.retryable).toBe(false)
    expect(legacy?.action).toBe(deadline?.action)
    expect(legacy?.action).toContain('command status')
  })

  test('production code no longer emits the legacy COMMAND_TIMEOUT code', async () => {
    // 静态扫描只能识别直接字面量赋值；命令级 deadline 码通过常量工厂产出，由 runtime/queue 测试锁定。
    const codes = await collectSourceCodes()
    expect(codes).toContain('PLAYWRIGHT_SCRIPT_TIMEOUT')
    expect(codes).not.toContain('COMMAND_TIMEOUT')
  })

  test('registers EVAL_RESULT_UNSERIALIZABLE as non-retryable with primitive/JSON.stringify guidance', () => {
    // eval 返回值无法安全序列化：脚本已执行过，原样重跑只会得到同样结果，不能自动重放；
    // 下一步必须给出可执行的收窄方式，而不是让 agent 换框架或盲目重试。
    const entry = describeErrorCode('EVAL_RESULT_UNSERIALIZABLE')
    expect(entry).not.toBeNull()
    expect(entry?.retryable).toBe(false)
    expect(entry?.action).toMatch(/primitives?/)
    expect(entry?.action).toContain('JSON.stringify')
    expect(entry?.action).toContain('do not replay')
  })

  test('registers EVAL_RESULT_TOO_COMPLEX as non-retryable and keeps the three eval result failures separate', () => {
    // 三类 eval 结果失败语义分开：不可序列化 / 过大 / 结构过于复杂；
    // 结构过于复杂的值本身可序列化，文案不能把用户带偏成「返回值坏了」，也不能自动重放。
    const tooComplex = describeErrorCode('EVAL_RESULT_TOO_COMPLEX')
    expect(tooComplex).not.toBeNull()
    expect(tooComplex?.retryable).toBe(false)
    expect(tooComplex?.action).toContain('JSON-serializable')
    expect(tooComplex?.action).toContain('do not replay')
    expect(tooComplex?.action).toContain('--offset/--limit')
    expect(ERROR_ACTIONS.EVAL_RESULT_TOO_COMPLEX).toBeDefined()

    const unserializable = describeErrorCode('EVAL_RESULT_UNSERIALIZABLE')
    expect(unserializable?.action).toContain('circular reference')
    expect(unserializable?.action).toContain('BigInt')
    expect(unserializable?.action).not.toContain('depth')
    expect(unserializable?.action).not.toContain('size')

    const tooLarge = describeErrorCode('EVAL_RESULT_TOO_LARGE')
    expect(tooLarge?.retryable).toBe(false)
    expect(tooLarge?.action).toContain('--max-result-bytes')
    expect(tooLarge?.action).not.toContain('circular')
  })
})
