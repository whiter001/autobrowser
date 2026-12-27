import { createToolError } from '../../src/core/tool-error.js'
import { validateCommandArgs } from '../../src/core/command-spec/index.js'
import type { CommandRunScope } from './command-router-context.js'
import type { ProxyDomain } from './proxy.js'

interface ProxyCommandDependencies {
  proxy: ProxyDomain
}

/** 只读代理查询命令：当前仅支持 action=get，不提供任何写代理能力。 */
export function createProxyCommandHandler({ proxy }: ProxyCommandDependencies) {
  async function handleProxyCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args } = scope
    if (command !== 'proxy') {
      throw new Error(`unsupported command: ${command}`)
    }
    // handler 独立走一遍完整共享校验：即使绕过路由直达处理器，action=set 或
    // value/mode/rules 等额外字段也会在调用 domain 前被直接拒绝。
    validateCommandArgs('proxy', args)
    // 路由填好的 scope.action 若非空必须等于 get；与已校验的 args.action=get 不一致时同样拒绝。
    if (scope.action !== '' && scope.action !== 'get') {
      throw createToolError('INVALID_COMMAND_ARGS', `unsupported proxy action: ${scope.action}`, {
        details: { field: 'action', received: scope.action },
      })
    }
    return await proxy.get()
  }

  return { handleProxyCommand }
}
