import { tabsQuery } from '../chrome.js'
import { createCodedError } from '../errors.js'
import { resolveTabInput } from '../targeting.js'
import { commandBlockedByDialog } from '../../../src/core/commands/schema.js'
import { resolveDialogTabId } from './targets.js'
import type {
  CommandArgs,
  DialogState,
  ErrorWithCode,
  ExtensionState,
  GetTargetTab,
  TabInput,
} from '../types.js'

interface CommandGuardDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  isPageScriptActive: (tabId: number) => boolean
  listPageScriptActiveTabIds?: (() => number[]) | undefined
}

/**
 * 执行前守卫：对话框阻塞与 Playwright run 独占。
 *
 * 这两道守卫都会做 I/O（getTargetTab / tabsQuery），因此必须在入队前和队列内执行前各跑一次：
 * 排队期间目标 tab 可能新开了对话框，或者刚启动了一个 run。
 */
export function createCommandGuards({
  state,
  getTargetTab,
  isPageScriptActive,
  listPageScriptActiveTabIds,
}: CommandGuardDependencies) {
  function createDialogBlockedError(dialog: DialogState): ErrorWithCode {
    return createCodedError(
      `page has an open ${dialog.type} dialog: ${dialog.message || '(no message)'}`,
      'MODAL_OPEN',
      {
        suggestedAction:
          "Handle the dialog first: run 'dialog accept' to accept it, 'dialog dismiss' to dismiss it, or run 'dialog status' to inspect it.",
        details: {
          type: dialog.type,
          message: dialog.message,
          defaultPrompt: dialog.defaultPrompt,
        },
      },
    )
  }

  async function assertNoOpenDialog(command: string, tabTarget: TabInput): Promise<void> {
    if (!commandBlockedByDialog(command)) return
    let tabId = resolveDialogTabId(state, tabTarget)
    if (tabId === null && (tabTarget == null || typeof tabTarget === 'string')) {
      const tab = await getTargetTab(tabTarget)
      tabId = typeof tab?.id === 'number' ? tab.id : null
    }
    if (tabId !== null) {
      const dialog = state.session.dialogs.get(tabId)
      if (dialog) throw createDialogBlockedError(dialog)
    }
  }

  /**
   * run 的排他锁不能只靠 relay TabRunLock：它拿不到 workspace 真实 pin 的 tab，也管不到 batch 的 skipQueue 步骤。
   * 扩展这里按命令实际会操作的 tab 判定（含 close --all / workspace finish 的 fan-out 集合；status/command list 等控制面放行）。
   * Playwright 自身的 CDP 操作走 cdp.control/cdp.command 桥接、不经 executeCommand，不会被这条守卫挡住。
   */
  async function assertNoActivePageScript(
    command: string,
    action: string,
    args: CommandArgs,
    tabTarget: TabInput,
    options: { tabTargetable: boolean; networkControl: boolean; workspace: string | null },
  ): Promise<number[]> {
    let candidateTabIds: number[]
    if (command === 'close' && args.all === true) {
      // 与 handlers/tabs.ts 的 closeTabs 关闭集合对齐
      if (options.workspace) {
        candidateTabIds = Array.from(state.workspaces.attachments.values())
          .filter(
            (attachment) =>
              attachment.workspaceId === options.workspace && attachment.mode === 'owned',
          )
          .map((attachment) => attachment.tabId)
      } else {
        try {
          const tabs = await tabsQuery({ currentWindow: true })
          candidateTabIds = tabs
            .map((tab) => tab.id)
            .filter((id): id is number => typeof id === 'number')
        } catch {
          // 测试/非完整 chrome 环境下退化为只查 pin 目标；真实 closeTabs 仍会自行处理 chrome API 异常
          const fallback = resolveTabInput(state, tabTarget) ?? state.targeting.targetTabId
          candidateTabIds = fallback === null ? [] : [fallback]
        }
      }
    } else if (command === 'workspace' && action === 'finish') {
      // finish 只关闭本 workspace 创建且无 keep 标记的 tab；集合里有正在跑 run 的候选页就拒绝收尾
      if (!options.workspace) return []
      candidateTabIds = Array.from(state.workspaces.attachments.values())
        .filter(
          (attachment) =>
            attachment.workspaceId === options.workspace &&
            attachment.origin === 'created' &&
            !attachment.keep,
        )
        .map((attachment) => attachment.tabId)
    } else if (command === 'script' && action === 'add' && args.global === true) {
      // --global 注册到所有 attached tab 的新文档：run 脚本后续 goto/reload 会在独占页里执行它；
      // 并上正在独占但尚未 attach 的 run tab，覆盖 start idle-wait 窗口
      const attachedIds = state.targeting.attachedTabs
        ? Array.from(state.targeting.attachedTabs)
        : []
      const runIds = listPageScriptActiveTabIds ? listPageScriptActiveTabIds() : []
      candidateTabIds = Array.from(new Set([...attachedIds, ...runIds]))
    } else if (
      (options.tabTargetable || command === 'open' || command === 'tab.close') &&
      !options.networkControl
    ) {
      const explicitResolved = resolveTabInput(state, tabTarget)
      const resolved =
        explicitResolved ??
        (tabTarget === null || tabTarget === undefined || String(tabTarget).trim() === ''
          ? state.targeting.targetTabId
          : null)
      if (resolved === null) return []
      candidateTabIds = [resolved]
    } else {
      return []
    }

    const blockedIds = candidateTabIds.filter((id) => isPageScriptActive(id))
    const firstBlockedId = blockedIds[0]
    if (firstBlockedId === undefined) return candidateTabIds
    throw createCodedError(
      `a Playwright script is running exclusively on tab ${firstBlockedId}`,
      'PAGE_SCRIPT_ACTIVE',
      {
        retryable: true,
        suggestedAction:
          'Wait for the Playwright script to finish, target another tab with --tab, or inspect the page before retrying.',
        details: {
          tabId: firstBlockedId,
          ...(blockedIds.length > 1 ? { tabIds: blockedIds } : {}),
          command,
        },
      },
    )
  }

  return { assertNoOpenDialog, assertNoActivePageScript }
}
