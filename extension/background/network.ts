import type {
  ExtensionState,
  GetTargetTab,
  NetworkRequestRecord,
  NetworkRoute,
  SendDebuggerCommand,
  TabInput,
} from './types.js'
import type { MockResponseOptions } from '../../src/core/mock-response.js'
import { paginateList } from './pagination.js'
import { buildHarEntry } from './network-har.js'
import { createBodyFetcher } from './network-body.js'
import { createHarCaptureController } from './network-capture.js'
import {
  getNetworkRequestById,
  matchesNetworkRequestFilters,
  summarizeNetworkRequest,
} from './network-records.js'
import { storageLocalGetOrEmpty, storageLocalSetIfAvailable } from './chrome.js'
import { createCodedError } from './errors.js'
import { createNetworkInterceptionController } from './network-interception.js'
import { createHarLifecycleController } from './network-har-lifecycle.js'

interface NetworkDomainDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  sendRawDebuggerCommand: SendDebuggerCommand
  sendDebuggerCommand: SendDebuggerCommand
  storageLocalGet?: (key: string) => Promise<Record<string, unknown>>
  storageLocalSet?: (items: Record<string, unknown>) => Promise<void>
}

interface NetworkRouteOptions extends MockResponseOptions {
  abort?: boolean
  body?: unknown
}

function createNetworkRouteId(): string {
  return `route_${crypto.randomUUID().replaceAll('-', '')}`
}

/**
 * 创建网络域：请求列表与详情、拦截规则，以及 HAR 录制导出。
 */
export function createNetworkDomain({
  state,
  getTargetTab,
  sendRawDebuggerCommand,
  sendDebuggerCommand,
  storageLocalGet = storageLocalGetOrEmpty,
  storageLocalSet = storageLocalSetIfAvailable,
}: NetworkDomainDependencies) {
  const captureController = createHarCaptureController({ state, storageLocalGet, storageLocalSet })

  const captureWindowCache = new WeakMap<
    object,
    { requestCount: number; members: Set<NetworkRequestRecord> }
  >()
  const bodyFetcher = createBodyFetcher({
    state,
    sendRawDebuggerCommand,
    shouldFetchBody: (record, capture) => {
      if (!capture || capture.maxRequests === null) return true
      const requestCount = state.network.requests.length
      let cached = captureWindowCache.get(capture)
      if (!cached || cached.requestCount !== requestCount) {
        cached = {
          requestCount,
          members: new Set(captureController.captureRequests(capture)),
        }
        captureWindowCache.set(capture, cached)
      }
      return cached.members.has(record)
    },
  })

  const interception = createNetworkInterceptionController({
    state,
    sendRawDebuggerCommand,
    captureController,
    bodyFetcher,
  })
  const harLifecycle = createHarLifecycleController({
    state,
    getTargetTab,
    sendDebuggerCommand,
    captureController,
    bodyFetcher,
  })

  async function routeRequest(
    tabId: TabInput,
    url: string,
    options: NetworkRouteOptions = {},
  ): Promise<{ route: NetworkRoute; routes: NetworkRoute[] }> {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(tab.id, 'Network.enable', {})
    const route: NetworkRoute = {
      id: createNetworkRouteId(),
      pattern: String(url || '').trim(),
      abort: Boolean(options.abort),
      body: options.body === undefined ? undefined : options.body,
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.headers && Object.keys(options.headers).length > 0
        ? { headers: { ...options.headers } }
        : {}),
      ...(options.removeHeaders && options.removeHeaders.length > 0
        ? { removeHeaders: [...options.removeHeaders] }
        : {}),
      createdAt: new Date().toISOString(),
    }

    if (!route.pattern) {
      throw new Error('missing url pattern')
    }

    state.network.routes.push(route)
    await interception.refreshInterceptors()

    return {
      route,
      routes: state.network.routes,
    }
  }

  function listRoutes(pageIdx?: number, pageSize?: number, limit?: number, cursor?: string) {
    const { items, pagination } = paginateList(state.network.routes, pageIdx, pageSize, {
      limit,
      cursor,
      defaultLimit: 50,
      maxLimit: 200,
      queryKey: 'routes',
      getKey: (route) => String(route.id),
    })
    return { routes: items, total: state.network.routes.length, pagination }
  }

  async function unrouteRequest(tabId: TabInput, url: string): Promise<{ routes: NetworkRoute[] }> {
    if (tabId !== null && tabId !== undefined) {
      await getTargetTab(tabId)
    }

    if (url) {
      state.network.routes = state.network.routes.filter((route) => route.pattern !== String(url))
    } else {
      state.network.routes = []
    }

    await interception.refreshInterceptors()

    return {
      routes: state.network.routes,
    }
  }

  function listRequests(filters: Record<string, unknown> = {}): Record<string, unknown> {
    const filtered = state.network.requests.filter((record) =>
      matchesNetworkRequestFilters(record, filters),
    )
    // newest 只在过滤之后反转，未排序时保持记录写入顺序（oldest）；不改动源数组
    const requests = filters.sort === 'newest' ? [...filtered].reverse() : filtered
    const summarized = requests.map((record) =>
      summarizeNetworkRequest(record, filters.includeDetails === true),
    )
    // 分页作用在过滤/摘要之后；越界 pageIdx 回退第一页并带 invalidPage 标记
    const { pageIdx, pageSize, limit, cursor, ...queryKey } = filters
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
    const scopedTabId = typeof filters.tabId === 'number' ? filters.tabId : null
    const hasTabHistory =
      scopedTabId !== null && state.network.requests.some((record) => record.tabId === scopedTabId)
    const hasEpochHistory =
      scopedTabId !== null &&
      (typeof filters.pageEpoch === 'number' || filters.currentEpochs !== undefined) &&
      state.network.requests.some(
        (record) =>
          record.tabId === scopedTabId &&
          !matchesNetworkRequestFilters(record, filters) &&
          matchesNetworkRequestFilters(record, {
            ...filters,
            pageEpoch: undefined,
            currentEpochs: undefined,
          }),
      )
    const emptyReason =
      items.length > 0
        ? null
        : scopedTabId !== null && !hasTabHistory && !state.targeting.attachedTabs.has(scopedTabId)
          ? 'NOT_ATTACHED'
          : hasEpochHistory
            ? 'EPOCH_FILTERED'
            : state.network.requests.length === 0
              ? 'NO_DATA'
              : 'FILTERED_OUT'
    const result: Record<string, unknown> = {
      total: requests.length,
      requests: items,
      empty: items.length === 0,
      ...(emptyReason ? { emptyReason } : {}),
      pagination,
    }
    const unscopedFilters = { ...filters }
    delete unscopedFilters.tabId
    delete unscopedFilters.pageEpoch
    delete unscopedFilters.currentEpochs
    // 保留文本、类型等过滤条件，只有确因 tab/epoch 范围而隐藏记录时才提示扩范围。
    const hasRequestsOutsideScope = state.network.requests.some(
      (record) =>
        !matchesNetworkRequestFilters(record, filters) &&
        matchesNetworkRequestFilters(record, unscopedFilters),
    )
    if (emptyReason === 'NOT_ATTACHED') {
      result.meta = {
        suggestedAction:
          'The tab was not attached when requests occurred; missed requests cannot be recovered. Create managed tabs with tab new, or start HAR capture before triggering the action.',
      }
    } else if (emptyReason === 'EPOCH_FILTERED') {
      result.meta = {
        suggestedAction:
          'Requests exist in another page epoch. Run network requests --all-epochs to inspect them.',
      }
    } else if (
      (requests.length === 0 || hasRequestsOutsideScope) &&
      filters.allTabs !== true &&
      filters.allEpochs !== true
    ) {
      const crossTabScope = scopedTabId === null
      const scopeMessage =
        requests.length === 0
          ? crossTabScope
            ? 'No requests matched across all tabs/page epochs.'
            : 'No requests matched the current tab/current page epoch.'
          : 'Additional requests matching the filters exist outside the current tab/current page epoch.'
      result.meta = {
        suggestedAction:
          `${scopeMessage} Run network requests --all-tabs --all-epochs to inspect historical or cross-tab requests.` +
          (crossTabScope
            ? ' Results are aggregated across tabs; filter requests[].tabId or pass --tab <tN> to narrow.'
            : ''),
      }
    }
    return result
  }

  async function getRequestDetail(
    requestId: string,
    tabId?: number | null,
  ): Promise<Record<string, unknown>> {
    const record = getNetworkRequestById(state, String(requestId || ''), tabId)
    if (!record) {
      if (/^r\d+$/i.test(requestId)) {
        throw createCodedError(
          `network request ref is stale or unknown: ${requestId}`,
          'STALE_REQUEST_REF',
          {
            suggestedAction: 'Run network requests again and use a ref from the current result.',
          },
        )
      }
      throw new Error(`network request not found: ${requestId}`)
    }
    const capture = captureController.getCapture()
    await bodyFetcher.fetchRequestBody(
      record,
      state.network.harRecording && record.harCaptureId === capture?.id ? capture : null,
    )

    return {
      request: record,
      summary: summarizeNetworkRequest(record),
      harEntry: buildHarEntry(record),
    }
  }

  return {
    refreshInterceptors: interception.refreshInterceptors,
    handleRequestPaused: interception.handleRequestPaused,
    handleEvent: interception.handleEvent,
    routeRequest,
    unrouteRequest,
    listRoutes,
    listRequests,
    getRequestDetail,
    startHar: harLifecycle.startHar,
    stopHar: harLifecycle.stopHar,
    getHarStatus: harLifecycle.getHarStatus,
    recoverHar: harLifecycle.recoverHar,
  }
}
