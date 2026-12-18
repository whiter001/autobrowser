import { ANT_TREE_NODE_SELECTOR } from './page-observe-helpers.js'
import { PAGE_CONTEXT_HELPERS_SOURCE } from './page-script-sources.js'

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

${PAGE_CONTEXT_HELPERS_SOURCE}

        // 隐藏或冻结标签页可能不再执行宏任务，等待 timer 会让 CDP awaitPromise 永久挂起。
        const yieldToBrowser = () => document.hidden
          ? Promise.resolve()
          : new Promise(resolve => setTimeout(resolve, 0));
        const scope = targetRootSelector ? deepQuerySelector(document, targetRootSelector) : document;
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
        const isPassword = (node) => node instanceof HTMLInputElement && node.type.toLowerCase() === 'password';
        // 密码值不参与名称兜底、文本或签名；保留显式可访问名称以便定位。
        const readValue = (node) => !isPassword(node) && typeof node.value === 'string' ? node.value : null;
        const readText = (node) => isPassword(node) ? '' : collapseWhitespace(bounded(node.innerText || node.textContent || '', 2048));
        const getAssociatedLabel = (node) => {
          const label = nameIndex.lookupLabel(node, node.id);
          return label ? readText(label) : '';
        };
        const getAriaLabelledByText = (node) => splitWhitespaceTokens(node.getAttribute('aria-labelledby'))
          .map((id) => nameIndex.lookupId(node, id)).filter(Boolean).map(readText).filter(Boolean).join(' ');

        const inferRole = (node) => {
          const explicitRole = node.getAttribute('role');
          if (explicitRole) {
            return explicitRole;
          }

          if (node.matches(antTreeNodeSelector)) return 'treeitem';

          const tagName = node.tagName.toLowerCase();
          if (tagName === 'a' && node.getAttribute('href')) return 'link';
          if (tagName === 'button') return 'button';
          if (tagName === 'select') return 'combobox';
          if (tagName === 'textarea') return 'textbox';
          if (tagName === 'summary') return 'button';
          if (tagName === 'input') {
            const inputType = (node.getAttribute('type') || 'text').toLowerCase();
            if (['button', 'submit', 'reset'].includes(inputType)) return 'button';
            if (inputType === 'checkbox') return 'checkbox';
            if (inputType === 'radio') return 'radio';
            return 'textbox';
          }

          return null;
        };

        const names = new Map();
        const getName = (node) => {
          if (!names.has(node)) names.set(node,
            node.getAttribute('aria-label')?.trim() || getAriaLabelledByText(node) ||
            getAssociatedLabel(node) || node.getAttribute('alt')?.trim() ||
            node.getAttribute('title')?.trim() || node.getAttribute('placeholder')?.trim() ||
            readValue(node)?.trim() || readText(node));
          return names.get(node);
        };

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
        ];

        // 合并成单个选择器，一次遍历取齐全部候选（deepQuerySelectorAll 内部已去重）
        const actionableSelector = selectors.join(',');
        const candidates = deepQuerySelectorAll(scope, actionableSelector);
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
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' ||
              style.visibility === 'hidden' || Number(style.opacity || '1') === 0) continue;
          const role = inferRole(element);
          if (roles.length > 0 && (!role || !roles.includes(role))) continue;
          selectedElements.push({ element, rect, role });
        }
        const selectedFrames = [];
        for (const frame of deepQuerySelectorAll(scope, 'iframe')) {
          if (!(frame instanceof HTMLIFrameElement)) continue;
          const rect = frame.getBoundingClientRect(), style = getComputedStyle(frame);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' ||
              style.visibility === 'hidden' || Number(style.opacity || '1') === 0) continue;
          selectedFrames.push({ frame, rect });
        }
        await yieldToBrowser();
        // 第二趟批量分配 ref，再用已读 rect 构造条目。
        const elementIndexes = computeStableRefIndexes(deepQuerySelectorAll(document, '[' + refAttribute + ']'),
          selectedElements.map(({ element }) => element), refAttribute, 'e', parsePageContextElementRefIndex, observation.highWater);
        for (const { element, rect, role } of selectedElements) {
          const index = elementIndexes.get(element);
          const item = {
            ref: '@e' + index + '#p' + pageEpoch,
            tag: bounded(element.tagName.toLowerCase()), role: role ? bounded(role) : null,
            text: bounded(readText(element), 240), name: bounded(getName(element), 240),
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
        computeStableRefIndexes(deepQuerySelectorAll(document, '[' + frameAttribute + ']'), [],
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
        for (const node of deepQuerySelectorAll(scope, 'h1,h2,h3')) {
          if (!append(result.headings, toNodeSummary(node), 20)) break;
        }
        for (const node of deepQuerySelectorAll(scope, "button,[role='button'],input[type='button'],input[type='submit']")) {
          if (!append(result.buttons, toNodeSummary(node), 20)) break;
        }
        const removedRefs = sameDocument ? previousSignatures.map((s) => s.split('~')[0]).filter((ref) => !currentRefs.has(ref)) : [];
        Object.assign(result, { signatures: [...signatures, ...retained].slice(0, 1000) });
        if (changedMode) Object.assign(result, { unchangedCount, full: !sameDocument, removedRefs });
        if (truncated || fieldsTruncated) Object.assign(result, {
          truncated: true, totalElements, returnedElements: result.elements.length,
          suggestedAction: 'Narrow snapshot with selector/roles; use changed:true for undisclosed elements.',
        });
        // 大 DOM 的多趟遍历之间主动让出事件循环，避免渲染与 CDP 回执被连续计算饿死。
        await yieldToBrowser();
        return truncateSnapshotToByteLimit(result, ${params.maxJsonBytes});
      })()`
}
