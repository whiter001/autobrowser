import type {
  ExtensionState,
  NetworkRequestRecord,
  NetworkRoute,
  SendDebuggerCommand,
} from './types.js'
import {
  createNetworkRequestKey,
  evictedRequests,
  getNetworkRequestById,
  normalizeHeaderPairs,
  normalizeHeaders,
  upsertNetworkRequest,
} from './network-records.js'
import { encodeBase64, stringifyNetworkBody, summarizeStoredBody } from './network-body.js'
import type { createBodyFetcher } from './network-body.js'
import { getHarMaxBodyBytes } from './network-capture.js'
import type { createHarCaptureController } from './network-capture.js'
import { createCodedError } from './errors.js'
import { getPageEpoch } from './targeting.js'
import { withHardDeadline } from './operation-context.js'
import { DEBUGGER_INPUT_TIMEOUT_MS } from '../../src/core/timeouts.js'

export interface NetworkDebuggerSource {
  tabId?: number
}

interface NetworkRequestPayload {
  url?: string
  method?: string
  headers?: Record<string, unknown>
  postData?: string
}

interface NetworkResponsePayload {
  status?: number
  statusText?: string
  headers?: Record<string, unknown>
  mimeType?: string
  /** 协议版本（如 h2 / http/1.1），HAR httpVersion 用 */
  protocol?: string
  /** ResourceTiming：requestTime 是秒基准，其余阶段已是相对请求开始的毫秒偏移 */
  timing?: Record<string, number>
}

interface FetchRequestPausedParams {
  requestId?: string
  /** 指向同一条请求的 Network.requestId，用于把 Fetch 与 Network 事件合并成一条记录 */
  networkId?: string
  /** redirect 前一跳的 Fetch.requestId（Network.requestId 在整条链中不变） */
  redirectedRequestId?: string
  request?: NetworkRequestPayload
  resourceType?: string
  requestStage?: string
  timestamp?: number
}

/**
 * mock 响应的默认头。静态 mock 直接由 CDP 在浏览器侧 fulfill，不经过真实服务端，
 * 跨域请求（含预检 OPTIONS）会因缺少 CORS 头被浏览器拦掉，所以默认放开；
 * 需要收紧时用 --header 覆盖对应项。
 */
const DEFAULT_MOCK_RESPONSE_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': '*',
  'access-control-allow-headers': '*',
}

/**
 * 默认头先铺底，显式 --header 按头名大小写不敏感覆盖（保留用户写的头名）。
 * 不能直接对象展开：`Content-Type` 与 `content-type` 是不同键，会在 CDP 侧变成重复头。
 */
function mergeMockResponseHeaders(
  defaults: Record<string, string>,
  explicit: Record<string, string> | undefined,
): Array<{ name: string; value: string }> {
  const merged = new Map<string, { name: string; value: string }>()
  for (const [name, value] of Object.entries(defaults)) {
    merged.set(name.toLowerCase(), { name, value })
  }
  for (const [name, value] of Object.entries(explicit ?? {})) {
    merged.set(name.toLowerCase(), { name, value })
  }
  return [...merged.values()]
}

/** 常见状态码对应的 reason phrase，未知状态码则不传（Fetch.fulfillRequest 的 responsePhrase 可省略） */
const HTTP_STATUS_PHRASES: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  418: "I'm a Teapot",
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
}

interface NetworkEventParams {
  requestId?: string
  request?: NetworkRequestPayload
  response?: NetworkResponsePayload
  redirectResponse?: NetworkResponsePayload & { encodedDataLength?: number }
  type?: string
  timestamp?: number
  wallTime?: number
  documentURL?: string
  errorText?: string
  canceled?: boolean
  encodedDataLength?: number
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

/** fragment 不参与请求身份比较：Fetch 与 Network 事件可能给出不同形态的同一 URL */
function stripUrlFragment(url: string): string {
  const hashIndex = url.indexOf('#')
  return hashIndex === -1 ? url : url.slice(0, hashIndex)
}

/** glob 里的普通字符按字面量比较：pattern 中的 `.`、`?`、`(` 等不能当正则元字符 */
function escapeGlobLiteral(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 路由 pattern → 正则：`**` 跨任意字符（含 `/`），`*` 只匹配段内字符（不含 `/`）。
 *
 * 逐字符扫描而不是「先转义再 replaceAll」，因为 `\*\*` → `.*` 与 `\*` → `[^/]*` 的替换
 * 顺序会互相吃掉对方的结果。
 */
function networkRoutePatternToRegExp(pattern: string): RegExp {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!
    if (char !== '*') {
      source += escapeGlobLiteral(char)
      continue
    }
    if (pattern[index + 1] === '*') {
      source += '.*'
      index += 1
      continue
    }
    source += '[^/]*'
  }
  return new RegExp(`^${source}$`)
}

/**
 * 路由 pattern 匹配：不含 `*` 时按 URL 子串（兼容旧用法）；含 `*` 时按 glob 匹配完整 URL
 * （scheme/host/path/query 都参与）。
 *
 * 整串匹配失败后，再用去掉 query/fragment 的 URL 试一次：按路径书写的双星号模式
 * （`**` 后接 `/queryAutoDeclareFailedList`）不该因为真实 URL 带 `?x=1` 而漏命中。
 * fragment 本身始终不参与比较。
 */
function matchesNetworkRoute(pattern: string, url: string): boolean {
  const normalizedPattern = String(pattern || '').trim()
  if (!normalizedPattern) {
    return false
  }

  const target = String(url || '')
  if (!normalizedPattern.includes('*')) {
    return target.includes(normalizedPattern)
  }

  // 单个 `*` 维持旧的「匹配全部 URL」用法；其余模式严格按 glob，`*` 不跨 `/`
  if (normalizedPattern === '*') {
    return true
  }

  const matcher = networkRoutePatternToRegExp(normalizedPattern)
  if (matcher.test(target)) {
    return true
  }
  const withoutFragment = stripUrlFragment(target)
  const withoutQuery = withoutFragment.split('?')[0]!
  return matcher.test(withoutFragment) || matcher.test(withoutQuery)
}

function routeAppliesToTab(route: NetworkRoute, tabId: number): boolean {
  return route.tabId === undefined || route.tabId === tabId
}

function findMatchingNetworkRoute(
  state: ExtensionState,
  tabId: number,
  url: string,
  resourceType?: string,
): NetworkRoute | null {
  return (
    state.network.routes.find(
      (route) =>
        routeAppliesToTab(route, tabId) &&
        matchesNetworkRoute(route.pattern, url) &&
        (!route.resourceTypes ||
          route.resourceTypes.length === 0 ||
          (resourceType !== undefined && route.resourceTypes.includes(resourceType))),
    ) || null
  )
}

/** 未被 requestWillBeSent 消费的拦截条目上限，防止只被 mock/abort 的请求长期堆积 */
const PENDING_INTERCEPTION_MAX = 512

/**
 * 一次 Fetch 拦截的上下文。按 networkId 暂存到对应的 Network 事件到达为止：
 * 先按 Fetch hop 身份分开记录，再用 URL/方法匹配 Network 确认事件。
 */
interface PendingInterception {
  key: string
  url: string
  method: string
  /** 本次拦截写入的记录对象，回写响应时按 identity 校验，不按 key 盲写 */
  record: NetworkRequestRecord
  /** Fetch-first 的上一跳，已提前归档改键，等待 Network 的 redirectResponse */
  predecessor: NetworkRequestRecord | null
  /** 同一 networkId 又有新的拦截事件：本次结果不再回写 */
  superseded: boolean
}

export interface NetworkInterceptionDependencies {
  state: ExtensionState
  sendRawDebuggerCommand: SendDebuggerCommand
  captureController: ReturnType<typeof createHarCaptureController>
  bodyFetcher: ReturnType<typeof createBodyFetcher>
  /** tab 的 Fetch 域当前由 Playwright run 桥接独占；route 刷新必须跳过这类 tab 的 Fetch.enable/disable */
  isFetchControlledElsewhere?: (tabId: number) => boolean
  /** Fetch.* CDP 命令的硬截止（毫秒）；默认 DEBUGGER_INPUT_TIMEOUT_MS，测试可注入短超时避免真等 */
  debuggerCommandTimeoutMs?: number
}

export function createNetworkInterceptionController({
  state,
  sendRawDebuggerCommand,
  captureController,
  bodyFetcher,
  isFetchControlledElsewhere = () => false,
  debuggerCommandTimeoutMs = DEBUGGER_INPUT_TIMEOUT_MS,
}: NetworkInterceptionDependencies): {
  refreshInterceptors: (
    onlyTabId?: number,
    options?: { requireAttached?: boolean },
  ) => Promise<void>
  handleRequestPaused: (tabId: number, params: unknown) => Promise<void>
  handleEvent: (source: NetworkDebuggerSource, method: string, params: unknown) => Promise<void>
} {
  /**
   * 给裸 Fetch.* CDP 调用加硬截止：debugger-command.ts 的超时覆盖不到这里，
   * 一旦 Chrome 不回包，route/unroute 的 Promise 会永久挂起并把命令队列堵死。
   * Promise.race 对败者 promise 也挂了拒绝处理，迟到 reject 不会变成 unhandled rejection。
   */
  function sendFetchCommand(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return withHardDeadline(
      sendRawDebuggerCommand(tabId, method, params),
      debuggerCommandTimeoutMs,
      `${method} on tab ${tabId}`,
    )
  }

  /** 兜底放行：无论 continue 成败都不能向外抛（请求可能已不在 paused 状态，属正常） */
  async function continuePausedRequest(tabId: number, requestId: string): Promise<void> {
    await sendFetchCommand(tabId, 'Fetch.continueRequest', { requestId }).catch(() => {})
  }
  /** 等待对应 Network 事件确认的拦截条目 */
  const pendingInterceptions = new Map<string, PendingInterception>()
  /** Fetch id 按 hop 唯一；绑在对象上，Network-first 新对象不会继承上一跳身份，淘汰后可回收 */
  const fetchRequestIds = new WeakMap<NetworkRequestRecord, string>()

  /** 记录是否仍是它在缓冲里的当前代次（没被淘汰、归档或被新代次顶掉） */
  function isLiveRecord(record: NetworkRequestRecord | null): record is NetworkRequestRecord {
    if (!record || evictedRequests.has(record) || record.redirectArchived) {
      return false
    }
    const id = String(record.id || '')
    return Boolean(id) && state.network.requestMap.get(id) === record
  }

  /** 同一次请求的判定：URL（忽略 fragment）与方法都要一致 */
  function sameRequest(record: { url?: string; method?: string }, url: string, method: string) {
    return stripUrlFragment(record.url ?? '') === stripUrlFragment(url) && record.method === method
  }

  /** redirect 的上一跳：原地改键保留数组顺序，把 networkId 让给新跳 */
  function detachArchivedRecord(record: NetworkRequestRecord): NetworkRequestRecord {
    const oldId = String(record.id || '')
    const index = state.network.requestIndex.get(oldId)
    const archived: NetworkRequestRecord = { ...record, id: `${oldId}:hop:${crypto.randomUUID()}` }
    state.network.requestMap.delete(oldId)
    state.network.requestIndex.delete(oldId)
    state.network.requestMap.set(archived.id!, archived)
    if (index !== undefined) {
      state.network.requests[index] = archived
      state.network.requestIndex.set(archived.id!, index)
    }
    return archived
  }

  function applyRedirectResponse(
    record: NetworkRequestRecord,
    response: NetworkResponsePayload & { encodedDataLength?: number },
    timestamp: number | undefined,
  ): void {
    const durationMs =
      typeof record.requestWillBeSentAt === 'number' && typeof timestamp === 'number'
        ? Math.max(0, (timestamp - record.requestWillBeSentAt) * 1000)
        : null
    record.redirectArchived = true
    record.responseBodyError = 'redirect hop body is no longer available from CDP'
    Object.assign(record, {
      status: Number(response.status || 0),
      statusText: String(response.statusText || ''),
      responseHeaders: normalizeHeaders(response.headers),
      responseMimeType: String(response.mimeType || 'application/octet-stream'),
      protocol: String(response.protocol || ''),
      timing: response.timing ? { ...response.timing } : undefined,
      responseReceivedAt: timestamp ?? null,
      finishedAt: new Date().toISOString(),
      durationMs,
      waitMs: durationMs,
      receiveMs: 0,
      encodedDataLength: response.encodedDataLength ?? null,
    })
  }

  function registerPendingInterception(pending: PendingInterception): void {
    const previous = pendingInterceptions.get(pending.key)
    // 只有指向别的 hop / 别的代次才算被顶掉；同一次请求的多次拦截共用一条记录
    if (previous && previous.record !== pending.record) {
      previous.superseded = true
    }
    pendingInterceptions.set(pending.key, pending)
    while (pendingInterceptions.size > PENDING_INTERCEPTION_MAX) {
      const oldest = pendingInterceptions.keys().next()
      if (oldest.done) break
      pendingInterceptions.delete(oldest.value)
    }
  }

  async function refreshInterceptors(
    onlyTabId?: number,
    options?: { requireAttached?: boolean },
  ): Promise<void> {
    // 目标 tab 未 attach 时 Fetch.* 根本发不出去（旧实现静默返回成功，route list 里却显示有规则）。
    // 但 unroute 场景（requireAttached 不为 true）必须保持静默跳过：tab 已 detach/关闭时仍要能清理内存路由，
    // Chrome 在 debugger detach 时会自动关闭该 tab 的 Fetch。
    if (
      onlyTabId !== undefined &&
      !state.targeting.attachedTabs.has(onlyTabId) &&
      !isFetchControlledElsewhere(onlyTabId)
    ) {
      if (options?.requireAttached === true) {
        // 复用 NETWORK_INTERCEPTION_REFRESH_FAILED（retryable: true，建议动作正是检查 debugger 附加后重试），
        // 不新增错误码，避免 ERROR_ACTIONS 单一事实来源漂移。
        throw createCodedError(
          `tab ${onlyTabId} is not attached to the debugger; network route interception cannot be enabled`,
          'NETWORK_INTERCEPTION_REFRESH_FAILED',
          {
            retryable: true,
            suggestedAction:
              "Attach the target tab with 'tab attach <tN>' (or reopen it) and check 'tab list' / 'status', then retry 'network route'.",
            details: { tabId: onlyTabId, reason: 'tab_not_attached' },
          },
        )
      }
      return
    }
    const tabIds = onlyTabId === undefined ? Array.from(state.targeting.attachedTabs) : [onlyTabId]
    // Playwright run 桥接独占的 tab 由它自己管理 Fetch 域（extension 也不消费它的 requestPaused）；
    // stop 时 bridge 已先把 runs 记录删掉，ownsTab 变回 false，因此 stop 恢复路由不受影响。
    const refreshTabIds = tabIds.filter((tabId) => !isFetchControlledElsewhere(tabId))
    const results = await Promise.allSettled(
      refreshTabIds.map(async (tabId) => {
        const hasRoutesForTab = state.network.routes.some((route) =>
          routeAppliesToTab(route, tabId),
        )
        if (!hasRoutesForTab) {
          await sendFetchCommand(tabId, 'Fetch.disable', {})
          return
        }

        // CDP urlPattern 的 glob 语义与 matchesNetworkRoute 的子串/** 语义不一一对应，
        // 这里保持 '*' 交由 handleRequestPaused 精确匹配，但只对确有适用路由的 tab 开启 Fetch，
        // 避免一条路由把全浏览器已 attach tab 的请求都拉进扩展暂停。
        await sendFetchCommand(tabId, 'Fetch.enable', {
          patterns: [{ urlPattern: '*' }],
          handleAuthRequests: false,
        })
      }),
    )
    const failures: Array<{ tabId: number; error: string }> = []
    results.forEach((result, index) => {
      if (result.status !== 'rejected') return
      const failedTabId = refreshTabIds[index]
      if (failedTabId === undefined) return
      failures.push({
        tabId: failedTabId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
    })
    if (failures.length > 0) {
      throw createCodedError(
        `failed to refresh network route interception on ${failures.length} tab(s)`,
        'NETWORK_INTERCEPTION_REFRESH_FAILED',
        {
          retryable: true,
          suggestedAction:
            "Check debugger attachment with 'tab list' and 'status', then retry 'network route' or 'network unroute'.",
          details: { failures },
        },
      )
    }
  }

  async function handleRequestPaused(tabId: number, params: unknown): Promise<void> {
    // 放在 try 外：外层异常兜底需要它来尽力放行，保证 handleRequestPaused 自身永不 reject。
    let fetchRequestId = ''
    // 任一终止动作（abort/fulfill/continue）已成功即置 true；外层异常兜底据此决定是否补发 continue 放行
    let settled = false

    try {
      const payload = asObject(params) as FetchRequestPausedParams
      const request = payload.request || {}
      // Fetch.* 命令及 hop 身份用 fetchRequestId；当前记录挂在 networkId 上，避免跨域重复记录
      fetchRequestId = String(payload.requestId || '')
      if (!fetchRequestId) {
        return
      }
      const networkId =
        typeof payload.networkId === 'string' && payload.networkId ? payload.networkId : ''
      const route = findMatchingNetworkRoute(
        state,
        tabId,
        String(request.url || ''),
        typeof payload.resourceType === 'string' ? payload.resourceType : undefined,
      )
      const requestId = networkId || fetchRequestId
      const key = createNetworkRequestKey(tabId, requestId)
      const requestBodySummary =
        typeof request.postData === 'string'
          ? summarizeStoredBody(request.postData, false, getHarMaxBodyBytes(state))
          : null
      const capture = captureController.getCapture()
      const capturedHarId =
        state.network.harRecording &&
        capture &&
        (capture.tabId === null || capture.tabId === tabId) &&
        captureController.captureMatchesUrl(capture, String(request.url || ''))
          ? capture.id
          : ''
      const existing = state.network.requestMap.get(key)
      const fetchRequest = {
        url: String(request.url || ''),
        method: String(request.method || 'GET'),
        resourceType: String(payload.resourceType || payload.requestStage || ''),
        requestHeaders: normalizeHeaders(request.headers),
      }
      const routeAction = route?.abort ? 'abort' : route?.body !== undefined ? 'mock' : 'continue'

      // Network id 在 redirect 链中复用，URL/方法也可能完全相同，必须看 Fetch hop 身份。
      // Network-first 已为下一跳建了新对象（没有旧 Fetch id），不能仅因 redirectedRequestId 存在就再拆一跳。
      const existingFetchId = existing ? fetchRequestIds.get(existing) : undefined
      const redirectsExisting =
        existingFetchId !== undefined && payload.redirectedRequestId === existingFetchId
      let predecessor: NetworkRequestRecord | null = null
      let mergeTarget: NetworkRequestRecord | null = null
      if (
        existing &&
        (!existing.finishedAt || redirectsExisting || existingFetchId === fetchRequestId)
      ) {
        if (
          !redirectsExisting &&
          (existingFetchId === undefined || existingFetchId === fetchRequestId) &&
          sameRequest(existing, fetchRequest.url, fetchRequest.method)
        ) {
          mergeTarget = existing
          predecessor = pendingInterceptions.get(key)?.predecessor ?? null
        } else {
          predecessor = detachArchivedRecord(existing)
        }
      } else if (existing) {
        // 已结束且无 redirect 关联的同 id 记录属于上一条请求（CDP id 可复用）
        state.network.requestMap.delete(key)
      }

      // 请求元数据以 Network 事件为准：已有记录时只用 Fetch 侧独有的信息补空，绝不覆盖
      const recordPatch: NetworkRequestRecord = mergeTarget
        ? {
            url: mergeTarget.url ?? fetchRequest.url,
            method: mergeTarget.method ?? fetchRequest.method,
            resourceType: mergeTarget.resourceType || fetchRequest.resourceType,
            requestHeaders:
              Object.keys(mergeTarget.requestHeaders || {}).length > 0
                ? (mergeTarget.requestHeaders ?? fetchRequest.requestHeaders)
                : fetchRequest.requestHeaders,
            ...(mergeTarget.postData == null && requestBodySummary
              ? {
                  postData: requestBodySummary.text,
                  postDataTruncated: requestBodySummary.truncated,
                  postDataBytes: requestBodySummary.byteLength,
                }
              : {}),
          }
        : {
            ...fetchRequest,
            ...(requestBodySummary
              ? {
                  postData: requestBodySummary.text,
                  postDataTruncated: requestBodySummary.truncated,
                  postDataBytes: requestBodySummary.byteLength,
                }
              : {}),
            startedAt: new Date().toISOString(),
            requestWillBeSentAt: typeof payload.timestamp === 'number' ? payload.timestamp : null,
            harCaptureId: capturedHarId,
          }

      const record = upsertNetworkRequest(state, {
        ...recordPatch,
        id: key,
        requestId,
        tabId,
        pageEpoch: mergeTarget?.pageEpoch ?? getPageEpoch(state, tabId),
        routeId: route?.id || null,
        routeAction,
      })

      fetchRequestIds.set(record, fetchRequestId)
      registerPendingInterception({
        key,
        url: fetchRequest.url,
        method: fetchRequest.method,
        record,
        predecessor,
        superseded: false,
      })
      const pending = pendingInterceptions.get(key)!

      if (route?.abort) {
        try {
          await sendFetchCommand(tabId, 'Fetch.failRequest', {
            requestId: fetchRequestId,
            errorReason: 'Failed',
          })
          settled = true
        } catch (error) {
          console.error('failed to abort network request', error)
          // 兜底放行：独立硬截止 + 吞掉异常，避免主路径失败后二次悬挂
          await continuePausedRequest(tabId, fetchRequestId)
          settled = true
        }
        return
      }

      if (route && route.body !== undefined) {
        const body = stringifyNetworkBody(route.body)
        const responseBodySummary = summarizeStoredBody(
          body.text,
          body.base64Encoded,
          getHarMaxBodyBytes(state),
        )
        const mockStatus = route.status ?? 200
        const mockContentType = route.contentType ?? 'application/json; charset=utf-8'
        // 静态 mock 补默认 CORS 头，显式 --header 可按头名覆盖默认值（含 content-type）
        const mockHeaders = mergeMockResponseHeaders(
          {
            'content-type': mockContentType,
            ...DEFAULT_MOCK_RESPONSE_HEADERS,
          },
          route.headers,
        )
        try {
          await sendFetchCommand(tabId, 'Fetch.fulfillRequest', {
            requestId: fetchRequestId,
            responseCode: mockStatus,
            ...(HTTP_STATUS_PHRASES[mockStatus]
              ? { responsePhrase: HTTP_STATUS_PHRASES[mockStatus] }
              : {}),
            responseHeaders: mockHeaders,
            body: encodeBase64(body.text),
          })
          // 只写响应侧字段，且只写回本次拦截捕获的那个对象：
          // 记录被淘汰、归档或同 id 换代时既不复活也不污染新记录
          if (!pending.superseded && isLiveRecord(record)) {
            Object.assign(record, {
              responseBody: responseBodySummary.text,
              responseBodyTruncated: responseBodySummary.truncated,
              responseBodyBytes: responseBodySummary.byteLength,
              responseBodyBase64: false,
              responseMimeType: mockContentType,
              status: mockStatus,
              statusText: HTTP_STATUS_PHRASES[mockStatus] || '',
              finishedAt: new Date().toISOString(),
              durationMs: 0,
            })
          }
          settled = true
          return
        } catch (error) {
          console.error('failed to fulfill network request', error)
          // 兜底放行：独立硬截止 + 吞掉异常，避免 fulfill 失败/超时后请求永久停在 paused
          await continuePausedRequest(tabId, fetchRequestId)
          settled = true
          return
        }
      }

      // removeHeaders 是请求头修改：删除指定头后用 Fetch.continueRequest 的 headers 放行
      if (route?.removeHeaders && route.removeHeaders.length > 0) {
        const removedNames = new Set(route.removeHeaders.map((name) => name.toLowerCase()))
        const headers = normalizeHeaderPairs(
          Object.fromEntries(
            Object.entries(normalizeHeaders(request.headers)).filter(
              ([name]) => !removedNames.has(name.toLowerCase()),
            ),
          ),
        )
        await sendFetchCommand(tabId, 'Fetch.continueRequest', {
          requestId: fetchRequestId,
          headers,
        })
        settled = true
        return
      }

      await sendFetchCommand(tabId, 'Fetch.continueRequest', { requestId: fetchRequestId })
      settled = true
    } catch (error) {
      console.error('failed to process paused network request', error)
      if (!settled && fetchRequestId) {
        // 记录组装/路由匹配异常导致中断时尽力放行，避免请求永久停在 paused 状态；
        // continue 本身也带硬截止并吞掉异常，保证 handleRequestPaused 不会向外 reject。
        await continuePausedRequest(tabId, fetchRequestId)
      }
    }
  }

  async function handleEvent(
    source: NetworkDebuggerSource,
    method: string,
    params: unknown,
  ): Promise<void> {
    const tabId = typeof source?.tabId === 'number' ? source.tabId : null
    if (tabId === null) {
      return
    }

    const payload = asObject(params) as NetworkEventParams

    if (method === 'Network.requestWillBeSent') {
      const requestId = String(payload.requestId || '')
      if (!requestId) {
        return
      }
      const inFlight = state.network.inFlightByTab.get(tabId) || new Set<string>()
      inFlight.add(requestId)
      state.network.inFlightByTab.set(tabId, inFlight)
      state.network.lastActivityByTab.set(tabId, Date.now())

      const requestBodySummary =
        typeof payload.request?.postData === 'string'
          ? summarizeStoredBody(payload.request.postData, false, getHarMaxBodyBytes(state))
          : null

      const key = createNetworkRequestKey(tabId, requestId)
      const networkRequest = {
        url: String(payload.request?.url || ''),
        method: String(payload.request?.method || 'GET'),
        resourceType: String(payload.type || ''),
        requestHeaders: normalizeHeaders(payload.request?.headers),
      }
      const previous = state.network.requestMap.get(key)
      const pending = pendingInterceptions.get(key)
      const pendingMatches =
        pending !== undefined &&
        !pending.superseded &&
        pending.record === previous &&
        sameRequest(pending, networkRequest.url, networkRequest.method)
      // Fetch-first 已按 hop 身份让出前跳的 key：redirectResponse 只属于 predecessor，
      // key 上的当前对象（包括已完成的 mock）必须保留，不能再次归档或重建。
      const earlyArchivedHop =
        payload.redirectResponse && pendingMatches ? pending.predecessor : null
      const intercepted =
        pendingMatches &&
        (!payload.redirectResponse || earlyArchivedHop) &&
        isLiveRecord(pending.record)
          ? pending.record
          : null
      const sameGeneration = intercepted !== null && previous === intercepted

      const previousHop = earlyArchivedHop ?? previous
      if (payload.redirectResponse) {
        if (earlyArchivedHop) {
          applyRedirectResponse(earlyArchivedHop, payload.redirectResponse, payload.timestamp)
        } else if (previous) {
          applyRedirectResponse(previous, payload.redirectResponse, payload.timestamp)
          detachArchivedRecord(previous)
        }
      }
      if (sameGeneration) {
        pendingInterceptions.delete(key)
      } else {
        // 不匹配的条目属于别的 hop/别的代次；新请求必须使用新对象，旧任务只持有旧对象。
        if (pending) pendingInterceptions.delete(key)
        if (previous && !payload.redirectResponse) {
          state.network.requestMap.delete(key)
        }
      }

      const capture = captureController.getCapture()
      const interceptedPostData = requestBodySummary?.text ?? intercepted?.postData
      const interceptedPostDataTruncated =
        requestBodySummary?.truncated ?? intercepted?.postDataTruncated
      const interceptedPostDataBytes = requestBodySummary?.byteLength ?? intercepted?.postDataBytes
      upsertNetworkRequest(state, {
        id: key,
        requestId,
        tabId,
        pageEpoch: getPageEpoch(state, tabId),
        url: intercepted?.url ?? networkRequest.url,
        method: intercepted?.method ?? networkRequest.method,
        resourceType: networkRequest.resourceType || (intercepted?.resourceType ?? ''),
        // 拦截阶段先到时保留它抓到的请求头/请求体，Network 没给才用 Network 的
        requestHeaders:
          Object.keys(networkRequest.requestHeaders).length > 0 || !intercepted
            ? networkRequest.requestHeaders
            : (intercepted.requestHeaders ?? {}),
        ...(interceptedPostData !== undefined ? { postData: interceptedPostData } : {}),
        ...(interceptedPostDataTruncated !== undefined
          ? { postDataTruncated: interceptedPostDataTruncated }
          : {}),
        ...(interceptedPostDataBytes !== undefined
          ? { postDataBytes: interceptedPostDataBytes }
          : {}),
        // startedAt 取最早：拦截比真正发出更早发生，HAR 的起始时间不应被推后
        startedAt: intercepted?.startedAt ?? new Date().toISOString(),
        requestWillBeSentAt: typeof payload.timestamp === 'number' ? payload.timestamp : null,
        wallTime: typeof payload.wallTime === 'number' ? payload.wallTime : null,
        documentUrl: String(payload.documentURL || ''),
        hopSequence: payload.redirectResponse ? Number(previousHop?.hopSequence || 0) + 1 : 0,
        harCaptureId:
          state.network.harRecording &&
          capture &&
          (capture.tabId === null || capture.tabId === tabId) &&
          captureController.captureMatchesUrl(capture, networkRequest.url)
            ? capture.id
            : '',
      })
      bodyFetcher.pumpBodyQueue()
      captureController.scheduleHarCheckpoint()
      return
    }

    if (
      method === 'Network.responseReceived' ||
      method === 'Network.loadingFinished' ||
      method === 'Network.loadingFailed'
    ) {
      const requestId = String(payload.requestId || '')
      if (!state.network.requestMap.has(createNetworkRequestKey(tabId, requestId))) {
        // 已被缓冲上限裁剪的请求不靠后续事件复活，但仍须结束 network-idle 计数。
        if (method !== 'Network.responseReceived') {
          state.network.inFlightByTab.get(tabId)?.delete(requestId)
          state.network.lastActivityByTab.set(tabId, Date.now())
        }
        return
      }
    }

    if (method === 'Network.responseReceived') {
      const requestId = String(payload.requestId || '')
      if (!requestId) {
        return
      }

      upsertNetworkRequest(state, {
        id: createNetworkRequestKey(tabId, requestId),
        requestId,
        tabId,
        status: Number(payload.response?.status || 0),
        statusText: String(payload.response?.statusText || ''),
        responseHeaders: normalizeHeaders(payload.response?.headers),
        responseMimeType: String(payload.response?.mimeType || 'application/octet-stream'),
        protocol: String(payload.response?.protocol || ''),
        ...(payload.response?.timing && typeof payload.response.timing === 'object'
          ? { timing: { ...payload.response.timing } }
          : {}),
        responseReceivedAt: typeof payload.timestamp === 'number' ? payload.timestamp : null,
      })
      return
    }

    if (method === 'Network.loadingFinished') {
      const requestId = String(payload.requestId || '')
      if (!requestId) {
        return
      }
      state.network.inFlightByTab.get(tabId)?.delete(requestId)
      state.network.lastActivityByTab.set(tabId, Date.now())

      const key = createNetworkRequestKey(tabId, requestId)
      // 请求已终结：还没被 requestWillBeSent 消费的拦截条目不再可能对应这次请求
      pendingInterceptions.delete(key)
      const record = getNetworkRequestById(state, key)
      const finishedAt = new Date().toISOString()
      const requestWillBeSentAt =
        typeof record?.requestWillBeSentAt === 'number' ? record.requestWillBeSentAt : null
      const responseReceivedAt =
        typeof record?.responseReceivedAt === 'number' ? record.responseReceivedAt : null
      const baseRecord = record || {}

      upsertNetworkRequest(state, {
        ...baseRecord,
        id: key,
        requestId,
        tabId,
        finishedAt,
        durationMs:
          requestWillBeSentAt !== null && typeof payload.timestamp === 'number'
            ? Math.max(0, (payload.timestamp - requestWillBeSentAt) * 1000)
            : null,
        waitMs:
          requestWillBeSentAt !== null && responseReceivedAt !== null
            ? Math.max(0, (responseReceivedAt - requestWillBeSentAt) * 1000)
            : null,
        receiveMs:
          responseReceivedAt !== null && typeof payload.timestamp === 'number'
            ? Math.max(0, (payload.timestamp - responseReceivedAt) * 1000)
            : null,
        encodedDataLength:
          typeof payload.encodedDataLength === 'number' ? payload.encodedDataLength : null,
      })

      const capture = captureController.getCapture()
      if (record && state.network.harRecording && capture && record.harCaptureId === capture.id) {
        void bodyFetcher.fetchRequestBody(record, capture)
      }
      captureController.scheduleHarCheckpoint()
      return
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(payload.requestId || '')
      if (!requestId) {
        return
      }
      state.network.inFlightByTab.get(tabId)?.delete(requestId)
      state.network.lastActivityByTab.set(tabId, Date.now())

      const key = createNetworkRequestKey(tabId, requestId)
      // 失败的请求（含被 abort 掉的）不会再有 requestWillBeSent，残留条目必须清掉，
      // 否则同 id 的新代次会被误判成"同一次请求"
      pendingInterceptions.delete(key)
      upsertNetworkRequest(state, {
        id: key,
        requestId,
        tabId,
        errorText: String(payload.errorText || 'request failed'),
        canceled: Boolean(payload.canceled),
        finishedAt: new Date().toISOString(),
      })
      captureController.scheduleHarCheckpoint()
    }
  }

  return {
    refreshInterceptors,
    handleRequestPaused,
    handleEvent,
  }
}
