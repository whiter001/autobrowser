import { getPageEpoch } from './targeting.js'
import { createCodedError, unsupportedCommandError } from './errors.js'
import { paginateList } from './pagination.js'
import {
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readStringArg,
  type CommandRunScope,
} from './command-router-context.js'
import {
  DIAGNOSE_COMMAND_NOT_FOUND,
  DIAGNOSE_COMMAND_NOT_FOUND_ACTION,
  DIAGNOSE_LIMITS,
  DIAGNOSE_MAX_REPORT_BYTES,
  DIAGNOSE_MAX_SHORT_TEXT_LENGTH,
  DIAGNOSE_MAX_TEXT_LENGTH,
  DIAGNOSE_MAX_URL_LENGTH,
  DIAGNOSE_MAX_WORKSPACE_LENGTH,
  sanitizeDiagnoseUrl,
  truncateDiagnoseText,
} from '../../src/core/diagnose.js'
import { utf8ByteLength } from '../../src/core/text.js'
import { isRecord } from '../../src/core/record.js'
import { getPersistenceTracker, type PersistenceDiagnosticsSnapshot } from './state-persistence.js'
import type { CommandQueue } from './command-queue.js'
import type { Lazy } from './lazy.js'
import type {
  ConsoleMessageRecord,
  ExtensionState,
  FrameSelector,
  TabInput,
  TabSummary,
} from './types.js'

export interface TracingDomain {
  start: (tabId: TabInput) => Promise<unknown>
  status: (tabId: TabInput) => Promise<unknown>
  stop: (tabId: TabInput) => Promise<unknown>
}

export interface VideoDomain {
  start: (tabId: TabInput, maxDurationMs?: number) => Promise<unknown>
  status: (tabId: TabInput) => Promise<unknown>
  stop: (tabId: TabInput) => Promise<unknown>
  chapter: (
    tabId: TabInput,
    title: string,
    description?: string,
    durationMs?: number,
  ) => Promise<unknown>
  showActions: (
    tabId: TabInput,
    options: { durationMs: number; position: string; highlightStyle?: string | undefined },
  ) => Promise<unknown>
  hideActions: (tabId: TabInput) => Promise<unknown>
  handleAction: (
    command: string,
    tabId: number,
    frameSelector: FrameSelector,
    selector: string,
    ok: boolean,
  ) => Promise<void>
}

interface DiagnosticsCommandDependencies {
  state: ExtensionState
  tracing: Lazy<TracingDomain>
  video: Lazy<VideoDomain>
  /** 命令队列：diagnose 用它按 id 找回原命令的历史条目 */
  commandQueue: CommandQueue
  /** 只读标签页列表：diagnose 用它查目标 tab 此刻的 url/title */
  listTabs: () => Promise<TabSummary[]>
}

/** 命令队列的历史条目；字段由 command-queue 定义，这里只取诊断需要的子集。 */
type DiagnoseQueueEntry = ReturnType<CommandQueue['list']>[number]

type FoldedConsoleMessage = ConsoleMessageRecord & { repeatCount?: number }

type PageErrorItem = NonNullable<ExtensionState['session']['pageErrors'][number]>

/** 空结果提示里引用的最近一条隐藏记录摘要长度 */
const HIDDEN_RECORD_SUMMARY_LENGTH = 160

/** 把隐藏记录压成一行短摘要，避免 suggestedAction 被整段堆栈/巨型消息撑爆 */
function summarizeHiddenRecord(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > HIDDEN_RECORD_SUMMARY_LENGTH
    ? `${compact.slice(0, HIDDEN_RECORD_SUMMARY_LENGTH)}...`
    : compact
}

interface EmptyListDiagnosticsInput {
  command: 'console' | 'errors'
  /** 目标 tab 范围内的全部记录数（未按 since/level/epoch 过滤） */
  scopedCount: number
  hiddenByEpoch: Array<{ summary: string }>
  currentEpoch: number | null
}

/**
 * 空结果诊断：与 network requests 的 empty/emptyReason/suggestedAction 对齐，
 * 让调用方能区分"真的没报错"与"报错在旧 pageEpoch 被过滤隐藏"。
 */
function buildEmptyListDiagnostics(input: EmptyListDiagnosticsInput): Record<string, unknown> {
  const { command, scopedCount, hiddenByEpoch, currentEpoch } = input
  const hiddenCount = hiddenByEpoch.length
  const noun = command === 'errors' ? 'page error(s)' : 'console message(s)'
  const cli =
    command === 'errors' ? 'autobrowser errors --all-epochs' : 'autobrowser console --all-epochs'
  let emptyReason: 'EPOCH_FILTERED' | 'FILTERED_OUT' | 'NO_DATA'
  let suggestedAction: string
  if (hiddenCount > 0) {
    emptyReason = 'EPOCH_FILTERED'
    const latest = hiddenByEpoch.at(-1)?.summary ?? ''
    suggestedAction =
      `${hiddenCount} ${noun} hidden by the current pageEpoch` +
      (currentEpoch === null ? '' : ` (current epoch ${currentEpoch})`) +
      `; run '${cli}' to inspect them.` +
      (latest ? ` Latest hidden: ${latest}` : '')
  } else if (scopedCount === 0) {
    emptyReason = 'NO_DATA'
    suggestedAction =
      command === 'errors'
        ? "No page errors recorded yet for this tab. Errors raised before the debugger attached or during early page load may not be captured; run 'autobrowser network requests --all-epochs' to check failed requests (for example a module script that returned 404 or failed to load)."
        : "No console messages recorded yet for this tab. Messages logged before the debugger attached or during early page load may not be captured; run 'autobrowser network requests --all-epochs' to check failed requests, then 'autobrowser console --all-epochs' for older page epochs."
  } else {
    emptyReason = 'FILTERED_OUT'
    suggestedAction =
      `${scopedCount} ${noun} exist for this tab but were excluded by the current filters ` +
      `(for example --since or --level); retry without those filters or add --all-epochs.`
  }
  return {
    empty: true,
    emptyReason,
    currentEpoch,
    suggestedAction,
  }
}

/** 连续相同（type+text）的 console 消息折叠成一条，折叠结果带 repeatCount；不改动原始数组 */
function foldConsoleMessages(messages: ConsoleMessageRecord[]): FoldedConsoleMessage[] {
  const folded: FoldedConsoleMessage[] = []
  for (const message of messages) {
    const previous = folded[folded.length - 1]
    if (previous && previous.type === message.type && previous.text === message.text) {
      // 用最后一条的时间戳，计数累加
      folded[folded.length - 1] = { ...message, repeatCount: (previous.repeatCount ?? 1) + 1 }
    } else {
      folded.push({ ...message })
    }
  }
  return folded
}

/** 短错误文本：诊断里的错误只需要一句话，不能把整个异常栈塞进 JSON。 */
function shortErrorText(error: unknown, max = 120): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > max ? message.slice(0, max) : message
}

/** 可选文本字段：缺失就是 null（不是空串），并且一律有长度上限。 */
function optionalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') {
    return null
  }

  return truncateDiagnoseText(value, max)
}

/**
 * 读取目标 tab 的加载态与 pendingUrl：listTabs 摘要已有 status；
 * pendingUrl 在摘要缺失时回读 chrome.tabs.get（无 chrome 环境或失败时降级，不影响 diagnose）。
 */
async function readTabLoadingState(
  tabId: number,
  summary: { status?: string | undefined; pendingUrl?: string | undefined },
): Promise<{ tabStatus: string | null; pendingUrl: string | null }> {
  let status = typeof summary.status === 'string' && summary.status ? summary.status : null
  let pendingUrl =
    typeof summary.pendingUrl === 'string' && summary.pendingUrl ? summary.pendingUrl : null
  if (typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.get === 'function') {
    try {
      const liveTab = (await chrome.tabs.get(tabId)) as
        | { status?: unknown; pendingUrl?: unknown }
        | undefined
      if (status === null && typeof liveTab?.status === 'string' && liveTab.status) {
        status = liveTab.status
      }
      if (pendingUrl === null && typeof liveTab?.pendingUrl === 'string' && liveTab.pendingUrl) {
        pendingUrl = liveTab.pendingUrl
      }
    } catch {
      // 实时查询失败时降级为摘要信息，diagnose 本身不能因此失败
    }
  }
  return { tabStatus: status, pendingUrl }
}

/**
 * goto/open 出现未提交/挂起/代理线索时给出 PAC 排查提示；其它命令与普通错误不触发。
 * DiagnoseCause 集合保持不变，这里只追加人可读的 hints。
 */
function buildNavigationProxyHints(input: {
  command: string | undefined
  result: unknown
  navigationUncommitted?: boolean
  entryNavigationError?: string | null
  error: string | null
  errorCode: string | null | undefined
  actionErrors: string[]
  current: Record<string, unknown>
}): string[] {
  const command = typeof input.command === 'string' ? input.command : ''
  if (command !== 'goto' && command !== 'open') return []
  const result = isRecord(input.result) ? input.result : null
  const navigationError =
    input.entryNavigationError ??
    (result && typeof result.navigationError === 'string' ? result.navigationError : null)
  const resultUncommitted =
    input.navigationUncommitted === true || (result !== null && result.committed === false)
  const loading = input.current.tabStatus === 'loading'
  const pendingUrl =
    typeof input.current.pendingUrl === 'string' && input.current.pendingUrl
      ? input.current.pendingUrl
      : null
  const errorEvidence = [input.error ?? '', input.errorCode ?? '', ...input.actionErrors].join(' ')
  const attachOrDeadline = /attach got no CDP response|CDP_DEADLINE_EXCEEDED/i.test(errorEvidence)
  if (!navigationError && !resultUncommitted && !loading && !pendingUrl && !attachOrDeadline) {
    return []
  }
  const details: string[] = []
  if (navigationError) details.push(`Page.navigate reported ${navigationError}`)
  if (loading) details.push("current tab status is 'loading'")
  if (pendingUrl) details.push(`pendingUrl is ${pendingUrl}`)
  if (resultUncommitted) details.push('the recorded goto result has committed: false')
  if (attachOrDeadline) details.push('the command hit an attach timeout / CDP deadline')
  return [
    `Navigation may still be pending or not committed (${details.join('; ')}). Run 'proxy get' and 'tab list' first: PAC/proxy may route loopback 127.0.0.1/localhost via a remote proxy; add loopback to PAC bypass or use an isolated session, confirm current URL, then retry goto.`,
  ]
}

/** 诊断报告的形状；字段上限由构造处保证，这里只描述结构。 */
interface DiagnoseReportShape {
  command: Record<string, unknown>
  atFailure: {
    window: { start: string | null; end: string | null }
    actions: Array<Record<string, unknown>>
    consoleErrors: Array<Record<string, unknown>>
    pageErrors: Array<Record<string, unknown>>
    networkErrors: Array<Record<string, unknown>>
  }
  current: Record<string, unknown>
  truncated: Record<string, boolean>
  /** 统一关联信息：把命令历史、连接与后台启动关联起来（追加字段） */
  correlation: {
    bootId: string | null
    connectionId: string | null
    currentConnectionId: string | null
  }
  /** 所有持久化点共用的持久化诊断快照（追加字段） */
  persistence: PersistenceDiagnosticsSnapshot
  /** 针对性的下一步线索（追加字段，例如 goto 未提交/代理/PAC 排查提示）；无提示时省略 */
  hints?: string[]
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !value) {
    return null
  }

  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** 命令时间窗前后各留的容差；console/网络事件可能比命令返回稍晚才落进缓冲。 */
const DIAGNOSE_WINDOW_TOLERANCE_MS = 2_000

/** 命令队列 key 形如 tab:<tabId>；只有这种 key 能还原出目标标签页。 */
function parseTabIdFromQueueKey(key: string): number | null {
  const match = /^tab:(\d+)$/.exec(key)
  if (!match) {
    return null
  }

  const tabId = Number(match[1])
  return Number.isInteger(tabId) && tabId > 0 ? tabId : null
}

/** 统计满足条件的条数；只用于判断是否被上限截断。 */
function countMatching<T>(items: T[], predicate: (item: T) => boolean): number {
  let total = 0
  for (const item of items) {
    if (predicate(item)) {
      total += 1
    }
  }

  return total
}

/** 诊断域命令：动作时间线、追踪/录像录制状态与页面错误、console 查询 */
export function createDiagnosticsCommandHandler({
  state,
  tracing,
  video,
  commandQueue,
  listTabs,
}: DiagnosticsCommandDependencies) {
  /**
   * 读取失败瞬间附近的现场：动作时间线、console 错误、页面错误与失败请求。
   *
   * 只读历史缓冲，不重放目标命令，也不重新触发页面动作。
   */
  async function handleDiagnoseCommand(scope: CommandRunScope): Promise<unknown> {
    const commandId = readStringArg(scope.args, 'commandId').trim()
    if (!commandId) {
      throw createCodedError('diagnose requires a command id', 'INVALID_COMMAND_ARGS', {
        retryable: false,
      })
    }

    await commandQueue.ready()
    // 命令历史（已入队的命令）优先；没有入队的失败在失败历史里，两边不会重复。
    const entry =
      commandQueue.list().find((candidate) => candidate.id === commandId) ??
      commandQueue.failures().find((candidate) => candidate.id === commandId)
    if (!entry) {
      const error = createCodedError(`command not found: ${commandId}`, DIAGNOSE_COMMAND_NOT_FOUND)
      error.details = { commandId, evicted: commandQueue.wasEvicted(commandId) }
      error.suggestedAction = DIAGNOSE_COMMAND_NOT_FOUND_ACTION
      throw error
    }

    return await buildDiagnoseReport(entry)
  }

  /** 网络请求缓冲：诊断命令不能因为缓冲缺失而整体失败。 */
  function networkRequests(): ExtensionState['network']['requests'] {
    return Array.isArray(state.network?.requests) ? state.network.requests : []
  }

  async function buildDiagnoseReport(entry: DiagnoseQueueEntry): Promise<unknown> {
    // 命令时间窗前后各留一点容差：console/网络事件常常比命令返回稍晚到达，
    // 没有容差就会把真正的现场证据判成"窗外"。
    const windowStart =
      (parseTimestamp(entry.startedAt) ?? parseTimestamp(entry.enqueuedAt) ?? 0) -
      DIAGNOSE_WINDOW_TOLERANCE_MS
    const windowEnd =
      (parseTimestamp(entry.finishedAt) ?? Date.now()) + DIAGNOSE_WINDOW_TOLERANCE_MS
    const inWindow = (value: number | null): boolean =>
      value === null ? false : value >= windowStart && value <= windowEnd

    const sameCommandActions = state.session.actionLog.filter((action) => action.id === entry.id)
    const targetTabId = resolveDiagnoseTargetTabId(entry, sameCommandActions)
    const neighbourActions = state.session.actionLog.filter(
      (action) =>
        action.id !== entry.id &&
        action.tabId === targetTabId &&
        inWindow(parseTimestamp(action.startedAt)),
    )
    const allActions = [...sameCommandActions, ...neighbourActions]
    const actions = allActions.slice(0, DIAGNOSE_LIMITS.actions).map((action) => ({
      id: optionalText(action.id, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      command: optionalText(action.command, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      tabId: action.tabId,
      frame: optionalText(action.frame, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      startedAt: optionalText(action.startedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      finishedAt: optionalText(action.finishedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      durationMs: action.durationMs,
      ok: action.ok,
      error: optionalText(action.error, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
    }))

    const consoleErrors = state.session.consoleMessages
      .filter(
        (message) =>
          message.type === 'error' && message.tabId === targetTabId && inWindow(message.timestamp),
      )
      .slice(-DIAGNOSE_LIMITS.consoleErrors)
      .map((message) => ({
        type: 'error',
        timestamp: message.timestamp,
        text: truncateDiagnoseText(message.text, DIAGNOSE_MAX_TEXT_LENGTH),
      }))

    const pageErrors = state.session.pageErrors
      .filter((error) => error.tabId === targetTabId && inWindow(error.timestamp))
      .slice(-DIAGNOSE_LIMITS.pageErrors)
      .map((error) => ({
        timestamp: error.timestamp,
        error: truncateDiagnoseText(error.error, DIAGNOSE_MAX_TEXT_LENGTH),
        url: sanitizeDiagnoseUrl(error.url, DIAGNOSE_MAX_URL_LENGTH),
      }))

    // 网络失败的时间点优先取 finishedAt（实际失败/完成时间），再回退 startedAt；
    // 两者都缺失或非法时不默认算窗内——没有时间证据的记录不该被算成现场证据。
    const failedRequests = networkRequests().filter((request) => {
      if (request.tabId !== targetTabId) {
        return false
      }
      const status = typeof request.status === 'number' ? request.status : null
      const failed = (status !== null && status >= 400) || Boolean(request.errorText)
      if (!failed) {
        return false
      }
      const failureAt = parseTimestamp(request.finishedAt) ?? parseTimestamp(request.startedAt)
      return inWindow(failureAt)
    })
    const networkErrors = failedRequests.slice(-DIAGNOSE_LIMITS.networkErrors).map((request) => ({
      ...(typeof request.ref === 'string'
        ? { ref: truncateDiagnoseText(request.ref, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      ...(typeof request.method === 'string'
        ? { method: truncateDiagnoseText(request.method, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      ...(typeof request.status === 'number' ? { status: request.status } : {}),
      ...(typeof request.statusText === 'string'
        ? { statusText: truncateDiagnoseText(request.statusText, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      ...(typeof request.errorText === 'string'
        ? { errorText: truncateDiagnoseText(request.errorText, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      ...(typeof request.startedAt === 'string'
        ? { startedAt: truncateDiagnoseText(request.startedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      ...(typeof request.finishedAt === 'string'
        ? { finishedAt: truncateDiagnoseText(request.finishedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH) }
        : {}),
      url: sanitizeDiagnoseUrl(request.url, DIAGNOSE_MAX_URL_LENGTH),
    }))

    const persistence = getPersistenceTracker(state).snapshot()
    const current = await readDiagnoseCurrentState(targetTabId)
    const hints = buildNavigationProxyHints({
      command: entry.command,
      result: entry.result,
      navigationUncommitted: entry.navigationUncommitted === true,
      entryNavigationError:
        typeof entry.navigationError === 'string' ? entry.navigationError : null,
      error: entry.error,
      errorCode: entry.errorCode,
      actionErrors: sameCommandActions.map((action) => action.error ?? ''),
      current,
    }).map((hint) => truncateDiagnoseText(hint, DIAGNOSE_MAX_TEXT_LENGTH))
    const report = {
      command: {
        id: optionalText(entry.id, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        command: optionalText(entry.command, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        workspace: optionalText(entry.workspace, DIAGNOSE_MAX_WORKSPACE_LENGTH),
        state: optionalText(entry.state, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        errorCode: optionalText(entry.errorCode, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        requestedAt: optionalText(entry.requestedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        receivedAt: optionalText(entry.receivedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        enqueuedAt: optionalText(entry.enqueuedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        startedAt: optionalText(entry.startedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        deadlineAt: optionalText(entry.deadlineAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        deadlineSource: optionalText(entry.deadlineSource, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        finishedAt: optionalText(entry.finishedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        error: optionalText(entry.error, DIAGNOSE_MAX_TEXT_LENGTH),
        resultEvicted: entry.resultEvicted === true,
        // 连接关联 id（追加字段）：与下面的 correlation 一起把命令历史关联到当次连接与诊断缓冲
        connectionId: optionalText(entry.connectionId, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      },
      atFailure: {
        // 过滤用的时间窗（含前后容差）；current.observedAt 是另一个时间点，两者不可混用。
        window: {
          start: optionalText(new Date(windowStart).toISOString(), DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
          end: optionalText(new Date(windowEnd).toISOString(), DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        },
        actions,
        consoleErrors,
        pageErrors,
        networkErrors,
      },
      current,
      truncated: {
        actions: allActions.length > actions.length,
        consoleErrors:
          countMatching(
            state.session.consoleMessages,
            (message) =>
              message.type === 'error' &&
              message.tabId === targetTabId &&
              inWindow(message.timestamp),
          ) > consoleErrors.length,
        pageErrors:
          countMatching(
            state.session.pageErrors,
            (error) => error.tabId === targetTabId && inWindow(error.timestamp),
          ) > pageErrors.length,
        networkErrors: failedRequests.length > networkErrors.length,
      },
      // 统一关联：命令来自哪次连接（connectionId）、当前是否仍是同一次连接（currentConnectionId）、
      // 以及本次后台上下文标识（bootId）。atFailure 的缓冲仍按命令时间窗过滤，两者结合即可关联现场。
      correlation: {
        bootId: optionalText(persistence.bootId, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        connectionId: optionalText(entry.connectionId, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        currentConnectionId: optionalText(
          state.connection?.connectionId ?? null,
          DIAGNOSE_MAX_SHORT_TEXT_LENGTH,
        ),
      },
      // 所有持久化点共用的最后失败（错误码/消息/时间）与因 SW 重启丢弃的运行期状态
      persistence,
      ...(hints.length > 0 ? { hints } : {}),
    }

    return boundDiagnoseReport(report)
  }

  /**
   * 整份报告的字节上限。
   *
   * 数组与每个字段都已有界，这里是最后一道保险：将来调高某个字段上限时，
   * 报告不会因为一条超长文本而膨胀到不可用。
   */
  function boundDiagnoseReport(report: DiagnoseReportShape): DiagnoseReportShape {
    if (utf8ByteLength(JSON.stringify(report)) <= DIAGNOSE_MAX_REPORT_BYTES) {
      return report
    }

    for (const key of ['networkErrors', 'pageErrors', 'consoleErrors', 'actions'] as const) {
      const items = report.atFailure[key]
      while (
        items.length > 0 &&
        utf8ByteLength(JSON.stringify(report)) > DIAGNOSE_MAX_REPORT_BYTES
      ) {
        items.pop()
        report.truncated[key] = true
      }
    }

    return report
  }

  /** 目标 tab：先看队列 key，再看同一条命令的动作记录。 */
  function resolveDiagnoseTargetTabId(
    entry: DiagnoseQueueEntry,
    actions: Array<{ tabId: number | null }>,
  ): number | null {
    const fromKey = parseTabIdFromQueueKey(entry.key)
    if (fromKey !== null) {
      return fromKey
    }

    for (const action of actions) {
      if (typeof action.tabId === 'number') {
        return action.tabId
      }
    }

    return null
  }

  /**
   * 此刻的实时状态：只读查询目标标签页，查不到就降级，绝不让整个 diagnose 失败。
   * 这里是「现在」，不是失败发生的那一刻，报告里用 observedAt 明确区分。
   */
  async function readDiagnoseCurrentState(tabId: number | null): Promise<Record<string, unknown>> {
    const observedAt = new Date().toISOString()
    if (tabId === null) {
      return {
        available: false,
        tabId: null,
        observedAt,
        error: 'no target tab for this command',
      }
    }

    try {
      const tabs = await listTabs()
      const tab = tabs.find((candidate) => candidate.id === tabId)
      if (!tab) {
        return {
          available: false,
          tabId,
          observedAt,
          error: 'target tab is no longer open',
        }
      }

      const dialog = state.session.dialogs.get(tabId)
      const { tabStatus, pendingUrl } = await readTabLoadingState(tabId, tab)
      return {
        available: true,
        tabId,
        observedAt: truncateDiagnoseText(observedAt, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        url: sanitizeDiagnoseUrl(tab.url, DIAGNOSE_MAX_URL_LENGTH),
        title: optionalText(tab.title, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        pageEpoch: getPageEpoch(state, tabId),
        tabStatus: optionalText(tabStatus, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
        pendingUrl: sanitizeDiagnoseUrl(pendingUrl, DIAGNOSE_MAX_URL_LENGTH),
        dialog: dialog
          ? {
              open: true,
              type: optionalText(dialog.type, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
              message: optionalText(dialog.message, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
            }
          : { open: false, type: null, message: null },
      }
    } catch (error) {
      return {
        available: false,
        tabId,
        observedAt,
        error: shortErrorText(error, DIAGNOSE_MAX_SHORT_TEXT_LENGTH),
      }
    }
  }

  async function handleDiagnosticsCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args, action, tabId, queryTargetTabId, pageIdx, pageSize } = scope
    switch (command) {
      case 'diagnose':
        return await handleDiagnoseCommand(scope)
      case 'actions': {
        if (action === 'clear') {
          const count = state.session.actionLog.length
          state.session.actionLog = []
          return { cleared: true, count }
        }
        const actions = state.session.actionLog.filter(
          (entry) => queryTargetTabId === null || entry.tabId === queryTargetTabId,
        )
        const { items, pagination } = paginateList(actions, pageIdx, pageSize, {
          limit: readOptionalNumberArg(args, 'limit'),
          cursor: readStringArg(args, 'cursor'),
          queryKey: { command, queryTargetTabId },
          getKey: (item) => String(item.id),
        })
        return { actions: items, pagination }
      }
      case 'tracing':
        if (action === 'start') return await tracing().start(tabId)
        if (action === 'status') return await tracing().status(tabId)
        if (action === 'stop') return await tracing().stop(tabId)
        throw createCodedError(`unsupported tracing action: ${action}`, 'INVALID_COMMAND_ARGS', {
          retryable: false,
        })
      case 'video':
        if (action === 'start')
          return await video().start(tabId, readOptionalNumberArg(args, 'maxDurationMs'))
        if (action === 'status') return await video().status(tabId)
        if (action === 'stop') return await video().stop(tabId)
        if (action === 'chapter')
          return await video().chapter(
            tabId,
            readStringArg(args, 'title'),
            readOptionalStringArg(args, 'description'),
            readOptionalNumberArg(args, 'durationMs'),
          )
        if (action === 'show-actions')
          return await video().showActions(tabId, {
            durationMs: readNumberArg(args, 'durationMs', 600),
            position: readStringArg(args, 'position', 'top:16px;right:16px;'),
            ...(readOptionalStringArg(args, 'highlightStyle')
              ? { highlightStyle: readOptionalStringArg(args, 'highlightStyle') }
              : {}),
          })
        if (action === 'hide-actions') return await video().hideActions(tabId)
        throw createCodedError(`unsupported video action: ${action}`, 'INVALID_COMMAND_ARGS', {
          retryable: false,
        })
      case 'console': {
        const targetTabId = queryTargetTabId
        if (action === 'clear') {
          const before = state.session.consoleMessages.length
          state.session.consoleMessages = state.session.consoleMessages.filter(
            (message) => targetTabId !== null && message.tabId !== targetTabId,
          )
          return { cleared: before - state.session.consoleMessages.length }
        }
        const since = readNumberArg(args, 'since', 0)
        const level = readStringArg(args, 'level')
        const maxLevelRank = level ? ['error', 'warning', 'info', 'debug'].indexOf(level) : null
        const currentEpoch = targetTabId === null ? null : getPageEpoch(state, targetTabId)
        const scopedMessages =
          targetTabId === null
            ? state.session.consoleMessages
            : state.session.consoleMessages.filter((message) => message.tabId === targetTabId)
        const matchesConsoleFilters = (message: ConsoleMessageRecord): boolean => {
          const type = String(message.type || '')
          const levelRank = type === 'error' ? 0 : type === 'warning' ? 1 : type === 'debug' ? 3 : 2
          return message.timestamp >= since && (maxLevelRank === null || levelRank <= maxLevelRank)
        }
        const passesEpoch = (message: ConsoleMessageRecord): boolean =>
          args.allEpochs === true ||
          currentEpoch === null ||
          message.pageEpoch == null ||
          message.pageEpoch === currentEpoch
        const messages = scopedMessages.filter(
          (message) => matchesConsoleFilters(message) && passesEpoch(message),
        )
        // level 必须在折叠和分页前过滤，total/pagination 才与返回结果一致
        const { items, pagination } = paginateList(
          foldConsoleMessages(messages),
          pageIdx,
          pageSize,
          {
            limit: readOptionalNumberArg(args, 'limit'),
            cursor: readStringArg(args, 'cursor'),
            queryKey: { command, queryTargetTabId, since, level, allEpochs: args.allEpochs },
          },
        )
        // 被 epoch 隐藏的消息只用于空结果诊断，不参与返回列表
        const hiddenByEpoch =
          items.length === 0 && args.allEpochs !== true
            ? scopedMessages
                .filter((message) => matchesConsoleFilters(message) && !passesEpoch(message))
                .map((message) => ({
                  summary: summarizeHiddenRecord(
                    `${String(message.type || '')}: ${String(message.text || '')}`,
                  ),
                }))
            : []
        return {
          messages: items,
          pagination,
          ...(items.length === 0
            ? buildEmptyListDiagnostics({
                command: 'console',
                scopedCount: scopedMessages.length,
                hiddenByEpoch,
                currentEpoch,
              })
            : {}),
        }
      }
      case 'errors': {
        const targetTabId = queryTargetTabId
        if (action === 'clear') {
          const before = state.session.pageErrors.length
          state.session.pageErrors = state.session.pageErrors.filter(
            (error) => targetTabId !== null && error.tabId !== targetTabId,
          )
          return { cleared: before - state.session.pageErrors.length }
        }
        const since = readNumberArg(args, 'since', 0)
        const currentEpoch = targetTabId === null ? null : getPageEpoch(state, targetTabId)
        const scopedErrors =
          targetTabId === null
            ? state.session.pageErrors
            : state.session.pageErrors.filter((error) => error.tabId === targetTabId)
        const passesEpoch = (error: PageErrorItem): boolean =>
          args.allEpochs === true ||
          currentEpoch === null ||
          error.pageEpoch == null ||
          error.pageEpoch === currentEpoch
        const errors = scopedErrors.filter(
          (error) => error.timestamp >= since && passesEpoch(error),
        )
        const { items, pagination } = paginateList(errors, pageIdx, pageSize, {
          limit: readOptionalNumberArg(args, 'limit'),
          cursor: readStringArg(args, 'cursor'),
          queryKey: { command, queryTargetTabId, since, allEpochs: args.allEpochs },
        })
        // 被 epoch 隐藏的错误只用于空结果诊断，不参与返回列表
        const hiddenByEpoch =
          items.length === 0 && args.allEpochs !== true
            ? scopedErrors
                .filter((error) => error.timestamp >= since && !passesEpoch(error))
                .map((error) => {
                  const errorText = String(error.error || '')
                  return {
                    summary: summarizeHiddenRecord(
                      error.url ? `${errorText} @ ${error.url}` : errorText,
                    ),
                  }
                })
            : []
        return {
          errors: items,
          pagination,
          ...(items.length === 0
            ? buildEmptyListDiagnostics({
                command: 'errors',
                scopedCount: scopedErrors.length,
                hiddenByEpoch,
                currentEpoch,
              })
            : {}),
        }
      }
      default:
        throw unsupportedCommandError(command)
    }
  }

  return { handleDiagnosticsCommand }
}
