import { createCodedError } from './errors.js'
import { NETWORK_ENABLE_PARAMS } from './network-enable-params.js'

/** attach 后必须启用的核心 CDP 域；缺失会让后续 snapshot/click/network 等命令看似可用实际失败 */
export const REQUIRED_DEBUGGER_DOMAINS = ['Runtime', 'Console', 'Network', 'Page'] as const

interface DebuggerDomainFailure {
  domain: string
  message: string
}

/**
 * 启用全部必需 CDP 域，全部请求 settle 后再汇总失败。
 *
 * 每个域各自 catch：第一个域失败时不能提前抛错，否则其余 enable 请求会在 detach 途中继续飞行。
 *
 * Log 域单独 best-effort：模块脚本 404/MIME/CORS 等浏览器级错误由 Log.entryAdded 上报，
 * 但不支持 Log 的会话不能因此回滚整个 attach，失败忽略且不计入 failures。
 */
export async function enableDebuggerDomains(
  tabId: number,
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  const results = await Promise.all([
    ...REQUIRED_DEBUGGER_DOMAINS.map(async (domain): Promise<DebuggerDomainFailure | null> => {
      try {
        // 只有 Network 需要显式缓冲参数；其它域保持无 params 的原始调用形式
        if (domain === 'Network') {
          await send(`${domain}.enable`, NETWORK_ENABLE_PARAMS)
        } else {
          await send(`${domain}.enable`)
        }
        return null
      } catch (error) {
        return {
          domain,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }),
    // 放在必需域之后求值，保持既有调用顺序；async IIFE 同时兜住 send 同步抛错与 promise 拒绝
    (async (): Promise<DebuggerDomainFailure | null> => {
      try {
        await send('Log.enable')
      } catch {
        // 忽略：Log 仅补充浏览器级错误诊断，失败不影响 attach
      }
      return null
    })(),
  ])
  const failures = results.filter((entry): entry is DebuggerDomainFailure => entry !== null)
  if (failures.length === 0) return
  const failedDomains = failures.map((entry) => entry.domain)
  throw createCodedError(
    `failed to enable required debugger domains on tab ${tabId}: ${failures
      .map((entry) => `${entry.domain} (${entry.message})`)
      .join('; ')}`,
    'DEBUGGER_DOMAIN_INIT_FAILED',
    {
      retryable: true,
      suggestedAction:
        "Retry the command once to trigger a fresh debugger attach; if the same domains keep failing, run 'tab detach' then 'tab attach' or reopen the tab in a clean session.",
      details: { tabId, failedDomains },
    },
  )
}

/**
 * Playwright CDP 桥接与扩展基线域的协调器。
 *
 * 只协调扩展基线域 Runtime/Console/Network/Page 与 takeover 时的让位；
 * Fetch 开关除 takeover 让位外始终由 refreshInterceptors 独占恢复，避免双头管理 Fetch。
 */
export function createPlaywrightDomainCoordinator(
  send: (tabId: number, method: string, params?: Record<string, unknown>) => Promise<unknown>,
): {
  takeover(tabId: number): Promise<void>
  release(tabId: number): Promise<void>
  /** 底层会话/标签页已消失、无需也不能恢复域时只清理本地接管记录，不向会话发任何 CDP 命令 */
  forget(tabId: number): void
} {
  // 记录已成功完成 takeover 的 tab：只有接管过的 tab 才需要 release 恢复基线域，
  // 未接管就清理的路径（如 idle wait 失败）不能凭空往会话发 enable。
  const activeTabs = new Set<number>()

  async function takeover(tabId: number): Promise<void> {
    try {
      // 旧功能已提前启用 Runtime；重置订阅让 Playwright enable 时重放主世界上下文。
      await send(tabId, 'Runtime.disable')
      // 独占期间旧 route 不再与 Playwright 同时消费 Fetch.requestPaused；stop 时恢复。
      await send(tabId, 'Fetch.disable')
      activeTabs.add(tabId)
    } catch (error) {
      // 中途失败（如 Runtime.disable 已成功但 Fetch.disable 抛错）：先尽力恢复基线域，
      // 否则已停用的 Runtime 等域会一直处于 disable 状态；恢复失败不能盖住原始错误。
      await enableDebuggerDomains(tabId, (method, params) =>
        params ? send(tabId, method, params) : send(tabId, method),
      ).catch(() => {})
      throw error
    }
  }

  async function release(tabId: number): Promise<void> {
    if (!activeTabs.has(tabId)) return
    try {
      await enableDebuggerDomains(tabId, (method, params) =>
        params ? send(tabId, method, params) : send(tabId, method),
      )
    } finally {
      activeTabs.delete(tabId)
    }
  }

  function forget(tabId: number): void {
    // detach 或 tab 移除后调试会话已不可用，只能丢弃本地接管记录，避免残留脏 tabId 影响后续 release
    activeTabs.delete(tabId)
  }

  return { takeover, release, forget }
}
