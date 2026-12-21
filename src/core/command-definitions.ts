/**
 * 命令面兼容门面（只做转发，不放实现）：
 * - 共享结构/能力在 commands/schema.ts（扩展与 CLI 共用，不含帮助文案）；
 * - CLI 帮助树在 commands/help-tree.ts（仅 CLI 依赖）。
 * 既有 import 路径保持不变；新代码按依赖侧直接引用对应模块。
 */

export {
  COMMAND_ACTIONS,
  COMMAND_CATALOG,
  COMMAND_DEFAULT_ACTIONS,
  COMMAND_DESCRIPTORS,
  COMMAND_LOADER_GROUPS,
  COMMAND_TREE,
  CONSOLE_ACTIONS,
  DOWNLOAD_CONTROL_ACTIONS,
  FIND_ACTIONS,
  FIND_MAX_WITHIN_LAYERS,
  FIND_STRATEGIES,
  commandAutoSnapshots,
  commandBlockedByDialog,
  commandReadonlyAllowed,
  commandSkipsTabQueue,
  commandSupportsFrameTarget,
  commandSupportsTabTarget,
  commandSupportsTabTargetAction,
  commandTracksRunLock,
  commandWorkspaceGlobal,
  commandWorkspaceTarget,
  getCommandDescriptor,
  isDownloadControlAction,
  type CommandActionSpec,
  type CommandBudgetSpec,
  type CommandDescriptor,
  type CommandLoaderGroup,
  type CommandTreeNode,
  type DownloadControlAction,
} from './commands/schema.js'
export {
  HELP_ROOT,
  TOP_LEVEL_HELP_NODES,
  getTopLevelHelpNode,
  type HelpNode,
} from './commands/help-tree.js'
