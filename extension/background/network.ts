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
  buildNetworkRequestList,
  getNetworkRequestById,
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
  /** tab 的 Fetch 域由其他消费者（如 Playwright run）独占时跳过刷新 */
  isFetchControlledElsewhere?: (tabId: number) => boolean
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
    await sendDebuggerCommand(tab.id, 'Network.enable', {})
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

    state.network.routes.push(route)
    try {
      await interception.refreshInterceptors()
    } catch (error) {
      // Fetch.enable 失败时规则并未生效，回滚内存新增，避免 route list 里留下假生效规则
      state.network.routes = state.network.routes.filter((item) => item.id !== route.id)
      await interception.refreshInterceptors().catch(() => {})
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
    // 与 routeRequest 一致：tabId 为空时也先解析当前默认目标；解析不出目标则报错，绝不退化成清空全部 tab 的路由
    const resolvedTabId = (await getTargetTab(tabId)).id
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

    try {
      await interception.refreshInterceptors()
    } catch (error) {
      // 差量补回本次删掉的规则：不回退整个旧数组，避免覆盖并发期间其它 tab 新加的路由
      const restored = [...state.network.routes]
      const currentIds = new Set(restored.map((route) => route.id))
      for (const { route, index } of removed) {
        if (currentIds.has(route.id)) continue
        restored.splice(Math.min(index, restored.length), 0, route)
      }
      state.network.routes = restored
      await interception.refreshInterceptors().catch(() => {})
      throw error
    }

    return {
      routes: state.network.routes,
    }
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
