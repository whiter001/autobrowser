import { isRecord } from '../../../src/core/record.js'
import { MAX_BATCH_DEPTH, MAX_BATCH_NODES } from '../../../src/core/command-budget.js'
import {
  commandSkipsTabQueue,
  commandSupportsTabTargetAction,
} from '../../../src/core/commands/schema.js'
import { resolveTabInput } from '../targeting.js'
import { readTabInputArg } from '../command-router-context.js'
import type { CommandArgs, ExtensionState, TabInput } from '../types.js'

/**
 * 计算 batch 命令的队列 key：按步骤实际目标 tab 归组，而不是一律落到全局当前目标 tab。
 *
 * - 外层显式 tabId/handle 优先；显式却解析不出时走 default，不回退全局目标。
 * - 否则递归扫描步骤：只统计真正占用 tab FIFO 的步骤；控制面/network control/download 跳过；
 *   所有步骤落在同一目标 tab 才返回 tab:<id>，跨 tab、workspace 隐式目标、无法解析或嵌套过深
 *   都退回 default，避免 batch 借全局目标 tab 的错误队列与其他命令互相阻塞。
 * - 嵌套 batch 的 tabId/handle 不会传给其子步骤（执行时按原样 step.args 调用），扫描时只认
 *   叶子步骤自身的显式目标；workspace 会经 applyBatchStepOverrides 向下传播，需按作用域继承。
 */
export function resolveBatchQueueKey(
  state: ExtensionState,
  args: CommandArgs,
  explicitTabTarget: TabInput,
): string {
  if (explicitTabTarget != null && String(explicitTabTarget).trim() !== '') {
    const resolved = resolveTabInput(state, explicitTabTarget)
    return typeof resolved === 'number' ? `tab:${resolved}` : 'default'
  }

  const keys = new Set<string>()
  let hasUnresolvedExplicit = false
  let hasWorkspaceImplicit = false
  let aborted = false
  // 与 command-budget 的根 batch 节点计数对齐：根 batch 记 1，每个步骤/嵌套 batch 记 1。
  let scannedNodes = 1
  const outerWorkspace = typeof args.workspace === 'string' ? args.workspace.trim() : ''

  const scanSteps = (rawSteps: unknown, depth: number, scopeWorkspace: boolean): void => {
    if (aborted) return
    if (depth > MAX_BATCH_DEPTH) {
      aborted = true
      return
    }
    if (!Array.isArray(rawSteps)) return
    for (const step of rawSteps) {
      scannedNodes += 1
      // 超限 batch 交给 validateCommandArgs 报错；这里提前短路，避免无上限递归扫描后才拒绝。
      if (scannedNodes > MAX_BATCH_NODES) {
        aborted = true
        return
      }
      let cmd: string
      let stepArgs: CommandArgs
      if (typeof step === 'string') {
        cmd = step.trim()
        stepArgs = {}
      } else if (isRecord(step) && typeof step.command === 'string') {
        cmd = step.command.trim()
        stepArgs = isRecord(step.args) ? step.args : {}
      } else {
        continue
      }
      if (!cmd) continue

      const stepWorkspace = typeof stepArgs.workspace === 'string' ? stepArgs.workspace.trim() : ''
      if (cmd === 'batch') {
        scanSteps(stepArgs.steps, depth + 1, scopeWorkspace || stepWorkspace !== '')
        continue
      }

      const stepAction = typeof stepArgs.action === 'string' ? stepArgs.action : ''
      const stepTabTargetable = commandSupportsTabTargetAction(cmd, stepAction)
      const stepControl = commandSkipsTabQueue(cmd) && !stepTabTargetable
      const stepSubaction = typeof stepArgs.subaction === 'string' ? stepArgs.subaction : ''
      const stepNetworkControl =
        cmd === 'network' &&
        stepAction === 'har' &&
        ['stop', 'status', 'recover'].includes(stepSubaction)
      // 不占用 tab FIFO 的步骤不影响 batch 的队列归属
      if (stepControl || stepNetworkControl || cmd === 'download') continue

      const stepExplicit = readTabInputArg(stepArgs, 'handle') || readTabInputArg(stepArgs, 'tabId')
      if (stepExplicit != null && String(stepExplicit).trim() !== '') {
        const resolved = resolveTabInput(state, stepExplicit)
        if (typeof resolved === 'number') keys.add(`tab:${resolved}`)
        else hasUnresolvedExplicit = true
        continue
      }
      if (scopeWorkspace || stepWorkspace) {
        // workspace 命令的目标由 workspace 状态解析，不能拿全局 targetTabId 猜
        hasWorkspaceImplicit = true
        continue
      }
      const globalTarget = state.targeting.targetTabId
      if (typeof globalTarget === 'number') keys.add(`tab:${globalTarget}`)
    }
  }

  scanSteps(args.steps, 0, outerWorkspace !== '')
  if (aborted || hasUnresolvedExplicit || hasWorkspaceImplicit) return 'default'
  if (keys.size !== 1) return 'default'
  const [onlyKey] = Array.from(keys)
  return onlyKey ?? 'default'
}

export interface CommandQueuePlanInput {
  command: string
  requestId: string | undefined
  /** 沿用原 `!options.skipQueue` 语义：undefined/false 都算要入队 */
  skipQueue: boolean | undefined
  controlCommand: boolean
  networkControl: boolean
  batchQueueKey: string | null
  tabId: TabInput
  resolveCommandQueueKey: (tabTarget: TabInput) => string
  avoidQueueKey: string | undefined
}

export interface CommandQueuePlan {
  queueKeyForRun: string
  runsInQueue: boolean
}

/**
 * 决定本次命令是否入队、落到哪个队列槽。
 *
 * download 用独立槽位（不复用 tab FIFO）；其余按 batch 预扫描 key 或目标 tab 归槽。
 * 外层 batch 已持有同一队列槽时（avoidQueueKey 相同）原地执行，保持单目标 batch 的原子块，
 * 杜绝同键重新入队造成的自死锁。
 */
export function planCommandQueue(input: CommandQueuePlanInput): CommandQueuePlan {
  const baseRunsInQueue = !input.skipQueue && !input.controlCommand && !input.networkControl
  const queueKeyForRun =
    input.command === 'download'
      ? `download:${input.requestId || crypto.randomUUID()}`
      : (input.batchQueueKey ?? input.resolveCommandQueueKey(input.tabId))
  const runsInQueue = baseRunsInQueue && queueKeyForRun !== input.avoidQueueKey
  return { queueKeyForRun, runsInQueue }
}
