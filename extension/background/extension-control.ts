import type { DiagnosticsState } from '../shared.js'
import { createToolError } from '../../src/core/tool-error.js'

export interface ExtensionInfo {
  extensionId: string
  version: string
  buildTime: string | null
  commit: string | null
  userAgent: string
  /** 连接诊断快照，含 keepalive alarm 统计；旧构建可能为 null */
  diagnostics?: DiagnosticsState | null
}

/**
 * extension info <extension-id> 返回的已安装扩展管理信息：只挑对 AI/用户有用的字段，
 * 去掉 icons 等展示细节，保持纯 JSON 且体积可控。
 */
export interface ExtensionManagementInfo {
  id: string
  name: string
  version: string
  enabled: boolean
  installType: chrome.management.ExtensionInfo['installType']
  type: chrome.management.ExtensionInfo['type']
  description: string
  homepageUrl?: string
  mayDisable: boolean
  isApp: boolean
  permissions: string[]
  hostPermissions: string[]
}

function toManagementInfo(extension: chrome.management.ExtensionInfo): ExtensionManagementInfo {
  return {
    id: extension.id,
    name: extension.name,
    version: extension.version,
    enabled: extension.enabled,
    installType: extension.installType,
    type: extension.type,
    description: extension.description,
    ...(extension.homepageUrl !== undefined ? { homepageUrl: extension.homepageUrl } : {}),
    mayDisable: extension.mayDisable,
    isApp: extension.isApp,
    // 管理 API 的外部运行时数据字段不保证恒为数组，防御非数组输入导致展开抛 TypeError
    permissions: Array.isArray(extension.permissions) ? [...extension.permissions] : [],
    hostPermissions: Array.isArray(extension.hostPermissions) ? [...extension.hostPermissions] : [],
  }
}

/** 启用/禁用已安装扩展的结果；路由层会照旧附加 meta。 */
interface ExtensionEnabledResult {
  id: string
  enabled: boolean
}

/** 打开卸载确认页的结果：confirmRequired:true 只代表确认页已打开，不代表扩展已被移除。 */
interface ExtensionUninstallResult {
  id: string
  name: string
  confirmRequired: true
  tabId: number | null
}

/** 重载 autobrowser 自身时的异步回执；带 extension-id 重载其他扩展则等待禁用→启用完成。 */
type ExtensionReloadResult =
  | { reloading: true; reconnectExpected: true }
  | { id: string; reloaded: true; installType: 'development' }

interface ExtensionControlDependencies {
  info: () => Promise<ExtensionInfo>
  list: () => Promise<chrome.management.ExtensionInfo[]>
  reload: () => void | Promise<void>
  reconnect: () => void | Promise<void>
  /** autobrowser 自身的扩展 id，用于拦截禁用自身 */
  selfId: string
  setEnabled: (extensionId: string, enabled: boolean) => void | Promise<void>
  /** 打开扩展内卸载确认页，返回确认页标签 tabId（未知则 null） */
  openUninstallConfirm?: (extensionId: string) => Promise<number | null>
  schedule?: (callback: () => void, delayMs: number) => unknown
}

/** 已被上层编码的错误不再二次包装，保留原始错误码与 details。 */
function hasErrorCode(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.length > 0
  )
}

async function defaultOpenUninstallConfirm(extensionId: string): Promise<number | null> {
  if (typeof chrome === 'undefined' || typeof chrome.tabs?.create !== 'function') {
    throw createToolError(
      'EXTENSION_UNINSTALL_FAILED',
      'cannot open uninstall confirmation tab: chrome.tabs unavailable',
      {
        suggestedAction:
          'Check chrome://extensions manually to remove the extension, or retry once after confirming the browser can create tabs.',
        details: { extensionId },
      },
    )
  }
  const tab = await chrome.tabs.create({
    url: chrome.runtime.getURL('uninstall.html') + '?id=' + encodeURIComponent(extensionId),
    active: true,
  })
  return typeof tab.id === 'number' ? tab.id : null
}

export interface ExtensionControlDomain {
  /** 不带 id 返回 autobrowser 自身构建信息；带 id 返回该已安装扩展的管理信息，未安装抛 EXTENSION_NOT_FOUND */
  info: (extensionId?: string) => Promise<ExtensionInfo | ExtensionManagementInfo>
  list: () => Promise<chrome.management.ExtensionInfo[]>
  /** 不带 id 或 id 为自身时异步重载自身；其他 id 需为已启用的 development 未打包扩展 */
  reload: (extensionId?: string) => ExtensionReloadResult | Promise<ExtensionReloadResult>
  reconnect: () => { reconnecting: true; reconnectExpected: true }
  setEnabled: (extensionId: string, enabled: boolean) => Promise<ExtensionEnabledResult>
  /** 前置检查后打开确认页；需用户在页面点击「确认卸载」按钮完成卸载，返回 confirmRequired: true 而非已卸载证明 */
  uninstall: (extensionId: string) => Promise<ExtensionUninstallResult>
}

/**
 * 创建扩展自身的控制能力：版本信息、已安装扩展清单、重载、重连、启用/禁用与卸载其他扩展。
 */
export function createExtensionControl({
  info,
  list,
  reload,
  reconnect,
  selfId,
  setEnabled: applyEnabled,
  openUninstallConfirm = defaultOpenUninstallConfirm,
  schedule = (callback, delayMs) => setTimeout(callback, delayMs),
}: ExtensionControlDependencies): ExtensionControlDomain {
  function defer(action: string, callback: () => void | Promise<void>): void {
    // 先让普通小 JSON 回执通过现有响应通道发送，再断开连接或重载扩展。
    schedule(() => {
      void Promise.resolve()
        .then(callback)
        .catch((error) => {
          console.error(`failed to ${action} autobrowser extension`, error)
        })
    }, 50)
  }

  async function reloadOtherExtension(extensionId: string): Promise<ExtensionReloadResult> {
    const installed = (await list()).find((extension) => extension.id === extensionId)
    if (!installed) {
      throw createToolError('EXTENSION_NOT_FOUND', `extension not found: ${extensionId}`, {
        suggestedAction: "Run 'autobrowser extension list' to get an installed extension id.",
      })
    }
    if (installed.installType !== 'development') {
      throw createToolError(
        'EXTENSION_RELOAD_UNSUPPORTED',
        `extension ${extensionId} is not a development-mode unpacked extension (installType: ${installed.installType})`,
        {
          suggestedAction:
            'Reload store-installed or policy-managed extensions from chrome://extensions or edge://extensions.',
        },
      )
    }
    if (!installed.enabled) {
      throw createToolError(
        'EXTENSION_RELOAD_UNSUPPORTED',
        `extension ${extensionId} is disabled`,
        {
          suggestedAction: `Run 'autobrowser extension enable ${extensionId}' before reloading it.`,
        },
      )
    }
    if (installed.mayDisable === false) {
      throw createToolError(
        'EXTENSION_RELOAD_UNSUPPORTED',
        `extension ${extensionId} cannot be disabled by autobrowser`,
        {
          suggestedAction:
            'Reload this extension from chrome://extensions or edge://extensions manually.',
        },
      )
    }

    // Chrome 没有重载其他扩展的 API：未打包扩展通过禁用→启用触发从磁盘重读代码。
    // 重读的是脚本和页面，manifest.json 的变更不会生效（需扩展自身 reload 或扩展页手动重载）。
    await applyEnabled(extensionId, false)
    try {
      await applyEnabled(extensionId, true)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw createToolError(
        'EXTENSION_RELOAD_FAILED',
        `failed to re-enable extension ${extensionId} after disabling it: ${reason}`,
        {
          suggestedAction: `Check chrome://extensions; the extension may be left disabled. Run 'autobrowser extension enable ${extensionId}' to restore it.`,
        },
      )
    }
    return { id: extensionId, reloaded: true, installType: 'development' }
  }

  return {
    async info(extensionId) {
      if (!extensionId) return await info()
      // 复用 list() 而不新增 chrome.management.get 依赖：信息量一致，注入面不变。
      const installed = (await list()).find((extension) => extension.id === extensionId)
      if (!installed) {
        throw createToolError('EXTENSION_NOT_FOUND', `extension not found: ${extensionId}`, {
          suggestedAction: "Run 'autobrowser extension list' to get an installed extension id.",
        })
      }
      return toManagementInfo(installed)
    },
    async list() {
      return await list()
    },
    reload(extensionId) {
      if (!extensionId || extensionId === selfId) {
        defer('reload', reload)
        return { reloading: true, reconnectExpected: true }
      }
      return reloadOtherExtension(extensionId)
    },
    reconnect() {
      defer('reconnect', reconnect)
      return { reconnecting: true, reconnectExpected: true }
    },
    async setEnabled(extensionId, enabled) {
      // 禁用自身会立刻切断 relay，必须交给用户通过浏览器扩展页手动处理。
      if (!enabled && extensionId === selfId) {
        throw createToolError(
          'EXTENSION_SELF_DISABLE',
          'cannot disable the autobrowser extension itself',
          {
            suggestedAction:
              'Use chrome://extensions or edge://extensions to manage the autobrowser extension manually.',
          },
        )
      }
      await applyEnabled(extensionId, enabled)
      return { id: extensionId, enabled }
    },
    async uninstall(extensionId) {
      const installed = (await list()).find((extension) => extension.id === extensionId)
      if (!installed) {
        throw createToolError('EXTENSION_NOT_FOUND', `extension not found: ${extensionId}`, {
          suggestedAction: "Run 'autobrowser extension list' to get an installed extension id.",
          details: { extensionId },
        })
      }
      if (extensionId === selfId) {
        throw createToolError(
          'EXTENSION_SELF_UNINSTALL',
          'cannot uninstall the autobrowser extension itself',
          { details: { extensionId } },
        )
      }
      if (installed.mayDisable === false) {
        throw createToolError(
          'EXTENSION_UNINSTALL_UNSUPPORTED',
          `extension ${extensionId} cannot be uninstalled (may be managed by browser policy)`,
          { details: { extensionId } },
        )
      }
      // 与 reload 不同：禁用的扩展也允许卸载，不检查 enabled。
      // Chrome 强制要求 chrome.management.uninstall 必须处在真实用户手势上下文：
      // Service Worker 的消息处理没有 user activation，后台直接调用必报 "requires a user gesture"
      // （showConfirmDialog: true 也一样），所以这里只做前置检查并打开确认页，
      // 由用户在确认页点击按钮触发卸载。
      let tabId: number | null
      try {
        tabId = await openUninstallConfirm(extensionId)
      } catch (error) {
        if (hasErrorCode(error)) throw error
        const reason = error instanceof Error ? error.message : String(error)
        throw createToolError(
          'EXTENSION_UNINSTALL_FAILED',
          `failed to open uninstall confirmation page for ${extensionId}: ${reason}`,
          {
            suggestedAction:
              'Check chrome://extensions manually to remove the extension, or retry once after confirming the browser can create tabs.',
            details: { extensionId, reason },
          },
        )
      }
      return { id: extensionId, name: installed.name, confirmRequired: true, tabId }
    },
  }
}
