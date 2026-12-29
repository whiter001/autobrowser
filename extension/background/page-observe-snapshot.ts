import { AGENT_FRAME_REF_ATTRIBUTE, AGENT_FRAME_REF_PREFIX } from '../../src/core/agent-handles.js'
import { AGENT_ELEMENT_REF_ATTRIBUTE } from '../../src/core/agent-selectors.js'
import {
  AGENT_SNAPSHOT_MAX_ELEMENTS,
  CONCISE_SNAPSHOT_MAX_ELEMENTS,
} from '../../src/core/snapshot.js'
import { boundPageText } from './page-context-helpers.js'
import { createElementNotFoundError } from './page-input-helpers.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { truncateSnapshotToByteLimit } from './page-observe-helpers.js'
import { buildSnapshotExpression } from './page-observe-snapshot-script.js'
import {
  BACKGROUND_TAB_TRANSITION_WARNING,
  buildTransitionSettleExpression,
  parseTransitionSettleResult,
  type TransitionSettleResult,
} from './page-transition-settle.js'
import {
  getPageEpoch,
  resolveEffectiveFrameSelector,
  withFrameSelectorOptions,
} from './targeting.js'
import type { FrameSelector, TabInput } from './types.js'

const SNAPSHOT_MAX_JSON_BYTES = 200_000

/** concise 元素只保留可操作字段；text 与坐标在大页面上占比最高，默认不返回。 */
const CONCISE_ELEMENT_FIELDS = [
  'ref',
  'tag',
  'role',
  'name',
  'value',
  'placeholder',
  'type',
  'href',
  'disabled',
  'checked',
] as const
const CONCISE_HEADING_FIELDS = ['ref', 'tag', 'text'] as const
// changed 模式是纯 diff：页面元信息、text、buttons、headings、frames 与 diff 无关，
// 即使 includeText 也不附带，保证空 diff 稳定在 1KB 以内。
const CHANGED_SNAPSHOT_FIELDS = [
  'pageEpoch',
  'elements',
  'unchangedCount',
  'full',
  'removedRefs',
  'truncated',
  'totalElements',
  'returnedElements',
  'suggestedAction',
  'shadowRootsVisited',
  'unvisitedShadowRoots',
] as const
const CONCISE_SNAPSHOT_FIELDS = [
  'pageEpoch',
  'title',
  'url',
  'readyState',
  'elements',
  'frames',
  'headings',
  // 截断诊断属于操作信息，保留在普通 concise 快照里；changed 模式的同名字段在其白名单中。
  'truncated',
  'totalElements',
  'returnedElements',
  'suggestedAction',
  'shadowRootsVisited',
  'unvisitedShadowRoots',
  // 目标子树诊断与空结果提示只在带 --target 的结果里出现，普通整页快照形状不变；
  // changed 模式是纯 diff，不把它们加进 CHANGED_SNAPSHOT_FIELDS。
  'targetMatchedCount',
  'targetVisibleCount',
  'targetAmbiguous',
  'targetMergedFromFallback',
  'emptyReason',
  'warnings',
  // 后台标签可见性诊断：只在 settle 探测到对应值时出现，普通整页快照形状保持不变；
  // changed 模式是纯 diff，不把它们加进 CHANGED_SNAPSHOT_FIELDS。
  'visibilityState',
  'backgroundTab',
] as const

export interface SnapshotTabOptions {
  /** CSS selector 或 @eN ref：只截取该元素子树 */
  selector?: string | undefined
  /** 只返回匹配这些 role 的元素；空数组表示不过滤（保持默认行为） */
  roles?: string[] | undefined
  /** 增量模式：只返回相对上次快照新增/变化的元素，并带 unchangedCount 汇总 */
  changed?: boolean | undefined
  /**
   * 返回元素数量上限。只为 concise 抬升默认 50，硬上限仍是 AGENT_SNAPSHOT_MAX_ELEMENTS；
   * 字节预算不随 limit 放宽。
   */
  limit?: number | undefined
  /**
   * concise 普通快照显式附带整页 text；changed 模式始终是纯 diff，忽略该选项。
   * detailed 本来就带 text，不需要这个开关。
   */
  includeText?: boolean | undefined
  responseFormat?: 'concise' | 'detailed' | undefined
}

// limit 是用户可控输入：非法值回落到该格式的默认值，合法值夹在 [1, 200]，
// 保证 concise 能被抬到 200、detailed 也绝不会越过硬上限。
function resolveSnapshotMaxElements(
  responseFormat: SnapshotTabOptions['responseFormat'],
  limit: number | undefined,
): number {
  const fallback =
    responseFormat === 'detailed' ? AGENT_SNAPSHOT_MAX_ELEMENTS : CONCISE_SNAPSHOT_MAX_ELEMENTS
  if (limit === undefined || !Number.isFinite(limit) || limit < 1) {
    return fallback
  }

  return Math.min(Math.floor(limit), AGENT_SNAPSHOT_MAX_ELEMENTS)
}

function projectFields(value: unknown, fields: readonly string[]): unknown {
  if (!value || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (source[field] !== undefined) projected[field] = source[field]
  }
  return projected
}

function projectFrames(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((frame) => {
    if (!frame || typeof frame !== 'object') return frame
    const {
      x: _x,
      y: _y,
      width: _width,
      height: _height,
      ...rest
    } = frame as Record<string, unknown>
    return rest
  })
}

/**
 * concise 输出投影：只裁剪最终返回体，不参与签名、baseline、截断和遍历，
 * 因此缓存仍基于未投影结果，diff 语义不受影响。modal 阻塞分支单独返回，不走这里。
 */
function projectConciseSnapshot(
  result: Record<string, unknown>,
  options: { changed: boolean; includeText: boolean },
): Record<string, unknown> {
  const fields = options.changed ? CHANGED_SNAPSHOT_FIELDS : CONCISE_SNAPSHOT_FIELDS
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (!(field in result)) continue
    if (field === 'elements') {
      projected.elements = Array.isArray(result.elements)
        ? result.elements.map((item) => projectFields(item, CONCISE_ELEMENT_FIELDS))
        : result.elements
      continue
    }
    if (field === 'frames') {
      projected.frames = projectFrames(result.frames)
      continue
    }
    if (field === 'headings') {
      projected.headings = Array.isArray(result.headings)
        ? result.headings.map((item) => projectFields(item, CONCISE_HEADING_FIELDS))
        : result.headings
      continue
    }
    projected[field] = result[field]
  }
  if (!options.changed && options.includeText && 'text' in result) {
    projected.text = result.text
  }
  return projected
}

/**
 * 创建快照能力：把页面结构转成带 @eN 引用的紧凑文本，并维护引用与代次。
 */
export function createSnapshotFeature({
  state,
  getTargetTab,
  resolveElementSelectorForTab,
  evaluateInTabContext,
}: PageObserveDependencies) {
  // 增量快照缓存：按 tab + roles + 子树 selector + 元素上限缓存最近一次快照的元素签名，随 pageEpoch 变化作废。
  // 签名集合由 roles 过滤与子树范围共同决定，只按 tab 键控会让 role 子集快照覆盖全量签名，
  // 之后不带 roles 的全量 --changed 用子集签名 diff 全量元素，导致非目标角色被误判为 changed。
  // limit 同理：不同上限交付的元素不同，共用键会让被截掉的元素在下次更宽的 limit 下丢失 baseline。
  const snapshotSignatureCache = new Map<
    string,
    { pageEpoch: number; documentId?: string | undefined; signatures: string[] }
  >()

  const snapshotCacheKey = (
    tabId: number,
    roles: string[],
    selector: string | undefined,
    frame: FrameSelector | undefined,
    maxElements: number,
  ) =>
    JSON.stringify([tabId, [...roles].sort(), selector?.trim() || '', frame || 'top', maxElements])

  async function snapshotTab(
    tabId: TabInput,
    frameSelector: FrameSelector,
    options: SnapshotTabOptions = {},
  ) {
    // 子树截取：目标可以是 CSS selector 或 @eN ref，先解析成当前页面可用的 selector
    const targetSelector = options.selector
    const resolvedTarget = targetSelector?.trim()
      ? await resolveElementSelectorForTab(tabId, targetSelector.trim())
      : null
    const tab = resolvedTarget ? resolvedTarget.tab : await getTargetTab(tabId)
    const openDialog = state.session.dialogs.get(tab.id)
    if (openDialog) {
      // 页面被未处理的 JS 对话框阻塞：不执行 DOM 遍历（会挂起），直接返回 modal 描述
      return {
        pageEpoch: getPageEpoch(state, tab.id),
        title: null,
        url: null,
        readyState: 'blocked',
        text: '',
        elements: [],
        frames: [],
        headings: [],
        buttons: [],
        modal: {
          open: true,
          type: openDialog.type,
          message: boundPageText(openDialog.message, 1024),
          defaultPrompt: boundPageText(openDialog.defaultPrompt, 1024),
        },
      }
    }
    const pageEpoch = getPageEpoch(state, tab.id)
    const roles = options.roles ?? []
    const changedMode = Boolean(options.changed)
    // 字节预算只跟输出格式走，limit 再大也不放宽，避免 concise 变成无上限大包
    const maxElements = resolveSnapshotMaxElements(options.responseFormat, options.limit)
    const maxJsonBytes = options.responseFormat === 'detailed' ? SNAPSHOT_MAX_JSON_BYTES : 32_768
    // 增量模式：pageEpoch 未变时用上次缓存的签名做页内 diff，否则退化为全量
    const effectiveFrameSelector = resolveEffectiveFrameSelector(state, tab, frameSelector)
    const cacheKey = snapshotCacheKey(
      tab.id,
      roles,
      options.selector,
      effectiveFrameSelector,
      maxElements,
    )
    const cached = changedMode ? snapshotSignatureCache.get(cacheKey) : undefined
    const previousSignatures = cached && cached.pageEpoch === pageEpoch ? cached.signatures : []
    const expression = buildSnapshotExpression({
      refAttribute: AGENT_ELEMENT_REF_ATTRIBUTE,
      frameAttribute: AGENT_FRAME_REF_ATTRIBUTE,
      frameRefPrefix: AGENT_FRAME_REF_PREFIX,
      pageEpoch,
      resolvedTargetSelector: resolvedTarget?.resolvedSelector || null,
      roles,
      changedMode,
      previousSignatures,
      cachedDocumentId: cached?.documentId || null,
      maxElements,
      maxJsonBytes,
    })
    // 后台不可见标签页会冻结 CSS 过渡：Vue <transition> 离场节点依赖 transitionend 才卸载，
    // 观测前先把有限动画冲刷到终态，避免旧组件卡在 *-leave 状态被继续快照到。
    // 预冲刷只是优化：失败/超时用 .catch 吞掉，绝不拖垮主快照流程；表达式内部只对不可见页面执行 finish()。
    const settleOutcome = await evaluateInTabContext<TransitionSettleResult>(
      tab.id,
      buildTransitionSettleExpression(),
      withFrameSelectorOptions(effectiveFrameSelector || 'top', { timeoutMs: 3000 }),
    )
      .then((result) => result.value)
      .catch(() => null)
    const settleInfo = parseTransitionSettleResult(settleOutcome)
    const { value } = await evaluateInTabContext(
      tab.id,
      expression,
      withFrameSelectorOptions(effectiveFrameSelector || 'top'),
    )

    // 子树目标不存在时与其它命令保持一致：按裸选择器或 @eN 引用给出对应错误
    if (value && (value as { found?: boolean }).found === false) {
      throw createElementNotFoundError(targetSelector?.trim() || '')
    }

    // 增量缓存更新：只认本次收集集的签名；found 检查之后再写，失败不污染缓存
    if (value && typeof value === 'object') {
      const { signatures, documentId, ...result } = value as Record<string, unknown>
      if (settleInfo) {
        // 普通快照附带可见性；changed 模式是纯 diff，不加新顶层字段（CHANGED_SNAPSHOT_FIELDS 保持不动）。
        if (!changedMode && settleInfo.visibilityState) {
          result.visibilityState = settleInfo.visibilityState
        }
        if (!changedMode && settleInfo.hidden) {
          result.backgroundTab = true
        }
        if (settleInfo.hidden) {
          // warnings 原值可能是页面脚本写入的 string[]：合并数组而不是覆盖；原本不存在时才新建。
          const existingWarnings: unknown[] = Array.isArray(result.warnings) ? result.warnings : []
          result.warnings = [...existingWarnings, BACKGROUND_TAB_TRANSITION_WARNING]
        }
      }
      const delivered = truncateSnapshotToByteLimit(result, maxJsonBytes)
      if (Array.isArray(signatures)) {
        const refs = new Set(
          (Array.isArray(delivered.elements) ? delivered.elements : []).map(
            (item: { ref?: string }) => item.ref,
          ),
        )
        const previous = new Set(cached?.documentId === documentId ? previousSignatures : [])
        snapshotSignatureCache.set(cacheKey, {
          pageEpoch,
          documentId: typeof documentId === 'string' ? documentId : undefined,
          signatures: signatures
            .filter(
              (signature): signature is string =>
                typeof signature === 'string' &&
                (refs.has(signature.split('~')[0]) || previous.has(signature)),
            )
            .slice(0, 1000),
        })
      }
      // 投影只影响返回体：缓存写入在投影前完成，签名/ref/baseline 仍是未裁剪结果。
      return options.responseFormat === 'detailed'
        ? delivered
        : projectConciseSnapshot(delivered, {
            changed: changedMode,
            includeText: Boolean(options.includeText),
          })
    }

    return value
  }
  return { snapshotTab }
}
