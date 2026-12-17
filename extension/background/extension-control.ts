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

/** 启用/禁用已安装扩展的结果；路由层会照旧附加 meta。 */
interface ExtensionEnabledResult {
  id: string
  enabled: boolean
}

/** 重载 autobrowser 自身时的异步回执；带 extension-id 重载其他扩展则等待禁用→启用完成。 */
export type ExtensionReloadResult =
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
  schedule?: (callback: () => void, delayMs: number) => unknown
}

export interface ExtensionControlDomain {
  info: () => Promise<ExtensionInfo>
  list: () => Promise<chrome.management.ExtensionInfo[]>
  /** 不带 id 或 id 为自身时异步重载自身；其他 id 需为已启用的 development 未打包扩展 */
  reload: (extensionId?: string) => ExtensionReloadResult | Promise<ExtensionReloadResult>
  reconnect: () => { reconnecting: true; reconnectExpected: true }
  setEnabled: (extensionId: string, enabled: boolean) => Promise<ExtensionEnabledResult>
}

/**
 * 创建扩展自身的控制能力：版本信息、已安装扩展清单、重载、重连与启用/禁用其他扩展。
 */
export function createExtensionControl({
  info,
  list,
  reload,
  reconnect,
  selfId,
  setEnabled: applyEnabled,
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
    async info() {
      return await info()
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
  }
}
