import { ANT_TREE_NODE_SELECTOR } from './page-observe-helpers.js'
import { getPageContextHelpersSource, getPageRoleNameHelperSource } from './page-script-sources.js'

export interface SnapshotExpressionParams {
  refAttribute: string
  frameAttribute: string
  frameRefPrefix: string
  pageEpoch: number
  resolvedTargetSelector: string | null
  roles: string[]
  changedMode: boolean
  previousSignatures: string[]
  cachedDocumentId: string | null
  maxElements: number
  maxJsonBytes: number
}

/** 构造页面快照的页面内脚本：只做参数插值，脚本本体不依赖任何闭包状态。 */
export function buildSnapshotExpression(params: SnapshotExpressionParams): string {
  return `(async () => {
        const refAttribute = ${JSON.stringify(params.refAttribute)};
        const frameAttribute = ${JSON.stringify(params.frameAttribute)};
        const frameRefPrefix = ${JSON.stringify(params.frameRefPrefix)};
        const pageEpoch = ${params.pageEpoch};
        const targetRootSelector = ${JSON.stringify(params.resolvedTargetSelector)};
        const roles = ${JSON.stringify(params.roles)};
        const changedMode = ${params.changedMode};
        const antTreeNodeSelector = ${JSON.stringify(ANT_TREE_NODE_SELECTOR)};
        const previousSignatures = ${JSON.stringify(params.previousSignatures)};

${getPageContextHelpersSource()}

${getPageRoleNameHelperSource()}

        // 隐藏或冻结标签页可能不再执行宏任务，等待 timer 会让 CDP awaitPromise 永久挂起。
        const yieldToBrowser = () => document.hidden
          ? Promise.resolve()
          : new Promise(resolve => setTimeout(resolve, 0));
        const selectors = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          'summary',
          '[role]',
          '[tabindex]:not([tabindex="-1"])',
          antTreeNodeSelector,
          // 常见组件下拉选项没有显式 role，加入窄候选选择器后 inferRole 才能按 option 推断；
          // 用标签限定避免残缺 DOM 桩把裸类选择器误判为全匹配。
          'li.el-select-dropdown__item',
          'div.ant-select-item-option',
        ];
        // 合并成单个选择器，候选与 frame 共用同一次收集：两者之间原本没有 await，
        // 只有布局/属性读取，DOM 时点等价。
        const actionableSelector = selectors.join(',');
        // 仅在多匹配目标容器需要探测空壳时使用：inferRole 不依赖名称索引，给空索引即可，
        // 避免在真正选中 scope 之前构建名称索引与 resolver。
        const probeResolver = createRoleNameResolver({
          nameIndex: { lookupId: () => null, lookupLabel: () => null },
          antTreeNodeSelector,
          normalizeAttribute: (value) => (value == null ? '' : String(value).trim()),
          includeNativeLabels: false,
        });
        // 判断某个候选容器是否至少能采到 1 个可交互元素：只读可见性与 role，不写 ref、不改观察状态。
        const scopeHasSelectedElements = (candidateScope) => {
          const probeNodes = deepQuerySelectorAll(candidateScope, actionableSelector);
          if (candidateScope instanceof HTMLElement && candidateScope.matches(actionableSelector)) {
            probeNodes.unshift(candidateScope);
          }
          for (const node of probeNodes) {
            if (!(node instanceof HTMLElement)) continue;
            if (!isPageContextVisible(node)) continue;
            const role = probeResolver.inferRole(node);
            if (roles.length > 0 && (!role || !roles.includes(role))) continue;
            return true;
          }
          return false;
        };
        let scope = document;
        let targetMatchedCount = 0;
        let targetVisibleCount = 0;
        let targetMergedFromFallback = false;
        if (targetRootSelector) {
          const targetMatches = deepQuerySelectorAll(document, targetRootSelector);
          targetMatchedCount = targetMatches.length;
          targetVisibleCount = targetMatches.filter(isPageContextVisible).length;
          // 关闭过渡中的旧弹窗与隐藏模板常与新弹窗同时命中同一选择器，优先取第一个可见子树
          scope = targetMatches.find(isPageContextVisible) || targetMatches[0] || null;
          // 第一个可见匹配可能是空壳容器（例如内容还没渲染的 .el-main）；多匹配且默认容器
          // 采不到任何可交互元素时，回退到第一个能产出元素的可见容器，避免返回空 elements。
          if (scope && targetMatches.length > 1 && !scopeHasSelectedElements(scope)) {
            const fallbackScope = targetMatches.find(
              (match) => match !== scope && isPageContextVisible(match) && scopeHasSelectedElements(match),
            );
            if (fallbackScope) {
              scope = fallbackScope;
              targetMergedFromFallback = true;
            }
          }
        }
        if (!scope) {
          return { found: false, pageEpoch };
        }

        const observation = getPageObservationState(document, pageEpoch);
        const documentId = observation.id;
        const sameDocument = documentId === ${JSON.stringify(params.cachedDocumentId)};
        const previousSet = new Set(sameDocument ? previousSignatures : []);
        const shadowTraversal = deepCollectElementsWithStats(scope);
        const deepElements = shadowTraversal.elements;
        const shadowStats = shadowTraversal.stats;
        const nodeLimit = normalizeMaxNodes();
        const matchesDeepSelector = (node, selector) =>
          typeof node.matches === 'function' && node.matches(selector);
        // 分阶段刷新：初始收集只服务名称索引与影子诊断，后续每个消费者在自己的时点
        // 重新收集，保证与旧的 deepQuerySelectorAll 路径读到同一时刻的 DOM。
        // 收集被节点上限截断时返回 null，该消费者回退旧的完整查询；
        // 截断一旦出现就是粘滞的：后续阶段直接用旧查询，不再做无效收集。
        let forceDeepQuery = deepElements.length >= nodeLimit;
        const collectFresh = (root) => {
          if (forceDeepQuery) return null;
          const collected = deepCollectElements(root);
          if (collected.length >= nodeLimit) {
            forceDeepQuery = true;
            return null;
          }
          return collected;
        };
        await yieldToBrowser();
        // 传入遍历根：scope 为 document 时名称索引覆盖整棵树，未命中即确定负结果。
        const nameIndex = createPageNameIndex(deepElements, scope);
        await yieldToBrowser();
        let fieldsTruncated = false;
        const bounded = (value, limit = 1024) => {
          const text = String(value ?? '');
          const result = boundPageText(text, limit);
          if (result.length < text.length) fieldsTruncated = true;
          return result;
        };
        const {
          isPassword,
          readValue,
          readText,
          getAccessibleName,
          inferRole,
        } = createRoleNameResolver({
          nameIndex,
          antTreeNodeSelector,
          // 属性只 trim、文本折叠前按 2048 字节截断、不合并原生 node.labels：
          // 保持 snapshot 既有名称/文本输出，本波只统一显式 role 归一化。
          normalizeAttribute: (value) => (value == null ? '' : String(value).trim()),
          limitText: (text) => bounded(text, 2048),
          includeNativeLabels: false,
        });

        const toNodeSummary = (node) => ({
          tag: bounded(node.tagName),
          text: bounded(readText(node), 120),
          id: bounded(node.id) || null,
          className: typeof node.className === "string" ? bounded(node.className) : null,
          ref: node.getAttribute(refAttribute)
            ? '@' + bounded(node.getAttribute(refAttribute), 100) + '#p' + pageEpoch
            : null,
        });

        // 元素/frame 的 document/epoch 高水位与 find 共用；删除节点不回收编号，
        // 子树和角色过滤不清理其它节点的 ref，也不会降低高水位。

        const sharedNodes = collectFresh(scope);
        const candidates = sharedNodes
          ? sharedNodes.filter((node) => matchesDeepSelector(node, actionableSelector))
          : deepQuerySelectorAll(scope, actionableSelector);
        // Element.querySelectorAll 不含根自身，子树根命中选择器时补进候选
        if (scope instanceof HTMLElement && scope.matches(actionableSelector)) {
          candidates.unshift(scope);
        }

        const encoder = new TextEncoder();
        const size = (value) => encoder.encode(JSON.stringify(value)).length;
        // 输出预留 80KB 给内部签名、删除项与截断诊断；每个条目仅序列化一次计费。
        const result = {
          pageEpoch, documentId,
          title: bounded(document.title), url: bounded(location.href),
          readyState: bounded(document.readyState),
          text: bounded(scope === document ? document.body?.innerText || '' : isPassword(scope) ? '' : scope.innerText || '', 5000),
          // 诊断字段只在确实遇到 shadow root 时出现，避免每次快照都改变输出形状。
          ...(shadowStats.shadowRootsVisited > 0 ? { shadowRootsVisited: shadowStats.shadowRootsVisited } : {}),
          ...(shadowStats.unvisitedShadowRoots > 0 ? { unvisitedShadowRoots: shadowStats.unvisitedShadowRoots } : {}),
          // 目标子树元数据只在带 --target 时出现，普通整页快照不改变输出形状。
          ...(targetRootSelector ? {
            targetMatchedCount,
            targetVisibleCount,
            targetAmbiguous: targetMatchedCount > 1,
            ...(targetMergedFromFallback ? { targetMergedFromFallback: true } : {}),
          } : {}),
          elements: [], frames: [], headings: [], buttons: [],
        };
        let remaining = 120000 - size(result);
        let truncated = false;
        const append = (list, item, limit) => {
          const cost = size(item) + 1;
          if (list.length >= limit || cost > remaining) { truncated = true; return false; }
          list.push(item); remaining -= cost; return true;
        };
        const signatureOf = (item) => {
          const text = JSON.stringify(item);
          let a = 2166136261, b = 5381;
          for (let i = 0; i < text.length; i++) {
            a = Math.imul(a ^ text.charCodeAt(i), 16777619);
            b = Math.imul(b, 33) ^ text.charCodeAt(i);
          }
          return item.ref + '~' + (a >>> 0).toString(16) + ':' + (b >>> 0).toString(16);
        };
        const signatures = [];
        const retained = [];
        const currentRefs = new Set();
        let totalElements = 0, unchangedCount = 0;
        // 第一趟集中读布局（含 frame）；ref 属性可能被页面 CSS 使用，不能逐节点读写交错。
        const selectedElements = [];
        for (const element of candidates) {
          if (!(element instanceof HTMLElement)) continue;
          if (!isPageContextVisible(element)) continue;
          const rect = element.getBoundingClientRect();
          const role = inferRole(element);
          if (roles.length > 0 && (!role || !roles.includes(role))) continue;
          selectedElements.push({ element, rect, role });
        }
        const selectedFrames = [];
        const frameNodes = sharedNodes
          ? sharedNodes.filter((node) => matchesDeepSelector(node, 'iframe'))
          : deepQuerySelectorAll(scope, 'iframe');
        for (const frame of frameNodes) {
          if (!(frame instanceof HTMLIFrameElement)) continue;
          if (!isPageContextVisible(frame)) continue;
          const rect = frame.getBoundingClientRect();
          selectedFrames.push({ frame, rect });
        }
        await yieldToBrowser();
        // 第二趟批量分配 ref，再用已读 rect 构造条目。
        // scope 覆盖整页时在此时点重新收集 ref 载体；子树仍按旧路径扫描整个 document。
        const elementScopeNodes = scope === document ? collectFresh(scope) : null;
        const elementRefNodes = elementScopeNodes
          ? elementScopeNodes.filter((node) => matchesDeepSelector(node, '[' + refAttribute + ']'))
          : deepQuerySelectorAll(document, '[' + refAttribute + ']');
        const elementIndexes = computeStableRefIndexes(elementRefNodes,
          selectedElements.map(({ element }) => element), refAttribute, 'e', parsePageContextElementRefIndex, observation.highWater);
        for (const { element, rect, role } of selectedElements) {
          const index = elementIndexes.get(element);
          const item = {
            ref: '@e' + index + '#p' + pageEpoch,
            tag: bounded(element.tagName.toLowerCase()), role: role ? bounded(role) : null,
            text: bounded(readText(element), 240), name: bounded(getAccessibleName(element), 240),
            value: readValue(element) === null ? null : bounded(readValue(element)),
            placeholder: bounded(element.getAttribute('placeholder')) || null,
            type: element instanceof HTMLInputElement ? bounded(element.type || 'text') : null,
            href: element instanceof HTMLAnchorElement ? bounded(element.href) || null : null,
            disabled: 'disabled' in element ? Boolean(element.disabled) : false,
            checked: 'checked' in element ? Boolean(element.checked) : null,
            x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2),
            width: Math.round(rect.width), height: Math.round(rect.height),
          };
          totalElements++;
          currentRefs.add(item.ref);
          const signature = signatureOf(item);
          if (changedMode && previousSet.has(signature)) {
            unchangedCount++;
            if (retained.length < 1000) retained.push(signature);
          } else if (append(result.elements, item, ${params.maxElements})) signatures.push(signature);
          if (totalElements % 25 === 0) await yieldToBrowser();
        }
        const parseFrameRefIndex = (value) => {
          const match = /^f(\\d+)$/.exec(String(value || '').trim());
          return match ? Number(match[1]) : null;
        };
        // 元素循环结束后重新收集 frame ref 载体（scope 覆盖整页时）；子树仍扫描全 document。
        const frameScopeNodes = scope === document ? collectFresh(scope) : null;
        const frameRefNodes = frameScopeNodes
          ? frameScopeNodes.filter((node) => matchesDeepSelector(node, '[' + frameAttribute + ']'))
          : deepQuerySelectorAll(document, '[' + frameAttribute + ']');
        computeStableRefIndexes(frameRefNodes, [],
          frameAttribute, 'f', parseFrameRefIndex, observation.highWater);
        for (const { frame, rect } of selectedFrames) {
          const index = computeStableRefIndexes([], [frame], frameAttribute, 'f',
            parseFrameRefIndex, observation.highWater).get(frame);
          if (!append(result.frames, {
            ref: frameRefPrefix + index + '#p' + pageEpoch,
            name: bounded(frame.name) || null, title: bounded(frame.title) || null,
            src: bounded(frame.src || frame.getAttribute('src')) || null,
            x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2),
            width: Math.round(rect.width), height: Math.round(rect.height),
          }, ${params.maxElements})) break;
        }
        // frame ref 属性写入会触发 attributeChangedCallback 等同步 DOM 变化，
        // 摘要必须在写入之后重新收集，才能与旧查询时点一致。
        const summaryNodes = collectFresh(scope);
        const headingNodes = summaryNodes
          ? summaryNodes.filter((node) => matchesDeepSelector(node, 'h1,h2,h3'))
          : deepQuerySelectorAll(scope, 'h1,h2,h3');
        for (const node of headingNodes) {
          if (!append(result.headings, toNodeSummary(node), 20)) break;
        }
        const buttonNodes = summaryNodes
          ? summaryNodes.filter((node) => matchesDeepSelector(node, "button,[role='button'],input[type='button'],input[type='submit']"))
          : deepQuerySelectorAll(scope, "button,[role='button'],input[type='button'],input[type='submit']");
        for (const node of buttonNodes) {
          if (!append(result.buttons, toNodeSummary(node), 20)) break;
        }
        const removedRefs = sameDocument ? previousSignatures.map((s) => s.split('~')[0]).filter((ref) => !currentRefs.has(ref)) : [];
        Object.assign(result, { signatures: [...signatures, ...retained].slice(0, 1000) });
        if (changedMode) Object.assign(result, { unchangedCount, full: !sameDocument, removedRefs });
        if (truncated || fieldsTruncated) Object.assign(result, {
          truncated: true, totalElements, returnedElements: result.elements.length,
          suggestedAction: 'Narrow snapshot with selector/roles; use changed:true for undisclosed elements.',
        });
        // 目标子树为空时给出可观测原因与下一步建议（不放宽可见性判定）：
        // fade/transition 期间祖先 opacity:0 会让所有后代被过滤，盲目重试只会拿到同样的空结果。
        if (targetRootSelector && selectedElements.length === 0) {
          const emptyReason = targetVisibleCount === 0 ? 'TARGET_NOT_VISIBLE' : 'NO_MATCHING_ELEMENTS';
          const emptyHint = targetVisibleCount === 0
            ? 'Target matched ' + targetMatchedCount + ' container(s) but none is currently visible (fade/transition or display:none); do not blindly retry: wait or retry shortly, or use find auto-wait / a more specific visible container selector.'
            : targetMatchedCount > 1
              ? 'Target matched ' + targetMatchedCount + ' containers but no interactive elements were collected; narrow with a more specific CSS selector, an @eN ref, or --role.'
              : 'Target container is visible but contains no interactive elements for the current selector/role filter; try a broader --role or a different selector.';
          const warnings = [];
          if (targetMergedFromFallback) {
            warnings.push('Target matched ' + targetMatchedCount + ' elements; first visible match had no snapshot elements, used another visible match instead.');
          }
          warnings.push(emptyHint);
          result.emptyReason = emptyReason;
          result.warnings = warnings;
          if (!result.suggestedAction) result.suggestedAction = emptyHint;
        } else if (targetRootSelector && targetMergedFromFallback) {
          result.warnings = ['Target matched ' + targetMatchedCount + ' elements; first visible match had no snapshot elements, used another visible match instead.'];
        }
        // 大 DOM 的多趟遍历之间主动让出事件循环，避免渲染与 CDP 回执被连续计算饿死。
        await yieldToBrowser();
        return truncateSnapshotToByteLimit(result, ${params.maxJsonBytes});
      })()`
}
