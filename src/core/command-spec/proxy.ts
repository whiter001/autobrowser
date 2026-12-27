/**
 * proxy 命令：只读查询浏览器当前代理配置，只接受 action=get。
 *
 * 刻意不读取 value/mode/rules 等写代理字段：validateCommandArgsShape 的 Proxy
 * 会把未被任何校验器读取的键判为 unexpected argument，从协议层保证写代理参数
 * 绝不会下发到扩展。
 */

import { createCommandArgsValidationError, readStringField } from './helpers.js'

const PROXY_COMMANDS: ReadonlySet<string> = new Set(['proxy'])

export function validateProxyArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!PROXY_COMMANDS.has(command)) return false
  // action 必填，readStringField 缺失时已经抛错，这里的 ?? 只是满足类型收窄。
  const action = readStringField(normalizedArgs, 'action', command) ?? ''
  if (action !== 'get') {
    throw createCommandArgsValidationError(command, 'unsupported action', {
      field: 'action',
      value: action,
      expected: 'get',
    })
  }
}
