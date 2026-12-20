import { createToolError } from '../../src/core/tool-error.js'
import { readNumberArg, type CommandRunScope } from './command-router-context.js'
import type { DownloadsDomain } from './downloads.js'

interface DownloadsCommandDependencies {
  downloads: DownloadsDomain
}

const DOWNLOAD_CONTROL_ACTIONS = ['pause', 'resume', 'cancel', 'remove-file'] as const
type DownloadControlAction = (typeof DOWNLOAD_CONTROL_ACTIONS)[number]

/** 下载域命令：列出、清空下载缓冲，或暂停/恢复/取消下载与删除已完成下载的磁盘文件。 */
export function createDownloadsCommandHandler({ downloads }: DownloadsCommandDependencies) {
  function readDownloadId(action: DownloadControlAction, scope: CommandRunScope): number {
    const id = readNumberArg(scope.args, 'id')
    if (!Number.isInteger(id) || id < 1) {
      throw createToolError(
        'INVALID_COMMAND_ARGS',
        `downloads ${action} requires a positive integer id`,
        {
          details: { field: 'id', received: scope.args.id },
        },
      )
    }
    return id
  }

  async function handleDownloadsCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, action } = scope
    if (command !== 'downloads') {
      throw new Error(`unsupported command: ${command}`)
    }

    if (action === 'list' || action === '') {
      return scope.limit === undefined && !scope.cursor
        ? downloads.listDownloads(scope.pageIdx, scope.pageSize)
        : downloads.listDownloads(scope.pageIdx, scope.pageSize, scope.limit, scope.cursor)
    }

    if (action === 'clear') {
      return downloads.clearDownloads()
    }

    if (
      action === 'pause' ||
      action === 'resume' ||
      action === 'cancel' ||
      action === 'remove-file'
    ) {
      const id = readDownloadId(action, scope)
      if (action === 'pause') return await downloads.pause(id)
      if (action === 'resume') return await downloads.resume(id)
      if (action === 'cancel') return await downloads.cancel(id)
      return await downloads.removeFile(id)
    }

    throw createToolError('INVALID_COMMAND_ARGS', `unsupported downloads action: ${action}`, {
      details: { field: 'action', received: action },
    })
  }

  return { handleDownloadsCommand }
}
