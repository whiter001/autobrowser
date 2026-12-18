import { COMMAND_ACTIONS } from '../../core/command-definitions.js'

export { COMMAND_ACTIONS }

/**
 * set 下走「可传值、可 --reset」分支的类型。
 *
 * 这是行为分组而不是受理白名单（受理白名单由命令定义里的 set actions 派生），
 * 类型名仍要只有一处；test/command-surface.test.ts 会断言这些名字都在白名单里。
 */
export const SET_RESETTABLE_VALUE_TYPES = ['reduced-motion', 'forced-colors', 'contrast'] as const

/** 命令路径，点号分隔，与帮助树层级一致（'network.har' 对应 network → har）。 */
export type CommandActionPath = string

/** 取某命令路径下 CLI 接受的 action；未知路径返回空列表。 */
export function getCommandActions(path: CommandActionPath): readonly string[] {
  return COMMAND_ACTIONS[path]?.actions ?? []
}

/** 判断某个 token 是否是该命令路径接受的 action。 */
export function isCommandAction(path: CommandActionPath, token: string | undefined): boolean {
  if (token === undefined) {
    return false
  }
  return getCommandActions(path).includes(token)
}

/** 省略 action 时使用的默认 action；没有默认值时返回 undefined。 */
export function getCommandDefaultAction(path: CommandActionPath): string | undefined {
  return findCommandDefaultAction(path)
}

export function findCommandDefaultAction(path: CommandActionPath): string | undefined {
  return COMMAND_ACTIONS[path]?.defaultAction
}
