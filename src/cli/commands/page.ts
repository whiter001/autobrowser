import type { Stats } from 'node:fs'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isRecord } from '../client.js'
import { createToolError } from '../../core/tool-error.js'
import { stripBom } from '../../core/text.js'
import { DEFAULT_WAIT_STATE } from '../../core/wait.js'
import {
  FEED_DEDUPE_OPTIONS,
  FEED_DEFAULT_DEDUPE,
  FEED_DEFAULT_LIMIT,
  FEED_DEFAULT_MAX_SCROLLS,
  FEED_DEFAULT_PAUSE_MS,
  FEED_DEFAULT_SELECTOR,
  FEED_DEFAULT_STALL_ROUNDS,
  type FeedDedupeStrategy,
} from '../../core/feed.js'
import {
  parseConsoleArgs,
  parseNumberArg,
  parsePdfArgs,
  parseOptionalNumberArg,
  parseScreenshotArgs,
  parseSearchArgs,
  parseSnapshotArgs,
  parseTimeoutOption,
  parseWaitArgs,
  isValidWaitUntil,
} from '../parse.js'
import { CLI_ERROR_CODES, CliUsageError } from '../cli-error.js'
import { buildSnapshotJsonl } from '../snapshot-export.js'
import { buildSnapshotFieldJsonl, type SnapshotFieldSelection } from '../snapshot-structure.js'
import { resolveEvalOutputPath, writeEvalResultToFile } from '../eval-output.js'
import { getCommandActions, isCommandAction } from './actions.js'
import {
  createActionCommand,
  createNoArgRequestCommand,
  createSingleArgRequestCommand,
  helpRequested,
  helpRequestedIn,
  parseOrThrow,
  readAllowedArg,
  requestAndWrite,
  resolveCommandAction,
  runActionCommand,
  throwCommandError,
  writeFailedResult,
  writeJsonlOutput,
} from './shared.js'
import type { CommandContext, CommandHandler, CommandRegistry } from './types.js'

function commandNeedsSelector(attr: string): boolean {
  return !['title', 'url', 'cdp-url'].includes(attr)
}

function parseFeedArgs(rest: string[]): {
  selector: string
  limit: number
  dedupe: FeedDedupeStrategy
  maxScrolls: number
  pauseMs: number
  stallRounds: number
} {
  let selector = FEED_DEFAULT_SELECTOR
  let limit = FEED_DEFAULT_LIMIT
  let dedupe: FeedDedupeStrategy = FEED_DEFAULT_DEDUPE
  let maxScrolls = FEED_DEFAULT_MAX_SCROLLS
  let pauseMs = FEED_DEFAULT_PAUSE_MS
  let stallRounds = FEED_DEFAULT_STALL_ROUNDS

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--selector') {
      const rawSelector = rest[index + 1]
      if (rawSelector === undefined) {
        throw new Error('missing selector value')
      }

      selector = rawSelector.trim() || FEED_DEFAULT_SELECTOR
      index += 1
      continue
    }

    if (value === '--limit') {
      const rawLimit = rest[index + 1]
      if (rawLimit === undefined) {
        throw new Error('missing limit value')
      }

      const parsedLimit = Number(rawLimit)
      if (!Number.isInteger(parsedLimit) || parsedLimit < 0) {
        throw new Error('limit must be a non-negative integer')
      }

      limit = parsedLimit
      index += 1
      continue
    }

    if (value === '--dedupe') {
      const rawDedupe = rest[index + 1]
      if (rawDedupe === undefined) {
        throw new Error('missing dedupe value')
      }

      if (!FEED_DEDUPE_OPTIONS.includes(rawDedupe as FeedDedupeStrategy)) {
        throw new Error('dedupe must be url, text, or none')
      }

      dedupe = rawDedupe as FeedDedupeStrategy
      index += 1
      continue
    }

    if (value === '--max-scrolls') {
      const rawMaxScrolls = rest[index + 1]
      if (rawMaxScrolls === undefined) {
        throw new Error('missing max-scrolls value')
      }

      const parsedMaxScrolls = Number(rawMaxScrolls)
      if (!Number.isInteger(parsedMaxScrolls) || parsedMaxScrolls < 0) {
        throw new Error('max-scrolls must be a non-negative integer')
      }

      maxScrolls = parsedMaxScrolls
      index += 1
      continue
    }

    if (value === '--pause-ms') {
      const rawPauseMs = rest[index + 1]
      if (rawPauseMs === undefined) {
        throw new Error('missing pause-ms value')
      }

      const parsedPauseMs = Number(rawPauseMs)
      if (!Number.isInteger(parsedPauseMs) || parsedPauseMs < 0) {
        throw new Error('pause-ms must be a non-negative integer')
      }

      pauseMs = parsedPauseMs
      index += 1
      continue
    }

    if (value === '--stall-rounds') {
      const rawStallRounds = rest[index + 1]
      if (rawStallRounds === undefined) {
        throw new Error('missing stall-rounds value')
      }

      const parsedStallRounds = Number(rawStallRounds)
      if (!Number.isInteger(parsedStallRounds) || parsedStallRounds < 0) {
        throw new Error('stall-rounds must be a non-negative integer')
      }

      stallRounds = parsedStallRounds
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported feed option: ${value}`)
    }

    if (selector === FEED_DEFAULT_SELECTOR) {
      selector = value
      continue
    }

    throw new Error(`unexpected extra argument for feed: ${value}`)
  }

  return {
    selector,
    limit,
    dedupe,
    maxScrolls,
    pauseMs,
    stallRounds,
  }
}

async function resolveSnapshotExportPath(outputPath: string | null): Promise<string> {
  if (outputPath) {
    return outputPath
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-snapshot-'))
  return path.join(tempDir, `snapshot-${Date.now()}.jsonl`)
}

function parseSnapshotFieldSelectors(rest: string[]): {
  outputPath: string | null
  selection: SnapshotFieldSelection
} {
  const selection: SnapshotFieldSelection = { fields: [] }
  let outputPath: string | null = null

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--field') {
      const rawField = rest[index + 1]
      if (rawField === undefined) {
        throw new Error('missing field value')
      }

      selection.fields.push(
        ...rawField
          .split(',')
          .map((field) => field.trim())
          .filter(Boolean),
      )
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new Error(`unsupported snapshot extract option: ${value}`)
    }

    if (!outputPath) {
      outputPath = value
      continue
    }

    throw new Error(`unexpected extra argument for snapshot extract: ${value}`)
  }

  return { outputPath, selection }
}

// 从 eval 参数里抽走执行选项，其余原样交给 resolveEvalScript 当脚本内容
function extractEvalOptions(rest: string[]): {
  scriptRest: string[]
  timeoutMs?: number | undefined
  element?: string | undefined
  maxResultBytes?: number | undefined
  outputPath?: string | undefined
  evalArgs?: Record<string, unknown> | undefined
  offset?: number | undefined
  limit?: number | undefined
  /** 期望的脚本文件 mtime（epoch 毫秒），用于防 `--file` 静默执行被外部工具拒绝写入的旧脚本 */
  fileMtimeMs?: number | undefined
  /** 脚本文件 mtime 距当前时间的最大允许年龄（毫秒） */
  fileMaxAgeMs?: number | undefined
} {
  const scriptRest: string[] = []
  let timeoutMs: number | undefined
  let element: string | undefined
  let maxResultBytes: number | undefined
  let outputPath: string | undefined
  let evalArgs: Record<string, unknown> | undefined
  let argsJsonUsed = false
  let offset: number | undefined
  let limit: number | undefined
  let fileMtimeMs: number | undefined
  let fileMaxAgeMs: number | undefined

  // 接受 epoch 毫秒数字或 ISO 8601 字符串；Date.parse 会把纯数字当成年份解析，所以数字必须先单独识别。
  const parseFileMtime = (raw: string): number => {
    const trimmed = raw.trim()
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric)) return numeric
    }
    const parsed = Date.parse(trimmed)
    if (!Number.isNaN(parsed)) return parsed
    throw new Error(
      `invalid --file-mtime value: ${JSON.stringify(raw)} (expected ISO 8601 time or epoch milliseconds)`,
    )
  }

  const setEvalArg = (key: string, value: unknown) => {
    if (!key) {
      throw new Error('invalid --arg: key must be non-empty (expected key=value)')
    }
    if (key.includes('.')) {
      throw new Error(`invalid --arg key ${JSON.stringify(key)}: keys must not contain "."`)
    }
    if (evalArgs && key in evalArgs) {
      throw new Error(`duplicate --arg key: ${key}`)
    }
    evalArgs = { ...evalArgs, [key]: value }
  }

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    // --timeout 是 --timeout-ms 的兼容别名；重复出现（同名或跨名）按用法错误拒绝，
    // 避免脚本里两个超时互相覆盖却静默生效。
    const timeoutOption = parseTimeoutOption(rest, index, { current: timeoutMs })
    if (timeoutOption.kind === 'duplicate') {
      throw new Error('duplicate eval timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      timeoutMs = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }
    if (value === '--max-result-bytes') {
      maxResultBytes = parseNumberArg(rest[index + 1], 'max result bytes', {
        min: 1,
        integer: true,
      })
      index += 1
      continue
    }
    if (value === '--arg') {
      const pair = rest[index + 1]
      if (pair === undefined) {
        throw new Error('missing value for --arg')
      }
      if (argsJsonUsed) {
        throw new Error('--arg and --args-json cannot be combined')
      }
      const separator = pair.indexOf('=')
      if (separator < 0) {
        throw new Error(`invalid --arg ${JSON.stringify(pair)}: expected key=value`)
      }
      setEvalArg(pair.slice(0, separator), pair.slice(separator + 1))
      index += 1
      continue
    }
    if (value === '--args-json') {
      const raw = rest[index + 1]
      if (raw === undefined) {
        throw new Error('missing value for --args-json')
      }
      if (argsJsonUsed) {
        throw new Error('duplicate --args-json option')
      }
      if (evalArgs) {
        throw new Error('--arg and --args-json cannot be combined')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`invalid --args-json: expected a JSON object`)
      }
      if (!isRecord(parsed) || Array.isArray(parsed)) {
        throw new Error('invalid --args-json: expected a JSON object')
      }
      for (const key of Object.keys(parsed)) {
        if (!key) {
          throw new Error('invalid --args-json: keys must be non-empty')
        }
        if (key.includes('.')) {
          throw new Error(
            `invalid --args-json key ${JSON.stringify(key)}: keys must not contain "."`,
          )
        }
      }
      evalArgs = parsed
      argsJsonUsed = true
      index += 1
      continue
    }
    if (value === '--offset') {
      offset = parseNumberArg(rest[index + 1], 'offset', { min: 0, integer: true })
      index += 1
      continue
    }
    if (value === '--limit') {
      limit = parseNumberArg(rest[index + 1], 'limit', { min: 1, integer: true })
      index += 1
      continue
    }
    if (value === '--output') {
      const output = rest[index + 1]
      if (output === undefined || !output.trim()) {
        throw new Error('missing value for --output')
      }
      outputPath = output
      index += 1
      continue
    }
    if (value === '--element') {
      element = rest[index + 1]
      if (!element) throw new Error('missing value for --element')
      index += 1
      continue
    }
    if (value === '--file-mtime') {
      if (fileMtimeMs !== undefined) {
        throw new Error('duplicate option: --file-mtime')
      }
      const raw = rest[index + 1]
      if (raw === undefined || !raw.trim()) {
        throw new Error('missing value for --file-mtime')
      }
      fileMtimeMs = parseFileMtime(raw)
      index += 1
      continue
    }
    if (value === '--file-max-age-ms') {
      if (fileMaxAgeMs !== undefined) {
        throw new Error('duplicate option: --file-max-age-ms')
      }
      const raw = rest[index + 1]
      if (raw === undefined || !raw.trim()) {
        throw new Error('missing value for --file-max-age-ms')
      }
      fileMaxAgeMs = parseNumberArg(raw, 'file max age ms', { min: 1, integer: true })
      index += 1
      continue
    }
    if (value === '--expr') {
      const script = rest[index + 1]
      if (script === undefined) {
        throw new Error('missing value for --expr')
      }
      scriptRest.push(script)
      index += 1
      continue
    }
    scriptRest.push(value)
  }

  return {
    scriptRest,
    timeoutMs,
    element,
    maxResultBytes,
    outputPath,
    evalArgs,
    offset,
    limit,
    fileMtimeMs,
    fileMaxAgeMs,
  }
}

async function handleEval(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['eval'])) {
    return 0
  }

  const {
    scriptRest,
    timeoutMs,
    element,
    maxResultBytes,
    outputPath,
    evalArgs,
    offset,
    limit,
    fileMtimeMs,
    fileMaxAgeMs,
  } = parseOrThrow(() => extractEvalOptions(rest))
  const fileFlag = context.flags.file
  const fileFlagPath = typeof fileFlag === 'string' && fileFlag.length > 0 ? fileFlag : null
  const freshnessCheckRequested = fileMtimeMs !== undefined || fileMaxAgeMs !== undefined
  if (freshnessCheckRequested && fileFlagPath === null) {
    throw new CliUsageError(
      fileMtimeMs !== undefined
        ? '--file-mtime requires --file'
        : '--file-max-age-ms requires --file',
    )
  }

  const script = await context.resolveEvalScript(scriptRest)
  // `eval --file` 读到的文件可能不是用户刚写入的版本（写盘被拒绝时会静默跑旧文件）。
  // 贴近读取时机记录路径、mtime、字节数与文件年龄回显到 result.meta，方便核对实际执行的脚本；
  // stat 失败或显式给出的 --file-mtime/--file-max-age-ms 不匹配时，直接拒绝发送 eval 请求。
  let scriptFile: { path: string; mtime: string; size: number; ageMs: number } | null = null
  if (fileFlagPath !== null) {
    let fileStat: Stats | null = null
    try {
      fileStat = await stat(fileFlagPath)
    } catch (error) {
      // stat 失败就拿不到实际执行的脚本版本，无法核对/回显，直接拒绝发送 eval。
      throw new CliUsageError(
        `failed to stat eval script file ${fileFlagPath}: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: CLI_ERROR_CODES.FAILED,
          details: { path: path.resolve(fileFlagPath) },
        },
      )
    }

    if (fileStat !== null) {
      const nowMs = Date.now()
      const actualAgeMs = Math.max(0, Math.round(nowMs - fileStat.mtimeMs))
      scriptFile = {
        path: path.resolve(fileFlagPath),
        mtime: fileStat.mtime.toISOString(),
        size: fileStat.size,
        ageMs: actualAgeMs,
      }

      const staleAction =
        'Verify the script file was actually written to disk (some tools reject writes and leave the old version), then rerun eval with an updated --file-mtime or --file-max-age-ms expectation.'
      // 2ms 容差：文件系统时间戳精度与 Date/ISO 序列化往返可能带来微小误差。
      if (fileMtimeMs !== undefined && Math.abs(fileStat.mtimeMs - fileMtimeMs) > 2) {
        const expectedMtime = new Date(fileMtimeMs).toISOString()
        const actualMtime = fileStat.mtime.toISOString()
        throw createToolError(
          'SCRIPT_FILE_STALE',
          `eval script file mtime does not match --file-mtime: expected ${expectedMtime}, actual ${actualMtime}`,
          {
            details: {
              path: path.resolve(fileFlagPath),
              expectedMtime,
              actualMtime,
              actualSize: fileStat.size,
            },
            suggestedAction: staleAction,
          },
        )
      }

      if (fileMaxAgeMs !== undefined && nowMs - fileStat.mtimeMs > fileMaxAgeMs) {
        const actualMtime = fileStat.mtime.toISOString()
        throw createToolError(
          'SCRIPT_FILE_STALE',
          `eval script file is older than --file-max-age-ms: age ${actualAgeMs}ms exceeds ${fileMaxAgeMs}ms`,
          {
            details: {
              path: path.resolve(fileFlagPath),
              maxAgeMs: fileMaxAgeMs,
              actualAgeMs,
              actualMtime,
            },
            suggestedAction: staleAction,
          },
        )
      }
    }
  }
  const args: Record<string, unknown> = { script }
  if (timeoutMs !== undefined) {
    args.timeoutMs = timeoutMs
  }
  if (element !== undefined) args.element = element
  if (maxResultBytes !== undefined) args.maxResultBytes = maxResultBytes
  if (evalArgs !== undefined) args.args = evalArgs
  if (offset !== undefined) args.offset = offset
  if (limit !== undefined) args.limit = limit
  if (outputPath !== undefined) {
    // 落盘时默认 detailed：concise 的 32KiB 上限会让一次正文抓取就失败，
    // 而文件本来就是为了承接 stdout 装不下的大结果。显式 --response-format
    // 和 --max-result-bytes 仍然按用户选择生效（后者在扩展侧优先级更高）。
    if (!context.flags.responseFormatExplicitlySet) {
      args.responseFormat = 'detailed'
    }
  }
  // --output 是客户端侧落盘选项，不发给 relay/扩展；解析也在发送前完成。
  const resolvedOutputPath = outputPath !== undefined ? resolveEvalOutputPath(outputPath) : null
  const payload = await context.requestCommand(context.flags.server, 'eval', args)
  if (scriptFile && payload.ok === true && isRecord(payload.result)) {
    // 只改对象结果：原始值 result 保持类型不变，避免把标量包装成对象破坏调用方预期。
    const existingMeta = isRecord(payload.result.meta) ? payload.result.meta : {}
    payload.result = {
      ...payload.result,
      meta: { ...existingMeta, scriptFile },
    }
  }
  if (resolvedOutputPath === null) {
    context.writeResult(payload)
    return 0
  }

  context.writeResult(
    await writeEvalResultToFile(
      payload,
      resolvedOutputPath,
      scriptFile ? { scriptFile } : undefined,
    ),
  )
  return 0
}

async function handleRun(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['run'])) return 0
  if (context.flags.frame) {
    return throwCommandError(
      'run does not accept --frame; use page.frames() or page.frameLocator() in the script',
    )
  }

  let filePath: string | null = null
  let timeoutMs: number | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!
    // --timeout 是 --timeout-ms 的兼容别名，重复使用同样视为参数冲突
    const timeoutOption = parseTimeoutOption(rest, index, { current: timeoutMs })
    if (timeoutOption.kind === 'duplicate') {
      return throwCommandError('duplicate run timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      timeoutMs = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }
    if (value.startsWith('--')) return throwCommandError(`unsupported run option: ${value}`)
    if (filePath) return throwCommandError(`unexpected extra argument for run: ${value}`)
    filePath = value
  }
  if (filePath && (context.flags.file || context.flags.stdin || context.flags.base64)) {
    return throwCommandError(
      'run accepts either a positional file or --file/--stdin/--base64, not both',
    )
  }
  const source = filePath
    ? stripBom(await readFile(filePath, 'utf8'))
    : await context.resolveEvalScript([])
  if (!source.trim()) return throwCommandError('missing Playwright script source')
  await requestAndWrite(context, 'run', {
    source,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  return 0
}

async function handleCdp(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['cdp'])) return 0
  // --allow-domain-disable 是 cdp 专用 opt-out，不进全局 flag 元数据；在首个 `--` 之前识别并剔除，
  // `--` 及之后的 token 保留原地当字面量传给 method/params，维持原有 `--` 字面量约定。
  let allowDomainDisable = false
  const tokens: string[] = []
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--') {
      tokens.push(...rest.slice(index))
      break
    }
    if (token === '--allow-domain-disable') {
      allowDomainDisable = true
      continue
    }
    tokens.push(token)
  }
  const method = tokens[0]
  if (!method) return throwCommandError('missing CDP method')
  let paramsText = '{}'
  if (tokens[1] === '--params') {
    if (!tokens[2]) return throwCommandError('missing value for --params')
    if (tokens.length > 3)
      return throwCommandError(`unexpected extra argument for cdp: ${tokens[3]}`)
    paramsText = tokens[2]
  } else {
    paramsText = tokens.slice(1).join(' ') || '{}'
  }
  const params = parseOrThrow(() => JSON.parse(paramsText) as unknown)
  if (!isRecord(params) || Array.isArray(params))
    return throwCommandError('CDP params must be a JSON object')
  await requestAndWrite(context, 'cdp', {
    method,
    params,
    ...(allowDomainDisable ? { allowDomainDisable: true } : {}),
  })
  return 0
}

async function handleScript(rest: string[], context: CommandContext): Promise<number | void> {
  const action = readAllowedArg(rest[0], context, ['script'], getCommandActions('script'))
  if (!action) {
    return 0
  }

  if (action === 'add') {
    // --global 是 add 的作用域开关，必须先剥掉，否则会被当成脚本源码的一部分
    let globalScope = false
    const scriptArgs: string[] = []
    for (const token of rest.slice(1)) {
      if (token === '--global') {
        globalScope = true
        continue
      }
      scriptArgs.push(token)
    }
    if (helpRequested(scriptArgs[0], context, ['script', 'add'])) {
      return 0
    }

    // 二者语义冲突：静默忽略 --tab 会让调用方以为只注册了某个 tab，实际是全量注入
    if (globalScope && context.flags.tab) {
      return throwCommandError(
        'script add cannot combine --global with --tab: --global registers on every attached and future tab',
      )
    }

    // 源码输入与 eval 完全同一条管线：位置参数、--file、--stdin、--base64
    const source = (await context.resolveEvalScript(scriptArgs)).trim()
    if (!source) {
      return throwCommandError('missing script source')
    }

    // 根级 --tab 由通用管线按 (command, action) 目标能力注入；--global 已在上方与 --tab 互斥
    await requestAndWrite(context, 'script', {
      action: 'add',
      source,
      ...(globalScope ? { global: true } : {}),
    })
    return 0
  }

  if (action === 'list') {
    await requestAndWrite(context, 'script', { action: 'list' })
    return 0
  }

  const target = rest[1]
  if (helpRequested(target, context, ['script', 'remove'])) {
    return 0
  }

  if (target === '--all' || target === 'all') {
    await requestAndWrite(context, 'script', { action: 'remove', all: true })
    return 0
  }

  if (!target) {
    return context.writeHelp(['script', 'remove'])
  }

  await requestAndWrite(context, 'script', { action: 'remove', id: target })
  return 0
}

async function handleSnapshot(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['snapshot'])) {
    return 0
  }

  // export / extract 是 CLI 本地的子命令；其余 token 是选择器，走普通 snapshot。
  // switch 分支集合就是 snapshot 的实现面，测试会拿它和 action 表核对。
  const snapshotAction = rest[0]
  switch (snapshotAction) {
    case 'export': {
      if (helpRequested(rest[1], context, ['snapshot', 'export'])) {
        return 0
      }

      const outputPath = await resolveSnapshotExportPath(rest[1] || null)
      // 导出要还原完整快照记录（text/buttons/headings/坐标），不能被默认 concise 投影裁剪。
      const payload = await context.requestCommand(context.flags.server, 'snapshot', {
        includeAllFields: true,
      })

      if (payload.ok === false) return writeFailedResult(payload, context)

      const snapshot = isRecord(payload.result) ? (payload.result as Record<string, unknown>) : null
      if (!snapshot) {
        return throwCommandError('snapshot export requires a structured snapshot result')
      }

      const { content, recordCount } = buildSnapshotJsonl(snapshot)
      await writeFile(outputPath, content, 'utf8')
      return writeJsonlOutput(context, outputPath, recordCount)
    }

    case 'extract': {
      if (helpRequested(rest[1], context, ['snapshot', 'extract'])) {
        return 0
      }

      const parsedExtractArgs = parseOrThrow(() => parseSnapshotFieldSelectors(rest.slice(1)))

      const resolvedOutputPath = await resolveSnapshotExportPath(parsedExtractArgs.outputPath)
      // 字段提取同样基于完整快照字段，默认 concise 投影会让 fields.* 缺项。
      const payload = await context.requestCommand(context.flags.server, 'snapshot', {
        includeAllFields: true,
      })

      if (payload.ok === false) return writeFailedResult(payload, context)

      const snapshot = isRecord(payload.result) ? (payload.result as Record<string, unknown>) : null
      if (!snapshot) {
        return throwCommandError('snapshot extract requires a structured snapshot result')
      }

      const { content, recordCount } = buildSnapshotFieldJsonl(
        snapshot,
        parsedExtractArgs.selection,
      )
      await writeFile(resolvedOutputPath, content, 'utf8')
      return writeJsonlOutput(context, resolvedOutputPath, recordCount)
    }
    default: {
      // 表里声明了 action 但还没有实现分支：必须报错，不能静默当成普通 snapshot。
      if (isCommandAction('snapshot', snapshotAction)) {
        return throwCommandError(`unsupported snapshot action: ${snapshotAction}`)
      }
      break
    }
  }

  const snapshotTarget = parseOrThrow(() => parseSnapshotArgs(rest))

  const payload = await context.requestCommand(context.flags.server, 'snapshot', {
    ...(snapshotTarget.target ? { selector: snapshotTarget.target } : {}),
    ...(snapshotTarget.roles && snapshotTarget.roles.length > 0
      ? { roles: snapshotTarget.roles }
      : {}),
    ...(snapshotTarget.changed ? { changed: true } : {}),
    ...(snapshotTarget.includeText ? { includeText: true } : {}),
    ...(snapshotTarget.limit !== undefined ? { limit: snapshotTarget.limit } : {}),
  })
  context.writeResult(payload)
  return 0
}

async function handleSearch(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['search'])) {
    return 0
  }

  const searchArgs = parseOrThrow(() =>
    parseSearchArgs(rest, context.flags.responseFormat === 'concise' ? 10 : 20),
  )

  return await runActionCommand(context, 'search', searchArgs)
}

async function handleFeed(rest: string[], context: CommandContext): Promise<number | void> {
  const feedRest = rest[0] === 'collect' ? rest.slice(1) : rest
  if (helpRequested(feedRest[0], context, ['feed'])) {
    return 0
  }

  const feedArgs = parseOrThrow(() => parseFeedArgs(feedRest))

  const payload = await context.requestCommand(context.flags.server, 'feed', feedArgs)
  context.writeResult(payload)
  return 0
}

async function handleScreenshot(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['screenshot'])) {
    return 0
  }

  const screenshotArgs = parseOrThrow(() => parseScreenshotArgs(rest))

  const payload = await context.requestCommand(context.flags.server, 'screenshot', {
    full: screenshotArgs.full,
    annotate: screenshotArgs.annotate,
    format: screenshotArgs.format,
    ...(screenshotArgs.element ? { element: screenshotArgs.element } : {}),
    ...(screenshotArgs.quality !== null ? { quality: screenshotArgs.quality } : {}),
  })

  if (payload.ok === false) return writeFailedResult(payload, context)

  const { data, mimeType } = context.extractScreenshotData(
    payload.result as Record<string, unknown> | undefined,
  )
  const outputPath = await context.resolveScreenshotOutputPath(screenshotArgs)
  await writeFile(outputPath, data)

  if (context.flags.json) {
    // 截图字节只落盘，回执里必须剔除 data/dataUrl；同时保留 tabId 与原响应 meta
    // （tabHandle/url/title/pageEpoch），多标签场景才能核对这张图到底来自哪个标签。
    // 老扩展或 WebDriver 没有这些字段时保持缺省，不补默认值。
    const sourceResult = isRecord(payload.result) ? payload.result : {}
    const { data: _data, dataUrl: _dataUrl, meta: nestedMeta, ...screenshotResult } = sourceResult
    // CommandResponse 类型上没有 meta，但响应体可能带（扩展把 meta 挂在 result.meta，
    // WebDriver 或更老的扩展可能没有）；统一提到顶层，AI 才能按 meta.tabHandle/meta.url
    // 核对目标，缺字段时保持缺省、不补默认值。
    const topLevelMeta = isRecord(payload) ? payload.meta : undefined
    const responseMeta = isRecord(topLevelMeta)
      ? topLevelMeta
      : isRecord(nestedMeta)
        ? nestedMeta
        : null
    const receipt = {
      ...payload,
      result: {
        ...screenshotResult,
        path: outputPath,
        mimeType,
        format: screenshotArgs.format,
        full: screenshotArgs.full,
        annotate: screenshotArgs.annotate,
      },
      ...(responseMeta ? { meta: responseMeta } : {}),
    }
    // concise 下 presenter 会为 screenshot 保留完整 meta，这里统一交回 writeResult 输出。
    context.writeResult(receipt)
    return 0
  }

  process.stdout.write(`${outputPath}\n`)
  return 0
}

const handleBack = createNoArgRequestCommand({ helpPath: ['back'], command: 'back' })

const handleForward = createNoArgRequestCommand({ helpPath: ['forward'], command: 'forward' })

const handleReload: CommandHandler = async (rest, context) => {
  if (helpRequested(rest[0], context, ['reload'])) return 0
  if (context.flags.frame?.trim()) {
    return throwCommandError(
      new CliUsageError(
        'reload does not support --frame; navigation acts on the whole tab; run reload first, then use wait or find with --frame to wait inside a sub-frame',
      ),
    )
  }
  const args: Record<string, unknown> = {}
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]
    if (value === '--wait-until') {
      const waitUntil = rest[index + 1]
      if (!isValidWaitUntil(waitUntil)) {
        return throwCommandError(
          'reload --wait-until must be none|commit|domcontentloaded|interactive|load|networkidle|domquiet',
        )
      }
      args.waitUntil = waitUntil
      index += 1
      continue
    }
    const timeoutOption = parseTimeoutOption(rest, index, {
      current: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
    })
    if (timeoutOption.kind === 'duplicate') {
      return throwCommandError('duplicate reload timeout option: --timeout-ms/--timeout')
    }
    if (timeoutOption.kind === 'value') {
      args.timeoutMs = timeoutOption.timeoutMs
      index = timeoutOption.nextIndex
      continue
    }
    if (value === '--wait-for') {
      const waitFor = rest[index + 1]
      const waitValue = rest[index + 2]
      if (waitFor !== 'url' && waitFor !== 'selector') {
        return throwCommandError('reload --wait-for must be url or selector')
      }
      if (waitValue === undefined) {
        return throwCommandError(`missing reload --wait-for ${waitFor} value`)
      }
      args.waitFor = waitFor
      args[waitFor] = waitValue
      index += 2
      continue
    }
    return throwCommandError(`unsupported reload option: ${value}`)
  }
  await requestAndWrite(context, 'reload', args)
  return 0
}

async function handleClose(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['close'])) {
    return 0
  }

  await requestAndWrite(context, 'close', {
    all: rest[0] === 'all' || rest[0] === '--all',
  })
  return 0
}

const handleWindow = createActionCommand({
  helpPath: ['window'],
  allowed: getCommandActions('window'),
  handle: async (rest, context, action) => {
    if (helpRequestedIn(rest, context, ['window', action])) return 0
    if (action === 'list') {
      if (rest.length > 0) {
        throw new CliUsageError(`unexpected extra argument for window list: ${rest[0]}`, {
          details: { path: 'window list' },
        })
      }
      await requestAndWrite(context, 'window', { action: 'list' })
      return 0
    }
    if (action === 'focus' || action === 'close') {
      // window close 必须显式给 id：缺参时绝不能默认关掉当前窗口
      if (rest.length !== 1) {
        throw new CliUsageError(
          rest.length === 0
            ? `missing value for window ${action}`
            : `unexpected extra argument for window ${action}: ${rest[1]}`,
          { details: { path: `window ${action}` } },
        )
      }
      const windowIdArg = rest[0]!
      if (windowIdArg.startsWith('--')) {
        throw new CliUsageError(`unsupported window ${action} option: ${windowIdArg}`, {
          details: { path: `window ${action}` },
        })
      }
      const windowId = parseNumberArg(windowIdArg, 'window id', { min: 1, integer: true })
      await requestAndWrite(context, 'window', { action, windowId })
      return 0
    }
    if (rest.length > 0) {
      throw new CliUsageError(`unexpected extra argument for window new: ${rest[0]}`, {
        details: { path: 'window new' },
      })
    }
    await requestAndWrite(context, 'window', { action: 'new' })
    return 0
  },
})

const handleFrame = createSingleArgRequestCommand({
  helpPath: ['frame'],
  command: 'frame',
  argName: 'selector',
})

async function handleIs(rest: string[], context: CommandContext): Promise<number | void> {
  const state = rest[0] || DEFAULT_WAIT_STATE
  const selector = rest[1]
  if (helpRequested(rest[0], context, ['is']) || helpRequested(selector, context, ['is'])) {
    return 0
  }

  if (!selector) {
    return context.writeHelp(['is'])
  }

  const payload = await context.requestCommand(context.flags.server, 'is', {
    selector,
    state,
  })
  if (payload.ok === false) return writeFailedResult(payload, context)

  const value = (payload.result as { value?: unknown } | undefined)?.value
  if (value !== undefined) {
    context.writeResult(value as string | number | boolean | bigint)
    return 0
  }

  context.writeResult(payload)
  return 0
}

async function handleGet(rest: string[], context: CommandContext): Promise<number | void> {
  const attr = rest[0] || 'text'
  const selector = rest[1]
  if (helpRequested(rest[0], context, ['get']) || helpRequested(selector, context, ['get'])) {
    return 0
  }

  if (attr === 'cdp-url') {
    try {
      const cdpUrl = await context.getCdpUrl(context.flags.server)
      context.writeResult(cdpUrl)
      return 0
    } catch (error) {
      return throwCommandError(error)
    }
  }

  if (commandNeedsSelector(attr) && !selector) {
    return throwCommandError('missing selector')
  }

  await requestAndWrite(context, 'get', {
    selector,
    attr,
  })
  return 0
}

const handleDialog = createActionCommand({
  helpPath: ['dialog'],
  allowed: getCommandActions('dialog'),
  handle: async (rest, context, action) => {
    if (action === 'status') {
      await requestAndWrite(context, 'dialog', { action: 'status' })
      return 0
    }

    if (action === 'auto') {
      // 不带开关只查询当前值；--on/--off 设置开关（重启扩展后回到默认 true）
      const rawValue = rest[0]
      if (rawValue === '--on' || rawValue === 'on') {
        await requestAndWrite(context, 'dialog', { action: 'auto', enabled: true })
        return 0
      }
      if (rawValue === '--off' || rawValue === 'off') {
        await requestAndWrite(context, 'dialog', { action: 'auto', enabled: false })
        return 0
      }
      if (rawValue !== undefined) {
        return throwCommandError(`unexpected dialog auto argument: ${rawValue}`)
      }
      await requestAndWrite(context, 'dialog', { action: 'auto' })
      return 0
    }

    await requestAndWrite(context, 'dialog', {
      accept: action !== 'dismiss',
      promptText: rest.join(' '),
    })
    return 0
  },
})

/** downloads 的用法错误统一带 path 与 help downloads 建议，避免落到泛化提示。 */
function downloadsUsageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'downloads' },
    suggestedAction: "Run 'autobrowser help downloads' to see the supported actions and options.",
  })
}

/** 省略 action 时直接跟这些分页选项或 `--` 分隔符仍走默认 list（保持旧调用兼容）。 */
const DOWNLOADS_LIST_OPTION_TOKENS = new Set([
  '--',
  '--limit',
  '--cursor',
  '--page-size',
  '--page-idx',
  '--page',
])

/** 剥掉第一个 `--` 分隔符：之前是选项，之后一律按位置参数处理。 */
function splitDownloadsSeparator(tokens: string[]): { before: string[]; after: string[] } {
  const separatorIndex = tokens.indexOf('--')
  if (separatorIndex === -1) return { before: tokens, after: [] }
  return { before: tokens.slice(0, separatorIndex), after: tokens.slice(separatorIndex + 1) }
}

/** 控制类 action 恰好接受一个正整数下载 id；未知选项与多余位置参数一律不发请求。 */
function parseDownloadsControlId(action: string, tokens: string[]): number {
  const { before, after } = splitDownloadsSeparator(tokens)
  // 先报 `--` 之前的未知选项，避免把 `--bogus 42` 误报成 42 多余；`-1` 交给数字解析器报 min:1
  for (const token of before) {
    if (token.startsWith('--') || (token.startsWith('-') && !/^-\d/.test(token))) {
      throw downloadsUsageError(`unsupported downloads ${action} option: ${token}`)
    }
  }
  const positionals = [...before, ...after]
  if (positionals.length === 0) {
    throw downloadsUsageError(`downloads ${action} requires a download id`)
  }
  if (positionals.length > 1) {
    throw downloadsUsageError(
      `downloads ${action} expects exactly one download id argument (unexpected: ${positionals[1] ?? ''})`,
    )
  }
  const token = positionals[0]!
  try {
    return parseOptionalNumberArg(token, 'download id', Number.NaN, { min: 1, integer: true })
  } catch (error) {
    throw downloadsUsageError(error instanceof Error ? error.message : String(error))
  }
}

/** `downloads <action> --help` 在参数校验前打印该 action 的帮助；`--` 之后不触发。 */
function downloadsActionHelpRequested(
  tokens: string[],
  context: CommandContext,
  action: string,
): boolean {
  const separatorIndex = tokens.indexOf('--')
  const limit = separatorIndex === -1 ? tokens.length : separatorIndex
  for (let index = 0; index < limit; index += 1) {
    const token = tokens[index]
    if (token === '--help' || token === '-h') {
      context.writeHelp(['downloads', action])
      return true
    }
  }
  return false
}

const handleDownloads: CommandHandler = async (rest, context) => {
  const first = rest[0]
  // 省略 action 或直接跟分页选项（如 downloads --limit 5）都走默认 list；
  // 未知位置 token 不再被静默当成 list 参数解析，而是由 resolveCommandAction 明确报错。
  const omittedAction = first === undefined || DOWNLOADS_LIST_OPTION_TOKENS.has(first)
  const resolution = resolveCommandAction(omittedAction ? undefined : first, 'downloads', context, [
    'downloads',
  ])
  if (resolution.kind === 'help') {
    return 0
  }
  if (resolution.kind === 'missing') {
    return context.writeHelp(['downloads'])
  }
  if (resolution.kind === 'unsupported') {
    throw downloadsUsageError(
      `unsupported downloads action: ${resolution.token} (expected ${getCommandActions('downloads').join('|')})`,
    )
  }

  const action = resolution.action
  const actionTokens = omittedAction ? rest : rest.slice(1)
  if (downloadsActionHelpRequested(actionTokens, context, action)) {
    return 0
  }

  if (action === 'clear') {
    const { before, after } = splitDownloadsSeparator(actionTokens)
    const extras = [...before, ...after]
    if (extras.length > 0) {
      throw downloadsUsageError(`unexpected downloads clear argument: ${extras[0] ?? ''}`)
    }
    await requestAndWrite(context, 'downloads', { action: 'clear' })
    return 0
  }

  if (
    action === 'pause' ||
    action === 'resume' ||
    action === 'cancel' ||
    action === 'remove-file'
  ) {
    const id = parseDownloadsControlId(action, actionTokens)
    await requestAndWrite(context, 'downloads', { action, id })
    return 0
  }

  // list：保持原有分页参数解析；`--` 之后不再接受位置参数
  const { before, after } = splitDownloadsSeparator(actionTokens)
  if (after.length > 0) {
    throw downloadsUsageError(`unexpected downloads list argument: ${after[0] ?? ''}`)
  }
  const listArgs = parseOrThrow(() => parseConsoleArgs(before))
  if (listArgs.action !== undefined) {
    // parseConsoleArgs 会把首 token 的 list/clear 当 action；downloads list 后跟这些词属于多余参数
    throw downloadsUsageError(`unexpected downloads list argument: ${listArgs.action}`)
  }
  await requestAndWrite(context, 'downloads', {
    action: 'list',
    ...(listArgs.pageIdx !== undefined ? { pageIdx: listArgs.pageIdx } : {}),
    ...(listArgs.pageSize !== undefined ? { pageSize: listArgs.pageSize } : {}),
    ...(listArgs.limit !== undefined ? { limit: listArgs.limit } : {}),
    ...(listArgs.cursor !== undefined ? { cursor: listArgs.cursor } : {}),
  })
  return 0
}

async function handleWait(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['wait'])) {
    return 0
  }

  const waitArgs = parseOrThrow(() => parseWaitArgs(rest))
  // bareDuration 只是 CLI 侧的歧义标记，不能混进扩展协议参数。
  const { bareDuration, ...protocolArgs } = waitArgs

  const payload = await context.requestCommand(context.flags.server, 'wait', protocolArgs)
  const ms = waitArgs.ms
  // 裸数字的时长几乎总被当成秒；提示不改变语义与退出码，只在结果里补一条说明。
  const shouldWarn = payload.ok && bareDuration && typeof ms === 'number' && ms > 0
  const result = payload.result
  if (shouldWarn && isRecord(result) && !Array.isArray(result)) {
    const existing = Array.isArray(result.warnings) ? (result.warnings as string[]) : []
    const seconds = ms === 1 ? 'second' : 'seconds'
    context.writeResult({
      ...payload,
      result: {
        ...result,
        warnings: [
          ...existing,
          `wait ${ms} is in milliseconds (${ms}ms), not ${ms} ${seconds}; to wait ${ms} ${seconds} use "wait time ${ms * 1000}", or use an explicit unit suffix like "${ms}ms".`,
        ],
      },
    })
    return 0
  }

  context.writeResult(payload)
  return 0
}

const handleConsole: CommandHandler = async (rest, context) => {
  if (helpRequested(rest[0], context, ['console'])) {
    return 0
  }

  const consoleArgs = parseOrThrow(() => parseConsoleArgs(rest))

  const payload = await context.requestCommand(context.flags.server, 'console', {
    action: consoleArgs.action || 'list',
    ...(consoleArgs.level ? { level: consoleArgs.level } : {}),
    ...(consoleArgs.since !== undefined ? { since: consoleArgs.since } : {}),
    ...(consoleArgs.allEpochs ? { allEpochs: true } : {}),
    ...(consoleArgs.pageIdx !== undefined ? { pageIdx: consoleArgs.pageIdx } : {}),
    ...(consoleArgs.pageSize !== undefined ? { pageSize: consoleArgs.pageSize } : {}),
    ...(consoleArgs.limit !== undefined ? { limit: consoleArgs.limit } : {}),
    ...(consoleArgs.cursor !== undefined ? { cursor: consoleArgs.cursor } : {}),
  })
  context.writeResult(payload)
  return 0
}

const handleErrors: CommandHandler = async (rest, context) => {
  if (helpRequested(rest[0], context, ['errors'])) {
    return 0
  }

  const errorsArgs = parseOrThrow(() => parseConsoleArgs(rest))

  await requestAndWrite(context, 'errors', {
    action: errorsArgs.action || 'list',
    ...(errorsArgs.since !== undefined ? { since: errorsArgs.since } : {}),
    ...(errorsArgs.allEpochs ? { allEpochs: true } : {}),
    ...(errorsArgs.pageIdx !== undefined ? { pageIdx: errorsArgs.pageIdx } : {}),
    ...(errorsArgs.pageSize !== undefined ? { pageSize: errorsArgs.pageSize } : {}),
    ...(errorsArgs.limit !== undefined ? { limit: errorsArgs.limit } : {}),
    ...(errorsArgs.cursor !== undefined ? { cursor: errorsArgs.cursor } : {}),
  })
  return 0
}

async function handlePdf(rest: string[], context: CommandContext): Promise<number | void> {
  if (helpRequested(rest[0], context, ['pdf'])) {
    return 0
  }

  const { outputPath, options } = parseOrThrow(() => parsePdfArgs(rest))
  const payload = await context.requestCommand(context.flags.server, 'pdf', options)
  if (payload.ok === false) return writeFailedResult(payload, context)

  if (outputPath === null) {
    context.writeResult(payload)
    return 0
  }

  const sourceResult = isRecord(payload.result) ? payload.result : {}
  const dataUrl = typeof sourceResult.dataUrl === 'string' ? sourceResult.dataUrl : ''
  const separatorIndex = dataUrl.indexOf(',')
  if (separatorIndex < 0) {
    throw new Error('pdf response did not include a base64 dataUrl')
  }
  const bytes = Buffer.from(dataUrl.slice(separatorIndex + 1), 'base64')
  await mkdir(path.dirname(outputPath), { recursive: true })
  await writeFile(outputPath, bytes)

  if (context.flags.json) {
    const { dataUrl: _dataUrl, ...restResult } = sourceResult
    context.writeResult({
      ...payload,
      result: {
        ...restResult,
        path: outputPath,
        mimeType: 'application/pdf',
        bytes: bytes.byteLength,
      },
    })
    return 0
  }

  process.stdout.write(`${outputPath}\n`)
  return 0
}

export const pageCommandRegistry: CommandRegistry = {
  eval: handleEval,
  run: handleRun,
  cdp: handleCdp,
  script: handleScript,
  snapshot: handleSnapshot,
  search: handleSearch,
  feed: handleFeed,
  screenshot: handleScreenshot,
  back: handleBack,
  forward: handleForward,
  reload: handleReload,
  close: handleClose,
  quit: handleClose,
  exit: handleClose,
  window: handleWindow,
  frame: handleFrame,
  is: handleIs,
  get: handleGet,
  dialog: handleDialog,
  downloads: handleDownloads,
  wait: handleWait,
  console: handleConsole,
  errors: handleErrors,
  pdf: handlePdf,
}
