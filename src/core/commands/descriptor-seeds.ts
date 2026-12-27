/**
 * 协议命令 CommandDescriptor 的类型、紧凑种子与构建派生。
 * 只描述能力/策略数据，不含帮助文案；schema.ts 在其上派生目录与能力判定函数。
 */

export type CommandBudgetSpec =
  | {
      kind: 'timeout'
      /** timeoutMs 超上限时反推出可填值提示 */
      explainLimit?: boolean
      /** 带 waitFor 附加等待时按 timeoutMs 乘的倍率 */
      waitForMultiplier?: number
      /** 同时校验 settleTimeoutMs / domQuietMs 为有限非负时长 */
      validateNavDurations?: boolean
    }
  | { kind: 'wait' }
  | { kind: 'media' }
  | { kind: 'readPage' }
  | { kind: 'feed' }

/**
 * 命令能力的单一描述记录：CLI、relay 与扩展共享。
 * 未开启的可选布尔字段在构建时省略（保持 undefined），方便区分「未声明」与显式开启。
 */
export interface CommandDescriptor {
  name: string
  /** 执行端：缺省为扩展 wire 命令；'relay' 表示由 relay 本地执行（如 run），不进 COMMAND_CATALOG 与扩展 handler 表 */
  origin?: 'relay'
  supportsTabTarget?: boolean
  supportsFrameTarget?: boolean
  /**
   * 只有这些 action 才绑定 tab 目标。用于 script 这类混合命令：
   * add 注册在具体 tab 上，list/remove 仍是无目标的控制面命令。
   */
  tabTargetActions?: readonly string[]
  /**
   * 目标 tab 有未处理 JS 对话框时必须拒绝（MODAL_OPEN）。
   * 页面主线程被 confirm/prompt 冻结时，这些命令会一直挂到预算耗尽。
   */
  blockedByDialog?: boolean
  /**
   * 绕过 tab 页面 FIFO 的控制面命令。调用方仍需叠加 action 粒度的 tab 目标判定
   * （!tabTargetable），避免 script add 这类显式绑定目标的 action 被当成控制面。
   */
  skipsTabQueue?: boolean
  /** 成功后可按 auto-snapshot 设置自动附加页面快照的命令。 */
  autoSnapshot?: boolean
  /** 除 supportsTabTarget 外，relay TabRunLock 也按目标 tab 追踪的特例（如 tab.close） */
  runLockTarget?: boolean
  /** 协议 action 所在 args 字段名，缺省为 'action'（set 用 'type'） */
  actionField?: 'action' | 'type'
  /** workspace 下的全局命令：不绑定具体 workspace 目标 tab */
  workspaceGlobal?: boolean
  /** 除 tabTargetable 外，workspace 下也按目标 tab 绑定的命令 */
  workspaceTarget?: boolean
  /** workspace 下仅在指定 action 上按目标 tab 绑定的命令 */
  workspaceTargetActions?: readonly string[]
  /** 即使 tabTargetable 也不在 workspace 下提前 pin 目标的 action（如 window new 新建窗口后才 attach） */
  workspaceExcludeActions?: readonly string[]
  /** 可附加到 workspace readonly attachment 的命令；具体参数级例外见 isWorkspaceReadonlyCommand */
  readonlyAllowed?: boolean
  budget?: CommandBudgetSpec
}

/** 紧凑输入种子：布尔项省略即视为未开启，经 buildCommandDescriptor 转成条件展开的标准描述 */
interface CommandDescriptorSeed {
  name: string
  origin?: 'relay'
  tab?: boolean
  frame?: boolean
  tabActions?: readonly string[]
  dialog?: boolean
  skipQueue?: boolean
  autoSnapshot?: boolean
  runLock?: boolean
  actionField?: 'action' | 'type'
  wsGlobal?: boolean
  wsTarget?: boolean
  wsTargetActions?: readonly string[]
  wsExcludeActions?: readonly string[]
  readonly?: boolean
  budget?: CommandBudgetSpec
}

function buildCommandDescriptor(seed: CommandDescriptorSeed): CommandDescriptor {
  return {
    name: seed.name,
    ...(seed.origin ? { origin: seed.origin } : {}),
    ...(seed.tab ? { supportsTabTarget: true } : {}),
    ...(seed.frame ? { supportsFrameTarget: true } : {}),
    ...(seed.tabActions ? { tabTargetActions: seed.tabActions } : {}),
    ...(seed.dialog ? { blockedByDialog: true } : {}),
    ...(seed.skipQueue ? { skipsTabQueue: true } : {}),
    ...(seed.autoSnapshot ? { autoSnapshot: true } : {}),
    ...(seed.runLock ? { runLockTarget: true } : {}),
    ...(seed.actionField ? { actionField: seed.actionField } : {}),
    ...(seed.wsGlobal ? { workspaceGlobal: true } : {}),
    ...(seed.wsTarget ? { workspaceTarget: true } : {}),
    ...(seed.wsTargetActions ? { workspaceTargetActions: seed.wsTargetActions } : {}),
    ...(seed.wsExcludeActions ? { workspaceExcludeActions: seed.wsExcludeActions } : {}),
    ...(seed.readonly ? { readonlyAllowed: true } : {}),
    ...(seed.budget ? { budget: seed.budget } : {}),
  }
}

/**
 * 全部协议命令的一条一记录描述（含 relay 本地执行的 run）。
 * 对话框守卫的业务取舍：confirm/prompt 会冻结页面主线程，依赖页面脚本/渲染的命令必须 MODAL_OPEN 拒绝；
 * 纯内存/CDP 事件读取与自带降级路径的 snapshot、search 不拦。
 * autoSnapshot 仅用于会改变页面或导航的可观察命令。
 */
const COMMAND_DESCRIPTOR_SEEDS: readonly CommandDescriptorSeed[] = [
  { name: 'actions', tab: true, readonly: true },
  { name: 'back', tab: true, dialog: true, autoSnapshot: true },
  { name: 'batch' },
  { name: 'bookmark', skipQueue: true },
  { name: 'browsing-data.remove', skipQueue: true },
  { name: 'browsing-data.settings', skipQueue: true },
  { name: 'cdp', tab: true },
  { name: 'check', tab: true, frame: true, dialog: true, autoSnapshot: true },
  {
    name: 'click',
    tab: true,
    frame: true,
    dialog: true,
    autoSnapshot: true,
    budget: { kind: 'timeout', explainLimit: true },
  },
  { name: 'clipboard', tab: true, dialog: true },
  { name: 'close', tab: true },
  { name: 'command', skipQueue: true, wsTargetActions: ['reset'] },
  { name: 'console', tab: true, readonly: true },
  { name: 'cookies', tab: true },
  { name: 'dblclick', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'diagnose', skipQueue: true },
  { name: 'dialog', tab: true },
  { name: 'download', tab: true, budget: { kind: 'timeout', explainLimit: true } },
  { name: 'downloads' },
  { name: 'drag', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'drop', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'errors', tab: true, readonly: true },
  {
    name: 'eval',
    tab: true,
    frame: true,
    dialog: true,
    budget: { kind: 'timeout', explainLimit: true },
  },
  { name: 'extension', skipQueue: true, wsGlobal: true },
  { name: 'feed', tab: true, frame: true, dialog: true, budget: { kind: 'feed' } },
  { name: 'fill', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'fillform', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'find', tab: true, frame: true, dialog: true },
  { name: 'focus', tab: true, frame: true, dialog: true },
  { name: 'forward', tab: true, dialog: true, autoSnapshot: true },
  { name: 'frame', tab: true, dialog: true },
  { name: 'get', tab: true, frame: true, dialog: true, readonly: true },
  {
    name: 'goto',
    tab: true,
    dialog: true,
    autoSnapshot: true,
    budget: {
      kind: 'timeout',
      explainLimit: true,
      waitForMultiplier: 2,
      validateNavDurations: true,
    },
  },
  { name: 'highlight', tab: true, frame: true, dialog: true },
  { name: 'history', skipQueue: true },
  { name: 'hover', tab: true, frame: true, dialog: true },
  { name: 'is', tab: true, frame: true, dialog: true, readonly: true },
  { name: 'keyboard', tab: true, dialog: true, autoSnapshot: true },
  { name: 'locator', tab: true, frame: true, dialog: true },
  {
    name: 'media',
    tab: true,
    frame: true,
    dialog: true,
    readonly: true,
    budget: { kind: 'media' },
  },
  { name: 'mousedown', tab: true, dialog: true, autoSnapshot: true },
  { name: 'mousemove', tab: true, dialog: true, autoSnapshot: true },
  { name: 'mouseup', tab: true, dialog: true, autoSnapshot: true },
  { name: 'mousewheel', tab: true, dialog: true, autoSnapshot: true },
  { name: 'network', tab: true, budget: { kind: 'timeout', explainLimit: true } },
  { name: 'notification', skipQueue: true },
  {
    name: 'open',
    tab: true,
    dialog: true,
    autoSnapshot: true,
    wsTarget: true,
    budget: {
      kind: 'timeout',
      explainLimit: true,
      waitForMultiplier: 2,
      validateNavDurations: true,
    },
  },
  { name: 'pdf', tab: true, dialog: true },
  { name: 'press', tab: true, dialog: true, autoSnapshot: true },
  { name: 'proxy', skipQueue: true },
  {
    name: 'read_page',
    tab: true,
    frame: true,
    dialog: true,
    readonly: true,
    budget: { kind: 'readPage' },
  },
  { name: 'reading-list', skipQueue: true },
  {
    name: 'reload',
    tab: true,
    dialog: true,
    autoSnapshot: true,
    budget: { kind: 'timeout', explainLimit: true, waitForMultiplier: 2 },
  },
  {
    name: 'run',
    origin: 'relay',
    tab: true,
    budget: { kind: 'timeout', explainLimit: true },
  },
  { name: 'screenshot', tab: true, frame: true, dialog: true },
  { name: 'script', tabActions: ['add'] },
  { name: 'scroll', tab: true, frame: true, dialog: true },
  { name: 'scrollintoview', tab: true, frame: true, dialog: true },
  { name: 'search', tab: true, frame: true, readonly: true },
  { name: 'select', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'set', tab: true, dialog: true, actionField: 'type' },
  { name: 'snapshot', tab: true, frame: true, readonly: true },
  { name: 'state', tab: true, dialog: true },
  { name: 'status', skipQueue: true, wsGlobal: true },
  { name: 'storage', tab: true, frame: true, dialog: true },
  { name: 'tab-group.add', skipQueue: true },
  { name: 'tab-group.create', skipQueue: true },
  { name: 'tab-group.list', skipQueue: true },
  { name: 'tab-group.ungroup', skipQueue: true },
  { name: 'tab-group.update', skipQueue: true },
  { name: 'tab.attach', skipQueue: true, wsGlobal: true },
  { name: 'tab.close', skipQueue: true, wsTarget: true, runLock: true },
  { name: 'tab.closed.list', skipQueue: true },
  { name: 'tab.closed.restore', skipQueue: true },
  { name: 'tab.detach', skipQueue: true, wsGlobal: true },
  { name: 'tab.duplicate', skipQueue: true },
  { name: 'tab.list', skipQueue: true, wsGlobal: true },
  { name: 'tab.mark', skipQueue: true },
  { name: 'tab.mute', skipQueue: true },
  { name: 'tab.new', skipQueue: true, wsGlobal: true },
  { name: 'tab.pin', skipQueue: true },
  { name: 'tab.select', skipQueue: true, wsTarget: true },
  { name: 'tab.unmark', skipQueue: true },
  { name: 'tab.unmute', skipQueue: true },
  { name: 'tab.unpin', skipQueue: true },
  { name: 'target', skipQueue: true, wsTargetActions: ['set'] },
  { name: 'tracing', tab: true },
  { name: 'type', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'uncheck', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'upload', tab: true, frame: true, dialog: true, autoSnapshot: true },
  { name: 'video', tab: true },
  { name: 'wait', tab: true, frame: true, dialog: true, readonly: true, budget: { kind: 'wait' } },
  { name: 'webmcp', tab: true, frame: true },
  { name: 'window', tab: true, wsExcludeActions: ['new', 'list', 'focus', 'close'] },
  { name: 'workspace', skipQueue: true, wsGlobal: true },
]

/** 全部命令描述（含 relay 本地命令 run），每条记录一个命令的全部能力/策略。 */
export const COMMAND_DESCRIPTORS: readonly CommandDescriptor[] =
  COMMAND_DESCRIPTOR_SEEDS.map(buildCommandDescriptor)
