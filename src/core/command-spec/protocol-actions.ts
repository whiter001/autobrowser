/**
 * 协议 action 枚举（PROTOCOL_ACTION_RULES）与 action/subaction 字段校验。
 * 值统一引用 commands/schema.ts 的 action 表与共享常量，避免扩展与 CLI 各写一份白名单。
 */

import {
  COMMAND_ACTIONS,
  CONSOLE_ACTIONS,
  FIND_ACTIONS,
  getCommandDescriptor,
} from '../commands/schema.js'
import { argCliHint, createCommandArgsValidationError, readStringField } from './helpers.js'

function commandActionValues(path: string): readonly string[] {
  return COMMAND_ACTIONS[path]?.actions ?? []
}

interface ProtocolActionRule {
  required: boolean
  values: readonly string[]
}

/**
 * 协议 action 枚举声明：只声明是否必填与白名单来源；action 字段位置由 CommandDescriptor.actionField 统一声明，
 * action 值统一引用 COMMAND_ACTIONS 或共享常量。
 * 未列入的命令分两类：extension/downloads/bookmark/reading-list 在各自 case 内按 action 做字段联动校验（含默认 action），
 * snapshot 等不接收协议 action 字段（export/extract 是 CLI 本地子命令而非 wire action）。
 */
const PROTOCOL_ACTION_RULES: Record<string, ProtocolActionRule> = {
  // extension 在自身 case 中校验 action 与 extensionId 联动，不在此重复
  keyboard: { required: true, values: commandActionValues('keyboard') },
  window: { required: true, values: commandActionValues('window') },
  webmcp: { required: true, values: commandActionValues('webmcp') },
  script: { required: true, values: commandActionValues('script') },
  tracing: { required: true, values: commandActionValues('tracing') },
  video: { required: true, values: commandActionValues('video') },
  cookies: { required: true, values: commandActionValues('cookies') },
  storage: { required: true, values: commandActionValues('storage') },
  clipboard: { required: true, values: commandActionValues('clipboard') },
  state: { required: true, values: commandActionValues('state') },
  set: { required: true, values: commandActionValues('set') },
  dialog: { required: false, values: commandActionValues('dialog') },
  find: { required: false, values: FIND_ACTIONS },
  workspace: {
    required: true,
    // assert 是 relay 为 run 做工作区目标断言的内部 action，不暴露在用户帮助树中
    values: [...commandActionValues('workspace'), 'assert'],
  },
  target: { required: true, values: commandActionValues('target') },
  command: { required: true, values: commandActionValues('command') },
  actions: { required: false, values: commandActionValues('actions') },
  console: { required: false, values: CONSOLE_ACTIONS },
  errors: { required: false, values: CONSOLE_ACTIONS },
  media: { required: true, values: commandActionValues('media') },
  network: {
    required: true,
    // export 由 CLI 本地拉 requests/request 组装 jsonl，扩展 wire handler 没有 export 分支
    values: commandActionValues('network').filter((action) => action !== 'export'),
  },
}

/**
 * 扩展侧 handler 读取协议 action 白名单的共享入口：值统一来自 PROTOCOL_ACTION_RULES，
 * 避免扩展再手写一份 action 列表。未知命令返回空列表。
 */
export function getProtocolActionValues(command: string): readonly string[] {
  return PROTOCOL_ACTION_RULES[command]?.values ?? []
}

export function validateProtocolActionArgs(command: string, args: Record<string, unknown>): void {
  const rule = PROTOCOL_ACTION_RULES[command]
  if (rule) {
    const field = getCommandDescriptor(command)?.actionField ?? 'action'
    const value = readStringField(args, field, command, { required: rule.required })
    if (value !== undefined && !rule.values.includes(value)) {
      const label = field === 'type' ? 'unsupported set type' : 'unsupported action'
      throw createCommandArgsValidationError(
        command,
        `${label}: ${value} (expected ${rule.values.join(', ')})`,
        { field, value, allowedValues: [...rule.values] },
        argCliHint(command, field),
      )
    }
  }

  if (command !== 'network') return
  const action = typeof args.action === 'string' ? args.action : ''
  const subaction = readStringField(args, 'subaction', command, { required: action === 'har' })
  if (subaction === undefined) return
  const allowed =
    action === 'har'
      ? commandActionValues('network.har')
      : action === 'route'
        ? commandActionValues('network.route')
        : null
  if (allowed === null) {
    throw createCommandArgsValidationError(
      command,
      `subaction is not allowed for network action ${action}`,
      { field: 'subaction', value: subaction, action },
    )
  }
  if (!allowed.includes(subaction)) {
    throw createCommandArgsValidationError(
      command,
      `subaction must be one of ${allowed.join(', ')} for network ${action}`,
      { field: 'subaction', value: subaction, action, allowedValues: [...allowed] },
    )
  }
}
