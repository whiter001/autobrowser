import { getNetworkEpoch } from './targeting.js'
import { createCodedError } from './errors.js'
import {
  readObjectArg,
  readOptionalStringArg,
  readStringArg,
  readStringArrayArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { MockResponseOptions } from '../../src/core/mock-response.js'
import type { CommandArgs, ExtensionState, TabInput } from './types.js'

interface NetworkRouteCommandOptions extends MockResponseOptions {
  abort?: boolean
  body?: unknown
  resourceTypes?: string[]
}

export interface NetworkDomain {
  routeRequest: (
    tabId: TabInput,
    url: string,
    options: NetworkRouteCommandOptions,
  ) => Promise<unknown>
  unrouteRequest: (tabId: TabInput, url: string) => Promise<unknown>
  listRoutes: (pageIdx?: number, pageSize?: number, limit?: number, cursor?: string) => unknown
  listRequests: (args: CommandArgs) => unknown
  getRequestDetail: (requestId: string, tabId?: number | null) => unknown
  startHar: (
    tabId: TabInput,
    options?: {
      maxRequests?: number | null
      maxBodyBytes?: number | null
      includePattern?: string
      excludePattern?: string
    },
  ) => Promise<unknown>
  stopHar: (options?: { captureId?: string; includeUrls?: boolean }) => Promise<unknown>
  getHarStatus: () => Promise<unknown>
  recoverHar: () => Promise<unknown>
}

interface NetworkCommandDependencies {
  state: ExtensionState
  network: NetworkDomain
}

/** 网络域命令：路由拦截、请求查询与 HAR 采集 */
export function createNetworkCommandHandler({ state, network }: NetworkCommandDependencies) {
  async function handleNetworkCommand(scope: CommandRunScope): Promise<unknown> {
    const {
      args,
      action,
      subaction,
      tabId,
      url,
      requestId,
      queryTargetTabId,
      pageIdx,
      pageSize,
      limit,
      cursor,
    } = scope
    if (action === 'route') {
      if (subaction === 'list') {
        return network.listRoutes(pageIdx, pageSize, limit, cursor)
      }
      const removeHeaders = readStringArrayArg(args, 'removeHeaders')
      const resourceTypes = readStringArrayArg(args, 'resourceTypes')
      const status = typeof args.status === 'number' ? args.status : undefined
      const contentType = readOptionalStringArg(args, 'contentType')
      const headers = readObjectArg(args, 'headers') as Record<string, string> | undefined
      return await network.routeRequest(tabId, url, {
        abort: args.abort === true,
        body: args.body,
        ...(status !== undefined ? { status } : {}),
        ...(contentType !== undefined ? { contentType } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(removeHeaders.length > 0 ? { removeHeaders } : {}),
        ...(resourceTypes.length > 0 ? { resourceTypes } : {}),
      })
    }
    if (action === 'unroute') {
      return await network.unrouteRequest(tabId, readStringArg(args, 'url'))
    }
    if (action === 'requests') {
      const targetTabId = queryTargetTabId
      const fallbackTabId = typeof tabId === 'number' ? tabId : null
      const result = network.listRequests({
        ...args,
        ...(args.allTabs === true || targetTabId === null ? {} : { tabId: targetTabId }),
        // 默认按跨文档 networkEpoch 过滤；调用方显式传 pageEpoch/networkEpoch 时尊重调用方
        ...(args.allEpochs === true
          ? {}
          : args.pageEpoch !== undefined || args.networkEpoch !== undefined
            ? {}
            : args.allTabs === true
              ? {
                  currentNetworkEpochs: Object.fromEntries(
                    state.targeting.networkEpochs ?? new Map<number, number>(),
                  ),
                }
              : targetTabId === null
                ? {}
                : { networkEpoch: getNetworkEpoch(state, targetTabId) }),
      }) as Record<string, unknown>
      // 无目标时列表是跨 tab 聚合的；scope 明示过滤范围，避免调用方把回落到别的 tab 的
      // targetFallback 提示误当成"这些请求都来自该 tab"。
      const allTabs = args.allTabs === true || targetTabId === null
      const scope: Record<string, unknown> = { allTabs }
      if (allTabs) scope.targetTabId = targetTabId ?? fallbackTabId
      else scope.tabId = targetTabId
      return { ...result, scope }
    }
    if (action === 'request') {
      return network.getRequestDetail(requestId, queryTargetTabId)
    }
    if (action === 'har') {
      if (subaction === 'start') {
        const maxRequests =
          typeof args.maxRequests === 'number' || args.maxRequests === null
            ? (args.maxRequests as number | null)
            : undefined
        const maxBodyBytes =
          typeof args.maxBodyBytes === 'number' || args.maxBodyBytes === null
            ? (args.maxBodyBytes as number | null)
            : undefined
        const includePattern = readOptionalStringArg(args, 'includePattern')
        const excludePattern = readOptionalStringArg(args, 'excludePattern')
        return await network.startHar(tabId, {
          ...(maxRequests !== undefined ? { maxRequests } : {}),
          ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
          ...(includePattern !== undefined ? { includePattern } : {}),
          ...(excludePattern !== undefined ? { excludePattern } : {}),
        })
      }
      if (subaction === 'stop') {
        const captureId = typeof args.captureId === 'string' ? args.captureId : undefined
        const includeUrls = typeof args.includeUrls === 'boolean' ? args.includeUrls : undefined
        return await network.stopHar({
          ...(captureId !== undefined ? { captureId } : {}),
          ...(includeUrls !== undefined ? { includeUrls } : {}),
        })
      }
      if (subaction === 'status') {
        return await network.getHarStatus()
      }
      if (subaction === 'recover') {
        return await network.recoverHar()
      }
      throw createCodedError(
        `unsupported network har action: ${subaction}`,
        'INVALID_COMMAND_ARGS',
        {
          retryable: false,
        },
      )
    }
    throw createCodedError(`unsupported network action: ${action}`, 'INVALID_COMMAND_ARGS', {
      retryable: false,
    })
  }

  return { handleNetworkCommand }
}
