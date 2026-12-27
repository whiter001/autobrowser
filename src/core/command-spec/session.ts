/**
 * 控制面与会话命令：workspace、tab 附着/标记/关闭、target、diagnose 与 command。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  validateSortField,
  readOptionalNonNegativeIntegerField,
  readOptionalPositiveIntegerField,
  readBooleanField,
  readTabInputField,
  argCliHint,
} from './helpers.js'

/**
 * diagnose 允许的参数：命令 id 加上控制面内部字段。
 *
 * diagnose 是只读控制面，不绑定标签页、不透传任何参数；
 * 放行 tabId/handle/frame 会让它看起来像页面命令，实际只会带来误用。
 */
const DIAGNOSE_ALLOWED_ARGS = new Set(['commandId', 'workspace', 'autoAttach'])

const SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'workspace',
  'tab.attach',
  'tab.mark',
  'tab.unmark',
  'tab.detach',
  'tab.duplicate',
  'tab.select',
  'tab.close',
  'tab.closed.list',
  'tab.closed.restore',
  'tab.pin',
  'tab.unpin',
  'tab.mute',
  'tab.unmute',
  'target',
  'diagnose',
  'command',
])

export function validateSessionArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!SESSION_COMMANDS.has(command)) return false
  switch (command) {
    case 'workspace':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'workspaceId', command, { required: false })
      // groups 省略 enabled 表示查询；显式传值必须是布尔，避免 'on'/'off' 这类字符串漏到扩展侧
      readBooleanField(normalizedArgs, 'enabled', command)
      return
    case 'tab.attach':
      readTabInputField(normalizedArgs, 'handle', command)
      readBooleanField(normalizedArgs, 'readonly', command)
      return
    case 'tab.mark': {
      readTabInputField(normalizedArgs, 'handle', command)
      const mode = readStringField(normalizedArgs, 'mode', command)
      if (mode !== 'deliverable' && mode !== 'handoff') {
        throw createCommandArgsValidationError(
          command,
          'mode must be deliverable or handoff',
          { field: 'mode', value: mode },
          argCliHint(command, 'mode'),
        )
      }
      return
    }
    case 'tab.unmark':
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'tab.detach':
    case 'tab.select':
    case 'tab.close':
    case 'tab.pin':
    case 'tab.unpin':
    case 'tab.mute':
    case 'tab.unmute':
    case 'tab.duplicate':
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'tab.closed.list': {
      const pageIdx = readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
      readOptionalPositiveIntegerField(normalizedArgs, 'pageSize', command)
      readOptionalPositiveIntegerField(normalizedArgs, 'limit', command)
      const cursor = readStringField(normalizedArgs, 'cursor', command, { required: false })
      if (pageIdx !== undefined && cursor !== undefined) {
        throw createCommandArgsValidationError(command, 'cursor cannot be combined with pageIdx', {
          field: 'pageIdx',
          pageIdx,
          cursor,
        })
      }
      return
    }
    case 'tab.closed.restore':
      readStringField(normalizedArgs, 'sessionId', command, { required: false })
      return
    case 'target':
      readStringField(normalizedArgs, 'action', command)
      readTabInputField(normalizedArgs, 'handle', command)
      return
    case 'diagnose': {
      // diagnose 只认一个命令 id：tab 目标、selector、脚本、请求头等一律拒绝。
      // workspace/autoAttach 是控制面内部字段（CLI 的 workspace 模式会带上），必须放行。
      readStringField(normalizedArgs, 'commandId', command)
      for (const key of Object.keys(normalizedArgs)) {
        if (!DIAGNOSE_ALLOWED_ARGS.has(key)) {
          throw createCommandArgsValidationError(command, `unexpected argument: ${key}`, {
            field: key,
            allowed: [...DIAGNOSE_ALLOWED_ARGS],
          })
        }
      }
      return
    }
    case 'command':
      readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'commandId', command, { required: false })
      readStringField(normalizedArgs, 'queueKey', command, { required: false })
      readTabInputField(normalizedArgs, 'handle', command)
      {
        validateSortField(normalizedArgs, command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageIdx', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'pageSize', command)
        readStringField(normalizedArgs, 'forTab', command, { required: false })
        readStringField(normalizedArgs, 'forWorkspace', command, { required: false })
      }
      return
  }
  return true
}
