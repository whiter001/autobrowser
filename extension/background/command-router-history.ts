import { createToolError } from '../../src/core/tool-error.js'
import {
  readOptionalStringArg,
  readStringArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { HistoryDomain, HistoryPagination } from './history.js'

interface HistoryCommandDependencies {
  history: HistoryDomain
}

/** 读取可选时间参数；协议校验已限定为字符串或数字，这里只做形状收窄。 */
function readOptionalTimeArg(
  args: CommandRunScope['args'],
  key: string,
): string | number | undefined {
  const value = args[key]
  return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

/** 历史记录域命令：查看、搜索 Chrome 历史记录与某个 URL 的访问明细。 */
export function createHistoryCommandHandler({ history }: HistoryCommandDependencies) {
  function readPagination(scope: CommandRunScope): HistoryPagination {
    // scope.pageIdx/pageSize 由路由填了默认值（pageIdx 默认 0），从原始 args 取显式传入值，
    // 否则只传 cursor 也会被补上 pageIdx: 0 而触发互斥报错。
    const { args } = scope
    return {
      ...(typeof args.pageIdx === 'number' ? { pageIdx: args.pageIdx } : {}),
      ...(typeof args.pageSize === 'number' ? { pageSize: args.pageSize } : {}),
      ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      ...(typeof args.cursor === 'string' && args.cursor ? { cursor: args.cursor } : {}),
    }
  }

  async function handleHistoryCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args, action } = scope
    if (command !== 'history') {
      throw new Error(`unsupported command: ${command}`)
    }

    const startTime = readOptionalTimeArg(args, 'startTime')
    const endTime = readOptionalTimeArg(args, 'endTime')
    const timeRange = {
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
    }

    if (action === 'list') {
      return await history.list(timeRange, readPagination(scope))
    }

    if (action === 'search') {
      const query = readOptionalStringArg(args, 'query')
      if (!query || !query.trim()) {
        throw createToolError('INVALID_COMMAND_ARGS', 'history search requires a query', {
          details: { field: 'query' },
        })
      }
      return await history.search({ query, ...timeRange }, readPagination(scope))
    }

    if (action === 'visits') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'history visits requires a url', {
          details: { field: 'url' },
        })
      }
      return await history.visits(url, readPagination(scope))
    }

    if (action === 'delete') {
      const url = readStringArg(args, 'url')
      if (!url || !url.trim()) {
        throw createToolError('INVALID_COMMAND_ARGS', 'history delete requires a url', {
          details: { field: 'url' },
        })
      }
      return await history.deleteUrl(url)
    }

    throw createToolError('INVALID_COMMAND_ARGS', `unsupported history action: ${action}`, {
      details: { field: 'action', received: action },
    })
  }

  return { handleHistoryCommand }
}
