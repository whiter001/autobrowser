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
export interface ExtensionEnabledResult {
  id: string
  enabled: boolean
}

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
  reload: () => { reloading: true; reconnectExpected: true }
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

  return {
    async info() {
      return await info()
    },
    async list() {
      return await list()
    },
    reload() {
      defer('reload', reload)
      return { reloading: true, reconnectExpected: true }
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
