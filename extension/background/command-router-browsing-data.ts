import type { CommandRunScope } from './command-router-context.js'
import type { BrowsingDataDomain } from './browsing-data.js'

interface BrowsingDataCommandDependencies {
  browsingData: BrowsingDataDomain
}

/** 按站点清理浏览数据命令：删除指定 origin 的缓存/存储数据，或查询当前清理设置。 */
export function createBrowsingDataCommandHandler({
  browsingData,
}: BrowsingDataCommandDependencies) {
  async function handleBrowsingDataCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args } = scope
    if (command === 'browsing-data.settings') {
      return await browsingData.settings()
    }
    if (command === 'browsing-data.remove') {
      return await browsingData.remove({
        origins: args['origins'],
        types: args['types'],
        ...(args['since'] !== undefined ? { since: args['since'] } : {}),
      })
    }
    throw new Error(`unsupported command: ${command}`)
  }

  return { handleBrowsingDataCommand }
}
