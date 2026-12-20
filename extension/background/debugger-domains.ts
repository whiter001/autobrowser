import { createCodedError } from './errors.js'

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
 */
export async function enableDebuggerDomains(
  tabId: number,
  send: (method: string) => Promise<unknown>,
): Promise<void> {
  const results = await Promise.all(
    REQUIRED_DEBUGGER_DOMAINS.map(async (domain): Promise<DebuggerDomainFailure | null> => {
      try {
        await send(`${domain}.enable`)
        return null
      } catch (error) {
        return {
          domain,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }),
  )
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
