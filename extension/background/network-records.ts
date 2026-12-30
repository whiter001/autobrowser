import type { ExtensionState, NetworkRequestRecord } from './types.js'
import { getNetworkEpoch } from './targeting.js'
import { paginateList } from './pagination.js'
import { createCodedError } from './errors.js'
import { toTextValue } from '../../src/core/text.js'
import {
  networkFilterMatches,
  parseNetworkFilterSpec,
  type NetworkFilterSpec,
} from '../../src/core/network-filter.js'

/** 全局请求列表的绝对上限，与 HAR 配置无关，防止长时间运行时内存无界增长 */
export const GLOBAL_REQUEST_HARD_CAP = 10_000

/** 稳定短引用（rN）由 nextRequestRef 全局分配，不随 tab 或 pageEpoch 变化 */
const STABLE_REQUEST_REF_PATTERN = /^r\d+$/i

/** 已被全局缓冲淘汰的请求对象：淘汰后不再允许异步回写 body */
export const evictedRequests = new WeakSet<NetworkRequestRecord>()

/**
 * 把任意 headers 值统一成字符串键值对；未提供时返回空对象，省去调用方到处判空。
 */
export function normalizeHeaders(
  headers: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!headers || typeof headers !== 'object') {
    return {}
  }

  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [String(name), toTextValue(value)]),
  )
}

/**
 * 把 headers 展开成 HAR 需要的 [{name, value}] 形式。
 */
export function normalizeHeaderPairs(
  headers: Record<string, string>,
): Array<{ name: string; value: string }> {
  return Object.entries(headers).map(([name, value]) => ({ name, value }))
}

/**
 * 生成 `tabId:requestId` 复合键；无标签的请求用 global 前缀，以区分全局抓包与页面抓包。
 */
export function createNetworkRequestKey(tabId: number | null, requestId: string): string {
  return `${tabId === null ? 'global' : tabId}:${requestId}`
}

/**
 * 按 id 合并写入请求记录：CDP 会分多次事件补全同一条请求，这里保证后到的事件覆盖前值。
 */
export function upsertNetworkRequest(
  state: ExtensionState,
  record: NetworkRequestRecord,
): NetworkRequestRecord {
  const key = String(record.id || '')
  if (!key) {
    return record
  }

  const existing: NetworkRequestRecord = state.network.requestMap.get(key) || { id: key }
  // 请求代次以首次写入为准：长请求跨路由收尾时后到的 CDP 事件不能把它的 networkEpoch 跳到新代次。
  // 新记录优先用调用方显式传入值，否则按当前 tab 的跨文档代次定档，无 tabId 时为 null。
  const resolvedNetworkEpoch =
    (typeof existing.networkEpoch === 'number' ? existing.networkEpoch : null) ??
    (typeof record.networkEpoch === 'number'
      ? record.networkEpoch
      : typeof record.tabId === 'number'
        ? getNetworkEpoch(state, record.tabId)
        : null)
  // 保持单次请求对象身份，异步 body 只写回该对象，不按可复用的 CDP id 覆盖新请求。
  const merged = Object.assign(existing, record, { networkEpoch: resolvedNetworkEpoch })
  if (!merged.ref) {
    state.network.nextRequestRef = (state.network.nextRequestRef ?? 0) + 1
    merged.ref = `r${state.network.nextRequestRef}`
  }
  state.network.requestMap.set(key, merged)

  const index = state.network.requestIndex.get(key)
  if (index !== undefined) {
    state.network.requests[index] = merged
  } else {
    state.network.requestIndex.set(key, state.network.requests.length)
    state.network.requests.push(merged)
  }

  // 全局缓冲只受硬上限约束：HAR 的 maxRequests 是某次 capture 的导出窗口，
  // 若在这里裁剪会毁掉与 HAR 无关的跨 tab 历史（且 stop 后无法恢复）。
  if (state.network.requests.length > GLOBAL_REQUEST_HARD_CAP) {
    const removed = state.network.requests.splice(
      0,
      state.network.requests.length - GLOBAL_REQUEST_HARD_CAP,
    )
    for (const item of removed) {
      if (item && typeof item.id === 'string') {
        evictedRequests.add(item)
        state.network.requestMap.delete(item.id)
      }
    }
    // splice 会让所有下标前移，裁剪不频繁，直接整体重建下标表最简单可靠
    state.network.requestIndex.clear()
    for (let i = 0; i < state.network.requests.length; i += 1) {
      const itemId = state.network.requests[i]?.id
      if (typeof itemId === 'string') {
        state.network.requestIndex.set(itemId, i)
      }
    }
  }

  return merged
}

/**
 * 优先按复合键精确取，失败后按裸 requestId 兜底，兼容不同来源写入的记录。
 */
export function getNetworkRequestById(
  state: ExtensionState,
  requestId: string,
  tabId?: number | null,
): NetworkRequestRecord | null {
  if (!requestId) {
    return null
  }

  // rN 是全局分配的稳定引用，不随目标 tab 或 pageEpoch 清除：优先按 ref 全局匹配，
  // 不受传入 tabId 限制；未命中再回退到原有 tab 作用域解析（兼容以 rN 字面值作 CDP requestId 的记录）。
  if (STABLE_REQUEST_REF_PATTERN.test(requestId)) {
    const refTarget = requestId.toLowerCase()
    const byGlobalRef = state.network.requests.find(
      (item) => item?.ref?.toLowerCase() === refTarget,
    )
    if (byGlobalRef) return byGlobalRef
  }

  const exact = state.network.requestMap.get(requestId)
  if (exact && (typeof tabId !== 'number' || exact.tabId === tabId)) {
    return exact
  }
  const byRef = state.network.requests.find(
    (item) => item?.ref === requestId && (typeof tabId !== 'number' || item.tabId === tabId),
  )
  if (byRef) return byRef
  const matches = state.network.requests.filter(
    (item) =>
      (item?.ref === requestId || item?.requestId === requestId || item?.id === requestId) &&
      (typeof tabId !== 'number' || item.tabId === tabId),
  )
  if (new Set(matches.map((item) => item.tabId)).size > 1) {
    throw new Error(
      `network request id is ambiguous across tabs: ${requestId}; use the full tabId:requestId id`,
    )
  }
  return (
    matches.find((item) => item.id === createNetworkRequestKey(item.tabId ?? null, requestId)) ||
    matches.at(-1) ||
    null
  )
}

/**
 * 输出请求摘要；只有 includeDetails 时才附带请求/响应细节，用于控制响应体积。
 */
export function summarizeNetworkRequest(
  record: NetworkRequestRecord,
  includeDetails = false,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    ref: record.ref,
    id: record.id,
    requestId: record.requestId,
    tabId: record.tabId,
    pageEpoch: record.pageEpoch ?? null,
    networkEpoch: record.networkEpoch ?? null,
    url: record.url,
    method: record.method,
    resourceType: record.resourceType,
    status: record.status ?? null,
    statusText: record.statusText ?? null,
    routeId: record.routeId ?? null,
    routeAction: record.routeAction ?? null,
    finishedAt: record.finishedAt ?? null,
    startedAt: record.startedAt ?? null,
    durationMs: record.durationMs ?? null,
    errorText: record.errorText ?? null,
    requestBodyTruncated: Boolean(record.postDataTruncated),
    requestBodyBytes: record.postDataBytes ?? null,
    responseBodyTruncated: Boolean(record.responseBodyTruncated),
    responseBodyBytes: record.responseBodyBytes ?? null,
    responseMimeType: record.responseMimeType ?? null,
    // 仅在 getResponseBody 失败时透出原因，正常请求保持原体积与形状
    ...(record.responseBodyError ? { responseBodyError: record.responseBodyError } : {}),
  }
  if (includeDetails) {
    summary.requestHeaders = record.requestHeaders ?? null
    summary.responseHeaders = record.responseHeaders ?? null
    summary.requestBody = typeof record.postData === 'string' ? record.postData : null
    summary.responseBody = typeof record.responseBody === 'string' ? record.responseBody : null
  }
  return summary
}

function parseNetworkStatusFilter(
  statusFilter: string,
): (status: number | null | undefined) => boolean {
  const tokens = String(statusFilter || '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean)

  if (tokens.length === 0) {
    return () => true
  }

  return (status) => {
    const numericStatus = Number(status || 0)
    return tokens.some((token) => {
      if (/^\dxx$/i.test(token)) {
        return Math.floor(numericStatus / 100) === Number(token[0])
      }

      if (/^\d{3}-\d{3}$/.test(token)) {
        // 正则已保证是两段数字
        const [start, end] = token.split('-').map((value) => Number(value))
        return numericStatus >= start! && numericStatus <= end!
      }

      return numericStatus === Number(token)
    })
  }
}

/** 拆分逗号分隔的资源类型过滤值并统一小写；type 与 resourceType 取并集。 */
function parseTypeTokens(value: unknown): string[] {
  return toTextValue(value || '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
}

/** 编译一次 filter 文本；非法正则转成稳定的 INVALID_COMMAND_ARGS，避免裸 RegExp 异常。 */
function compileNetworkFilter(filter: unknown): NetworkFilterSpec | null {
  const filterText = toTextValue(filter || '').trim()
  if (!filterText) return null
  try {
    return parseNetworkFilterSpec(filterText)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw createCodedError(message, 'INVALID_COMMAND_ARGS', {
      retryable: false,
      details: { field: 'filter', value: filterText },
    })
  }
}

/**
 * 按文本、资源类型等过滤条件判断请求是否命中，供 list 与 HAR 导出复用。
 * filterSpec 可由 buildNetworkRequestList 预先编译一次传入；纯函数直调遇到非法正则返回 false。
 */
export function matchesNetworkRequestFilters(
  record: NetworkRequestRecord,
  filters: Record<string, unknown>,
  filterSpec?: NetworkFilterSpec | null,
): boolean {
  const filterText = recoverMsysPathConvertedFilter(filters.filter).value.trim()
  const typeFilter = [...parseTypeTokens(filters.type), ...parseTypeTokens(filters.resourceType)]
  const methodFilter = toTextValue(filters.method || '')
    .trim()
    .toUpperCase()
  const statusMatches = parseNetworkStatusFilter(toTextValue(filters.status || ''))
  if (typeof filters.tabId === 'number' && record.tabId !== filters.tabId) return false
  if (typeof filters.pageEpoch === 'number' && record.pageEpoch !== filters.pageEpoch) return false
  // networkEpoch 过滤按跨文档代次判定；兼容缺少 networkEpoch 的旧记录时回退 pageEpoch
  if (
    typeof filters.networkEpoch === 'number' &&
    (record.networkEpoch ?? record.pageEpoch) !== filters.networkEpoch
  )
    return false
  if (
    filters.currentEpochs &&
    typeof filters.currentEpochs === 'object' &&
    typeof record.tabId === 'number'
  ) {
    const currentEpoch = (filters.currentEpochs as Record<number, number>)[record.tabId]
    if (typeof currentEpoch === 'number' && record.pageEpoch !== currentEpoch) return false
  }
  if (
    filters.currentNetworkEpochs &&
    typeof filters.currentNetworkEpochs === 'object' &&
    typeof record.tabId === 'number'
  ) {
    const currentNetworkEpoch = (filters.currentNetworkEpochs as Record<number, number>)[
      record.tabId
    ]
    if (
      typeof currentNetworkEpoch === 'number' &&
      (record.networkEpoch ?? record.pageEpoch) !== currentNetworkEpoch
    )
      return false
  }

  let resolvedFilterSpec: NetworkFilterSpec | null
  if (filterSpec !== undefined) {
    resolvedFilterSpec = filterSpec
  } else if (filterText) {
    try {
      resolvedFilterSpec = parseNetworkFilterSpec(filterText)
    } catch {
      // 谓词直调不能因为非法正则把异常抛给逐条过滤流程
      return false
    }
  } else {
    resolvedFilterSpec = null
  }

  if (resolvedFilterSpec) {
    // 保留原始大小写：字面量已带 i，用户正则未写 i 时按 search 约定区分大小写
    const haystack = [
      record.id,
      record.requestId,
      record.url,
      record.method,
      record.resourceType,
      record.statusText,
      record.errorText,
    ]
      .map((value) => String(value || ''))
      .join(' ')

    if (!networkFilterMatches(resolvedFilterSpec, haystack)) {
      return false
    }
  }

  if (typeFilter.length > 0) {
    const requestType = String(record.resourceType || '')
      .trim()
      .toLowerCase()
    if (!typeFilter.includes(requestType)) {
      return false
    }
  }

  if (methodFilter && String(record.method || '').toUpperCase() !== methodFilter) {
    return false
  }

  if (!statusMatches(record.status)) {
    return false
  }

  return true
}

const PERFORMANCE_FALLBACK_HINT =
  "XHR/fetch requests issued before the debugger attached or evicted from the buffer cannot be recovered; run eval with performance.getEntriesByType('resource').map(e=>e.name) to confirm resource URLs already issued by the current document (URLs and timing only; no headers or response bodies)."

/**
 * 识别被 Git Bash/MSYS 在进程启动前改写成 Windows 安装路径的参数：
 * 用户写 `--filter /listing/test` 时 MSYS 把开头的 `/` 当成根路径，改写成
 * `C:/Program Files/Git/listing/test`（反斜杠分隔或 msys64/mingw64/cygwin64 根同样会出现）。
 * 捕获组 1 是 MSYS 安装根（含末尾分隔符），组 2 是根之后被保留的原始路径。
 */
const MSYS_PATH_CONVERTED_FILTER_PATTERN =
  /^([A-Za-z]:[\\/](?:Program Files(?: \(x86\))?[\\/]Git|msys64|mingw64|cygwin64)[\\/])(.*)$/i

/**
 * 还原被 MSYS 改写的 --filter 值：去掉安装根前缀并重新补回开头的 `/`。
 * 仅做前缀剥离，不 trim 内部字符；不匹配时原样返回且 recoveredFrom 为 null。
 * 注意：`network requests --filter` 过滤的是请求 URL（HTTP 为 https://...），
 * 正常过滤值不会是 `C:/Program Files/Git/...` 这类本地路径，因此自动还原安全且收益明确。
 * 若用户原本写的是 `/pattern/i` 正则，MSYS 会改写成 `<root>/pattern/i`，还原后仍按正则语义解析。
 */
export function recoverMsysPathConvertedFilter(raw: unknown): {
  value: string
  recoveredFrom: string | null
} {
  const original = toTextValue(raw ?? '')
  const match = MSYS_PATH_CONVERTED_FILTER_PATTERN.exec(original)
  if (!match) {
    return { value: original, recoveredFrom: null }
  }
  // MSYS 只会把开头的 `/` 改写成 `<root>/`，所以去掉根后重新拼一个 `/` 即还原原始参数。
  const root = match[1] ?? ''
  const tail = match[2] ?? ''
  // 根是反斜杠分隔（C:\Program Files\Git\...）时，尾部反斜杠是 Windows 路径分隔符而非正则转义，
  // 归一成 `/` 才能匹配请求 URL；根是正斜杠时保留尾部原样，避免破坏 /policy\/list/ 这类正则转义。
  const normalizedTail = root.includes('\\') ? tail.replaceAll('\\', '/') : tail
  return { value: `/${normalizedTail}`, recoveredFrom: original }
}

/** 发生 MSYS 自动还原时同时给出结构化字段与可读 warning，供 AI 核对本次实际生效值并知道下次可规避改写。 */
const MSYS_FILTER_RECOVERY_WARNING = (from: string, to: string): string =>
  `The filter value "${from}" looked like a Git Bash/MSYS path-converted argument (a leading /path was rewritten to a C:/.../Git/... path before reaching CLI); it was automatically restored to "${to}" and used for this query. To avoid the rewrite entirely, prefix the command with MSYS_NO_PATHCONV=1 (or MSYS2_ARG_CONV_EXCL="*").`

const FILTER_SYNTAX_HINT =
  '--filter matches url, id, requestId, method, resourceType, statusText and errorText. Plain text is a case-insensitive literal substring; /pattern/flags is a JavaScript regex (for example /common-trade/i; add i for case-insensitive matching). Requests captured before the debugger attached or already evicted cannot be recovered; run network requests --all-epochs --all-tabs or inspect a HAR capture to verify.'

function truncateHintText(value: string, max = 120): string {
  return value.length > max ? `${value.slice(0, max)}...` : value
}

/** 失败请求示例：截断 URL + 失败原因（HTTP 状态或 errorText），供空态 suggestedAction 一行展示 */
function summarizeFailedNetworkRequest(record: NetworkRequestRecord): string {
  const url = truncateHintText(toTextValue(record.url))
  const status =
    typeof record.status === 'number' && record.status >= 400 ? `HTTP ${record.status}` : ''
  const errorText = truncateHintText(toTextValue(record.errorText))
  const reason = errorText && status ? `${status} ${errorText}` : errorText || status || 'failed'
  const label = url || toTextValue(record.id) || toTextValue(record.ref) || 'unknown request'
  return `${label} (${reason})`
}

/**
 * 根据过滤条件生成请求列表结果（分页、空态原因与范围提示）。
 */
export function buildNetworkRequestList(
  state: ExtensionState,
  filters: Record<string, unknown> = {},
): Record<string, unknown> {
  // 统一先还原被 Git Bash/MSYS 改写的 filter，后续过滤、范围诊断、appliedFilters 与分页游标
  // 的 queryKey 都基于 effectiveFilters，保证第二页游标的 filter 指纹与实际生效值一致。
  const filterRecovery = recoverMsysPathConvertedFilter(filters.filter)
  const effectiveFilters: Record<string, unknown> =
    filterRecovery.recoveredFrom !== null ? { ...filters, filter: filterRecovery.value } : filters
  // 正则只编译一次，后续逐条过滤与范围诊断复用同一规格，避免每条记录 new RegExp
  const filterSpec = compileNetworkFilter(effectiveFilters.filter)
  const filtered = state.network.requests.filter((record) =>
    matchesNetworkRequestFilters(record, effectiveFilters, filterSpec),
  )
  // newest 只在过滤之后反转，未排序时保持记录写入顺序（oldest）；不改动源数组
  const requests = effectiveFilters.sort === 'newest' ? [...filtered].reverse() : filtered
  const summarized = requests.map((record) =>
    summarizeNetworkRequest(record, effectiveFilters.includeDetails === true),
  )
  // 分页作用在过滤/摘要之后；越界 pageIdx 回退第一页并带 invalidPage 标记
  const { pageIdx, pageSize, limit, cursor, ...queryKey } = effectiveFilters
  const { items, pagination } = paginateList(
    summarized,
    pageIdx as number | undefined,
    pageSize as number | undefined,
    {
      limit: limit as number | undefined,
      cursor: cursor as string | undefined,
      queryKey,
      getKey: (item) => String(item.ref || item.id),
    },
  )
  const scopedTabId = typeof effectiveFilters.tabId === 'number' ? effectiveFilters.tabId : null
  const hasTabHistory =
    scopedTabId !== null && state.network.requests.some((record) => record.tabId === scopedTabId)
  const unscopedFilters = { ...effectiveFilters }
  delete unscopedFilters.tabId
  delete unscopedFilters.pageEpoch
  delete unscopedFilters.networkEpoch
  delete unscopedFilters.currentEpochs
  delete unscopedFilters.currentNetworkEpochs
  const filtersWithoutEpoch = { ...effectiveFilters }
  delete filtersWithoutEpoch.pageEpoch
  delete filtersWithoutEpoch.networkEpoch
  delete filtersWithoutEpoch.currentEpochs
  delete filtersWithoutEpoch.currentNetworkEpochs
  const unscopedMatches = state.network.requests.filter((record) =>
    matchesNetworkRequestFilters(record, unscopedFilters, filterSpec),
  )
  const epochScoped =
    typeof effectiveFilters.pageEpoch === 'number' ||
    typeof effectiveFilters.networkEpoch === 'number' ||
    effectiveFilters.currentEpochs !== undefined ||
    effectiveFilters.currentNetworkEpochs !== undefined
  // 被 epoch 排除但仍满足其它过滤条件的记录：空态诊断与失败请求提示都基于它
  const epochExcludedRecords = epochScoped
    ? state.network.requests.filter(
        (record) =>
          matchesNetworkRequestFilters(record, filtersWithoutEpoch, filterSpec) &&
          !matchesNetworkRequestFilters(record, effectiveFilters, filterSpec),
      )
    : []
  const epochExcluded = epochExcludedRecords.length > 0
  const hiddenFailedRecords = epochExcludedRecords.filter(
    (record) =>
      Boolean(record.errorText) || (typeof record.status === 'number' && record.status >= 400),
  )
  const hiddenFailedCount = hiddenFailedRecords.length
  const emptyReason =
    items.length > 0
      ? null
      : scopedTabId !== null && !hasTabHistory && !state.targeting.attachedTabs.has(scopedTabId)
        ? 'NOT_ATTACHED'
        : state.network.requests.length === 0
          ? 'NO_DATA'
          : epochExcluded
            ? 'EPOCH_FILTERED'
            : unscopedMatches.length === 0
              ? 'FILTERED_OUT'
              : 'EPOCH_FILTERED'
  const appliedFilters: Record<string, string> = {}
  for (const key of ['filter', 'type', 'resourceType', 'method', 'status'] as const) {
    const value = toTextValue(effectiveFilters[key] ?? '')
    if (value.trim()) appliedFilters[key] = value
  }
  const result: Record<string, unknown> = {
    total: requests.length,
    requests: items,
    empty: items.length === 0,
    ...(emptyReason ? { emptyReason } : {}),
    ...(Object.keys(appliedFilters).length > 0 ? { appliedFilters } : {}),
    ...(hiddenFailedCount > 0 ? { hiddenFailedCount } : {}),
    // 仅在 epoch 过滤生效时附带，便于调用方区分被 epoch 隐藏的匹配条数
    ...(epochScoped ? { hiddenByEpochCount: epochExcludedRecords.length } : {}),
    ...(filterRecovery.recoveredFrom !== null
      ? {
          filterRecovery: {
            from: filterRecovery.recoveredFrom,
            to: filterRecovery.value,
            reason: 'msys-path-conversion',
          },
          warnings: [
            MSYS_FILTER_RECOVERY_WARNING(filterRecovery.recoveredFrom, filterRecovery.value),
          ],
        }
      : {}),
    pagination,
  }
  // 保留文本、类型等过滤条件，只有确因 tab/epoch 范围而隐藏记录时才提示扩范围。
  const hasRequestsOutsideScope = unscopedMatches.some(
    (record) => !matchesNetworkRequestFilters(record, effectiveFilters, filterSpec),
  )
  let suggestedAction = ''
  if (emptyReason === 'NOT_ATTACHED') {
    // tab attach 只做 workspace 绑定，不会启动 CDP/Network；已绑定 workspace 的 tab 要明确区分这一点
    const workspaceAttached = scopedTabId !== null && state.workspaces.attachments.has(scopedTabId)
    suggestedAction = workspaceAttached
      ? "The tab is attached to the current workspace, but debugger Network capture has not started yet. Before triggering the target request, run any page command on the tab or 'network har start --tab <tN>' to start capture; requests already issued cannot be recovered, use eval with performance.getEntriesByType('resource') to verify already-issued URLs (URLs and timing only; no headers or response bodies)."
      : "Network capture has not started on this tab, so requests issued before capture cannot be recovered. 'tab attach' only binds the tab to the workspace and does not start debugger Network capture; before triggering the action, run any page command on the tab or 'network har start --tab <tN>' to start capture, then use eval with performance.getEntriesByType('resource') to check already-issued URLs."
  } else if (emptyReason === 'EPOCH_FILTERED') {
    const hasCrossTabMatches =
      scopedTabId !== null && unscopedMatches.some((record) => record.tabId !== scopedTabId)
    if (epochExcluded && hasCrossTabMatches) {
      // 当前 tab 内已有被 epoch 隐藏的匹配项：先保留当前 tab/filter 加 --all-epochs，
      // 避免把其它 tab 的数百条无关请求一起带出来；仅当仍不够时再提示加 --all-tabs。
      suggestedAction =
        'Matching requests exist in another page epoch and in other tabs. Start with network requests --all-epochs (keeps the current tab and filters); if that is still not enough, add --all-tabs (network requests --all-tabs --all-epochs).'
    } else if (epochExcluded) {
      suggestedAction =
        'Requests exist in another page epoch within the current scope. Run network requests --all-epochs (keeps the current tab and filters) to inspect them.'
    } else {
      suggestedAction =
        'Matching requests exist outside the current tab scope. Run network requests --all-tabs --all-epochs to inspect them.'
    }
    if (hiddenFailedCount > 0) {
      // 被 epoch 隐藏的失败请求往往就是空白页/模块脚本加载失败的根因，直接在提示里给出示例
      const examples = hiddenFailedRecords.slice(-2).map(summarizeFailedNetworkRequest).join('; ')
      suggestedAction +=
        ` ${hiddenFailedCount} hidden request(s) failed: ${examples}.` +
        ' Run network requests --all-epochs to inspect them; add --all-tabs if you also need other tabs.'
    }
  } else if (
    emptyReason !== 'FILTERED_OUT' &&
    (requests.length === 0 || hasRequestsOutsideScope) &&
    effectiveFilters.allTabs !== true &&
    effectiveFilters.allEpochs !== true
  ) {
    const crossTabScope = scopedTabId === null
    const scopeMessage =
      requests.length === 0
        ? crossTabScope
          ? 'No requests matched across all tabs/page epochs.'
          : 'No requests matched the current tab/current page epoch.'
        : 'Additional requests matching the filters exist outside the current tab/current page epoch.'
    suggestedAction =
      `${scopeMessage} Run network requests --all-tabs --all-epochs to inspect historical or cross-tab requests.` +
      (crossTabScope
        ? ' Results are aggregated across tabs; filter requests[].tabId or pass --tab <tN> to narrow.'
        : '')
  }
  if (emptyReason === 'FILTERED_OUT') {
    // 调用方无法从 total:0 判断 filter 是否送达以及匹配语义，明确回显字面量与正则规则
    suggestedAction = FILTER_SYNTAX_HINT
    if (filterRecovery.recoveredFrom !== null) {
      // 本次已按还原值过滤过，但仍空；说明已自动还原并给出下次规避 MSYS 改写的方式
      suggestedAction =
        `The filter value "${filterRecovery.recoveredFrom}" looked like a Git Bash/MSYS path-converted argument and was automatically restored to "${filterRecovery.value}" for this query, but no captured request matched it. ` +
        `To avoid the rewrite entirely, prefix the command with MSYS_NO_PATHCONV=1 (or MSYS2_ARG_CONV_EXCL="*"). ` +
        suggestedAction
    }
  }
  if (emptyReason === 'NO_DATA' || emptyReason === 'FILTERED_OUT') {
    suggestedAction = suggestedAction
      ? `${suggestedAction} ${PERFORMANCE_FALLBACK_HINT}`
      : PERFORMANCE_FALLBACK_HINT
  }
  if (suggestedAction) {
    // 放结果顶层而非 result.meta：路由末尾 attachCommandMeta 会整体覆盖 result.meta，
    // 放 meta 内的提示在真实命令链路会被吞掉；顶层字段也不影响 allTabs 无 meta 的契约。
    result.suggestedAction = suggestedAction
  }
  return result
}
