/**
 * 命令 schema 的单一事实来源（CLI 与扩展共享）：命令结构树、action 表、实现组、
 * 协议命令 descriptor（目标/对话框/队列/预算等能力）与查询函数。
 *
 * 本模块不得引入任何帮助文案：扩展 Service Worker 只依赖这里，帮助树（commands/help-tree.ts）
 * 与全局 flag 的帮助文案（commands/help-flags.ts）留在 CLI 侧。
 *
 * 命令结构树 COMMAND_TREE 同时被 COMMAND_ACTIONS 与 CLI 帮助树（挂文案）使用，
 * 保证命令名、子命令层级和顶层别名只有一处声明；帮助树不再反过来充当结构真源。
 */

import { COMMAND_DESCRIPTORS, type CommandDescriptor } from './descriptor-seeds.js'

export { COMMAND_DESCRIPTORS } from './descriptor-seeds.js'
export type { CommandBudgetSpec, CommandDescriptor } from './descriptor-seeds.js'

/**
 * 命令结构节点：只描述命令名、顶层别名与子命令层级，不含任何帮助文案。
 * 帮助文案由 CLI 侧 help-tree 按路径挂载，schema 自身不反向依赖帮助树。
 */
export interface CommandTreeNode {
  name: string
  /** 顶层节点在 CLI 注册表里的等价别名（如 session 的 attach/detach、tab 的 tabs） */
  aliases?: readonly string[]
  children?: readonly CommandTreeNode[]
}

/**
 * 结构树节点只由命令名、子命令与顶层别名组成；用 commandNode 构造以压缩 schema 体积，
 * 输出对象字段与 JSON 描述等价。
 */
function commandNode(
  name: string,
  children?: readonly CommandTreeNode[],
  aliases?: readonly string[],
): CommandTreeNode {
  return {
    name,
    ...(aliases ? { aliases } : {}),
    ...(children ? { children } : {}),
  }
}

/** 顶层命令结构树（与帮助树同名同序）；唯一的命令名/子命令/别名结构声明。 */
export const COMMAND_TREE: readonly CommandTreeNode[] = [
  commandNode('help', undefined, ['--help', '-h']),
  commandNode('batch'),
  commandNode('server', [commandNode('stop'), commandNode('restart')]),
  commandNode(
    'session',
    [
      commandNode('list'),
      commandNode('create'),
      commandNode('attach'),
      commandNode('detach'),
      commandNode('close-all'),
      commandNode('kill-all'),
      commandNode('delete-data'),
    ],
    ['attach', 'detach', 'close-all', 'kill-all', 'delete-data'],
  ),
  commandNode('status'),
  commandNode('doctor'),
  commandNode('version'),
  commandNode('extension', [
    commandNode('list'),
    commandNode('info'),
    commandNode('reload'),
    commandNode('reconnect'),
    commandNode('enable'),
    commandNode('disable'),
    commandNode('uninstall'),
  ]),
  commandNode('replay'),
  commandNode('skill', [commandNode('sync'), commandNode('status')]),
  commandNode('config'),
  commandNode('connect'),
  commandNode('workspace', [
    commandNode('current'),
    commandNode('list'),
    commandNode('release'),
    commandNode('finish'),
    commandNode('groups'),
  ]),
  commandNode(
    'tab',
    [
      commandNode('list'),
      commandNode('new'),
      commandNode('attach'),
      commandNode('detach'),
      commandNode('select'),
      commandNode('close'),
      commandNode('pin'),
      commandNode('unpin'),
      commandNode('mute'),
      commandNode('unmute'),
      commandNode('duplicate'),
      commandNode('closed', [commandNode('list'), commandNode('restore')]),
      commandNode('mark'),
      commandNode('unmark'),
    ],
    ['tabs'],
  ),
  commandNode('tab-group', [
    commandNode('list'),
    commandNode('create'),
    commandNode('update'),
    commandNode('add'),
    commandNode('ungroup'),
  ]),
  commandNode('target', [
    commandNode('show'),
    commandNode('set'),
    commandNode('active'),
    commandNode('clear'),
  ]),
  commandNode('command', [
    commandNode('list'),
    commandNode('status'),
    commandNode('cancel'),
    commandNode('reset'),
  ]),
  commandNode('diagnose'),
  commandNode('open'),
  commandNode('goto', undefined, ['navigate']),
  commandNode('close', undefined, ['quit', 'exit']),
  commandNode('back'),
  commandNode('forward'),
  commandNode('reload'),
  commandNode('window', [
    commandNode('new'),
    commandNode('list'),
    commandNode('focus'),
    commandNode('close'),
  ]),
  commandNode('eval'),
  commandNode('run'),
  commandNode('cdp'),
  commandNode('webmcp', [commandNode('list'), commandNode('call')]),
  commandNode('script', [commandNode('add'), commandNode('list'), commandNode('remove')]),
  commandNode('feed'),
  commandNode('collect'),
  commandNode('recipe', [
    commandNode('save'),
    commandNode('list'),
    commandNode('show'),
    commandNode('run'),
    commandNode('verify'),
  ]),
  commandNode('extract'),
  commandNode('click'),
  commandNode('dblclick'),
  commandNode('fill'),
  commandNode('fillform'),
  commandNode('find'),
  commandNode('type'),
  commandNode('press'),
  commandNode('keyboard', [
    commandNode('type'),
    commandNode('inserttext'),
    commandNode('keydown'),
    commandNode('keyup'),
  ]),
  commandNode('mousemove'),
  commandNode('mousedown'),
  commandNode('mouseup'),
  commandNode('mousewheel'),
  commandNode('locator', undefined, ['generate-locator']),
  commandNode('highlight'),
  commandNode('hover'),
  commandNode('focus'),
  commandNode('select'),
  commandNode('check'),
  commandNode('uncheck'),
  commandNode('scroll'),
  commandNode('scrollintoview'),
  commandNode('drag'),
  commandNode('drop'),
  commandNode('upload'),
  commandNode('frame'),
  commandNode('is'),
  commandNode('get'),
  commandNode('dialog', [
    commandNode('accept'),
    commandNode('dismiss'),
    commandNode('status'),
    commandNode('auto'),
  ]),
  commandNode('downloads', [
    commandNode('list'),
    commandNode('clear'),
    commandNode('pause'),
    commandNode('resume'),
    commandNode('cancel'),
    commandNode('remove-file'),
  ]),
  commandNode('download'),
  commandNode('media', [commandNode('list')]),
  commandNode('wait'),
  commandNode('cookies', [
    commandNode('list'),
    commandNode('get'),
    commandNode('set'),
    commandNode('clear'),
    commandNode('delete'),
  ]),
  commandNode('storage', [
    commandNode('get'),
    commandNode('set'),
    commandNode('clear'),
    commandNode('delete'),
  ]),
  commandNode('actions', [commandNode('list'), commandNode('clear')]),
  commandNode('tracing', [commandNode('start'), commandNode('status'), commandNode('stop')]),
  commandNode('video', [
    commandNode('start'),
    commandNode('status'),
    commandNode('stop'),
    commandNode('chapter'),
    commandNode('show-actions'),
    commandNode('hide-actions'),
  ]),
  commandNode('console'),
  commandNode('errors'),
  commandNode('set', [
    commandNode('viewport'),
    commandNode('offline'),
    commandNode('auto-snapshot'),
    commandNode('focus'),
    commandNode('headers'),
    commandNode('geo'),
    commandNode('media'),
    commandNode('media-type'),
    commandNode('reduced-motion'),
    commandNode('forced-colors'),
    commandNode('contrast'),
    commandNode('device'),
    commandNode('permission'),
    commandNode('ua'),
    commandNode('timezone'),
    commandNode('locale'),
    commandNode('network'),
    commandNode('cache'),
    commandNode('block-urls'),
  ]),
  commandNode('pdf'),
  commandNode('clipboard', [commandNode('read'), commandNode('write')]),
  commandNode('state', [commandNode('save'), commandNode('load')]),
  commandNode('bookmark', [
    commandNode('list'),
    commandNode('search'),
    commandNode('get'),
    commandNode('folders'),
    commandNode('add'),
    commandNode('update'),
    commandNode('delete'),
  ]),
  commandNode('reading-list', [
    commandNode('list'),
    commandNode('search'),
    commandNode('get'),
    commandNode('add'),
    commandNode('update'),
    commandNode('remove'),
  ]),
  commandNode('history', [
    commandNode('list'),
    commandNode('search'),
    commandNode('visits'),
    commandNode('delete'),
  ]),
  // 不设默认 action：裸 browsing-data 只打印帮助，绝不默认执行删除。
  commandNode('browsing-data', [commandNode('remove'), commandNode('settings')]),
  commandNode('proxy', [commandNode('get')]),
  commandNode('notification', [commandNode('create'), commandNode('list'), commandNode('clear')]),
  commandNode('network', [
    commandNode('route', [commandNode('list')]),
    commandNode('unroute'),
    commandNode('requests'),
    commandNode('export'),
    commandNode('request'),
    commandNode('har', [
      commandNode('start'),
      commandNode('status'),
      commandNode('recover'),
      commandNode('stop'),
    ]),
  ]),
  commandNode('screenshot'),
  commandNode('snapshot', [commandNode('export'), commandNode('extract')]),
  commandNode('search'),
  commandNode('read_page'),
]

export interface CommandActionSpec {
  /** 该命令路径下 CLI 接受的 action / 子命令 */
  actions: readonly string[]
  /** 省略 action 时使用的默认 action；缺省表示必须显式指定 */
  defaultAction?: string
}

export type CommandLoaderGroup =
  | 'batch'
  | 'bookmark'
  | 'browsing-data'
  | 'collect'
  | 'diagnostics'
  | 'elements'
  | 'extension'
  | 'extract'
  | 'fillform'
  | 'history'
  | 'media'
  | 'notification'
  | 'page'
  | 'proxy'
  | 'reading-list'
  | 'readpage'
  | 'recipe'
  | 'server'
  | 'skill'
  | 'state'
  | 'tab-group'
  | 'tabs'
  | 'version'
  | 'webmcp'

/**
 * 实现组 → 负责的顶层命令。
 *
 * 命令结构树上的顶层别名（如 session 的 attach/detach、tab 的 tabs）会自动并入同一组，
 * 避免像以前那样在每个组里再手写一遍别名命令名。
 */
export const COMMAND_LOADER_GROUPS: Record<CommandLoaderGroup, readonly string[]> = {
  batch: ['batch'],
  bookmark: ['bookmark'],
  'browsing-data': ['browsing-data'],
  collect: ['collect'],
  diagnostics: ['tracing', 'video', 'actions', 'diagnose'],
  elements: [
    'click',
    'dblclick',
    'fill',
    'find',
    'locator',
    'highlight',
    'hover',
    'press',
    'focus',
    'select',
    'check',
    'uncheck',
    'scroll',
    'drag',
    'drop',
    'mousemove',
    'mousedown',
    'mouseup',
    'mousewheel',
    'upload',
    'type',
    'keyboard',
    'scrollintoview',
  ],
  extension: ['extension'],
  extract: ['extract'],
  fillform: ['fillform'],
  history: ['history'],
  media: ['download', 'media'],
  notification: ['notification'],
  page: [
    'eval',
    'run',
    'cdp',
    'script',
    'snapshot',
    'search',
    'feed',
    'screenshot',
    'back',
    'forward',
    'reload',
    'close',
    'window',
    'frame',
    'is',
    'get',
    'dialog',
    'downloads',
    'wait',
    'console',
    'errors',
    'pdf',
  ],
  proxy: ['proxy'],
  'reading-list': ['reading-list'],
  readpage: ['read_page'],
  recipe: ['recipe'],
  server: ['help', 'server', 'connect', 'status', 'doctor', 'replay', 'config', 'session'],
  skill: ['skill'],
  state: ['cookies', 'storage', 'set', 'clipboard', 'state', 'network'],
  'tab-group': ['tab-group'],
  tabs: ['tab', 'target', 'command', 'workspace', 'open', 'goto'],
  version: ['version'],
  webmcp: ['webmcp'],
}

/**
 * 未以帮助树子节点建模、但协议 args.action 需要的 action 常量：CLI 解析、协议校验、扩展 handler 共用，
 * 避免同一 action 列表在多处各抄一份漂移。
 */
export const FIND_ACTIONS = [
  'locate',
  'click',
  'fill',
  'type',
  'hover',
  'focus',
  'check',
  'uncheck',
  'text',
] as const

export const FIND_STRATEGIES = [
  'role',
  'text',
  'label',
  'placeholder',
  'alt',
  'title',
  'test-id',
  'exact-name',
] as const

/** find 的 within 嵌套容器层数上限；协议校验、CLI --within 与扩展侧统一引用避免各写一个数字。 */
export const FIND_MAX_WITHIN_LAYERS = 6

export const CONSOLE_ACTIONS = ['list', 'clear'] as const

export const COMMAND_DEFAULT_ACTIONS: Record<string, string> = {
  workspace: 'current',
  target: 'show',
  command: 'list',
  session: 'list',
  downloads: 'list',
  bookmark: 'list',
  'reading-list': 'list',
  history: 'list',
  notification: 'list',
  proxy: 'get',
  'tab.closed': 'list',
}

/**
 * 从共享命令结构树派生 action 白名单：某个节点有子命令，则该路径的 actions 就是子命令名。
 * 帮助树是 CLI 侧按同一结构树挂文案的展示层，不能再当结构真源（否则扩展会被迫带上帮助文案）。
 */
function buildCommandActions(): Record<string, CommandActionSpec> {
  const result: Record<string, CommandActionSpec> = {}
  const walk = (node: CommandTreeNode, prefix: string[]): void => {
    const path = [...prefix, node.name]
    const actions = (node.children ?? []).map((entry) => entry.name)
    if (actions.length > 0) {
      const defaultAction = COMMAND_DEFAULT_ACTIONS[path.join('.')]
      result[path.join('.')] = {
        actions,
        ...(defaultAction !== undefined ? { defaultAction } : {}),
      }
    }
    for (const child of node.children ?? []) {
      walk(child, path)
    }
  }
  for (const node of COMMAND_TREE) {
    walk(node, [])
  }
  return result
}

export const COMMAND_ACTIONS: Record<string, CommandActionSpec> = buildCommandActions()

/**
 * downloads 的控制类 action 白名单（list/clear 之外的分页与下载控制）。
 * 协议校验与扩展 handler 共用；与 COMMAND_ACTIONS.downloads 的一致性由命令面测试锁定。
 */
export const DOWNLOAD_CONTROL_ACTIONS = ['pause', 'resume', 'cancel', 'remove-file'] as const
export type DownloadControlAction = (typeof DOWNLOAD_CONTROL_ACTIONS)[number]

/** 判断 token 是否是 downloads 的控制类 action。 */
export function isDownloadControlAction(value: string): value is DownloadControlAction {
  return (DOWNLOAD_CONTROL_ACTIONS as readonly string[]).includes(value)
}

const COMMAND_DESCRIPTOR_BY_NAME = new Map(
  COMMAND_DESCRIPTORS.map((descriptor) => [descriptor.name, descriptor]),
)

/** 扩展 wire 命令目录（不含 relay 本地执行的 run），与扩展 handler 注册表一一对应 */
export const COMMAND_CATALOG: CommandDescriptor[] = COMMAND_DESCRIPTORS.filter(
  (descriptor) => descriptor.origin !== 'relay',
)

export function getCommandDescriptor(command: string): CommandDescriptor | undefined {
  return COMMAND_DESCRIPTOR_BY_NAME.get(command)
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

export function commandBlockedByDialog(command: string): boolean {
  return getCommandDescriptor(command)?.blockedByDialog === true
}

export function commandSkipsTabQueue(command: string): boolean {
  return getCommandDescriptor(command)?.skipsTabQueue === true
}

export function commandAutoSnapshots(command: string): boolean {
  return getCommandDescriptor(command)?.autoSnapshot === true
}

/** relay TabRunLock 是否按 tab 追踪该命令：tab 目标命令加上 runLockTarget（如 tab.close） */
export function commandTracksRunLock(command: string): boolean {
  return commandSupportsTabTarget(command) || getCommandDescriptor(command)?.runLockTarget === true
}

export function commandWorkspaceGlobal(command: string): boolean {
  return getCommandDescriptor(command)?.workspaceGlobal === true
}

/** workspace 下该 (command, action) 是否绑定 workspace 目标 tab（含 window new 等排除项，单一出处） */
export function commandWorkspaceTarget(
  command: string,
  action: string | undefined,
  tabTargetable: boolean,
): boolean {
  const descriptor = getCommandDescriptor(command)
  if (!descriptor || descriptor.workspaceGlobal) return false
  if (action && descriptor.workspaceExcludeActions?.includes(action)) return false
  return Boolean(
    tabTargetable ||
    descriptor.workspaceTarget ||
    (action && descriptor.workspaceTargetActions?.includes(action)),
  )
}

export function commandReadonlyAllowed(command: string): boolean {
  return getCommandDescriptor(command)?.readonlyAllowed === true
}
