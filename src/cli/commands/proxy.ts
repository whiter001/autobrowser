import { CliUsageError } from '../cli-error.js'
import { requestAndWrite, resolveCommandAction } from './shared.js'
import type { CommandContext, CommandRegistry } from './types.js'

/** 用法错误统一带 CLI_INVALID_ARGUMENT 与「去看 help」的处置建议。 */
function usageError(message: string): CliUsageError {
  return new CliUsageError(message, {
    details: { path: 'proxy' },
    suggestedAction: "Run 'autobrowser help proxy' to see the supported actions.",
  })
}

/** proxy get 没有任何选项：只认 `--` 之前的 --help/-h，其余参数都算意外参数。 */
function hasHelpFlagBeforeSeparator(tokens: string[]): boolean {
  for (const token of tokens) {
    if (token === '--') return false
    if (token === '--help' || token === '-h') return true
  }
  return false
}

async function handleProxy(rest: string[], context: CommandContext): Promise<number | void> {
  const resolution = resolveCommandAction(rest[0], 'proxy', context, ['proxy'])
  if (resolution.kind === 'help') return 0
  if (resolution.kind === 'missing') return context.writeHelp(['proxy'])
  if (resolution.kind === 'unsupported') {
    // 只读命令：不支持的 action（如 proxy set）必须明确报错，绝不发请求。
    throw usageError(`unsupported proxy action: ${resolution.token} (expected get)`)
  }

  const action = resolution.action
  const actionTokens = rest.slice(1)
  if (hasHelpFlagBeforeSeparator(actionTokens)) {
    return context.writeHelp(['proxy', action])
  }
  if (action !== 'get') {
    // 防御：resolveCommandAction 只返回 schema 里的 action，当前仅 get；漂移时直接报错不发请求。
    throw usageError(`unsupported proxy action: ${action} (expected get)`)
  }
  if (actionTokens.length > 0) {
    throw usageError(`unexpected argument for proxy get: ${actionTokens[0]}`)
  }
  await requestAndWrite(context, 'proxy', { action: 'get' })
  return 0
}

export const proxyCommandRegistry: CommandRegistry = {
  proxy: handleProxy,
}
