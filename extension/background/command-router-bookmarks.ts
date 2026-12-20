import { createToolError } from '../../src/core/tool-error.js'
import {
  readBooleanArg,
  readOptionalStringArg,
  readStringArg,
  type CommandRunScope,
} from './command-router-context.js'
import type { BookmarkPagination, BookmarksDomain } from './bookmarks.js'

interface BookmarksCommandDependencies {
  bookmarks: BookmarksDomain
}

/** 收藏夹域命令：查看、搜索、新增、修改与删除浏览器书签。 */
export function createBookmarksCommandHandler({ bookmarks }: BookmarksCommandDependencies) {
  function readPagination(scope: CommandRunScope): BookmarkPagination {
    return {
      ...(scope.pageIdx !== undefined ? { pageIdx: scope.pageIdx } : {}),
      ...(scope.pageSize !== undefined ? { pageSize: scope.pageSize } : {}),
      ...(scope.limit !== undefined ? { limit: scope.limit } : {}),
      ...(scope.cursor ? { cursor: scope.cursor } : {}),
    }
  }

  async function handleBookmarksCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args, action } = scope
    if (command !== 'bookmark') {
      throw new Error(`unsupported command: ${command}`)
    }

    const folderId = readOptionalStringArg(args, 'folderId')
    const query = readOptionalStringArg(args, 'query')

    if (action === 'list') {
      return await bookmarks.list({ folderId }, readPagination(scope))
    }

    if (action === 'folders') {
      return await bookmarks.folders(readPagination(scope))
    }

    if (action === 'search') {
      if (!query || !query.trim()) {
        throw createToolError('INVALID_COMMAND_ARGS', 'bookmark search requires a query', {
          details: { field: 'query' },
        })
      }
      return await bookmarks.search({ query, folderId }, readPagination(scope))
    }

    if (action === 'get') {
      const id = readStringArg(args, 'id')
      if (!id) {
        throw createToolError('INVALID_COMMAND_ARGS', 'bookmark get requires an id', {
          details: { field: 'id' },
        })
      }
      return await bookmarks.get(id)
    }

    if (action === 'add') {
      const url = readStringArg(args, 'url')
      if (!url) {
        throw createToolError('INVALID_COMMAND_ARGS', 'bookmark add requires a url', {
          details: { field: 'url' },
        })
      }
      const title = readOptionalStringArg(args, 'title')
      return await bookmarks.add({
        url,
        ...(title !== undefined ? { title } : {}),
        ...(folderId !== undefined ? { folderId } : {}),
      })
    }

    if (action === 'update') {
      const id = readStringArg(args, 'id')
      if (!id) {
        throw createToolError('INVALID_COMMAND_ARGS', 'bookmark update requires an id', {
          details: { field: 'id' },
        })
      }
      const url = readOptionalStringArg(args, 'url')
      const title = readOptionalStringArg(args, 'title')
      return await bookmarks.update({
        id,
        ...(url !== undefined ? { url } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(folderId !== undefined ? { folderId } : {}),
      })
    }

    if (action === 'delete') {
      const id = readStringArg(args, 'id')
      if (!id) {
        throw createToolError('INVALID_COMMAND_ARGS', 'bookmark delete requires an id', {
          details: { field: 'id' },
        })
      }
      return await bookmarks.remove({
        id,
        ...(readBooleanArg(args, 'recursive', false) ? { recursive: true } : {}),
      })
    }

    throw createToolError('INVALID_COMMAND_ARGS', `unsupported bookmark action: ${action}`, {
      details: { field: 'action', received: action },
    })
  }

  return { handleBookmarksCommand }
}
