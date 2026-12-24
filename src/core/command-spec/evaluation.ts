/**
 * 页面脚本求值与 CDP 命令：eval、run、cdp。
 */

import {
  createCommandArgsValidationError,
  readBooleanField,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
  validateEvalArgsField,
} from './helpers.js'

import { isRecord } from '../record.js'

const EVALUATION_COMMANDS: ReadonlySet<string> = new Set(['eval', 'run', 'cdp'])

// 与 extension/background/debugger-domains.ts 的 REQUIRED_DEBUGGER_DOMAINS 对齐：src/core 不反向依赖 extension，
// 这里手写同名域；这些 disable 会拆掉扩展基线域，默认拦截。
const DOMAIN_DISABLE_BLOCKED_METHODS: ReadonlySet<string> = new Set([
  'Runtime.disable',
  'Network.disable',
  'Page.disable',
  'Console.disable',
])

export function validateEvaluationArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!EVALUATION_COMMANDS.has(command)) return false
  switch (command) {
    case 'eval':
      readStringField(normalizedArgs, 'script', command)
      readStringField(normalizedArgs, 'element', command, { required: false })
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      validateEvalArgsField(normalizedArgs, command)
      {
        // 缺省不限制结果大小；显式设置时必须是正整数
        const maxResultBytes = readOptionalNonNegativeIntegerField(
          normalizedArgs,
          'maxResultBytes',
          command,
        )
        if (maxResultBytes !== undefined && maxResultBytes < 1) {
          throw createCommandArgsValidationError(
            command,
            'maxResultBytes must be a positive integer',
            { field: 'maxResultBytes', value: maxResultBytes },
          )
        }
      }
      {
        // 分页只在显式指定 offset/limit 时生效：offset 从 0 开始，limit 必须为正，
        // 避免 --limit 0 得到永远空页、还把 truncated 误判成 false。
        readOptionalNonNegativeIntegerField(normalizedArgs, 'offset', command)
        const limit = readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
        if (limit !== undefined && limit < 1) {
          throw createCommandArgsValidationError(command, 'limit must be a positive integer', {
            field: 'limit',
            value: limit,
          })
        }
      }
      return
    case 'run':
      readStringField(normalizedArgs, 'source', command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      return
    case 'cdp': {
      const method = readStringField(normalizedArgs, 'method', command)
      if (
        !/^[A-Z][A-Za-z0-9]{0,63}\.[a-z][A-Za-z0-9]{0,127}$/.test(method as string) ||
        /^(?:Browser|Target|SystemInfo)\./.test(method as string) ||
        method === 'Debugger.disable'
      )
        throw createCommandArgsValidationError(command, 'method must be a tab-scoped CDP method')
      const allowDomainDisable = readBooleanField(normalizedArgs, 'allowDomainDisable', command)
      // 只对关闭扩展基线域的 disable 提供显式 opt-out；Debugger.disable 会拆调试会话，上面已无条件拒绝
      if (allowDomainDisable !== true && DOMAIN_DISABLE_BLOCKED_METHODS.has(method as string))
        throw createCommandArgsValidationError(
          command,
          `cdp method ${method as string} is blocked because autobrowser relies on this debugger domain; pass allowDomainDisable: true (or --allow-domain-disable) only if you intend to disable it`,
          { field: 'method', value: method },
        )
      if (normalizedArgs.params !== undefined && !isRecord(normalizedArgs.params))
        throw createCommandArgsValidationError(command, 'params must be an object', {
          field: 'params',
          value: normalizedArgs.params,
        })
      return
    }
  }
  return true
}
