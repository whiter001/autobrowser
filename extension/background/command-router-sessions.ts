import { readOptionalStringArg, type CommandRunScope } from './command-router-context.js'
import type { SessionsDomain, SessionsPagination } from './sessions.js'

interface SessionsCommandDependencies {
  sessions: SessionsDomain
}

/** 最近关闭会话域命令：查看与恢复 Chrome 最近关闭的标签页/窗口。 */
export function createSessionsCommandHandler({ sessions }: SessionsCommandDependencies) {
  function readPagination(scope: CommandRunScope): SessionsPagination {
    // 从原始 args 取显式传入值，避免默认 pageIdx 与 cursor 互斥误报。
    const { args } = scope
    return {
      ...(typeof args.pageIdx === 'number' ? { pageIdx: args.pageIdx } : {}),
      ...(typeof args.pageSize === 'number' ? { pageSize: args.pageSize } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.cursor === 'string' && args.cursor ? { cursor: args.cursor } : {}),
    }
  }

  async function handleSessionsCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args } = scope
    if (command === 'tab.closed.list') {
      return await sessions.list(readPagination(scope))
    }
    if (command === 'tab.closed.restore') {
      const sessionId = readOptionalStringArg(args, 'sessionId')
      return await sessions.restore(sessionId)
    }
    throw new Error(`unsupported command: ${command}`)
  }

  return { handleSessionsCommand }
}
