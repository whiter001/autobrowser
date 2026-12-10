export interface CommandDescriptor {
  name: string
  supportsTabTarget?: boolean
  supportsFrameTarget?: boolean
  /**
   * 只有这些 action 才绑定 tab 目标。用于 script 这类混合命令：
   * add 注册在具体 tab 上，list/remove 仍是无目标的控制面命令。
   */
  tabTargetActions?: readonly string[]
}

const TAB_TARGET_COMMANDS = [
  'actions',
  'back',
  'check',
  'click',
  'clipboard',
  'close',
  'cdp',
  'console',
  'cookies',
  'dblclick',
  'dialog',
  'download',
  'drag',
  'drop',
  'errors',
  'eval',
  'fill',
  'fillform',
  'feed',
  'find',
  'focus',
  'forward',
  'frame',
  'get',
  'goto',
  'highlight',
  'hover',
  'is',
  'keyboard',
  'locator',
  'media',
  'mousemove',
  'mousedown',
  'mouseup',
  'mousewheel',
  'network',
  'pdf',
  'press',
  'read_page',
  'reload',
  'screenshot',
  'scroll',
  'scrollintoview',
  'search',
  'select',
  'set',
  'snapshot',
  'state',
  'storage',
  'tracing',
  'type',
  'uncheck',
  'video',
  'upload',
  'wait',
  'webmcp',
  'window',
] as const

const FRAME_TARGET_COMMANDS = [
  'check',
  'click',
  'dblclick',
  'drag',
  'drop',
  'eval',
  'fill',
  'fillform',
  'feed',
  'find',
  'focus',
  'get',
  'highlight',
  'hover',
  'is',
  'locator',
  'media',
  'goto',
  'read_page',
  'reload',
  'screenshot',
  'scroll',
  'scrollintoview',
  'search',
  'select',
  'snapshot',
  'storage',
  'type',
  'uncheck',
  'upload',
  'wait',
  'webmcp',
] as const

const CONTROL_COMMANDS = [
  'batch',
  'command',
  'diagnose',
  'downloads',
  'extension',
  'open',
  'script',
  'status',
  'workspace',
  'tab.attach',
  'tab.close',
  'tab.detach',
  'tab.list',
  'tab.mark',
  'tab.new',
  'tab.select',
  'tab.unmark',
  'target',
] as const

const FRAME_TARGET_COMMAND_SET = new Set<string>(FRAME_TARGET_COMMANDS)

/**
 * 按 action 限定 tab 目标的命令。
 *
 * script add 默认只注册到命令解析出的当前 tab，因此必须参与正常的目标解析；
 * list/remove 不需要页面上下文，留在控制面避免被强制 attach。
 */
const TAB_TARGET_ACTIONS: Record<string, readonly string[]> = {
  script: ['add'],
}

/** CLI、relay 与扩展共享的命令目录；各接口仍可保留自己的语法和说明文案。 */
export const COMMAND_CATALOG: CommandDescriptor[] = [
  ...CONTROL_COMMANDS,
  ...TAB_TARGET_COMMANDS,
].map((name) => ({
  name,
  ...(TAB_TARGET_COMMANDS.includes(name as (typeof TAB_TARGET_COMMANDS)[number])
    ? { supportsTabTarget: true }
    : {}),
  ...(FRAME_TARGET_COMMAND_SET.has(name) ? { supportsFrameTarget: true } : {}),
  ...(TAB_TARGET_ACTIONS[name] ? { tabTargetActions: TAB_TARGET_ACTIONS[name] } : {}),
}))

const COMMAND_CATALOG_BY_NAME = new Map(COMMAND_CATALOG.map((spec) => [spec.name, spec]))

export function getCommandDescriptor(command: string): CommandDescriptor | undefined {
  return COMMAND_CATALOG_BY_NAME.get(command)
}

export function commandSupportsTabTarget(command: string): boolean {
  return getCommandDescriptor(command)?.supportsTabTarget === true
}

/** action 粒度判定：只有 script add 这类显式列出的 action 才需要 tab 目标。 */
export function commandSupportsTabTargetAction(command: string, action?: string): boolean {
  const descriptor = getCommandDescriptor(command)
  if (!descriptor) return false
  if (descriptor.supportsTabTarget) return true
  return Boolean(action && descriptor.tabTargetActions?.includes(action))
}

export function commandSupportsFrameTarget(command: string): boolean {
  return getCommandDescriptor(command)?.supportsFrameTarget === true
}
