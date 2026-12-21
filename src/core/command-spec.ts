/**
 * 命令参数校验兼容门面（只做转发，不放实现）。
 *
 * 协议 action 枚举在 ./command-spec/protocol-actions.ts，
 * 各命令域形状校验与公共入口在 ./command-spec/ 下；本文件保持既有公开导出路径不变。
 */

export {
  commandSupportsFrameTarget,
  commandSupportsTabTarget,
  commandSupportsTabTargetAction,
  commandSupportsTabTargetAction as commandSupportsTabTargetForAction,
} from './command-catalog.js'
export { DROP_MAX_FILE_BYTES, DROP_MAX_TOTAL_BYTES } from './command-spec/page-actions.js'
export { getProtocolActionValues } from './command-spec/protocol-actions.js'
export { validateCommandArgs } from './command-spec/index.js'
