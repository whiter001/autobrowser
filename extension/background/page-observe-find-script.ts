import { AGENT_ELEMENT_REF_ATTRIBUTE } from '../../src/core/agent-selectors.js'
import { ANT_TREE_NODE_SELECTOR } from './page-observe-helpers.js'
import { getPageContextHelpersSource, getPageRoleNameHelperSource } from './page-script-sources.js'

export interface SemanticFindExpressionParams {
  pageEpoch: number
  strategy: string
  role: string
  query: string
  name: string
  exact: boolean
  position: string
  candidatesCount: number
  resolvedWithin: string[]
  requireUnique: boolean
}

/** 构造语义查找的页面内脚本：只做参数插值，脚本本体不依赖任何闭包状态。 */
export function buildSemanticFindExpression(params: SemanticFindExpressionParams): string {
  return `(async () => {
        const refAttribute = ${JSON.stringify(AGENT_ELEMENT_REF_ATTRIBUTE)};
        const pageEpoch = ${params.pageEpoch};
        const strategy = ${JSON.stringify(params.strategy)};
        const role = ${JSON.stringify(params.role.toLowerCase())};
        const query = ${JSON.stringify(params.query)};
        const name = ${JSON.stringify(params.name)};
        const exact = ${params.exact ? 'true' : 'false'};
        const position = ${JSON.stringify(params.position)};
        const candidatesCount = ${params.candidatesCount};
        const withinSelectors = ${JSON.stringify(params.resolvedWithin)};
        const antTreeNodeSelector = ${JSON.stringify(ANT_TREE_NODE_SELECTOR)};
        // 可点击判定与候选列表必须同时包含 TreeSelect 节点，否则 role/name 命中了却退回到普通文本节点。
        // actionable 上溯还要识别 label：Element Plus 等组件把原生 radio/checkbox 视觉隐藏进 label，
        // 真正承载点击/勾选语义的是 label，不能让内部 span 越过 label 上溯到 radiogroup 容器。
        const optionItemSelectors = 'li.el-select-dropdown__item,[class~="ant-select-item-option"]';
        const actionableSelector = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,label,[role],[tabindex]:not([tabindex="-1"]),' + antTreeNodeSelector + ',' + optionItemSelectors;

${getPageContextHelpersSource()}

${getPageRoleNameHelperSource()}

        const shadowTraversal = deepCollectElementsWithStats(document);
        const deepElements = shadowTraversal.elements;
        const shadowStats = shadowTraversal.stats;
        const nodeLimit = normalizeMaxNodes();
        const shadowDiagnostics = () => ({
          ...(shadowStats.shadowRootsVisited > 0 ? { shadowRootsVisited: shadowStats.shadowRootsVisited } : {}),
          ...(shadowStats.unvisitedShadowRoots > 0 ? { unvisitedShadowRoots: shadowStats.unvisitedShadowRoots } : {}),
        });
        const nameIndex = createPageNameIndex(deepElements, document);
        // 隐藏或冻结标签页的宏任务可能被无限节流；find 只让出事件循环，不依赖页面计时器。
        const yieldToBrowser = () => document.hidden
          ? Promise.resolve()
          : new Promise(resolve => setTimeout(resolve, 0));
        await yieldToBrowser();
        const observation = getPageObservationState(document, pageEpoch);
        computeStableRefIndexes(deepElements, [], refAttribute, 'e', parsePageContextElementRefIndex, observation.highWater);
        const requireUnique = ${params.requireUnique};

        const normalizeText = (value) => collapseWhitespace(value);
        // antd 等组件常在两个 CJK 字符间插入空格（如“新 增”），部分来源还会夹入零宽空格 U+200B；
        // 匹配判定忽略这类间隔（只删两个 CJK 字符之间的空白与 U+200B，保留英文词间空格），
        // 但展示给用户的 text/name 仍保留 normalizeText 的原样结果。
        const cjkCharClass = '[\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff]';
        const normalizedCjkGap = new RegExp('(' + cjkCharClass + ')[\\\\s\\\\u200b]+(?=' + cjkCharClass + ')', 'g');
        const normalizeForMatch = (value) => {
          let normalized = normalizeText(value);
          let previous = '';
          while (normalized !== previous) {
            previous = normalized;
            normalized = normalized.replace(normalizedCjkGap, '$1');
          }
          return normalized;
        };

        const {
          readText,
          getAssociatedLabelText,
          getAccessibleName,
          inferRole,
        } = createRoleNameResolver({
          nameIndex,
          antTreeNodeSelector,
          // 与 find 既有行为一致：属性与 value 用 collapseWhitespace 归一化、文本不截断、
          // 关联 label 合并原生 node.labels。
          normalizeAttribute: (value) => normalizeText(value),
          includeNativeLabels: true,
        });

        const matchesText = (candidate, needle) => {
          const normalizedCandidate = normalizeForMatch(candidate).toLowerCase();
          const normalizedNeedle = normalizeForMatch(needle).toLowerCase();
          if (!normalizedNeedle) {
            return false;
          }

          return exact
            ? normalizedCandidate === normalizedNeedle
            : normalizedCandidate.includes(normalizedNeedle);
        };

        // ---- within：逐层把搜索根收窄到唯一容器 ----
        // 容器必须是上一层的后代（与 Element.querySelectorAll 一致），最后一层容器自身仍可作为语义目标。
        let scopeRoot = null;

        const ensureRef = (node) => {
          const index = computeStableRefIndexes([], [node], refAttribute, 'e',
            parsePageContextElementRefIndex, observation.highWater).get(node);
          return '@e' + index + '#p' + pageEpoch;
        };

        const parentAcrossShadow = (node) => {
          if (node.parentElement) return node.parentElement;
          if (node.parentNode && node.parentNode.nodeType === 1) return node.parentNode;
          const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
          return root && root.host ? root.host : null;
        };

        const describeContainer = (node) => {
          const rect = node.getBoundingClientRect();
          return {
            ref: ensureRef(node),
            tag: boundPageText(String(node.tagName || '').toLowerCase()),
            text: boundPageText(readText(node), 120),
            name: boundPageText(getAccessibleName(node), 120),
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
          };
        };

        const resolveWithinScope = () => {
          if (withinSelectors.length === 0) {
            return { root: null };
          }

          let root = null;
          for (let index = 0; index < withinSelectors.length; index += 1) {
            const layer = index + 1;
            const selector = withinSelectors[index];
            let matches = root
              ? deepQuerySelectorAll(root, selector)
              : deepQuerySelectorAll(document, selector);
            // 关闭过渡中的旧弹窗与新弹窗共存时同层会命中多个容器；优先收窄到唯一可见容器
            if (matches.length > 1) {
              const visibleMatches = matches.filter((node) => isPageContextVisible(node));
              if (visibleMatches.length > 0 && visibleMatches.length < matches.length) {
                matches = visibleMatches;
              }
            }
            if (matches.length === 1) {
              root = matches[0];
              continue;
            }
            if (matches.length > 1) {
              return {
                error: {
                  code: 'WITHIN_SCOPE_AMBIGUOUS',
                  details: { layer, selector, candidates: matches.slice(0, 5).map(describeContainer) },
                  reason: 'within layer ' + layer + ' selector ' + selector + ' matched ' +
                    matches.length + ' elements; every container layer must be unique',
                },
              };
            }

            // 容器外存在同选择器目标说明层级顺序写错了；这和"选择器不存在"要分开报
            const outsideMatches = root ? deepQuerySelectorAll(document, selector) : [];
            if (outsideMatches.length > 0) {
              return {
                error: {
                  code: 'WITHIN_SCOPE_ESCAPE',
                  details: {
                    layer,
                    selector,
                    candidates: outsideMatches.slice(0, 5).map(describeContainer),
                  },
                  reason: 'within layer ' + layer + ' selector ' + selector +
                    ' only matched elements outside the previous container',
                },
              };
            }
            return {
              error: {
                code: 'WITHIN_SCOPE_NOT_FOUND',
                details: { layer, selector, candidates: [] },
                reason: 'within layer ' + layer + ' selector ' + selector + ' matched no element' +
                  (root ? ' inside the previous container' : ''),
              },
            };
          }
          return { root };
        };

        const withinResolution = resolveWithinScope();
        if (withinResolution.error) {
          return { found: false, ...withinResolution.error };
        }
        scopeRoot = withinResolution.root;

        // 无 within 时保持全文档候选；有 within 时只收容器子树（含容器自身）的节点。
        // 子树收集只做一次并缓存，uniqueCandidates 与 broadTextCandidates 共用。
        let scopedElementsCache = null;
        const scopedElements = () => {
          if (!scopeRoot) return deepElements;
          if (!scopedElementsCache) {
            const collected = deepCollectElements(scopeRoot);
            scopedElementsCache =
              scopeRoot instanceof HTMLElement ? [scopeRoot, ...collected] : collected;
          }
          return scopedElementsCache;
        };
        const matchesScopedNode = (node, selector) =>
          typeof node.matches === 'function' && node.matches(selector);

        // 无 within 的候选集在自己的时点重新收集一次：初始 deepElements 只服务名称索引、
        // ref 编号与 broad text 兜底（保持旧时点），策略筛选另取一次全文档收集。
        // 初始收集已经饱和时不再做第二次收集，直接回退旧的完整查询。
        let candidateElementsCache = null;
        let candidateElementsCollected = false;
        const candidateElements = () => {
          if (!candidateElementsCollected) {
            candidateElementsCollected = true;
            if (deepElements.length >= nodeLimit) {
              candidateElementsCache = null;
            } else {
              const collected = deepCollectElements(document);
              candidateElementsCache = collected.length >= nodeLimit ? null : collected;
            }
          }
          return candidateElementsCache;
        };

        const uniqueCandidates = (selectors) => {
          const selector = selectors.join(',');
          const forceDeepQuery = selector.includes(':scope');
          if (!scopeRoot) {
            if (forceDeepQuery) {
              return deepQuerySelectorAll(document, selector).filter(isPageContextVisible);
            }
            const collected = candidateElements();
            if (!collected) {
              return deepQuerySelectorAll(document, selector).filter(isPageContextVisible);
            }
            return collected
              .filter((node) => matchesScopedNode(node, selector))
              .filter(isPageContextVisible);
          }
          if (forceDeepQuery) {
            const matches = deepQuerySelectorAll(scopeRoot, selector);
            const scopedMatches =
              scopeRoot instanceof HTMLElement && scopeRoot.matches(selector)
                ? [scopeRoot, ...matches]
                : matches;
            return scopedMatches.filter(isPageContextVisible);
          }
          const scoped = scopedElements();
          if (scoped.length >= nodeLimit) {
            const matches = deepQuerySelectorAll(scopeRoot, selector);
            const scopedMatches =
              scopeRoot instanceof HTMLElement && scopeRoot.matches(selector)
                ? [scopeRoot, ...matches]
                : matches;
            return scopedMatches.filter(isPageContextVisible);
          }
          return scoped
            .filter((node) => matchesScopedNode(node, selector))
            .filter(isPageContextVisible);
        };

        const interactiveCandidates = uniqueCandidates([
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          'summary',
          '[role]',
          '[tabindex]:not([tabindex="-1"])',
          antTreeNodeSelector,
          'li.el-select-dropdown__item',
          '[class~="ant-select-item-option"]',
        ]);

        // 惰性计算：broadTextCandidates 需要逐节点 isPageContextVisible（强制同步布局），
        // 只有 text 策略的兜底分支才真正用到
        let broadTextCandidates = null;
        const getBroadTextCandidates = () => {
          if (!broadTextCandidates) {
            broadTextCandidates = scopedElements().filter(
              (node) => node instanceof HTMLElement && isPageContextVisible(node),
            );
          }
          return broadTextCandidates;
        };

        const pickActionableNode = (node) => {
          if (!(node instanceof HTMLElement)) {
            return null;
          }

          // 无 within 时沿用 closest 原路径：不跨 shadow 边界，行为与之前完全一致
          if (!scopeRoot) {
            return node.matches(actionableSelector) ? node : node.closest(actionableSelector) || node;
          }

          // within 下上溯必须停在容器边界；找不到容器内可交互祖先时保留原节点，
          // 绝不把动作带到容器外（包括跨 shadow host 上溯）。
          for (let current = node; current; current = parentAcrossShadow(current)) {
            if (current.matches(actionableSelector)) {
              return current;
            }
            if (current === scopeRoot) {
              break;
            }
          }
          return node;
        };

        // 同一可操作目标常被内部多层节点同时命中（如 label 与其中的 span）；
        // 在歧义判定、候选列表与 position 选取前按归一后的 actionable 节点去重，
        // 合并 exact 标记时保留首个节点，避免同一目标被算成多个匹配。
        const dedupeByActionableNode = (candidates) => {
          const normalized = [];
          const indexByNode = new Map();
          for (const candidate of candidates) {
            const node = pickActionableNode(candidate.node) || candidate.node;
            const existingIndex = indexByNode.get(node);
            if (existingIndex !== undefined) {
              if (candidate.exact) {
                normalized[existingIndex] = { ...normalized[existingIndex], exact: true };
              }
              continue;
            }
            indexByNode.set(node, normalized.length);
            normalized.push({ ...candidate, node });
          }
          return normalized;
        };

        // 排序键：精确匹配优先于模糊，可交互优先于纯文本兜底；值越小越靠前
        const interactiveSet = new Set(interactiveCandidates);
        const isExactText = (candidate, needle) => {
          const normalizedCandidate = normalizeForMatch(candidate).toLowerCase();
          const normalizedNeedle = normalizeForMatch(needle).toLowerCase();
          return Boolean(normalizedNeedle) && normalizedCandidate === normalizedNeedle;
        };
        const rankMatch = (candidate) =>
          (candidate.exact ? 0 : 2) + (interactiveSet.has(candidate.node) ? 0 : 1);

        const toTargetDescriptor = (node) => {
          const actionable = pickActionableNode(node);
          const rect = actionable.getBoundingClientRect();
          return {
            ref: ensureRef(actionable),
            tag: boundPageText(String(actionable.tagName || '').toLowerCase()),
            role: boundPageText(inferRole(actionable)) || null,
            text: boundPageText(readText(actionable), 240),
            name: boundPageText(getAccessibleName(actionable), 240),
            x: Math.round(rect.left + rect.width / 2),
            y: Math.round(rect.top + rect.height / 2),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        };

        // ---- candidates 展示去重 ----
        // 同一交互目标常被祖先包装节点重复命中（如 role=menuitem 的 <li> 与其内部 <a href>），
        // 二者共享 accessible name/文本与中心点。这里只在“嵌套 + 同点位 + 同名/同文本”时收敛，
        // 并列目标、位置不同的目标一律保留；locate/click 的匹配序列不经过这段逻辑。

        const candidateCenters = new Map();
        const readCandidateCenter = (node) => {
          if (!candidateCenters.has(node)) {
            const rect = node.getBoundingClientRect();
            // 与 toTargetDescriptor 的取整一致，避免亚像素差异把同一目标判成两个点位
            candidateCenters.set(
              node,
              Math.round(rect.left + rect.width / 2) + ':' + Math.round(rect.top + rect.height / 2),
            );
          }
          return candidateCenters.get(node);
        };

        const isNativeInteractive = (node) => {
          const tagName = String(node.tagName || '').toLowerCase();
          if (tagName === 'a') {
            return Boolean(node.getAttribute('href'));
          }
          return ['button', 'input', 'textarea', 'select', 'summary'].includes(tagName);
        };

        // deepCollectElements 同时收光 DOM 与影子树节点，祖先判定要能跨 shadow 边界上溯
        const isAncestorNode = (ancestor, node) => {
          for (let current = node; current; ) {
            if (current === ancestor) {
              return true;
            }
            const parent = current.parentElement || current.parentNode;
            if (parent) {
              current = parent;
              continue;
            }
            const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null;
            current = root && root.host ? root.host : null;
          }
          return false;
        };

        // 缺省 position 时的可点偏好：同名多分支里优先选「中心在视口内且 elementFromPoint
        // 命中自身/后代」的活跃分支。没有 elementFromPoint 的假 DOM 一律判为不可点，
        // 所有候选同分，因此仍保持原 DOM 顺序；显式 position 走独立分支，不经过这里。
        const isCandidateCenterClickable = (node) => {
          if (!node || (typeof node.nodeType === 'number' && node.nodeType !== 1)) return false;
          if (typeof document.elementFromPoint !== 'function') return false;
          const rect = typeof node.getBoundingClientRect === 'function'
            ? node.getBoundingClientRect()
            : null;
          if (!rect || !(rect.width > 0) || !(rect.height > 0)) return false;
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const view = node.ownerDocument && node.ownerDocument.defaultView
            ? node.ownerDocument.defaultView
            : null;
          const viewportWidth = view && typeof view.innerWidth === 'number' ? view.innerWidth : 0;
          const viewportHeight = view && typeof view.innerHeight === 'number' ? view.innerHeight : 0;
          if (viewportWidth > 0 && viewportHeight > 0) {
            if (x < 0 || y < 0 || x > viewportWidth || y > viewportHeight) return false;
          }
          // document.elementFromPoint 对 shadow 内部候选会返回 host，需逐层进入 shadowRoot 取真实命中
          let hit = document.elementFromPoint(x, y);
          for (let depth = 0; hit && depth < 25; depth += 1) {
            const shadow = hit.shadowRoot;
            if (!shadow || typeof shadow.elementFromPoint !== 'function') break;
            let next = null;
            try { next = shadow.elementFromPoint(x, y); } catch (error) { break; }
            if (!next || next === hit) break;
            hit = next;
          }
          if (!hit) return false;
          const target = pickActionableNode(node) || node;
          return hit === target || isAncestorNode(target, hit);
        };
        const pickDefaultMatch = (candidates) => {
          if (candidates.length <= 1) return candidates[0];
          for (const candidate of candidates) {
            const target = pickActionableNode(candidate.node) || candidate.node;
            if (isCandidateCenterClickable(target)) return candidate;
          }
          return candidates[0];
        };

        // 名称或文本任一相同即视为同一目标文案；两者都空时不合并，避免误删无文案的真实目标。
        // 比较用 normalizeForMatch 归一后的文本，CJK 间隔空格/零宽空格不会把同一目标拆成两个。
        const sharesCandidateText = (left, right) => {
          const leftName = normalizeForMatch(getAccessibleName(left));
          if (leftName && leftName === normalizeForMatch(getAccessibleName(right))) {
            return true;
          }
          const leftText = normalizeForMatch(readText(left));
          return Boolean(leftText) && leftText === normalizeForMatch(readText(right));
        };

        // 原生可交互元素比纯 role/tabindex 包装更具体；同类时保留更深的那个
        const prefersNestedTarget = (outer, inner) => {
          const outerNative = isNativeInteractive(outer);
          const innerNative = isNativeInteractive(inner);
          if (outerNative !== innerNative) {
            return innerNative;
          }
          return true;
        };

        const dedupeNestedCandidates = (sorted) => {
          const kept = [];
          const buckets = new Map();
          for (const candidate of sorted) {
            const node = candidate.node;
            const center = readCandidateCenter(node);
            // 只有同中心点的节点才可能互为重复，按点位分桶避免 O(n²) 全量祖先比较
            let bucket = buckets.get(center);
            if (!bucket) {
              bucket = [];
              buckets.set(center, bucket);
            }
            let merged = false;
            for (const keptIndex of bucket) {
              const existing = kept[keptIndex];
              const related =
                existing.node === node ||
                isAncestorNode(existing.node, node) ||
                isAncestorNode(node, existing.node);
              if (!related || !sharesCandidateText(existing.node, node)) {
                continue;
              }
              // 原位替换：沿用外层节点已占的排序位，Top-N 顺序保持稳定
              if (prefersNestedTarget(existing.node, node)) {
                kept[keptIndex] = candidate;
              }
              merged = true;
              break;
            }
            if (!merged) {
              bucket.push(kept.length);
              kept.push(candidate);
            }
          }
          return kept;
        };

        // text 策略的 broad 兜底会收进所有含文本的可见节点，html/nav 等祖先会和真正的叶子
        // 同时命中；祖先在 DOM 顺序里靠前，first 会直接选中它。这里自底向上标记"含有另一个
        // 匹配后代"的节点并剔除，只保留最深层匹配：平行分支与独立同文节点没有祖先关系，
        // 因此全部保留，剩余节点的 DOM 顺序也不变。
        // shouldDrop 用于 interactive 匹配：只剔除真正的容器角色，不能把原生可交互祖先
        // （button 内包 role=menuitem）或中心点不同、需要按 position 选择的嵌套目标一起删掉。
        const dropMatchedAncestors = (broadMatches, shouldDrop = () => true) => {
          if (broadMatches.length < 2) {
            return broadMatches;
          }

          const matchedNodes = new Set(broadMatches.map((candidate) => candidate.node));
          const ancestorNodes = new Set();
          for (const candidate of broadMatches) {
            let current = candidate.node.parentElement || candidate.node.parentNode;
            while (current) {
              if (matchedNodes.has(current) && shouldDrop(current)) {
                ancestorNodes.add(current);
              }
              const parent = current.parentElement || current.parentNode;
              if (parent) {
                current = parent;
                continue;
              }
              // 跨越 shadow 边界：DocumentFragment/ShadowRoot 没有父元素，但 host 仍算祖先
              const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null;
              current = root && root.host ? root.host : null;
            }
          }
          return broadMatches.filter((candidate) => !ancestorNodes.has(candidate.node));
        };

        // dialog/document/tablist 这些容器本身不是操作目标，只是文本包含子节点；
        // 原生可交互祖先与普通 role 目标必须保留，否则 button>role=menuitem 会被误删。
        // radiogroup 同理：组容器的可见文本是所有单选项文案的拼接，点它不会选中任何选项，
        // 只有它确实包住另一个匹配目标时才被剔除（见 dropMatchedAncestors 的祖先判定）。
        const isContainerAncestor = (node) => {
          const tagName = String(node.tagName || '').toLowerCase();
          if (tagName === 'html' || tagName === 'body') return true;
          return [
            'dialog',
            'document',
            'tablist',
            'listbox',
            'tabpanel',
            'region',
            'radiogroup',
          ].includes(inferRole(node));
        };

        const isActionableNode = (node) =>
          Boolean(node) && matchesScopedNode(node, actionableSelector);
        const isGenericContainerRole = (roleName) =>
          ['generic', 'group', 'none', 'presentation'].includes(roleName);

        // 防御性提示：最终命中的仍是包住文本的容器（非 label/button 等具体控件），
        // accessible name 被 aria-label 等覆盖而不匹配查询、实际靠子树文本拼接命中时，
        // 在 match 上标注可能点中容器中心而非具体控件；正常命中不附带这些字段。
        const describeContainerMatchWarning = (node) => {
          if (!node) return {};
          const roleName = inferRole(node);
          const containerLike =
            isContainerAncestor(node) || isGenericContainerRole(roleName) || !isActionableNode(node);
          if (!containerLike) return {};
          if (matchesText(getAccessibleName(node), query)) return {};
          if (!matchesText(readText(node), query)) return {};
          const label = roleName || String(node.tagName || '').toLowerCase() || 'container';
          return {
            matchedContainer: true,
            warning:
              'Matched a container element (' + label + ') by its descendant text instead of a concrete control; ' +
              'clicking its center may not activate the intended control. Use --exact, --within, or a more specific query.',
          };
        };

        // 原生 radio/checkbox 常被组件做成 opacity:0 或 0 尺寸（如 Element Plus 单选项），
        // 但 label 仍是真实点击目标，check/fill 也直接操作该 input；这里只放宽这类表单控件的
        // 视觉隐藏，display/visibility/hidden/aria-hidden 真正隐藏的节点仍然排除。
        const isRecoverableRoleInput = (node) => {
          if (!(node instanceof HTMLElement)) return false;
          if (String(node.tagName || '').toLowerCase() !== 'input') return false;
          const inputType = String(node.getAttribute('type') || '').toLowerCase();
          if (inputType !== 'radio' && inputType !== 'checkbox') return false;
          if (String(node.getAttribute('aria-hidden') || '').trim().toLowerCase() === 'true') return false;
          // 子节点自身的 computed display 不反映祖先的 display:none，必须沿祖先链一起检查，
          // 避免把未激活 tab 面板里的隐藏 radio/checkbox 也捞进来造成误命中或歧义。
          for (let current = node; current; current = current.parentElement) {
            if (current.getAttribute('hidden') !== null) return false;
            const style = current.ownerDocument.defaultView.getComputedStyle(current);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
          }
          return true;
        };

        // 按 DOM 顺序收集全部匹配，first/last/nth 都基于这个序列取值
        const matches = [];

        if (strategy === 'role') {
          // role 策略额外找回视觉隐藏的原生 radio/checkbox；合并去重避免与 interactiveCandidates 重复
          const roleCandidates = interactiveCandidates.slice();
          const seenRoleNodes = new Set(interactiveCandidates);
          for (const node of scopedElements()) {
            if (!seenRoleNodes.has(node) && isRecoverableRoleInput(node)) {
              seenRoleNodes.add(node);
              roleCandidates.push(node);
            }
          }
          for (const node of roleCandidates) {
            if (inferRole(node) !== role) {
              continue;
            }
            if (name && !matchesText(getAccessibleName(node), name)) {
              continue;
            }
            matches.push({
              node,
              exact: !name || isExactText(getAccessibleName(node), name),
            });
          }
        }

        if (strategy === 'text') {
          const interactiveMatches = [];
          for (const node of interactiveCandidates) {
            if (matchesText(getAccessibleName(node), query) || matchesText(readText(node), query)) {
              interactiveMatches.push({
                node,
                exact:
                  isExactText(getAccessibleName(node), query) || isExactText(readText(node), query),
              });
            }
          }
          // interactiveCandidates 含 [role] 容器，容器的可见文本包含子节点文本时会一并命中。
          // 只剔除 dialog/document/tablist 这类容器祖先；原生祖先和普通角色目标按现有
          // 候选排序/position 规则处理，不能被这里提前删掉。
          // 单匹配时 dropMatchedAncestors 直接返回原数组，先复制再赋值，
          // 避免把 prunedMatches 一起清空，导致 aria-label 独有的匹配被误丢。
          const prunedInteractive = dropMatchedAncestors(
            interactiveMatches.slice(),
            isContainerAncestor,
          );
          const interactiveNodes = prunedInteractive.map((candidate) => candidate.node);

          // 真正承载文本的深层元素（如 Element Plus 的 label/span）往往不在 interactiveCandidates 里，
          // 而包住它的 radiogroup/普通包装 div 会因 readText 拼接子节点文本先命中；因此 text 策略
          // 同时收集 broad 文本匹配，按节点合并后再统一收敛，避免容器盖过具体控件。
          const broadMatches = [];
          for (const node of getBroadTextCandidates()) {
            if (matchesText(readText(node), query)) {
              broadMatches.push({ node, exact: isExactText(readText(node), query) });
            }
          }
          // 同一段文本的祖先/后代（如 label 与内部 span）先收敛到最深层，再与 interactive 合并。
          const broadDeep = dropMatchedAncestors(broadMatches);

          const merged = prunedInteractive.slice();
          const mergedNodes = new Set(merged.map((candidate) => candidate.node));
          for (const candidate of broadDeep) {
            if (mergedNodes.has(candidate.node)) {
              continue;
            }
            const target = pickActionableNode(candidate.node) || candidate.node;
            if (mergedNodes.has(target)) {
              continue;
            }
            // 已被非容器交互目标覆盖（label 包可见 input、button 内 span、aria-label 命中的 button
            // 包住文本 div）时跳过，避免同一控件被算成多个匹配而误报歧义；
            // 包住它的 interactive 若是容器角色（radiogroup/dialog 等）则不跳过，交给最终容器剔除。
            const coveredByInteractive = interactiveNodes.some((node) => {
              if (node === candidate.node || node === target) return true;
              if (isAncestorNode(node, candidate.node) || isAncestorNode(node, target)) {
                return !isContainerAncestor(node);
              }
              if (isAncestorNode(candidate.node, node) || isAncestorNode(target, node)) {
                return true;
              }
              return false;
            });
            if (coveredByInteractive) {
              continue;
            }
            mergedNodes.add(candidate.node);
            merged.push(candidate);
          }
          // 合并后再剔除容器祖先与仅因子树文本命中的普通包装元素；原生可交互祖先
          // （button 内包 role=menuitem）与嵌套目标（li[role=menuitem] 内包 a）可动作，不受影响，
          // 仍由后续 dedupeByActionableNode / position 规则处理。
          for (const candidate of dropMatchedAncestors(
            merged,
            (node) => isContainerAncestor(node) || !isActionableNode(node),
          )) {
            matches.push(candidate);
          }
        }

        if (strategy === 'exact-name') {
          for (const node of interactiveCandidates) {
            if (isExactText(getAccessibleName(node), query) || isExactText(readText(node), query)) {
              matches.push({ node, exact: true });
            }
          }
          if (matches.length === 0) {
            for (const node of getBroadTextCandidates()) {
              if (isExactText(readText(node), query)) {
                matches.push({ node, exact: true });
              }
            }
          }
        }

        if (strategy === 'label') {
          for (const node of uniqueCandidates(['input:not([type="hidden"])', 'textarea', 'select'])) {
            if (
              matchesText(getAssociatedLabelText(node), query) ||
              matchesText(getAccessibleName(node), query)
            ) {
              matches.push({
                node,
                exact:
                  isExactText(getAssociatedLabelText(node), query) ||
                  isExactText(getAccessibleName(node), query),
              });
            }
          }
        }

        if (strategy === 'placeholder') {
          for (const node of uniqueCandidates(['input:not([type="hidden"])', 'textarea'])) {
            const placeholderText = normalizeText(node.getAttribute('placeholder'));
            if (placeholderText && matchesText(placeholderText, query)) {
              matches.push({ node, exact: isExactText(placeholderText, query) });
            }
          }
        }

        if (strategy === 'alt') {
          for (const node of uniqueCandidates(['[alt]'])) {
            const altText = normalizeText(node.getAttribute('alt'));
            if (altText && matchesText(altText, query)) {
              matches.push({ node, exact: isExactText(altText, query) });
            }
          }
        }

        if (strategy === 'title') {
          for (const node of getBroadTextCandidates()) {
            const titleText = normalizeText(node.getAttribute('title'));
            if (titleText && matchesText(titleText, query)) {
              matches.push({ node, exact: isExactText(titleText, query) });
            }
          }
        }

        if (strategy === 'test-id') {
          for (const node of uniqueCandidates(['[data-testid]'])) {
            const testId = normalizeText(node.getAttribute('data-testid'));
            if (testId && matchesText(testId, query)) {
              matches.push({ node, exact: isExactText(testId, query) });
            }
          }
        }

        // 归一后的 actionable 节点序列供歧义判定、候选列表与 position 共用；归一必须幂等，
        // toTargetDescriptor 里再次 pickActionableNode 不会再改变目标。
        const actionableMatches = dedupeByActionableNode(matches);
        matches.length = 0;
        matches.push(...actionableMatches);

        // 写操作在多个候选里优先采用唯一的精确匹配：包含匹配只是退路，
        // 当只有一个候选与查询完全相等时它显然就是调用方要的目标，不必再让调用方
        // 先 locate 或手填 position。保留多个 exact 时仍按歧义处理，绝不猜。
        if (requireUnique && matches.length > 1) {
          const exactMatches = matches.filter((candidate) => candidate.exact);
          if (exactMatches.length === 1) {
            matches.length = 0;
            matches.push(exactMatches[0]);
          }
        }
        if (requireUnique && matches.length > 1) {
          return { found: false, code: 'AMBIGUOUS_TARGET',
            reason: 'Multiple targets matched (' + matches.length + ').',
            candidates: matches.slice(0, 10).map((candidate) => ({
              ...toTargetDescriptor(candidate.node),
              exact: candidate.exact,
            })),
          };
        }
        if (candidatesCount > 0) {
          const sorted = matches.slice().sort((a, b) => rankMatch(a) - rankMatch(b));
          const deduped = dedupeNestedCandidates(sorted);
          return {
            found: true,
            pageEpoch,
            ...(withinSelectors.length > 0 ? { within: withinSelectors } : {}),
            ...shadowDiagnostics(),
            empty: deduped.length === 0,
            ...(deduped.length === 0 ? { emptyReason: 'NO_MATCH' } : {}),
            candidates: deduped
              .slice(0, candidatesCount)
              .map((candidate) => toTargetDescriptor(candidate.node)),
          };
        }

        let selected = null;
        if (matches.length > 0) {
          if (position === 'last') {
            selected = matches[matches.length - 1].node;
          } else if (position === 'first') {
            // findSemanticTarget 把缺省 position 归一为 first；多候选时优先中心可点的活跃分支，
            // 无命中或同分时按原 DOM 顺序（稳定）。显式 position 由 handlers/find.ts 归一为
            // nth=N，仍严格按 DOM 顺序序列取值。
            selected = pickDefaultMatch(matches).node;
          } else {
            const nthIndex = position.startsWith('nth=') ? Number(position.slice(4)) : NaN;
            if (!Number.isInteger(nthIndex) || nthIndex < 1 || nthIndex > matches.length) {
              return {
                found: false,
                code: 'INVALID_COMMAND_ARGS',
                details: {
                  field: 'position',
                  received: position,
                  expected: matches.length > 0 ? 'nth=1..nth=' + matches.length : 'first|last',
                },
                reason:
                  'nth position out of range: ' +
                  position +
                  ' (only ' +
                  matches.length +
                  (matches.length === 1 ? ' match' : ' matches') +
                  ' found)',
              };
            }
            selected = matches[nthIndex - 1].node;
          }
        }

        if (!selected) {
          return {
            found: false,
            ...shadowDiagnostics(),
            reason:
              strategy === 'role'
                ? 'no role match found: ' + role + (name ? ' (' + name + ')' : '')
                : 'no ' + strategy + ' match found: ' + query,
          };
        }

        // 大 DOM 的名称索引与匹配完成后，让渲染和 CDP 回执先于下一次命令得到调度。
        await yieldToBrowser();
        const selectedDescriptor = toTargetDescriptor(selected);
        const containerWarning =
          strategy === 'text'
            ? describeContainerMatchWarning(pickActionableNode(selected) || selected)
            : {};
        return {
          found: true,
          pageEpoch,
          ...(withinSelectors.length > 0 ? { within: withinSelectors } : {}),
          ...shadowDiagnostics(),
          match: { ...selectedDescriptor, ...containerWarning },
        };
      })()`
}
