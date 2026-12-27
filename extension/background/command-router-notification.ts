import { createToolError } from '../../src/core/tool-error.js'
import { validateCommandArgs } from '../../src/core/command-spec/index.js'
import { readStringArg, type CommandRunScope } from './command-router-context.js'
import type { NotificationsDomain } from './notifications.js'

interface NotificationCommandDependencies {
  notifications: NotificationsDomain
}

/** 系统通知域命令：发送、列出与清除本扩展自己的活动通知。 */
export function createNotificationCommandHandler({
  notifications,
}: NotificationCommandDependencies) {
  async function handleNotificationCommand(scope: CommandRunScope): Promise<unknown> {
    const { command, args } = scope
    if (command !== 'notification') {
      throw new Error(`unsupported command: ${command}`)
    }
    // handler 独立走一遍共享协议校验：即使绕过路由直达处理器，显式 null 等非法字段也会在调用 domain 前被拒绝。
    validateCommandArgs('notification', args)
    const action = scope.action || readStringArg(args, 'action')
    if (action === 'create') {
      const title = readStringArg(args, 'title')
      if (!title.trim()) {
        throw createToolError(
          'INVALID_COMMAND_ARGS',
          'notification create requires a non-empty title',
          {
            suggestedAction: 'Pass non-empty --title and --message for notification create.',
            details: { field: 'title' },
          },
        )
      }
      const message = readStringArg(args, 'message')
      if (!message.trim()) {
        throw createToolError(
          'INVALID_COMMAND_ARGS',
          'notification create requires a non-empty message',
          {
            suggestedAction: 'Pass non-empty --title and --message for notification create.',
            details: { field: 'message' },
          },
        )
      }
      return await notifications.create({
        title,
        message,
        ...(typeof args['iconUrl'] === 'string' ? { iconUrl: args['iconUrl'] } : {}),
        ...(typeof args['notificationId'] === 'string'
          ? { notificationId: args['notificationId'] }
          : {}),
      })
    }

    if (action === 'list') {
      return await notifications.list()
    }

    if (action === 'clear') {
      return await notifications.clear({
        ...(typeof args['notificationId'] === 'string'
          ? { notificationId: args['notificationId'] }
          : {}),
        ...(args['all'] === true ? { all: true } : {}),
      })
    }

    throw createToolError('INVALID_COMMAND_ARGS', `unsupported notification action: ${action}`, {
      details: { field: 'action', received: action },
    })
  }

  return { handleNotificationCommand }
}
