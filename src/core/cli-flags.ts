/**
 * CLI 侧兼容门面：全局 flag 的名称/解析元数据在 commands/flag-specs.ts，
 * 帮助文案在 commands/help-flags.ts（CLI 专用）。
 * 共享模块（commands/schema.ts 等）如需 flag 元数据请直接引用 flag-specs，不要引用本门面。
 */
export { CLI_FLAG_SPECS, SUPPORTED_GLOBAL_FLAGS, type CliFlagSpec } from './commands/flag-specs.js'
export { HELP_ROOT_OPTIONS, ROOT_HELP_FLAGS } from './commands/help-flags.js'
