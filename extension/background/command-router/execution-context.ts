import { isRecord } from '../../../src/core/record.js'
import { commandAutoSnapshots } from '../../../src/core/commands/schema.js'
import type { CommandDeadlineSource } from '../../../src/core/command-deadline.js'
import { DEFAULT_REQUEST_TIMEOUT_MS } from '../../../src/core/timeouts.js'
import { resolveEffectiveFrameSelector } from '../targeting.js'
import { createCommandMetaBuilder } from '../command-meta.js'
import { indexResultElementRefs } from './targets.js'
import type { CommandExecutionContext } from '../command-queue.js'
import type { PageObserveDomain } from '../command-domains.js'
import type { Lazy } from '../lazy.js'
import type { CommandRunScope } from '../command-router-context.js'
import type {
  CommandArgs,
  ExtensionState,
  FrameSelector,
  GetTargetTab,
  TabInput,
} from '../types.js'

/**
 * 解析本命令的 deadline 与来源。
 *
 * relay 下发的 deadlineAt 是唯一权威：扩展不得按参数重算预算。只有消息没带时才沿用
 * 父命令 context 的 deadline（batch/子步骤共享同一命令级 deadline），再缺才回落到
 * 本地默认值并标记 local-fallback，供诊断观测何时走了回落路径。
 */
export function resolveCommandDeadline(
  request: { deadlineAt?: string } | undefined,
  context: CommandExecutionContext | undefined,
): { deadlineAt: string; deadlineSource: CommandDeadlineSource } {
  const requestDeadlineAt = typeof request?.deadlineAt === 'string' ? request.deadlineAt : null
  if (requestDeadlineAt) return { deadlineAt: requestDeadlineAt, deadlineSource: 'relay' }
  const inheritedDeadlineAt = context?.deadlineAt ?? null
  if (inheritedDeadlineAt) {
    return {
      deadlineAt: inheritedDeadlineAt,
      deadlineSource: context?.deadlineSource ?? 'relay',
    }
  }
  return {
    deadlineAt: new Date(Date.now() + DEFAULT_REQUEST_TIMEOUT_MS).toISOString(),
    deadlineSource: 'local-fallback',
  }
}

export interface CommandRunScopeInput {
  command: string
  args: CommandArgs
  workspace: string | null
  action: string
  subaction: string
  url: string
  requestId: string
  tabId: TabInput
  explicitTabTarget: TabInput
  frameSelector: FrameSelector
  queryTargetTabId: number | null
  pageIdx: number
  pageSize: number | undefined
  limit: number | undefined
  cursor: string
  /** 仅 batch：外层已占用的队列槽 key；非 batch 传 undefined 表示不写入 scope */
  batchHeldQueueKey: string | undefined
}

/** 把命令级只读参数收拢成各域 handler 共享的 scope；可选字段缺省时不写键，保持旧形状 */
export function buildCommandRunScope(input: CommandRunScopeInput): CommandRunScope {
  const scope: CommandRunScope = {
    command: input.command,
    args: input.args,
    workspace: input.workspace,
    action: input.action,
    subaction: input.subaction,
    url: input.url,
    requestId: input.requestId,
    tabId: input.tabId,
    explicitTabTarget: input.explicitTabTarget,
    frameSelector: input.frameSelector,
    queryTargetTabId: input.queryTargetTabId,
    pageIdx: input.pageIdx,
    ...(input.pageSize !== undefined ? { pageSize: input.pageSize } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    cursor: input.cursor,
    ...(input.command === 'batch' && input.batchHeldQueueKey !== undefined
      ? { batchHeldQueueKey: input.batchHeldQueueKey }
      : {}),
  }
  return scope
}

interface CommandResultContextDependencies {
  state: ExtensionState
  pageObserve: Lazy<PageObserveDomain>
  getTargetTab: GetTargetTab
}

/**
 * 结果上下文：autoSnapshot 注入与命令 meta 附加。
 *
 * 顺序敏感：autoSnapshot 必须先跑并写入结果，meta 构建随后读取结果（如 goto 的 observedUrl），
 * 两者都发生在命令执行成功、ref 登记之后，且异常时不得覆盖主结果。
 */
export function createCommandResultContext({
  state,
  pageObserve,
  getTargetTab,
}: CommandResultContextDependencies) {
  const { buildCommandMeta, attachCommandMeta } = createCommandMetaBuilder({ state, getTargetTab })

  /** 观察类命令按配置自动附带一次 snapshot；失败时把错误挂在结果上，不影响主结果。 */
  async function withAutoSnapshot(input: {
    command: string
    tabId: TabInput
    pinnedTabId: number | null
    result: unknown
    executionFrame: FrameSelector
  }): Promise<unknown> {
    const { command, tabId, pinnedTabId, result, executionFrame } = input
    if (!(state.session.autoSnapshot && commandAutoSnapshots(command) && isRecord(result))) {
      return result
    }
    const actionResult = result
    try {
      // 只有配置开启且该命令允许自动快照时才解析 pageObserve：其余命令完全不构造观察域。
      const snapshot = await pageObserve().snapshotTab(tabId, executionFrame)
      if (typeof pinnedTabId === 'number') {
        indexResultElementRefs(state, pinnedTabId, executionFrame, snapshot)
      }
      return {
        ...result,
        snapshot,
      }
    } catch (error) {
      return {
        ...actionResult,
        snapshotError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 给结果附加命令 meta；diagnose 的报告已在诊断域内限长，不再附加通用 meta。 */
  async function attachCommandMetaResult(input: {
    command: string
    args: CommandArgs
    tabId: TabInput
    workspace: string | null
    routedFrameSelector: FrameSelector
    pinnedTabId: number | null
    targetTabIdBeforeCommand: number | null
    autoAttachedTabId: number | null
    result: unknown
  }): Promise<unknown> {
    const {
      command,
      args,
      tabId,
      workspace,
      routedFrameSelector,
      pinnedTabId,
      targetTabIdBeforeCommand,
      autoAttachedTabId,
      result,
    } = input
    // diagnose 的报告已在诊断域内整体限长；不能再附加未经裁剪的通用 meta（尤其 workspace）。
    if (command === 'diagnose') return result
    const metaFrame =
      command === 'frame' && typeof tabId === 'number'
        ? resolveEffectiveFrameSelector(state, { id: tabId }, null)
        : routedFrameSelector
    const meta = await buildCommandMeta(command, args, tabId, metaFrame, {
      pinnedTabId,
      targetTabIdBeforeCommand,
      autoAttached: autoAttachedTabId !== null,
    })
    const withMeta = attachCommandMeta(result, meta)
    if (workspace && isRecord(withMeta) && isRecord(withMeta.meta)) {
      return {
        ...withMeta,
        meta: {
          ...withMeta.meta,
          workspace,
          ...(autoAttachedTabId !== null ? { autoAttached: true, autoAttachedTabId } : {}),
        },
      }
    }
    return withMeta
  }

  return { withAutoSnapshot, attachCommandMetaResult }
}
