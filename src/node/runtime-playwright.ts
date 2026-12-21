import { validateCommandArgs } from '../core/command-spec.js'
import { isRecord } from '../core/record.js'
import { runPlaywrightScript } from './playwright-runner.js'
import { CONNECTION_WAIT_TIMEOUT_MS } from '../core/timeouts.js'
import { createId } from './protocol.js'
import type { PlaywrightTransportHub } from './playwright-transport.js'
import type { ExtensionConnection } from './runtime-connection.js'
import type { ErrorWithCode, RuntimeState, Snapshot } from './runtime-types.js'
import type { TabRunLock } from './tab-run-lock.js'
import { resolveCommandTabId, type ExtensionCommandDispatcher } from './runtime-commands.js'

/**
 * Playwright run 协调：能力检查、workspace 断言与自动 attach、tab run 锁与脚本执行。
 */
export interface RuntimePlaywrightDeps {
  runtime: RuntimeState
  snapshot: Snapshot
  connection: ExtensionConnection
  tabRunLock: TabRunLock
  playwrightTransports: PlaywrightTransportHub
  requestTimeoutMs: number
  setLastCommand: (command: string, args: unknown) => void
  recordSuccess: () => void
  dispatchExtensionCommand: ExtensionCommandDispatcher['dispatchExtensionCommand']
}

export function createPlaywrightRunDispatcher(
  deps: RuntimePlaywrightDeps,
): (args: Record<string, unknown>) => Promise<unknown> {
  const {
    runtime,
    snapshot,
    connection,
    tabRunLock,
    playwrightTransports,
    dispatchExtensionCommand,
  } = deps

  return async function dispatchPlaywrightRun(args: Record<string, unknown>): Promise<unknown> {
    const plan = validateCommandArgs('run', args, { requestTimeoutMs: deps.requestTimeoutMs })
    const budgetMs = plan.budgetMs
    deps.setLastCommand('run', args)
    await connection.waitForConnection(Math.min(deps.requestTimeoutMs, CONNECTION_WAIT_TIMEOUT_MS))
    if (runtime.extensionCapabilities.playwrightRun !== 1) {
      const error = new Error(
        'the connected extension does not support Playwright Page scripts',
      ) as ErrorWithCode
      error.code = 'BROWSER_CAPABILITY_UNSUPPORTED'
      error.suggestedAction =
        "Build and reload the current extension, confirm recovery with 'status', then retry 'run'."
      throw error
    }
    let tabId = resolveCommandTabId(snapshot, args)
    let autoAttached = false
    if (typeof args.workspace === 'string' && args.workspace.trim()) {
      const assertion = await dispatchExtensionCommand(
        'workspace',
        { action: 'assert', workspace: args.workspace, ...(tabId === null ? {} : { tabId }) },
        { trackCommand: false },
      )
      if (assertion && typeof assertion === 'object' && 'tabId' in assertion) {
        const assertedTabId = (assertion as { tabId?: unknown }).tabId
        if (typeof assertedTabId === 'number') tabId = assertedTabId
        autoAttached = (assertion as { autoAttached?: unknown }).autoAttached === true
      }
    }
    if (tabId === null) {
      const error = new Error('no target tab available for Playwright run') as ErrorWithCode
      error.code = 'STALE_TAB_HANDLE'
      error.suggestedAction = "Run 'tab list', then select a live tab or pass --tab <tN>."
      throw error
    }
    const tab = snapshot.tabs.find((candidate) => candidate.id === tabId) ?? {
      id: tabId,
      title: '',
      url: '',
      active: snapshot.activeTabId === tabId,
      pinned: false,
      status: 'unknown',
      windowId: 0,
    }
    const runId = createId('run')
    const deadline = Date.now() + budgetMs
    const release = await tabRunLock.acquireRun(tabId, runId, budgetMs)
    try {
      const result = await runPlaywrightScript({
        source: args.source as string,
        tab,
        timeoutMs: Math.max(1, deadline - Date.now()),
        runId,
        transport: playwrightTransports.create(runId),
      })
      deps.recordSuccess()
      if (autoAttached && isRecord(result)) {
        return {
          ...result,
          meta: {
            ...(isRecord(result.meta) ? result.meta : {}),
            autoAttached: true,
            autoAttachedTabId: tabId,
          },
        }
      }
      return result
    } finally {
      release()
    }
  }
}
