import { isRecord } from '../../src/core/record.js'
import {
  BROWSING_DATA_TYPES,
  normalizeBrowsingDataOrigin,
  normalizeBrowsingDataTypes,
} from '../../src/core/browsing-data.js'
import { parseHistoryTimeMs } from '../../src/core/history-time.js'
import { createCodedError } from './errors.js'

/**
 * 按站点清理浏览数据域：基于 chrome.browsingData 按 origin 清理缓存/存储数据。
 *
 * 类型白名单来自共享的 core/browsing-data，刻意不开放 history/downloads/formData/passwords：
 * Chrome 的 RemovalOptions.origins 对它们不生效，开放会把按站点清理变成清空整台浏览器数据。
 */
export interface BrowsingDataApi {
  settings: () => Promise<chrome.browsingData.SettingsResult>
  remove: (
    options: chrome.browsingData.RemovalOptions,
    dataToRemove: chrome.browsingData.DataTypeSet,
  ) => Promise<void>
}

export interface BrowsingDataRemoveInput {
  origins: unknown
  types: unknown
  since?: unknown
}

export interface BrowsingDataRemoveResult {
  removed: true
  origins: string[]
  types: string[]
  since?: number
  /** 预检失败（读 settings 出错或 dataRemovalPermitted 形状异常）时为 null，避免误报为允许清理。 */
  notPermittedTypes: string[] | null
  warning?: string
}

export interface BrowsingDataDomain {
  settings: () => Promise<chrome.browsingData.SettingsResult>
  remove: (input: BrowsingDataRemoveInput) => Promise<BrowsingDataRemoveResult>
}

interface RawBrowsingDataApi {
  settings: () => Promise<chrome.browsingData.SettingsResult>
  remove: (
    options: chrome.browsingData.RemovalOptions,
    dataToRemove: chrome.browsingData.DataTypeSet,
  ) => Promise<void>
}

const ORIGINS_REQUIRED_MESSAGE =
  'browsing-data remove requires a non-empty origins array of http(s) origins'
const ORIGINS_SUGGESTED_ACTION =
  'Pass one or more http(s) origins via --origin (for example --origin https://example.com).'
const TYPES_INVALID_MESSAGE =
  'browsing-data remove requires a non-empty types array of allowed browsing data types'
const TYPES_SUGGESTED_ACTION =
  'Pass one or more of cookies, cache, localStorage, indexedDB, cacheStorage or serviceWorkers via --types; history/downloads/formData/passwords are intentionally unsupported so a site-scoped removal can never wipe global browser data.'
const SINCE_INVALID_MESSAGE =
  'browsing-data since must be an ISO 8601 timestamp or epoch milliseconds'
const SINCE_SUGGESTED_ACTION =
  'Pass since as an ISO 8601 timestamp (for example 2026-12-01T00:00:00Z) or as epoch milliseconds.'
const POLICY_PRECHECK_UNKNOWN_WARNING =
  "Could not verify policy removal permissions before deletion; notPermittedTypes is unknown (null). Verify the target site's data state manually."

/**
 * 默认 chrome.browsingData API 工厂。
 *
 * root 可注入测试对象（不动 globalThis.chrome）；缺少 browsingData 或方法时抛
 * BROWSING_DATA_UNAVAILABLE，让 agent 知道是扩展还没拿到 browsingData 权限。
 */
export function requireBrowsingDataApi(root?: unknown): BrowsingDataApi {
  const source = root !== undefined ? root : typeof chrome === 'undefined' ? undefined : chrome
  const browsingData =
    typeof source === 'object' && source !== null && 'browsingData' in source
      ? (source as { browsingData?: unknown }).browsingData
      : undefined
  if (
    typeof browsingData !== 'object' ||
    browsingData === null ||
    typeof (browsingData as Partial<RawBrowsingDataApi>).settings !== 'function' ||
    typeof (browsingData as Partial<RawBrowsingDataApi>).remove !== 'function'
  ) {
    throw createCodedError(
      'the browsingData API is unavailable: the extension does not hold the "browsingData" permission',
      'BROWSING_DATA_UNAVAILABLE',
      {
        suggestedAction:
          'Reload the extension from chrome://extensions, accept the new "browsingData" permission in the prompt, then retry the browsing-data command.',
        details: { permission: 'browsingData' },
      },
    )
  }

  const raw = browsingData as RawBrowsingDataApi
  return {
    settings: async () => await raw.settings(),
    remove: async (options, dataToRemove) => await raw.remove(options, dataToRemove),
  }
}

function invalidOriginsError() {
  return createCodedError(ORIGINS_REQUIRED_MESSAGE, 'INVALID_COMMAND_ARGS', {
    suggestedAction: ORIGINS_SUGGESTED_ACTION,
    details: { field: 'origins' },
  })
}

/** 只勾选白名单里的 6 种类型；避免用字符串索引直接给 DataTypeSet 赋值破坏联合类型约束。 */
function buildDataTypeSet(types: readonly string[]): chrome.browsingData.DataTypeSet {
  const dataToRemove: chrome.browsingData.DataTypeSet = {}
  for (const type of types) {
    if (type === 'cookies') dataToRemove.cookies = true
    else if (type === 'cache') dataToRemove.cache = true
    else if (type === 'localStorage') dataToRemove.localStorage = true
    else if (type === 'indexedDB') dataToRemove.indexedDB = true
    else if (type === 'cacheStorage') dataToRemove.cacheStorage = true
    else if (type === 'serviceWorkers') dataToRemove.serviceWorkers = true
  }
  return dataToRemove
}

/**
 * 创建按站点清理浏览数据域。
 *
 * api 省略时惰性走 requireBrowsingDataApi(root)，未调用命令前不会因权限缺失抛错。
 */
export function createBrowsingDataDomain(
  api?: BrowsingDataApi,
  root?: unknown,
): BrowsingDataDomain {
  const resolveApi = (): BrowsingDataApi => api ?? requireBrowsingDataApi(root)

  return {
    settings: async () => {
      const current = await resolveApi().settings()
      return {
        options: current.options,
        dataToRemove: current.dataToRemove,
        dataRemovalPermitted: current.dataRemovalPermitted,
      }
    },

    remove: async (input) => {
      const rawOrigins = input.origins
      if (!Array.isArray(rawOrigins) || rawOrigins.length < 1) {
        throw invalidOriginsError()
      }
      const normalizedOrigins: string[] = []
      const seenOrigins = new Set<string>()
      for (const raw of rawOrigins) {
        const normalized = normalizeBrowsingDataOrigin(raw)
        if (normalized === null) {
          throw invalidOriginsError()
        }
        if (!seenOrigins.has(normalized)) {
          seenOrigins.add(normalized)
          normalizedOrigins.push(normalized)
        }
      }

      const normalizedTypes = normalizeBrowsingDataTypes(input.types)
      if (normalizedTypes === null) {
        throw createCodedError(TYPES_INVALID_MESSAGE, 'INVALID_COMMAND_ARGS', {
          suggestedAction: TYPES_SUGGESTED_ACTION,
          details: { field: 'types', allowed: [...BROWSING_DATA_TYPES] },
        })
      }

      let sinceMs: number | undefined
      if (input.since !== undefined) {
        const parsed = parseHistoryTimeMs(input.since)
        if (!parsed.ok || parsed.ms === undefined) {
          throw createCodedError(SINCE_INVALID_MESSAGE, 'INVALID_COMMAND_ARGS', {
            suggestedAction: SINCE_SUGGESTED_ACTION,
            details: { field: 'since' },
          })
        }
        sinceMs = parsed.ms
      }

      const activeApi = resolveApi()
      // 读取当前设置只用于回执里提示策略阻止的类型；失败不阻断真正的清理请求，
      // 但必须以 notPermittedTypes:null + warning 明确表达「预检未知」，不能伪装成 [] 表示全部允许。
      let permitted: Record<string, unknown> | null = null
      let precheckFailed = false
      try {
        const currentSettings = await activeApi.settings()
        if (isRecord(currentSettings.dataRemovalPermitted)) {
          permitted = currentSettings.dataRemovalPermitted
        } else {
          precheckFailed = true
        }
      } catch {
        precheckFailed = true
      }

      // origins 必须是 Chrome 要求的非空元组 [string, ...string[]]，否则无法表达「至少一个站点」。
      const originTuple: [string, ...string[]] = [
        normalizedOrigins[0]!,
        ...normalizedOrigins.slice(1),
      ]
      const options: chrome.browsingData.RemovalOptions = {
        origins: originTuple,
        ...(sinceMs !== undefined ? { since: sinceMs } : {}),
        // 显式限定只清普通网页数据，避免波及 protectedWeb/扩展自身数据（Chrome 默认也只清 unprotectedWeb）。
        originTypes: { unprotectedWeb: true },
      }
      const dataToRemove = buildDataTypeSet(normalizedTypes)

      try {
        await activeApi.remove(options, dataToRemove)
      } catch (error) {
        if (isRecord(error) && typeof error.code === 'string') {
          throw error
        }
        const reason = error instanceof Error && error.message ? error.message : 'unknown error'
        throw createCodedError(
          `browsing-data remove failed: ${reason}`,
          'BROWSING_DATA_REMOVE_FAILED',
          {
            suggestedAction:
              'Reload or inspect the target site to check whether the data was already cleared before retrying; do not blindly repeat the removal.',
            details: { origins: normalizedOrigins, types: normalizedTypes },
          },
        )
      }

      if (precheckFailed) {
        return {
          removed: true,
          origins: normalizedOrigins,
          types: normalizedTypes,
          ...(sinceMs !== undefined ? { since: sinceMs } : {}),
          notPermittedTypes: null,
          warning: POLICY_PRECHECK_UNKNOWN_WARNING,
        }
      }

      const notPermittedTypes = normalizedTypes.filter((type) => permitted?.[type] === false)
      return {
        removed: true,
        origins: normalizedOrigins,
        types: normalizedTypes,
        ...(sinceMs !== undefined ? { since: sinceMs } : {}),
        notPermittedTypes,
        ...(notPermittedTypes.length > 0
          ? {
              warning:
                'Some data types are blocked from removal by browser policy; check notPermittedTypes.',
            }
          : {}),
      }
    },
  }
}
