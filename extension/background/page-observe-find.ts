import { FIND_MAX_WITHIN_LAYERS } from '../../src/core/commands/schema.js'
import { createToolError } from '../../src/core/tool-error.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { buildSemanticFindExpression } from './page-observe-find-script.js'
import { buildTransitionSettleExpression } from './page-transition-settle.js'
import { getPageEpoch, withFrameSelectorOptions } from './targeting.js'
import type { FrameSelector, TabInput } from './types.js'

export interface SemanticTargetMatch extends Record<string, unknown> {
  ref?: string
  tag?: string
  role?: string
  text?: string
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
  /** text 策略最终只命中包住文本的容器（非 label/button 等具体控件）时为 true */
  matchedContainer?: boolean
  /** 与 matchedContainer 配套的简短提示，正常命中时不附带 */
  warning?: string
}

export interface SemanticTargetResult extends Record<string, unknown> {
  found: boolean
  reason?: string
  empty?: boolean
  emptyReason?: 'NO_MATCH'
  pageEpoch?: number
  /** 实际进入的 open shadow root 数量；用于 closed root 无法穿透时的诊断。 */
  shadowRootsVisited?: number
  /** 因深度上限没有进入的 open shadow root 数量。 */
  unvisitedShadowRoots?: number
  match?: SemanticTargetMatch
  candidates?: SemanticTargetMatch[]
}

export interface FindSemanticTargetOptions {
  strategy: string
  role: string
  query: string
  name: string
  exact: boolean
  /** first / last / nth=N，缺省为 first */
  position?: string
  /** >0 时返回按质量排序的 Top-N 候选列表，而不是单个目标 */
  candidates?: number
  /** 写操作要求唯一目标；显式 position 仍可选择多匹配中的一项。 */
  requireUnique?: boolean
  /** locate 查询允许无匹配；动作命令仍应失败。 */
  allowNoMatch?: boolean
  /**
   * 嵌套容器定位：从外到内逐层收窄，每层必须是 CSS 选择器或 @eN 引用且在上一层内唯一。
   * 协议允许 string 或 string[]，最多 6 层；缺省表示全文档定位。
   */
  within?: string | string[]
}

/** 归一并校验 within：字符串视作单层，数组保持顺序；空值报 INVALID_COMMAND_ARGS 而不是静默忽略。 */
function normalizeWithinLayers(value: FindSemanticTargetOptions['within']): string[] {
  if (value === undefined || value === null) {
    return []
  }

  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : null
  if (!raw) {
    throw createToolError(
      'INVALID_COMMAND_ARGS',
      'within must be a string or an array of strings',
      {
        details: { field: 'within', received: value },
      },
    )
  }
  if (raw.length === 0) {
    return []
  }
  if (raw.length > FIND_MAX_WITHIN_LAYERS) {
    throw createToolError(
      'INVALID_COMMAND_ARGS',
      `within accepts at most ${FIND_MAX_WITHIN_LAYERS} nested layers`,
      {
        details: {
          field: 'within',
          received: raw.length,
          expected: `1..${FIND_MAX_WITHIN_LAYERS}`,
        },
      },
    )
  }

  const layers = raw.map((item) => (typeof item === 'string' ? item.trim() : ''))
  if (layers.some((layer) => !layer)) {
    throw createToolError(
      'INVALID_COMMAND_ARGS',
      'within layers must be non-empty selectors or @eN refs',
      { details: { field: 'within', received: raw } },
    )
  }
  return layers
}

const WITHIN_SUGGESTED_ACTIONS = {
  WITHIN_SCOPE_NOT_FOUND:
    'The --within layer matched nothing. Check details.layer/details.selector, and confirm the container is rendered inside the previous layer before retrying.',
  WITHIN_SCOPE_AMBIGUOUS:
    'The --within container matched multiple elements. Narrow details.selector (or pass an @eN ref from snapshot) until each layer resolves to exactly one container.',
  WITHIN_SCOPE_ESCAPE:
    'The layer target only exists outside the previous container. Order layers outer-to-inner and point each layer inside its parent; autobrowser will not widen the scope.',
}

/**
 * 创建语义定位能力：多策略匹配（文本、placeholder、test-id 等）与 Top-N 排序。
 */
export function createSemanticFindFeature({
  state,
  getTargetTab,
  resolveElementSelectorForTab,
  evaluateInTabContext,
}: PageObserveDependencies) {
  async function findSemanticTarget(
    tabId: TabInput,
    options: FindSemanticTargetOptions,
    frameSelector: FrameSelector,
  ): Promise<SemanticTargetResult> {
    const tab = await getTargetTab(tabId)
    const strategy = String(options.strategy || '').trim()
    const role = String(options.role || '').trim()
    const query = String(options.query || '').trim()
    const name = String(options.name || '').trim()
    const exact = options.exact === true
    const position = String(options.position || 'first').trim()
    const candidatesCount =
      typeof options.candidates === 'number' &&
      Number.isFinite(options.candidates) &&
      options.candidates > 0
        ? Math.min(200, Math.floor(options.candidates))
        : 0

    if (
      !['role', 'text', 'label', 'placeholder', 'alt', 'title', 'test-id', 'exact-name'].includes(
        strategy,
      )
    ) {
      throw new Error(`unsupported find strategy: ${strategy || '(empty)'}`)
    }

    if (strategy === 'role' && !role) {
      throw new Error('missing role value')
    }

    if (strategy !== 'role' && !query) {
      throw new Error(`missing ${strategy} value`)
    }

    // 容器层先逐层解析 @eN 与 pageEpoch：引用过期要在进入页面脚本前就按原协议报 STALE_ELEMENT_REF。
    const withinLayers = normalizeWithinLayers(options.within)
    const resolvedWithin: string[] = []
    for (const layer of withinLayers) {
      const resolved = await resolveElementSelectorForTab(tab.id, layer)
      resolvedWithin.push(resolved.resolvedSelector)
    }
    const pageEpoch = getPageEpoch(state, tab.id)

    const expression = buildSemanticFindExpression({
      pageEpoch,
      strategy,
      role,
      query,
      name,
      exact,
      position,
      candidatesCount,
      resolvedWithin,
      requireUnique: options.requireUnique === true && !options.position,
    })
    // 后台不可见标签页会冻结离场动画：已关闭弹窗/旧路由节点残留在 DOM 里可能被 find 误命中，
    // 与 snapshot 共用同一预冲刷（只对不可见页面生效）；失败/超时静默忽略，find 返回字段保持原样。
    await evaluateInTabContext(
      tab.id,
      buildTransitionSettleExpression(),
      withFrameSelectorOptions(frameSelector, { timeoutMs: 3000 }),
    ).catch(() => null)
    const { value } = await evaluateInTabContext<SemanticTargetResult>(
      tab.id,
      expression,
      withFrameSelectorOptions(frameSelector),
    )

    if (
      value?.code === 'WITHIN_SCOPE_NOT_FOUND' ||
      value?.code === 'WITHIN_SCOPE_AMBIGUOUS' ||
      value?.code === 'WITHIN_SCOPE_ESCAPE'
    ) {
      // 容器层失败不能落成普通 ELEMENT_NOT_FOUND：details.layer/selector 才能指向真正要收窄的那一层
      throw createToolError(value.code, value.reason || 'within container resolution failed', {
        details: value.details ?? { within: withinLayers },
        suggestedAction: WITHIN_SUGGESTED_ACTIONS[value.code],
      })
    }
    if (value?.code === 'AMBIGUOUS_TARGET') {
      // 下一步动作由 src/core/error-actions.ts 的 AMBIGUOUS_TARGET 统一给出，这里不重复写文案
      const error = createToolError(
        'AMBIGUOUS_TARGET',
        value.reason || 'multiple targets matched',
        {
          details: { candidates: value.candidates },
        },
      )
      Object.assign(error, { candidates: value.candidates })
      throw error
    }
    if (!value?.found || (!value?.match?.ref && !Array.isArray(value.candidates))) {
      if (options.allowNoMatch && value?.found === false && !value.code) {
        return { ...value, found: false, empty: true, emptyReason: 'NO_MATCH' }
      }
      const code = value?.code === 'INVALID_COMMAND_ARGS' ? value.code : 'ELEMENT_NOT_FOUND'
      throw createToolError(code, value?.reason || `failed to find ${strategy} target`, {
        details: value?.details ?? {
          strategy,
          query: query || role,
          // 0 表示没有可穿透的 open shadow root；closed root 不会暴露，只能通过这个计数说明边界。
          shadowRootsVisited: value?.shadowRootsVisited ?? 0,
          ...(value?.unvisitedShadowRoots !== undefined
            ? { unvisitedShadowRoots: value.unvisitedShadowRoots }
            : {}),
        },
        suggestedAction:
          code === 'INVALID_COMMAND_ARGS'
            ? 'Use the position range in details.expected, then retry the query.'
            : 'Change the query, check the selected frame, or wait for the element before retrying. Only open shadow roots are traversed; closed roots cannot be inspected.',
      })
    }

    return value
  }

  return { findSemanticTarget }
}
