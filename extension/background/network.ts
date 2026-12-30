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
  GLOBAL_REQUEST_HARD_CAP,
  buildNetworkRequestList,
  getNetworkRequestById,
  summarizeNetworkRequest,
} from './network-records.js'
import { storageLocalGetOrEmpty, storageLocalSetIfAvailable } from './chrome.js'
import { createCodedError } from './errors.js'
import { createNetworkInterceptionController } from './network-interception.js'
import { NETWORK_ENABLE_PARAMS } from './network-enable-params.js'
import { createHarLifecycleController } from './network-har-lifecycle.js'
import { resolveTabInput } from './targeting.js'
import { matchNetworkResourceType } from '../../src/core/network-options.js'

interface NetworkDomainDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  sendRawDebuggerCommand: SendDebuggerCommand
  sendDebuggerCommand: SendDebuggerCommand
  storageLocalGet?: (key: string) => Promise<Record<string, unknown>>
  storageLocalSet?: (items: Record<string, unknown>) => Promise<void>
  /** tab 的 Fetch 域由其他消费者（如 Playwright run）独占时跳过刷新 */
  isFetchControlledElsewhere?: (tabId: number) => boolean
}

interface NetworkRouteOptions extends MockResponseOptions {
  abort?: boolean
  body?: unknown
  resourceTypes?: string[]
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
  isFetchControlledElsewhere,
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
    ...(isFetchControlledElsewhere ? { isFetchControlledElsewhere } : {}),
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
    await sendDebuggerCommand(tab.id, 'Network.enable', NETWORK_ENABLE_PARAMS)
    const route: NetworkRoute = {
      id: createNetworkRouteId(),
      tabId: tab.id,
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
      throw createCodedError('missing url pattern', 'INVALID_COMMAND_ARGS', {
        retryable: false,
        details: { field: 'url' },
      })
    }

    if (options.resourceTypes !== undefined && options.resourceTypes.length > 0) {
      const normalizedTypes: string[] = []
      for (const item of options.resourceTypes) {
        const matched = matchNetworkResourceType(item)
        if (!matched) {
          throw createCodedError(`unsupported resourceType: ${item}`, 'INVALID_COMMAND_ARGS', {
            retryable: false,
            details: { field: 'resourceTypes', value: item },
          })
        }
        if (!normalizedTypes.includes(matched)) normalizedTypes.push(matched)
      }
      if (!route.abort && route.body === undefined) {
        throw createCodedError(
          'resourceTypes requires abort or body on network route',
          'INVALID_COMMAND_ARGS',
          { retryable: false, details: { field: 'resourceTypes' } },
        )
      }
      route.resourceTypes = normalizedTypes
    }

    state.network.routes.push(route)
    try {
      // 只刷新目标 tab：attachedTabs 是扩展全局集合，无参刷新会把其它 workspace 的 tab 也拉进来，
      // 任一无关 tab 的 Fetch.* 失败都会汇总成刷新失败并回滚这条刚新增的路由。
      await interception.refreshInterceptors(tab.id)
    } catch (error) {
      // Fetch.enable 失败时规则并未生效，回滚内存新增，避免 route list 里留下假生效规则
      state.network.routes = state.network.routes.filter((item) => item.id !== route.id)
      await interception.refreshInterceptors(tab.id).catch(() => {})
      throw error
    }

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
    // 与 routeRequest 一致：tabId 为空时也先解析当前默认目标；解析不出目标则报错，绝不退化成清空全部 tab 的路由。
    // resolveTabInput 不查 tab 是否存活：显式给出数字 tabId / tN 句柄时即使 tab 已关闭也能定向清理其残留路由；
    // 解析不出显式目标（空值/非法句柄）才回退 getTargetTab 走默认目标或抛 STALE_TAB_HANDLE。
    const inputResolved = resolveTabInput(state, tabId)
    const resolvedTabId = inputResolved ?? (await getTargetTab(tabId)).id
    // 只移除作用于本 tab 的路由（含兼容全局路由），不能连带删掉其它 tab/workspace 同名规则
    const inScope = (route: NetworkRoute): boolean =>
      route.tabId === undefined || route.tabId === resolvedTabId
    const previousRoutes = state.network.routes
    const removed: Array<{ route: NetworkRoute; index: number }> = []
    const nextRoutes = previousRoutes.filter((route, index) => {
      const remove = url ? inScope(route) && route.pattern === String(url) : inScope(route)
      if (remove) removed.push({ route, index })
      return !remove
    })
    state.network.routes = nextRoutes

    // 受影响 tab 范围：被删的路由只可能属于目标 tab（inScope 允许 undefined 的全局路由）。
    // 只有删到兼容旧数据的全局路由（route.tabId === undefined，对任意 tab 生效）时才退回全量刷新，
    // 否则只刷新目标 tab，避免无关 tab 的 Fetch.* 失败把这次删除拖成回滚。
    const refreshTargetTabId = removed.some(({ route }) => route.tabId === undefined)
      ? undefined
      : resolvedTabId

    try {
      await interception.refreshInterceptors(refreshTargetTabId)
    } catch (error) {
      // 差量补回本次删掉的规则：不回退整个旧数组，避免覆盖并发期间其它 tab 新加的路由
      const restored = [...state.network.routes]
      const currentIds = new Set(restored.map((route) => route.id))
      for (const { route, index } of removed) {
        if (currentIds.has(route.id)) continue
        restored.splice(Math.min(index, restored.length), 0, route)
      }
      state.network.routes = restored
      await interception.refreshInterceptors(refreshTargetTabId).catch(() => {})
      throw error
    }

    return {
      routes: state.network.routes,
    }
  }

  /**
   * 供 tabs.onRemoved 同步清理已关闭 tab 的路由：仅做纯内存删除，不发 Fetch.* 也不触发
   * refreshInterceptors，其它 tab 的路由与拦截状态不受影响，避免死路由残留在 route list。
   */
  function removeRoutesForTab(tabId: number): void {
    state.network.routes = state.network.routes.filter((route) => route.tabId !== tabId)
  }

  function listRequests(filters: Record<string, unknown> = {}): Record<string, unknown> {
    return buildNetworkRequestList(state, filters)
  }

  async function getRequestDetail(
    requestId: string,
    tabId?: number | null,
  ): Promise<Record<string, unknown>> {
    const record = getNetworkRequestById(state, String(requestId || ''), tabId)
    if (!record) {
      if (/^r\d+$/i.test(requestId)) {
        throw createCodedError(
          `network request ref is not in the current network buffer: ${requestId} (refs are global and are not cleared by page epoch changes; the record may have been evicted past the ${GLOBAL_REQUEST_HARD_CAP}-request global buffer cap, or invalidated by an extension restart/state reset)`,
          'STALE_REQUEST_REF',
          {
            retryable: false,
            suggestedAction:
              'Run network requests again (use --all-epochs if the request may be in an earlier page epoch) and use a ref from the current result; refs resolve globally across tabs and are not removed by page epoch changes.',
            details: {
              requestId,
              reason: 'ref_not_in_network_buffer',
              globalRequestBufferLimit: GLOBAL_REQUEST_HARD_CAP,
              bufferedRequestCount: state.network.requests.length,
            },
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
    removeRoutesForTab,
    listRoutes,
    listRequests,
    getRequestDetail,
    startHar: harLifecycle.startHar,
    stopHar: harLifecycle.stopHar,
    getHarStatus: harLifecycle.getHarStatus,
    recoverHar: harLifecycle.recoverHar,
  }
}
