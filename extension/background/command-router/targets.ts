import {
  recordElementRefFrame,
  resolveElementRefFrameForRefs,
  resolveTabInput,
} from '../targeting.js'
import { createCodedError } from '../errors.js'
import { isAgentElementRef } from '../../../src/core/agent-selectors.js'
import { isRecord } from '../../../src/core/record.js'
import {
  FIND_MAX_WITHIN_LAYERS,
  commandSupportsTabTargetAction,
} from '../../../src/core/commands/schema.js'
import type { createWorkspaceManager } from '../workspaces.js'
import type {
  CommandArgs,
  ErrorWithCode,
  ExtensionState,
  FrameSelector,
  GetTargetTab,
  TabInput,
} from '../types.js'

// 结果遍历必须有界：快照/查找正常只有数百个节点，但异常时不能因为深层结构或循环引用卡住命令。
const ELEMENT_REF_SCAN_NODE_LIMIT = 5000
const ELEMENT_REF_SCAN_DEPTH_LIMIT = 8

/** 命令参数里可能携带 @e 引用的字段；fields 只取前 100 项，避免超长表单拖慢路由。 */
function collectElementRefsFromArgs(args: CommandArgs): string[] {
  const refs: string[] = []
  for (const key of ['selector', 'element', 'start', 'end']) {
    const value = args[key]
    if (typeof value === 'string') refs.push(value)
  }
  // find 的 --within 层也可以是 @eN 容器引用，必须和 selector 一样参与来源 frame 路由
  const within = args.within
  if (typeof within === 'string') {
    refs.push(within)
  } else if (Array.isArray(within)) {
    // 按协议层的 within 上限截断，避免异常负载拖慢路由扫描
    for (const layer of within.slice(0, FIND_MAX_WITHIN_LAYERS)) {
      if (typeof layer === 'string') refs.push(layer)
    }
  }
  if (Array.isArray(args.fields)) {
    for (const field of args.fields.slice(0, 100)) {
      if (field && typeof field === 'object' && !Array.isArray(field)) {
        const selector = (field as Record<string, unknown>).selector
        if (typeof selector === 'string') refs.push(selector)
      }
    }
  }
  return refs
}

/** 收集结果对象中任意层级的元素 ref；只认 ref 字段，网络短引用 rN / frame ref 不会误入。 */
function collectElementRefsFromResult(value: unknown): string[] {
  const refs = new Set<string>()
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  const seen = new Set<object>()
  let visited = 0

  while (stack.length > 0 && visited < ELEMENT_REF_SCAN_NODE_LIMIT) {
    const current = stack.pop()!
    visited += 1
    const node = current.value
    if (!node || typeof node !== 'object') continue
    if (seen.has(node)) continue
    seen.add(node)
    if (current.depth >= ELEMENT_REF_SCAN_DEPTH_LIMIT) continue

    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object' && stack.length < ELEMENT_REF_SCAN_NODE_LIMIT) {
          stack.push({ value: item, depth: current.depth + 1 })
        }
      }
      continue
    }

    for (const [key, item] of Object.entries(node)) {
      if (key === 'ref' && typeof item === 'string') {
        const ref = item.trim()
        if (isAgentElementRef(ref)) refs.add(ref)
        continue
      }
      if (item && typeof item === 'object' && stack.length < ELEMENT_REF_SCAN_NODE_LIMIT) {
        stack.push({ value: item, depth: current.depth + 1 })
      }
    }
  }

  return [...refs]
}

export function readFrameSelectorArg(args: CommandArgs, key: string): FrameSelector {
  return typeof args[key] === 'string' ? (args[key] as string) : null
}

/**
 * 显式 --frame 永远优先；没有显式 frame 时，已登记的 @e 引用按它被观察到的文档路由，
 * 不再沿用 selectedFrames（切换 frame 后同号 ref 可能来自另一个文档）。
 * 主框架必须传 'top'：null/空串会被下游回退成 selectedFrames。
 * 多个 ref 指向不同文档时 fail closed：执行前抛错，绝不退回当前 frame 误操作。
 */
export function resolveCommandFrameSelector(
  state: ExtensionState,
  tabId: number | null,
  args: CommandArgs,
  frameSelector: FrameSelector,
): FrameSelector {
  if (typeof frameSelector === 'string' && frameSelector.trim()) return frameSelector
  if (typeof tabId !== 'number') return frameSelector
  const resolution = resolveElementRefFrameForRefs(state, tabId, collectElementRefsFromArgs(args))
  if (resolution.kind === 'conflict') {
    const error = createCodedError(
      'element refs in this command were observed in different frames; one command cannot act across frames',
      'INVALID_COMMAND_ARGS',
      {
        suggestedAction:
          'Run the action one frame at a time, pass an explicit --frame for each step, then snapshot again before retrying.',
        details: { field: 'frame', reason: 'element refs resolve to different frames' },
      },
    )
    throw error
  }
  return resolution.kind === 'frame' ? (resolution.frame ?? 'top') : frameSelector
}

/** 把 snapshot/find 结果里出现的 ref 记到实际执行 frame，供后续命令按来源路由 */
export function indexResultElementRefs(
  state: ExtensionState,
  tabId: number,
  frameSelector: FrameSelector,
  value: unknown,
): void {
  for (const ref of collectElementRefsFromResult(value)) {
    recordElementRefFrame(state, tabId, ref, frameSelector)
  }
}

export function resolveDialogTabId(state: ExtensionState, tabTarget: TabInput): number | null {
  if (typeof tabTarget === 'number') return tabTarget
  if (typeof tabTarget === 'string') {
    return state.targeting.tabIdsByHandle.get(tabTarget) ?? null
  }
  return state.targeting.targetTabId
}

export function resolveEffectiveTargetTabId(
  state: ExtensionState,
  tabTarget: TabInput,
): number | null {
  return resolveTabInput(state, tabTarget) ?? state.targeting.targetTabId
}

export function resolveCommandQueueKey(state: ExtensionState, tabTarget: TabInput): string {
  const tabId = resolveEffectiveTargetTabId(state, tabTarget)
  return typeof tabId === 'number' ? `tab:${tabId}` : 'default'
}

export async function pinCommandTargetTabId(
  state: ExtensionState,
  getTargetTab: GetTargetTab,
  command: string,
  action: string,
  tabTarget: TabInput,
): Promise<number | null> {
  if (!commandSupportsTabTargetAction(command, action)) return null
  const resolved = resolveTabInput(state, tabTarget)
  if (typeof resolved === 'number') return resolved
  // 显式但无法解析的 handle 留到执行阶段抛 STALE_TAB_HANDLE。
  if (tabTarget != null && String(tabTarget).trim()) return null
  try {
    const tab = await getTargetTab(tabTarget)
    return typeof tab?.id === 'number' ? tab.id : null
  } catch {
    return null
  }
}

/**
 * 解析工作区命令的目标 tab。
 * open 拿不到目标时新建页面而不是报错；其余命令直接复用工作区当前目标。
 * 自动认领只经 trackAutoAttachment 上报一次，调用方据此标记 meta.autoAttached。
 */
export async function resolveWorkspaceTargetTabId(input: {
  workspaceManager: ReturnType<typeof createWorkspaceManager>
  command: string
  workspace: string
  args: CommandArgs
  explicitTabTarget: TabInput
  url: string
  trackAutoAttachment: (tabId: number) => number
  /** 新建 tab 前的 deadline/取消复核：到期后不再启动新的建 tab 副作用（正常路径时序不变） */
  assertBeforeCreate?: () => void
}): Promise<number | null> {
  const {
    workspaceManager,
    command,
    workspace,
    args,
    explicitTabTarget,
    url,
    trackAutoAttachment,
    assertBeforeCreate,
  } = input
  if (command === 'open') {
    try {
      return trackAutoAttachment(
        await workspaceManager.resolveCommandTab(
          workspace,
          command,
          // open 没有显式目标且工作区也没有当前目标时，新建页面比导航用户已有页面更安全；
          // 已有工作区目标仍正常复用，显式 --tab 仍可按原规则认领指定页面。
          explicitTabTarget ? args : { ...args, autoAttach: false },
          explicitTabTarget,
        ),
      )
    } catch (error) {
      if ((error as ErrorWithCode).code !== 'WORKSPACE_TARGET_REQUIRED') throw error
      // 前一次工作区解析可能耗尽 deadline：到点后不再新建 tab，避免 relay 已超时后仍产生副作用
      assertBeforeCreate?.()
      const created = await workspaceManager.createWorkspaceTab(workspace, url)
      const tab = isRecord(created.tab) ? created.tab : {}
      if (typeof tab.id !== 'number') throw new Error('workspace open created no target tab')
      return tab.id
    }
  }
  return trackAutoAttachment(
    await workspaceManager.resolveCommandTab(workspace, command, args, explicitTabTarget),
  )
}
