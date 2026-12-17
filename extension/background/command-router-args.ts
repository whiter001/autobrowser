import { isRecord } from '../../src/core/record.js'
import type { CommandArgs } from './types.js'

/**
 * batch 的外层 workspace / --no-auto-attach 必须压过 step 自身的 args，
 * 否则步骤能绕开归属或重新开启自动认领。
 */
export function applyBatchStepOverrides(
  command: string,
  args: CommandArgs,
  workspace: string | null,
  autoAttachDisabled: boolean,
): CommandArgs {
  if (!(command === 'batch' && Array.isArray(args.steps) && (workspace || autoAttachDisabled))) {
    return args
  }
  const stepOverrides: CommandArgs = {}
  if (workspace) stepOverrides.workspace = workspace
  if (autoAttachDisabled) stepOverrides.autoAttach = false
  return {
    ...args,
    steps: args.steps.map((step) => {
      if (typeof step === 'string') return { command: step, args: { ...stepOverrides } }
      if (!isRecord(step) || (step.args !== undefined && !isRecord(step.args))) return step
      return {
        ...step,
        args: { ...(isRecord(step.args) ? step.args : {}), ...stepOverrides },
      }
    }),
  }
}

/** 工作区下的全局命令：不绑定具体工作区目标。 */
export function isWorkspaceGlobalCommand(command: string): boolean {
  return [
    'workspace',
    'status',
    'extension',
    'tab.list',
    'tab.new',
    'tab.attach',
    'tab.detach',
  ].includes(command)
}

/** 工作区下需要绑定目标 tab 的命令。 */
export function isWorkspaceTargetCommand(
  command: string,
  action: string,
  tabTargetable: boolean,
): boolean {
  return (
    tabTargetable ||
    command === 'open' ||
    ['tab.select', 'tab.close'].includes(command) ||
    (command === 'target' && action === 'set') ||
    (command === 'command' && action === 'reset')
  )
}
