import { createToolError } from '../../src/core/tool-error.js'
import {
  readOptionalStringArg,
  readStringArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { ReadingListDomain, ReadingListPagination } from './reading-list.js'

interface ReadingListCommandDependencies {
  readingList: ReadingListDomain
}

/** 读取可选布尔参数；非布尔按未提供处理，避免把字符串 "false" 当成 true。 */
function readOptionalBooleanArg(args: CommandRunScope['args'], key: string): boolean | undefined {
  const value = args[key]
  return typeof value === 'boolean' ? value : undefined
}

/** 阅读清单域命令：查看、搜索、新增、修改与删除 Chrome 阅读清单条目。 */
export function createReadingListCommandHandler({ readingList }: ReadingListCommandDependencies) {
  function readPagination(scope: CommandRunScope): ReadingListPagination {
    return {
      ...(scope.pageIdx !== undefined ? { pageIdx: scope.pageIdx } : {}),
      ...(scope.pageSize !== undefined ? { pageSize: scope.pageSize } : {}),
      ...(scope.limit !== undefined ? { limit: scope.limit } : {}),
      ...(scope.cursor ? { cursor: scope.cursor } : {}),
    }
  }

  async function handleReadingListCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args, action } = scope
    if (command !== 'reading-list') {
      throw new Error(`unsupported command: ${command}`)
    }

    const hasBeenRead = readOptionalBooleanArg(args, 'hasBeenRead')

    if (action === 'list') {
      return await readingList.list(
        hasBeenRead !== undefined ? { hasBeenRead } : {},
        readPagination(scope),
      )
    }

    if (action === 'search') {
      const query = readOptionalStringArg(args, 'query')
      if (!query || !query.trim()) {
        throw createToolError('INVALID_COMMAND_ARGS', 'reading-list search requires a query', {
          details: { field: 'query' },
        })
      }
      return await readingList.search(
        { query, ...(hasBeenRead !== undefined ? { hasBeenRead } : {}) },
        readPagination(scope),
      )
    }

    if (action === 'get') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'reading-list get requires a url', {
          details: { field: 'url' },
        })
      }
      return await readingList.get(url)
    }

    if (action === 'add') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'reading-list add requires a url', {
          details: { field: 'url' },
        })
      }
      const title = readOptionalStringArg(args, 'title')
      return await readingList.add({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(hasBeenRead !== undefined ? { hasBeenRead } : {}),
      })
    }

    if (action === 'update') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'reading-list update requires a url', {
          details: { field: 'url' },
        })
      }
      const title = readOptionalStringArg(args, 'title')
      return await readingList.update({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(hasBeenRead !== undefined ? { hasBeenRead } : {}),
      })
    }

    if (action === 'remove') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'reading-list remove requires a url', {
          details: { field: 'url' },
        })
      }
      return await readingList.remove({ url })
    }

    throw createToolError('INVALID_COMMAND_ARGS', `unsupported reading-list action: ${action}`, {
      details: { field: 'action', received: action },
    })
  }

  return { handleReadingListCommand }
}
