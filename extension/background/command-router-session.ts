import { createToolError } from '../../src/core/tool-error.js'
import { unsupportedCommandError } from './errors.js'
import {
  readBooleanArg,
  readHeadersArg,
  readNumberArg,
  readOptionalNumberArg,
  readOptionalStringArg,
  readSavedStateArg,
  readStringArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { ExtensionState, FrameSelector, SavedStateData, TabInput } from './types.js'
import { matchCookieSameSite, type CookieSetOptions } from '../../src/core/cookie-options.js'
import type { PermissionSetOptions } from './session.js'
import type { PdfPrintOptions } from '../../src/core/pdf-options.js'
import type { UserAgentMetadata, UserAgentOverrideHints } from '../../src/core/ua-metadata.js'
import {
  matchNetworkConnectionType,
  type NetworkConditionsPatch,
} from '../../src/core/network-options.js'

function readOptionalBooleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  return typeof value === 'boolean' ? value : undefined
}

export interface SessionDomain {
  getDialogStatus: (tabId?: TabInput) => Record<string, unknown>
  handleDialog: (tabId: TabInput, accept: boolean, promptText?: string) => Promise<unknown>
  getDialogAutoAccept: () => boolean
  setDialogAutoAccept: (enabled: boolean) => { autoAccept: boolean }
  cookiesGet: (
    tabId: TabInput,
    filters?: {
      domain?: string | undefined
      path?: string | undefined
      all?: boolean | undefined
    },
  ) => Promise<unknown>
  cookiesSet: (
    tabId: TabInput,
    name: string,
    value: string,
    options?: string | CookieSetOptions,
  ) => Promise<unknown>
  cookiesClear: (tabId: TabInput) => Promise<unknown>
  cookiesDelete: (tabId: TabInput, name: string) => Promise<unknown>
  storageGet: (
    tabId: TabInput,
    key: string | null | undefined,
    frameSelector: FrameSelector,
    sessionOnly?: boolean,
  ) => Promise<unknown>
  storageSet: (
    tabId: TabInput,
    key: string,
    value: string,
    frameSelector: FrameSelector,
    sessionOnly?: boolean,
  ) => Promise<unknown>
  storageDelete: (
    tabId: TabInput,
    key: string,
    frameSelector: FrameSelector,
    sessionOnly?: boolean,
  ) => Promise<unknown>
  storageClear: (
    tabId: TabInput,
    frameSelector: FrameSelector,
    sessionOnly?: boolean,
  ) => Promise<unknown>
  setViewport: (
    tabId: TabInput,
    width: number,
    height: number,
    deviceScaleFactor?: number,
    mobile?: boolean,
  ) => Promise<unknown>
  setOffline: (tabId: TabInput, enabled: boolean) => Promise<unknown>
  setNetwork: (tabId: TabInput, patch?: NetworkConditionsPatch) => Promise<unknown>
  setCache: (tabId: TabInput, enabled?: boolean) => Promise<unknown>
  setBlockedUrls: (tabId: TabInput, urls?: string[]) => Promise<unknown>
  setFocus: (tabId: TabInput, enabled: boolean) => Promise<unknown>
  setHeaders: (
    tabId: TabInput,
    headers: Array<{ name?: string; value?: unknown }> | Record<string, unknown> | null | undefined,
  ) => Promise<unknown>
  setGeo: (
    tabId: TabInput,
    latitude: number,
    longitude: number,
    accuracy?: number,
  ) => Promise<unknown>
  setMedia: (tabId: TabInput, media: string | null | undefined) => Promise<unknown>
  setMediaType: (tabId: TabInput, mediaType: string | null | undefined) => Promise<unknown>
  setMediaFeature: (
    tabId: TabInput,
    name: string,
    value: string | null | undefined,
  ) => Promise<unknown>
  setDevice: (tabId: TabInput, name: string | null | undefined) => Promise<unknown>
  setPermission: (
    tabId: TabInput,
    name: string,
    options?: boolean | PermissionSetOptions,
  ) => Promise<unknown>
  setUserAgent: (
    tabId: TabInput,
    userAgent: string | null | undefined,
    hints?: UserAgentOverrideHints,
  ) => Promise<unknown>
  setTimezone: (tabId: TabInput, timezone: string | null | undefined) => Promise<unknown>
  setLocale: (tabId: TabInput, locale: string | null | undefined) => Promise<unknown>
  generatePdf: (tabId: TabInput, options?: PdfPrintOptions) => Promise<unknown>
  clipboardRead: (tabId: TabInput) => Promise<unknown>
  clipboardWrite: (tabId: TabInput, text: string) => Promise<unknown>
  saveState: (
    tabId: TabInput,
    name: string,
    options?: { allCookies?: boolean; indexedDB?: boolean },
  ) => Promise<unknown>
  loadState: (tabId: TabInput, stateData: SavedStateData) => Promise<unknown>
  loadStateByName: (tabId: TabInput, name: string) => Promise<unknown>
}

interface SessionCommandDependencies {
  state: ExtensionState
  session: SessionDomain
}

/** 会话域命令：对话框、Cookie/存储、仿真覆盖、剪贴板与页面状态存取 */
export function createSessionCommandHandler({ state, session }: SessionCommandDependencies) {
  async function handleSessionCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args, action, tabId, frameSelector } = scope
    switch (command) {
      case 'dialog': {
        if (action === 'status') {
          return session.getDialogStatus(tabId)
        }
        if (action === 'auto') {
          // 不带 enabled 时只查询当前值；默认值 true 与扩展重启后的初始状态一致
          if (args.enabled === undefined) {
            return {
              autoAccept: session.getDialogAutoAccept(),
              note: 'dialogAutoAccept is a runtime-only setting; it resets to true when the extension restarts',
            }
          }
          return session.setDialogAutoAccept(readBooleanArg(args, 'enabled', true))
        }
        // 协议 action 支持 accept/dismiss；scope.action 缺省回退为 ''，此处用于兼容 CLI 省略 action 传 { accept } 的形式
        // （协议预校验会拒绝显式 args.action:''，正常链路不会带显式空串到这里）
        if (action !== '' && action !== 'accept' && action !== 'dismiss') {
          throw createToolError('INVALID_COMMAND_ARGS', `unsupported dialog action: ${action}`, {
            details: { field: 'action', value: action },
          })
        }
        const accept =
          action === 'accept'
            ? true
            : action === 'dismiss'
              ? false
              : readBooleanArg(args, 'accept', true)
        const promptText = readOptionalStringArg(args, 'promptText')
        return await session.handleDialog(tabId, accept, promptText)
      }
      case 'cookies': {
        const name = readStringArg(args, 'name', 'default')
        const value = readStringArg(args, 'value')
        const domain = readOptionalStringArg(args, 'domain')
        if (action === 'list' || action === 'get') {
          return await session.cookiesGet(tabId, {
            domain: readOptionalStringArg(args, 'domain'),
            path: readOptionalStringArg(args, 'path'),
            ...(readBooleanArg(args, 'all', false) ? { all: true } : {}),
          })
        }
        if (action === 'set') {
          const cookieOptions: CookieSetOptions = {}
          const pathArg = readOptionalStringArg(args, 'path')
          const urlArg = readOptionalStringArg(args, 'url')
          const expiresArg = readOptionalNumberArg(args, 'expires')
          const httpOnlyArg = readOptionalBooleanArg(args, 'httpOnly')
          const secureArg = readOptionalBooleanArg(args, 'secure')
          const sameSiteArg = readOptionalStringArg(args, 'sameSite')
          const sameSite = sameSiteArg !== undefined ? matchCookieSameSite(sameSiteArg) : undefined
          if (domain !== undefined) cookieOptions.domain = domain
          if (pathArg !== undefined) cookieOptions.path = pathArg
          if (urlArg !== undefined) cookieOptions.url = urlArg
          if (expiresArg !== undefined) cookieOptions.expires = expiresArg
          if (httpOnlyArg !== undefined) cookieOptions.httpOnly = httpOnlyArg
          if (secureArg !== undefined) cookieOptions.secure = secureArg
          if (sameSite !== undefined) cookieOptions.sameSite = sameSite
          const rawPartition = args.partitionKey
          if (rawPartition && typeof rawPartition === 'object' && !Array.isArray(rawPartition)) {
            const partitionRecord = rawPartition as Record<string, unknown>
            cookieOptions.partitionKey = {
              topLevelSite: readStringArg(partitionRecord, 'topLevelSite'),
              ...(typeof partitionRecord.hasCrossSiteAncestor === 'boolean'
                ? { hasCrossSiteAncestor: partitionRecord.hasCrossSiteAncestor }
                : {}),
            }
          }
          return await session.cookiesSet(tabId, name, value, cookieOptions)
        }
        if (action === 'clear') {
          return await session.cookiesClear(tabId)
        }
        if (action === 'delete') {
          if (!name || name === 'default') {
            throw createToolError('INVALID_COMMAND_ARGS', 'cookies delete requires a cookie name', {
              details: { field: 'name', expected: 'non-empty cookie name', received: name },
            })
          }
          return await session.cookiesDelete(tabId, name)
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported cookies action: ${action}`)
      }
      case 'storage': {
        const sessionOnly = readBooleanArg(args, 'session', false)
        const storageKey = readOptionalStringArg(args, 'key')
        const storageValue = readStringArg(args, 'value')
        if (action === 'get') {
          return await session.storageGet(tabId, storageKey, frameSelector, sessionOnly)
        }
        if (action === 'set') {
          return await session.storageSet(
            tabId,
            storageKey || '',
            storageValue,
            frameSelector,
            sessionOnly,
          )
        }
        if (action === 'delete') {
          if (!storageKey) {
            throw createToolError('INVALID_COMMAND_ARGS', 'storage delete requires a key', {
              details: { field: 'key', expected: 'non-empty storage key', received: storageKey },
            })
          }
          return await session.storageDelete(tabId, storageKey, frameSelector, sessionOnly)
        }
        if (action === 'clear') {
          return await session.storageClear(tabId, frameSelector, sessionOnly)
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported storage action: ${action}`)
      }
      case 'set': {
        const viewportWidth = readNumberArg(args, 'width', 0)
        const viewportHeight = readNumberArg(args, 'height', 0)
        const deviceScaleFactor = readNumberArg(args, 'deviceScaleFactor', 1)
        const mobile = readBooleanArg(args, 'mobile', false)
        const enabled = readBooleanArg(args, 'enabled', true)
        const headers = readHeadersArg(args, 'headers')
        const latitude = readNumberArg(args, 'latitude', 0)
        const longitude = readNumberArg(args, 'longitude', 0)
        const accuracy = readNumberArg(args, 'accuracy', 1)
        const media = readOptionalStringArg(args, 'media')
        const value = readStringArg(args, 'value')
        const name = readStringArg(args, 'name', 'default')
        if (readStringArg(args, 'type') === 'viewport') {
          return await session.setViewport(
            tabId,
            viewportWidth,
            viewportHeight,
            deviceScaleFactor,
            mobile,
          )
        }
        if (readStringArg(args, 'type') === 'offline') {
          return await session.setOffline(tabId, enabled)
        }
        if (readStringArg(args, 'type') === 'network') {
          const patch: NetworkConditionsPatch = {}
          const offlineArg = readOptionalBooleanArg(args, 'offline')
          const latencyArg = readOptionalNumberArg(args, 'latency')
          const downloadArg = readOptionalNumberArg(args, 'downloadThroughput')
          const uploadArg = readOptionalNumberArg(args, 'uploadThroughput')
          const bypassArg = readOptionalBooleanArg(args, 'bypassServiceWorker')
          if (offlineArg !== undefined) patch.offline = offlineArg
          if (latencyArg !== undefined) patch.latency = latencyArg
          if (downloadArg !== undefined) patch.downloadThroughput = downloadArg
          if (uploadArg !== undefined) patch.uploadThroughput = uploadArg
          if (bypassArg !== undefined) patch.bypassServiceWorker = bypassArg
          if (readBooleanArg(args, 'reset', false)) patch.reset = true
          const rawConnectionType = readOptionalStringArg(args, 'connectionType')
          const connectionType =
            rawConnectionType !== undefined
              ? matchNetworkConnectionType(rawConnectionType)
              : undefined
          if (connectionType !== undefined) patch.connectionType = connectionType
          return await session.setNetwork(tabId, patch)
        }
        if (readStringArg(args, 'type') === 'cache') {
          return await session.setCache(tabId, readOptionalBooleanArg(args, 'enabled'))
        }
        if (readStringArg(args, 'type') === 'block-urls') {
          const urls = Array.isArray(args.urls)
            ? args.urls.filter((item): item is string => typeof item === 'string')
            : readBooleanArg(args, 'reset', false)
              ? []
              : undefined
          return await session.setBlockedUrls(tabId, urls)
        }
        if (readStringArg(args, 'type') === 'focus') {
          return await session.setFocus(tabId, enabled)
        }
        if (readStringArg(args, 'type') === 'auto-snapshot') {
          state.session.autoSnapshot = enabled
          return { autoSnapshot: enabled }
        }
        if (readStringArg(args, 'type') === 'headers') {
          return await session.setHeaders(tabId, headers)
        }
        if (readStringArg(args, 'type') === 'geo') {
          return await session.setGeo(tabId, latitude, longitude, accuracy)
        }
        if (readStringArg(args, 'type') === 'media') {
          return await session.setMedia(tabId, media)
        }
        if (readStringArg(args, 'type') === 'media-type') {
          return await session.setMediaType(tabId, value || null)
        }
        if (readStringArg(args, 'type') === 'reduced-motion') {
          return await session.setMediaFeature(tabId, 'prefers-reduced-motion', value || null)
        }
        if (readStringArg(args, 'type') === 'forced-colors') {
          return await session.setMediaFeature(tabId, 'forced-colors', value || null)
        }
        if (readStringArg(args, 'type') === 'contrast') {
          return await session.setMediaFeature(tabId, 'prefers-contrast', value || null)
        }
        if (readStringArg(args, 'type') === 'device') {
          return await session.setDevice(tabId, value || null)
        }
        if (readStringArg(args, 'type') === 'permission') {
          const originArg = readOptionalStringArg(args, 'origin')
          const reset = readBooleanArg(args, 'reset', false)
          const deny = readBooleanArg(args, 'deny', false)
          const query = readBooleanArg(args, 'query', false)
          // 旧形态（默认授权 / --reset）继续传 boolean，兼容旧 SessionDomain 实现与测试替身
          if (originArg === undefined && !deny && !query) {
            return await session.setPermission(tabId, name, reset)
          }
          const permOptions: PermissionSetOptions = {}
          if (originArg !== undefined) permOptions.origin = originArg
          if (reset) permOptions.reset = true
          if (deny) permOptions.deny = true
          if (query) permOptions.query = true
          return await session.setPermission(tabId, name, permOptions)
        }
        if (readStringArg(args, 'type') === 'ua') {
          const platform = readOptionalStringArg(args, 'platform')
          const acceptLanguage = readOptionalStringArg(args, 'acceptLanguage')
          const metadata = args.userAgentMetadata as UserAgentMetadata | undefined
          const hints: UserAgentOverrideHints = {
            ...(platform !== undefined ? { platform } : {}),
            ...(acceptLanguage !== undefined ? { acceptLanguage } : {}),
            ...(metadata !== undefined && metadata !== null ? { userAgentMetadata: metadata } : {}),
          }
          return await session.setUserAgent(tabId, value || null, hints)
        }
        if (readStringArg(args, 'type') === 'timezone') {
          return await session.setTimezone(tabId, value || null)
        }
        if (readStringArg(args, 'type') === 'locale') {
          return await session.setLocale(tabId, value || null)
        }
        throw createToolError(
          'INVALID_COMMAND_ARGS',
          `unsupported set type: ${readStringArg(args, 'type')}`,
        )
      }
      case 'pdf': {
        const options: PdfPrintOptions = {}
        const formatArg = readOptionalStringArg(args, 'format')
        const landscapeArg = readOptionalBooleanArg(args, 'landscape')
        const paperWidthArg = readOptionalNumberArg(args, 'paperWidth')
        const paperHeightArg = readOptionalNumberArg(args, 'paperHeight')
        const scaleArg = readOptionalNumberArg(args, 'scale')
        const marginTopArg = readOptionalNumberArg(args, 'marginTop')
        const marginBottomArg = readOptionalNumberArg(args, 'marginBottom')
        const marginLeftArg = readOptionalNumberArg(args, 'marginLeft')
        const marginRightArg = readOptionalNumberArg(args, 'marginRight')
        const pageRangesArg = readOptionalStringArg(args, 'pageRanges')
        const printBackgroundArg = readOptionalBooleanArg(args, 'printBackground')
        const preferCSSPageSizeArg = readOptionalBooleanArg(args, 'preferCSSPageSize')
        const displayHeaderFooterArg = readOptionalBooleanArg(args, 'displayHeaderFooter')
        const headerTemplateArg = readOptionalStringArg(args, 'headerTemplate')
        const footerTemplateArg = readOptionalStringArg(args, 'footerTemplate')
        if (formatArg !== undefined) options.format = formatArg
        if (landscapeArg !== undefined) options.landscape = landscapeArg
        if (paperWidthArg !== undefined) options.paperWidth = paperWidthArg
        if (paperHeightArg !== undefined) options.paperHeight = paperHeightArg
        if (scaleArg !== undefined) options.scale = scaleArg
        if (marginTopArg !== undefined) options.marginTop = marginTopArg
        if (marginBottomArg !== undefined) options.marginBottom = marginBottomArg
        if (marginLeftArg !== undefined) options.marginLeft = marginLeftArg
        if (marginRightArg !== undefined) options.marginRight = marginRightArg
        if (pageRangesArg !== undefined) options.pageRanges = pageRangesArg
        if (printBackgroundArg !== undefined) options.printBackground = printBackgroundArg
        if (preferCSSPageSizeArg !== undefined) options.preferCSSPageSize = preferCSSPageSizeArg
        if (displayHeaderFooterArg !== undefined)
          options.displayHeaderFooter = displayHeaderFooterArg
        if (headerTemplateArg !== undefined) options.headerTemplate = headerTemplateArg
        if (footerTemplateArg !== undefined) options.footerTemplate = footerTemplateArg
        return await session.generatePdf(tabId, options)
      }
      case 'clipboard': {
        const text = readStringArg(args, 'text')
        if (action === 'read') {
          return await session.clipboardRead(tabId)
        }
        if (action === 'write') {
          return await session.clipboardWrite(tabId, text)
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported clipboard action: ${action}`)
      }
      case 'state': {
        const name = readStringArg(args, 'name', 'default')
        const savedStateData = readSavedStateArg(args, 'data')
        if (action === 'save') {
          return await session.saveState(tabId, name, {
            allCookies: readBooleanArg(args, 'allCookies', false),
            indexedDB: readBooleanArg(args, 'indexedDB', false),
          })
        }
        if (action === 'load') {
          if (savedStateData) {
            return await session.loadState(tabId, savedStateData)
          }

          return await session.loadStateByName(tabId, name)
        }
        throw createToolError('INVALID_COMMAND_ARGS', `unsupported state action: ${action}`)
      }
      default:
        throw unsupportedCommandError(command)
    }
  }

  return { handleSessionCommand }
}
