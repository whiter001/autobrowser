import { resolveAgentFrameSelector } from '../../src/core/agent-handles.js'
import { isRecord } from '../../src/core/record.js'
import { toTextValue } from '../../src/core/text.js'
import { CLICK_DEFAULT_TIMEOUT_MS } from '../../src/core/timeouts.js'
import {
  assertFreshFrameRef,
  getOrCreateTabHandle,
  getPageEpoch,
  resolveEffectiveFrameSelector,
  withFrameSelectorOptions,
} from './targeting.js'
import { createCodedError } from './errors.js'
import type { CommandExecutionContext } from './command-queue.js'
import type { ErrorWithCode, ExtensionState, FrameSelector, TabInput } from './types.js'
import type { ElementActionResult, ElementBox, PageInputContext } from './page-input-context.js'
import { createElementNotFoundError, getKeyboardKeyDescriptor } from './page-input-helpers.js'
import { MONACO_INPUT_HELPER_SOURCE } from './page-input-monaco.js'
import { isDeadlineExceeded } from './operation-context.js'
import type { createNavigationCommands } from './page-input-navigation.js'
import { detectNewTabAfterClick } from './page-input-new-tab.js'
import {
  buildDownloadBlockedSuggestion,
  buildDownloadExpectedAutoDownloadHint,
  createClickDownloadTracker,
  originFromUrl,
} from './click-download-tracker.js'
import {
  CLICK_DELIVERY_RELEASE_SETTLE_MS,
  CLICK_DELIVERY_SETTLE_MS,
  CLICK_READY_MAX_WAIT_MS,
  CLICK_READY_POLL_INTERVAL_MS,
  attachDeliveryToError,
  buildClickDeliveryCleanupSource,
  buildClickDeliveryProbeSource,
  buildClickDeliveryReportSource,
  buildClickReadinessSource,
  centersMatch,
  createClickDeliveryUnknownError,
  createClickNotDeliveredError,
  createClickNotReadyError,
  describeCdpError,
  normalizeProbeInstall,
  normalizeProbeReport,
  normalizeReadiness,
  rectStable,
  type ClickBlockerInfo,
  type ClickDeliveryProbeInstallResult,
  type ClickDeliveryProbeReport,
  type ClickDeliverySummary,
  type ClickDeliverySuccess,
  type ClickReadinessResult,
  type ClickRect,
} from './page-input-click-delivery.js'

export {
  findNewTabOpenedBy,
  NEW_TAB_FOLLOW_WAIT_MS,
  NEW_TAB_MAX_RECORDS,
  NEW_TAB_WINDOW_MS,
  pruneRecentlyCreatedTabs,
  recordCreatedTab,
} from './page-input-new-tab.js'

// 鼠标相关命令：坐标测量、点击/双击/悬停、拖拽、坐标移动与拖放数据投递。
// 坐标测量与导航等待都来自共享的 navigation 模块，避免重复实现

// Ant Design Select 在普通 DOM click 之后要等框架再渲染一拍才把展开态写回 DOM；
// 这条受限恢复只等这一个渲染拍，不参与其它点击路径。
const ANT_SELECT_SETTLE_MS = 100

// Ant Select 没有公共的展开态 API，页面上能读到的事实只有包裹层的 ant-select-open
// 和输入/触发器的 aria-expanded。DOM 回退脚本与后续重查共用这段判定，避免两处
// 对"是否已展开"的口径不一致。
const ANT_SELECT_PROBE_SOURCE = `
  function findAntSelectRoot(node) {
    return node && typeof node.closest === 'function' ? node.closest('.ant-select') : null;
  }

  function isAntSelectOpen(root, node) {
    if (!root) return false;
    if (root.classList && root.classList.contains('ant-select-open')) return true;
    if (node && typeof node.getAttribute === 'function' && node.getAttribute('aria-expanded') === 'true') return true;
    // 某些主题只把展开态写在内部触发器上，包裹层没有 ant-select-open
    return !!(typeof root.querySelector === 'function' && root.querySelector('[aria-expanded="true"]'));
  }
`

// DOM 回退前的可点性检查：目标必须仍是元素、未被禁用、样式可见，且矩形内的采样点
// 在视口内并被深度 elementFromPoint（逐层进入 open shadow root）命中目标自身或后代。被遮罩/弹层挡住、离屏或
// 零尺寸时不再执行 node.click() 冒充成功，而是回传 blocked 让上层抛结构化错误。
// 这段源码会被插值进页面模板字符串执行，必须自包含：只引用函数入参、局部变量与页面
// 全局（document/window），不能引用模块作用域变量；缺少 elementFromPoint /
// getComputedStyle / innerWidth 的假 DOM（测试替身或旧文档）按不可验证跳过，保持兼容。
const DOM_CLICK_PRECHECK_SOURCE = `
  function describeClickBlocker(value) {
    if (!value) return null;
    const tag = typeof value.tagName === 'string'
      ? value.tagName.toLowerCase()
      : String(value.nodeName || '').toLowerCase();
    const className = typeof value.className === 'string'
      ? value.className.trim().split(/\\s+/).slice(0, 3).join(' ')
      : '';
    const text = typeof value.textContent === 'string'
      ? value.textContent.replace(/\\s+/g, ' ').trim().slice(0, 80)
      : '';
    return { tag, id: value.id || null, className: className || null, text: text || null };
  }

  function deepShadowHit(doc, x, y) {
    let hit = null;
    try { hit = doc.elementFromPoint(x, y); } catch (error) { return null; }
    // doc.elementFromPoint 对 shadow 内部目标会 retarget 成 host，必须借 shadowRoot.elementFromPoint 下探
    for (let depth = 0; hit && depth < 25; depth += 1) {
      const shadow = hit.shadowRoot;
      if (!shadow || typeof shadow.elementFromPoint !== 'function') break;
      let next = null;
      try { next = shadow.elementFromPoint(x, y); } catch (error) { break; }
      if (!next || next === hit) break;
      hit = next;
    }
    return hit;
  }

  function clickHitReachesTarget(start, target) {
    let current = start;
    for (let depth = 0; current && depth < 50; depth += 1) {
      if (current === target) return true;
      if (typeof target.contains === 'function' && target.contains(current)) return true;
      const root = typeof current.getRootNode === 'function' ? current.getRootNode() : null;
      if (root && root.host) {
        current = root.host;
        continue;
      }
      current = current.parentNode || null;
    }
    return false;
  }

  function checkDomClickTarget(node) {
    // 真浏览器里 deepQuerySelector 只会返回 Element（nodeType===1）；测试替身可能省略 nodeType，按未知跳过
    if (!node || (typeof node.nodeType === 'number' && node.nodeType !== 1)) return { reason: 'not_element' };
    if (node.isConnected === false) return { reason: 'detached' };
    if (node.disabled === true || node.inert === true) return { reason: 'disabled' };
    if (typeof node.getAttribute === 'function') {
      if (node.getAttribute('disabled') !== null) return { reason: 'disabled' };
      if (node.getAttribute('aria-disabled') === 'true') return { reason: 'disabled' };
    }
    if (typeof node.closest === 'function' && node.closest('[inert], [aria-disabled="true"], fieldset[disabled]')) {
      return { reason: 'disabled' };
    }
    const doc = node.ownerDocument || (typeof document === 'undefined' ? null : document);
    if (!doc) return { reason: 'detached' };
    const view = doc.defaultView || (typeof window === 'undefined' ? null : window);
    // opacity 不继承到 computed style，必须沿祖先链逐级检查 display/visibility/opacity
    for (let current = node; current; ) {
      const style = view && typeof view.getComputedStyle === 'function'
        ? view.getComputedStyle(current)
        : null;
      if (style) {
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          Number(style.opacity || '1') === 0
        ) {
          return { reason: 'not_visible' };
        }
      }
      let parent = current.parentElement || null;
      if (!parent && typeof current.getRootNode === 'function') {
        const root = current.getRootNode();
        parent = root && root.host ? root.host : null;
      }
      current = parent;
    }
    const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return { reason: 'not_visible' };
    const viewportWidth = view && typeof view.innerWidth === 'number' ? view.innerWidth : 0;
    const viewportHeight = view && typeof view.innerHeight === 'number' ? view.innerHeight : 0;
    const inViewport = (x, y) => viewportWidth > 0 && viewportHeight > 0
      ? x >= 0 && y >= 0 && x <= viewportWidth && y <= viewportHeight
      : true;
    // 中心与 25%/75% 交叉采样：贴边弹层只挡住中心时，其余命中目标的点仍算可点，减少误杀
    const sampleXs = [
      rect.left + rect.width / 2,
      rect.left + rect.width * 0.25,
      rect.left + rect.width * 0.75,
    ];
    const sampleYs = [
      rect.top + rect.height / 2,
      rect.top + rect.height * 0.25,
      rect.top + rect.height * 0.75,
    ];
    if (typeof doc.elementFromPoint !== 'function') {
      return inViewport(sampleXs[0], sampleYs[0]) ? null : { reason: 'out_of_view' };
    }
    let sawInViewport = false;
    let sawHit = false;
    let blocker = null;
    for (const x of sampleXs) {
      for (const y of sampleYs) {
        if (!inViewport(x, y)) continue;
        sawInViewport = true;
        const hit = deepShadowHit(doc, x, y);
        if (!hit) continue;
        sawHit = true;
        if (hit === node || clickHitReachesTarget(hit, node)) return null;
        if (!blocker) blocker = describeClickBlocker(hit);
      }
    }
    if (!sawInViewport || !sawHit) return { reason: 'out_of_view' };
    return { reason: 'obstructed', blocker };
  }
`

// DOM 回退点击的合成事件序列：node.click() 只派发 click，不移动焦点也不派发 pointer/mouse 按下，
// 而 antd（rc-picker 日期输入框等）靠 focus/mousedown 才展开面板或提交受控更新，仅 click() 打不开。
// 可聚焦目标先 focus（preventScroll 避免页面被滚走），再按真实鼠标顺序派发
// pointerdown/mousedown/pointerup/mouseup，最后才调用 node.click()。
// 与 DOM_CLICK_PRECHECK_SOURCE 一样会被插值进页面模板字符串执行：只能引用入参、局部变量与
// 页面全局（document/window），并逐项降级缺失的 DOM 能力（测试替身没有 PointerEvent/dispatchEvent），
// 保证单个事件构造或派发失败不影响后续 node.click()。
const DOM_FALLBACK_CLICK_SOURCE = `
  function dispatchDomFallbackClick(node) {
    if (!node || node.disabled === true || node.inert === true) return;
    try {
      if (typeof node.focus === 'function') node.focus({ preventScroll: true });
    } catch (error) {}
    if (typeof node.dispatchEvent !== 'function') return;
    let clientX = 0;
    let clientY = 0;
    try {
      if (typeof node.getBoundingClientRect === 'function') {
        const rect = node.getBoundingClientRect();
        if (rect) {
          clientX = rect.left + rect.width / 2;
          clientY = rect.top + rect.height / 2;
        }
      }
    } catch (error) {}
    const doc = node.ownerDocument || (typeof document === 'undefined' ? null : document);
    const view = (doc && doc.defaultView) || (typeof window === 'undefined' ? null : window);
    const PointerCtor = typeof PointerEvent === 'function'
      ? PointerEvent
      : (view && typeof view.PointerEvent === 'function' ? view.PointerEvent : null);
    const MouseCtor = typeof MouseEvent === 'function'
      ? MouseEvent
      : (view && typeof view.MouseEvent === 'function' ? view.MouseEvent : null);
    const EventCtor = typeof Event === 'function' ? Event : null;
    const Ctor = PointerCtor || MouseCtor;
    const init = {
      bubbles: true,
      composed: true,
      cancelable: true,
      view: view,
      button: 0,
      clientX: clientX,
      clientY: clientY
    };
    const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup'];
    for (const type of types) {
      try {
        let event = null;
        if (Ctor) {
          event = new Ctor(type, init);
        } else if (EventCtor) {
          // 没有 PointerEvent/MouseEvent 的环境（旧文档或测试替身）退回 Event 并补上坐标字段
          event = new EventCtor(type, init);
          try {
            Object.assign(event, { clientX: clientX, clientY: clientY, button: 0, view: view });
          } catch (error) {}
        }
        if (event) node.dispatchEvent(event);
      } catch (error) {}
    }
  }
`

function readClickBlocker(value: unknown): ClickBlockerInfo | null {
  if (!isRecord(value)) return null
  return {
    tag: typeof value.tag === 'string' ? value.tag : 'unknown',
    id: typeof value.id === 'string' ? value.id : null,
    className: typeof value.className === 'string' ? value.className : null,
    text: typeof value.text === 'string' ? value.text : null,
  }
}

/**
 * DOM 回退被可点性检查拦截时的结构化错误：不冒充成功，details.delivery 保持与
 * --verify-delivery 相同的证据形状（status/reason/events/blocker），并给出可操作建议。
 */
function createDomFallbackBlockedError(
  selector: string,
  code: 'CLICK_NOT_READY' | 'CLICK_NOT_DELIVERED',
  delivery: ClickDeliverySummary,
): ErrorWithCode {
  const notReady = code === 'CLICK_NOT_READY'
  const message = notReady
    ? `click target is not ready: ${selector}`
    : `click input was not delivered to the target: ${selector}`
  const blockerText = delivery.blocker
    ? ` details.delivery.blocker is the covering element (${delivery.blocker.tag}${delivery.blocker.id ? '#' + delivery.blocker.id : ''}).`
    : ''
  const suggestedAction =
    `The target center is covered by another element/overlay or is outside the clickable area (${delivery.reason}), so ` +
    `${notReady ? 'no mouse input was sent' : 'the CDP mouse event did not land on the target'} and the unreliable DOM node.click() fallback was skipped.` +
    blockerText +
    ' Narrow to the active branch with --within or a more precise ref, or scroll the target into view and retry; add --verify-delivery when trusted-input verification is needed.'
  return createCodedError(message, code, {
    details: { selector, delivery },
    suggestedAction,
  })
}

// 浏览器能在标签页/iframe 里直接内联渲染的响应类型：没有 Content-Disposition: attachment、
// 也没有 net::ERR_ABORTED（导航交给下载管理器）时，Document 200 只是页面内预览而不是下载。
// 只列明确可内联预览的 MIME；application/octet-stream、Office、epub/zip 等二进制仍按文件响应保留。
const INLINE_PREVIEW_MIME_PATTERN =
  /^(?:application\/(?:pdf|json|xml|javascript)|text\/(?:plain|xml|css|javascript)|(?:image|audio|video)\/[a-z0-9.+-]+)$/

function isInlinePreviewMime(mime: string): boolean {
  return INLINE_PREVIEW_MIME_PATTERN.test(mime)
}

function clickDownloadEvidence(
  state: ExtensionState,
  tabId: number,
  previousDownloads: Set<number>,
  previousRequests: Set<unknown>,
): Record<string, unknown> | null {
  const browserDownload = state.session.downloads
    .slice()
    .reverse()
    .find((item) => !previousDownloads.has(item.id))
  const fileResponse = state.network.requests
    .slice()
    .reverse()
    .find((request) => {
      if (previousRequests.has(request) || request.tabId !== tabId) return false
      const headers = Object.entries(request.responseHeaders || {}).map(([key, value]) => [
        key.toLowerCase(),
        toTextValue(value),
      ])
      // 有些记录只带 request.disposition，与 responseHeaders 的 content-disposition 等价处理
      const disposition =
        headers.find(([key]) => key === 'content-disposition')?.[1] ||
        toTextValue(request.disposition)
      const mime = toTextValue(request.responseMimeType).split(';')[0]?.trim().toLowerCase() ?? ''
      const attachment = /attachment/i.test(disposition)
      const aborted = request.errorText === 'net::ERR_ABORTED'
      // 内联 PDF（如 iframe 预览 previewFileById）以 Document 200 返回且无 attachment：
      // 它只是被页面渲染的文档，不是下载；只有 attachment / ERR_ABORTED 才证明文件响应。
      const downloadedDocument =
        request.resourceType === 'Document' &&
        Boolean(mime) &&
        !mime.includes('text/html') &&
        !mime.includes('application/xhtml') &&
        (aborted || (request.status === 200 && !isInlinePreviewMime(mime)))
      return attachment || downloadedDocument
    })
  if (!browserDownload && !fileResponse) return null

  return {
    downloadDetected: true,
    downloadState: browserDownload?.state || 'unknown',
    ...(browserDownload?.id !== undefined ? { browserDownloadId: browserDownload.id } : {}),
    ...(browserDownload?.filename ? { downloadPath: browserDownload.filename } : {}),
    ...(fileResponse?.url || browserDownload?.url
      ? { downloadUrl: fileResponse?.url || browserDownload?.url }
      : {}),
    suggestedAction: browserDownload
      ? "Run 'downloads list' for the browser download state; only state=complete with a filename proves a saved file."
      : "A file response was detected, but no browser download record was observed. Use 'download <url> <output-path>' to save explicitly, or check 'downloads list'; this click does not prove the file was saved.",
  }
}

/**
 * 创建指针类命令：鼠标移动、按下抬起、滚轮与拖拽。
 */
export function createPointerCommands(
  pageContext: PageInputContext,
  navigation: ReturnType<typeof createNavigationCommands>,
) {
  const {
    state,
    getTargetTab,
    resolveElementSelectorForTab,
    resolveFrameTarget,
    evaluateInTabContext,
    sendDebuggerCommand,
    sleep,
  } = pageContext
  const mousePositions = new Map<number, { x: number; y: number }>()
  // 下载观测 tracker 随命令域实例存在（不挂全局单例），避免不同实例/测试之间串扰
  const clickDownloadTracker = createClickDownloadTracker()

  // 坐标测量会滚动父页/iframe/目标元素，属于副作用，取消后不能再发
  async function getElementBox(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    scrollIntoView: boolean | 'none' = false,
    context?: CommandExecutionContext,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const effectiveFrame = resolveEffectiveFrameSelector(state, tab, frameSelector)
    const frameExpression = effectiveFrame
      ? `const root = deepQuerySelector(document, ${JSON.stringify(resolveAgentFrameSelector(effectiveFrame))});
         const frame = root && (root.tagName === 'IFRAME' ? root : deepQuerySelector(root, 'iframe'));
         if (!frame) throw new Error('frame not found');`
      : ''
    if (effectiveFrame) assertFreshFrameRef(state, tab.id, effectiveFrame)
    if (effectiveFrame && scrollIntoView !== 'none') {
      // 必须先滚动父页，否则屏幕外 iframe 的 CDP frame 解析可能命中错误位置。
      context?.throwIfCancelled()
      await evaluateInTabContext(
        tab.id,
        `(() => {
          ${frameExpression}
          frame.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        })()`,
        {
          frameSelector: 'top',
          ...(context !== undefined ? { commandContext: context } : {}),
        },
      )
    }
    context?.throwIfCancelled()
    const { value } = await evaluateInTabContext<ElementBox>(
      tab.id,
      `(() => {
        const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return null;
        ${scrollIntoView !== 'none' && (scrollIntoView || effectiveFrame) ? "node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });" : ''}
        const rect = node.getBoundingClientRect();
        ${scrollIntoView === true ? 'if (rect.width === 0 && rect.height === 0) return null;' : ''}
        return {
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          width: rect.width,
          height: rect.height,
          downloadHint: node.hasAttribute('download') || (typeof node.href === 'string' && /\\/dl(?:\\/|$)|\\.(epub|mobi|pdf|zip|rar|7z|mp3|mp4)(?:$|[?#])/i.test(node.href)),
          downloadUrl: typeof node.href === 'string' ? node.href : undefined
        };
      })()`,
      withFrameSelectorOptions(
        effectiveFrame || 'top',
        context !== undefined ? { commandContext: context } : {},
      ),
    )
    if (!value || !effectiveFrame) return value

    // 子页滚动可能连带移动父页；重新取 frame 位置，并补上内容视口的边框偏移。
    const frame = await resolveFrameTarget(tab.id, effectiveFrame)
    context?.throwIfCancelled()
    const { value: border } = await evaluateInTabContext<{ left: number; top: number }>(
      tab.id,
      `(() => {
        ${frameExpression}
        return { left: frame.clientLeft, top: frame.clientTop };
      })()`,
      {
        frameSelector: 'top',
        ...(context !== undefined ? { commandContext: context } : {}),
      },
    )
    if (!border) throw new Error(`frame not found: ${effectiveFrame}`)
    return { ...value, x: value.x + frame.left + border.left, y: value.y + frame.top + border.top }
  }

  async function dispatchMouseMove(
    tabId: number,
    box: ElementBox,
    context?: CommandExecutionContext,
  ): Promise<void> {
    // 先移动再按下，并显式维护 buttons 位掩码；部分 Chromium 会丢掉没有前置移动或按键状态的点击。
    context?.throwIfCancelled()
    await sendDebuggerCommand(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: box.x,
        y: box.y,
        button: 'none',
        buttons: 0,
        clickCount: 0,
        pointerType: 'mouse',
      },
      context,
    )
  }

  async function dispatchMousePress(
    tabId: number,
    box: ElementBox,
    clickCount: number,
    context?: CommandExecutionContext,
  ): Promise<void> {
    context?.throwIfCancelled()
    await sendDebuggerCommand(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: 1,
        clickCount,
        pointerType: 'mouse',
      },
      context,
    )
  }

  async function dispatchMouseRelease(
    tabId: number,
    box: ElementBox,
    clickCount: number,
  ): Promise<void> {
    // 释放不传 context：收尾动作必须发出，不能因为取消把按键状态留在页面里
    await sendDebuggerCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: 0,
      clickCount,
      pointerType: 'mouse',
    })
  }

  async function dispatchMouseClick(
    tabId: number,
    box: ElementBox,
    clickCount: number,
    context?: CommandExecutionContext,
  ): Promise<void> {
    await dispatchMouseMove(tabId, box, context)
    await dispatchMousePress(tabId, box, clickCount, context)
    await dispatchMouseRelease(tabId, box, clickCount)
  }

  async function observeClickTarget(
    tabId: number,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<void> {
    const { value } = await evaluateInTabContext<{ found: boolean }>(
      tabId,
      `(() => {
        const node = deepQuerySelector(document, ${JSON.stringify(selector)});
        if (!node) return { found: false };
        const key = Symbol.for('autobrowser.click.observation');
        const events = [];
        const types = ['mousedown', 'mouseup', 'click'];
        const listener = (event) => events.push(event.type);
        for (const type of types) node.addEventListener(type, listener, true);
        node[key] = {
          events,
          cleanup: () => {
            for (const type of types) node.removeEventListener(type, listener, true);
          },
        };
        return { found: true };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )
    if (!value?.found) throw createElementNotFoundError(selector)
  }

  async function finishObservedClick(
    tabId: number,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<{
    found: boolean
    events: string[]
    domClicked: boolean
    antSelect?: boolean
    selectOpen?: boolean
    domFallbackBlocked?: boolean
    blockerReason?: string
    blocker?: ClickBlockerInfo | null
  } | null> {
    const { value } = await evaluateInTabContext<{
      found: boolean
      events: string[]
      domClicked: boolean
      antSelect?: boolean
      selectOpen?: boolean
      domFallbackBlocked?: boolean
      blockerReason?: string
      blocker?: ClickBlockerInfo | null
    }>(
      tabId,
      `(() => {
        ${MONACO_INPUT_HELPER_SOURCE}
        ${ANT_SELECT_PROBE_SOURCE}
        ${DOM_CLICK_PRECHECK_SOURCE}
        ${DOM_FALLBACK_CLICK_SOURCE}
        const node = deepQuerySelector(document, ${JSON.stringify(selector)});
        if (!node) return { found: false, events: [], domClicked: false };
        const key = Symbol.for('autobrowser.click.observation');
        const observation = node[key];
        const events = observation ? [...observation.events] : [];
        if (observation) {
          observation.cleanup();
          delete node[key];
        }
        if (events.length > 0) return { found: true, events, domClicked: false };
        // CDP 鼠标事件没命中目标时先确认目标仍可点（未被遮罩/禁用/离屏）；不可点就不执行
        // node.click() 冒充成功，回传结构化原因由上层抛错。
        const blocked = checkDomClickTarget(node);
        if (blocked) {
          return {
            found: true,
            events,
            domClicked: false,
            domFallbackBlocked: true,
            blockerReason: blocked.reason,
            ...(blocked.blocker ? { blocker: blocked.blocker } : {})
          };
        }
        // node.click() 不会像真实鼠标点击那样移动焦点；Monaco 的隐藏输入不聚焦就收不到后续按键
        const monaco = findMonacoInput(node);
        if (monaco) focusMonacoInput(monaco);
        const antSelect = findAntSelectRoot(node);
        // 先补 focus + pointer/mouse 序列，让依赖 focus/mousedown 的受控组件（antd/rc-picker）正常响应
        dispatchDomFallbackClick(node);
        node.click();
        if (!antSelect) return { found: true, events, domClicked: true };
        // 回退脚本自己先把展开态读一遍：调用方据此决定是否还需要键盘补救
        return {
          found: true,
          events,
          domClicked: true,
          antSelect: true,
          selectOpen: isAntSelectOpen(antSelect, node)
        };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )
    return value ?? null
  }

  /**
   * 读取 Ant Select 的展开态；返回 null 表示目标已不在（点击后导航或重渲染替换了节点）。
   * 只读查询不传 commandContext：已经发生的展开事实必须能读回来。
   */
  async function readAntSelectOpen(
    tabId: number,
    selector: string,
    frameSelector: FrameSelector,
  ): Promise<boolean | null> {
    try {
      const { value } = await evaluateInTabContext<{ found: boolean; open?: boolean }>(
        tabId,
        `(() => {
          ${ANT_SELECT_PROBE_SOURCE}
          const node = deepQuerySelector(document, ${JSON.stringify(selector)});
          if (!node) return { found: false };
          return { found: true, open: isAntSelectOpen(findAntSelectRoot(node), node) };
        })()`,
        withFrameSelectorOptions(frameSelector, {}),
      )
      return value?.found ? value.open === true : null
    } catch {
      // 导航/替换节点会销毁执行上下文；此时的展开态无从得知，按未知处理
      return null
    }
  }

  /** 把焦点移到 Select 的输入上；只移动焦点，不再派发 click 触发第二次 toggle */
  async function focusAntSelectInput(
    tabId: number,
    selector: string,
    frameSelector: FrameSelector,
  ): Promise<boolean> {
    try {
      const { value } = await evaluateInTabContext<{ found: boolean; focused?: boolean }>(
        tabId,
        `(() => {
          const node = deepQuerySelector(document, ${JSON.stringify(selector)});
          if (!node) return { found: false };
          // 点击目标常是 placeholder 文本或容器 div：ArrowDown 只有落在输入框上才会进入
          // AntD 组合框的按键逻辑，所以从 .ant-select 根节点里找真正的 input。
          const root = typeof node.closest === 'function' ? node.closest('.ant-select') : null;
          const input = node.tagName === 'INPUT'
            ? node
            : (root && typeof root.querySelector === 'function' ? root.querySelector('input') : null);
          if (!input) return { found: true, focused: false };
          input.focus();
          return { found: true, focused: true };
        })()`,
        withFrameSelectorOptions(frameSelector, {}),
      )
      return value?.focused === true
    } catch {
      return false
    }
  }

  /**
   * Ant Design Select 的受限键盘恢复：只有默认 CDP 路径已经发生 DOM click 回退、
   * 目标输入位于 .ant-select、且下拉仍然关闭时才执行。
   *
   * node.click() 只派发 click、不移动焦点，而 AntD 的展开逻辑要求输入框获得焦点后
   * 收到方向键，所以下拉停在关闭状态。这里只补一次 trusted ArrowDown：ArrowDown 只
   * 移动高亮项，不发 Enter、不改变选中值，超出这个范围的补救不做。
   * 恢复本身失败一律吞掉——DOM click 已经发生，不能让"补救失败"把成功点击变成错误。
   */
  async function recoverAntSelectDropdown(
    tabId: number,
    selector: string,
    frameSelector: FrameSelector,
    initiallyOpen: boolean,
    context?: CommandExecutionContext,
  ): Promise<{ selectOpen: boolean; selectFallback: boolean }> {
    if (initiallyOpen) return { selectOpen: true, selectFallback: false }

    // click 之后的框架渲染不一定同步完成：先等一拍再判定，否则会把"马上要展开"
    // 误判成关闭，多发的 ArrowDown 会移动高亮项。
    await sleep(ANT_SELECT_SETTLE_MS)
    const openAfterClick = await readAntSelectOpen(tabId, selector, frameSelector)
    if (openAfterClick === null) return { selectOpen: false, selectFallback: false }
    if (openAfterClick) return { selectOpen: true, selectFallback: false }

    // 取消后不再注入新输入；检查放在聚焦与 keyDown 之前，而不是只靠 keyUp 收尾
    context?.throwIfCancelled()
    if (!(await focusAntSelectInput(tabId, selector, frameSelector))) {
      return { selectOpen: false, selectFallback: false }
    }

    const descriptor = getKeyboardKeyDescriptor('ArrowDown')
    const keyFields = {
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
    }
    let sent = false
    try {
      await sendDebuggerCommand(
        tabId,
        'Input.dispatchKeyEvent',
        { type: 'keyDown', ...keyFields },
        context,
      )
      sent = true
    } catch (error) {
      // 取消是调用方的中断，必须继续冒泡；其它失败只说明恢复没生效
      if ((error as { code?: unknown }).code === 'COMMAND_CANCELLED') throw error
    } finally {
      // keyUp 不带 context：按下过就必须松开，页面不能留着按住状态
      try {
        await sendDebuggerCommand(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          ...keyFields,
        })
      } catch {
        // keyUp 失败同样不能掩盖已经完成的 DOM click
      }
    }

    await sleep(ANT_SELECT_SETTLE_MS)
    const openAfterKeys = await readAntSelectOpen(tabId, selector, frameSelector)
    return { selectOpen: openAfterKeys === true, selectFallback: sent }
  }

  /**
   * 等待目标真正可点：可见、启用、在视口内、未被遮挡，且几何连续两次一致。
   * 预算取 click 的 timeoutMs 与 CLICK_READY_MAX_WAIT_MS 的较小值；没发出输入，
   * 所以失败时只抛 CLICK_NOT_READY，不会触发任何 DOM 点击回退。
   */
  async function waitForClickReadiness(
    tabId: number,
    selector: string,
    resolvedSelector: string,
    evaluateOptions: Record<string, unknown>,
    timeoutMs: number,
    context?: CommandExecutionContext,
  ): Promise<void> {
    const budget = Math.max(1, Math.min(timeoutMs, CLICK_READY_MAX_WAIT_MS))
    const deadline = Date.now() + budget
    const source = buildClickReadinessSource(resolvedSelector)
    let previousRect: ClickRect | null = null
    let last: ClickReadinessResult = { ready: false, reason: 'not_found' }

    for (;;) {
      context?.throwIfCancelled()
      let value: unknown
      try {
        value = (await evaluateInTabContext(tabId, source, evaluateOptions)).value
      } catch (error) {
        // 等待期间页面导航会销毁执行上下文；此时没有发出任何输入，按 ready 失败报告
        if ((error as { code?: unknown }).code !== 'EVAL_CONTEXT_DESTROYED') throw error
        throw createClickNotReadyError(selector, {
          status: 'not_ready',
          reason: 'page_changed',
          events: [],
          blocker: null,
          error: describeCdpError(error),
          waitedMs: budget,
        })
      }
      last = normalizeReadiness(value)
      if (last.ready && last.rect) {
        if (previousRect && rectStable(previousRect, last.rect)) {
          return
        }
        previousRect = last.rect
      } else {
        // 几何不稳定或不可见时重新开始计数，避免用"上一次可见"的矩形误判稳定
        previousRect = null
      }
      if (Date.now() >= deadline) {
        const reason = last.ready ? 'unstable' : last.reason
        throw createClickNotReadyError(selector, {
          status: 'not_ready',
          reason,
          events: [],
          blocker: last.blocker ?? null,
          waitedMs: budget,
          ...(last.rect ? { rect: last.rect } : {}),
        })
      }
      await sleep(Math.max(1, Math.min(CLICK_READY_POLL_INTERVAL_MS, deadline - Date.now())))
    }
  }

  /**
   * 读取探针证据。输入已经发出，读取本身没有副作用，因此不传 commandContext：
   * 即使命令已被取消，也要尽量把"是否送达"的既成事实读回来。
   */
  async function readDeliveryReport(
    tabId: number,
    evaluateOptions: Record<string, unknown>,
    settleMs: number,
  ): Promise<ClickDeliveryProbeReport | null> {
    const source = buildClickDeliveryReportSource()
    const deadline = Date.now() + Math.max(0, settleMs)
    let last: ClickDeliveryProbeReport | null = null
    for (;;) {
      try {
        const { value } = await evaluateInTabContext(tabId, source, evaluateOptions)
        last = normalizeProbeReport(value)
      } catch {
        // 页面在点击后导航/关闭时旧执行上下文会消失；此前读到的证据仍然有效
        return last
      }
      if (last.delivered || last.blocked) return last
      if (Date.now() >= deadline) return last
      await sleep(Math.min(20, Math.max(1, deadline - Date.now())))
    }
  }

  async function cleanupDeliveryProbe(
    tabId: number,
    evaluateOptions: Record<string, unknown>,
  ): Promise<void> {
    try {
      await evaluateInTabContext(tabId, buildClickDeliveryCleanupSource(), evaluateOptions)
    } catch {
      // 导航/关闭会连带销毁页面全局，探针不会残留
    }
  }

  function mergeDeliveryReports(
    first: ClickDeliveryProbeReport | null,
    second: ClickDeliveryProbeReport | null,
  ): {
    delivered: boolean
    blocked: ClickBlockerInfo | null
    blockedEvent: string | null
    events: string[]
  } {
    const events: string[] = []
    for (const report of [first, second]) {
      for (const event of report?.events ?? []) {
        if (!events.includes(event)) events.push(event)
      }
    }
    return {
      delivered: first?.delivered === true || second?.delivered === true,
      blocked: first?.blocked ?? second?.blocked ?? null,
      blockedEvent: first?.blockedEvent ?? second?.blockedEvent ?? null,
      events,
    }
  }

  /**
   * verify-delivery 路径：ready → 布探针 → trusted CDP 输入 → 用探针证据判定送达。
   * 这条路径禁止 DOM fallback；只要发生过输入，就不再重放任何 DOM click。
   */
  async function performVerifiedClick(
    tabId: number,
    selector: string,
    resolvedSelector: string,
    frameSelector: FrameSelector,
    timeoutMs: number,
    context?: CommandExecutionContext,
    onBeforeInput?: () => Promise<void>,
  ): Promise<{
    delivery: ClickDeliverySuccess
    downloadHint: boolean
    downloadUrl?: string | undefined
  }> {
    const tab = await getTargetTab(tabId)
    const effectiveFrame = resolveEffectiveFrameSelector(state, tab, frameSelector)
    const frameTarget = effectiveFrame || 'top'
    const readinessOptions = withFrameSelectorOptions(
      frameTarget,
      context !== undefined ? { commandContext: context } : {},
    )
    const inspectOptions = withFrameSelectorOptions(frameTarget, {})

    // 与默认路径一致：先滚动到视口再判断 ready；目标不存在时由 readiness 给出具体 reason
    await getElementBox(tabId, selector, frameSelector, true, context)
    await waitForClickReadiness(
      tabId,
      selector,
      resolvedSelector,
      readinessOptions,
      timeoutMs,
      context,
    )

    let box: ElementBox | null = null
    let probe: ClickDeliveryProbeInstallResult | null = null
    let aligned = false
    // iframe 的坐标是全局坐标，不能和页面内 center 直接比较；比较只在主文档有意义
    for (let attempt = 0; attempt < 3; attempt += 1) {
      context?.throwIfCancelled()
      box = await getElementBox(tabId, selector, frameSelector, 'none', context)
      if (!box) break
      const { value } = await evaluateInTabContext<ClickDeliveryProbeInstallResult>(
        tabId,
        buildClickDeliveryProbeSource(resolvedSelector),
        inspectOptions,
      )
      probe = normalizeProbeInstall(value)
      if (!probe.installed) break
      if (effectiveFrame) {
        aligned = true
        break
      }
      if (probe.center && centersMatch(box, probe.center)) {
        aligned = true
        break
      }
      // ready 之后布局又动了：重新测量并重装探针，避免按旧坐标输入
      await sleep(20)
    }

    if (!box) {
      // 极少数情况下目标在拿到探针后消失：安装过的监听必须清掉再报错
      if (probe?.installed) await cleanupDeliveryProbe(tabId, inspectOptions)
      throw createClickNotReadyError(selector, {
        status: 'not_ready',
        reason: 'detached',
        events: [],
        blocker: null,
      })
    }
    if (!probe?.installed) {
      throw createClickNotReadyError(selector, {
        status: 'not_ready',
        reason: 'not_found',
        events: [],
        blocker: null,
      })
    }
    if (!aligned) {
      // 坐标与探针中心对不上，说明 ready 之后目标仍在移动：清掉探针并宁可不发输入
      await cleanupDeliveryProbe(tabId, inspectOptions)
      throw createClickNotReadyError(selector, {
        status: 'not_ready',
        reason: 'unstable',
        events: [],
        blocker: null,
        dispatchedAt: null,
      })
    }

    let cdpError: unknown = null
    const send = async (action: () => Promise<void>) => {
      try {
        await action()
      } catch (error) {
        if (cdpError === null) cdpError = error
      }
    }

    // ready 可能等了几秒：导航/新标签的基线要在真正发输入前重捕，
    // 否则等待期间页面自己的导航会被误算成这次点击的产物
    await onBeforeInput?.()

    // 移动与按下分开：按下后立刻取一次证据，页面即使随即导航也能保留 trusted 按下记录
    await send(() => dispatchMouseMove(tabId, box, context))
    await send(() => dispatchMousePress(tabId, box, 1, context))
    const pressedReport = await readDeliveryReport(tabId, inspectOptions, CLICK_DELIVERY_SETTLE_MS)
    await send(() => dispatchMouseRelease(tabId, box, 1))
    const releasedReport = await readDeliveryReport(
      tabId,
      inspectOptions,
      CLICK_DELIVERY_RELEASE_SETTLE_MS,
    )
    await cleanupDeliveryProbe(tabId, inspectOptions)

    const evidence = mergeDeliveryReports(pressedReport, releasedReport)
    const delivery: ClickDeliverySuccess = {
      status: 'delivered',
      trusted: true,
      events: evidence.events,
    }
    if (evidence.delivered) {
      // 证据确认已投递，但 CDP 回执可能丢失；原错误必须冒泡，同时附上送达事实
      if (cdpError !== null) {
        throw attachDeliveryToError(cdpError, {
          ...delivery,
          reason: 'delivered',
          blocker: null,
          dispatchedAt: { x: box.x, y: box.y },
        })
      }
      return { delivery, downloadHint: box.downloadHint === true, downloadUrl: box.downloadUrl }
    }

    const summary: ClickDeliverySummary = {
      status: evidence.blocked ? 'not_delivered' : 'unknown',
      reason: evidence.blocked
        ? 'blocked'
        : cdpError !== null
          ? 'no_evidence_after_cdp_error'
          : 'no_evidence',
      events: evidence.events,
      blocker: evidence.blocked,
      dispatchedAt: { x: box.x, y: box.y },
      probeCenter: probe.center ?? null,
      ...(evidence.blockedEvent ? { blockedEvent: evidence.blockedEvent } : {}),
      ...(cdpError !== null ? { cdpError: describeCdpError(cdpError) } : {}),
    }
    if (evidence.blocked) {
      throw createClickNotDeliveredError(selector, summary)
    }
    throw createClickDeliveryUnknownError(selector, summary)
  }

  async function clickSelector(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    timeoutMs = CLICK_DEFAULT_TIMEOUT_MS,
    context?: CommandExecutionContext,
    followNewTab = false,
    verifyDelivery = false,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    let beforeEpoch = getPageEpoch(state, tab.id)
    let beforeUrl = tab.url
    let previousDownloads = new Set(state.session.downloads.map((item) => item.id))
    let previousRequests = new Set<unknown>(state.network.requests)
    // 点击开始时间：新标签必须在它之后创建才算这次点击的产物
    let clickStartedAt = Date.now()

    // verify 路径要等 ready；等待期间页面可能自行导航或开标签，
    // 真正发输入前重捕基线，避免把等待期的副作用算到这次点击上
    const captureClickBaseline = async () => {
      beforeEpoch = getPageEpoch(state, tab.id)
      try {
        beforeUrl = (await getTargetTab(tab.id)).url || beforeUrl
      } catch {
        // tab 已关闭时保留原 URL；后续导航判断会按 epoch 变化处理
      }
      previousDownloads = new Set(state.session.downloads.map((item) => item.id))
      previousRequests = new Set<unknown>(state.network.requests)
      clickStartedAt = Date.now()
    }

    let downloadHint: boolean
    let downloadUrl: string | undefined
    let domFallback = false
    // 只在 Ant Select 的 DOM 回退场景填充；其它点击结果的字段保持不变
    let antSelectEvidence: { selectOpen?: boolean; selectFallback?: 'ArrowDown' } = {}
    let delivery: ClickDeliverySuccess | null = null

    if (verifyDelivery) {
      // verify 路径自己完成 ready/探针/输入，绝不回退到页面内 node.click()
      const verified = await performVerifiedClick(
        tab.id,
        selector,
        resolvedSelector,
        frameSelector,
        timeoutMs,
        context,
        captureClickBaseline,
      )
      downloadHint = verified.downloadHint
      downloadUrl = verified.downloadUrl
      delivery = verified.delivery
    } else {
      // CDP 优先：先 scrollIntoView 并取元素中心坐标，走 trusted 的 Input.dispatchMouseEvent；
      // 依赖 isTrusted 的页面（表单校验/统计埋点等）必须由真实输入事件触发
      const boxResult = await getElementBox(tab.id, selector, frameSelector, true, context)
      downloadHint = boxResult?.downloadHint === true
      downloadUrl = boxResult?.downloadUrl
      if (boxResult) {
        await observeClickTarget(tab.id, resolvedSelector, frameSelector, context)
        let cdpError: unknown = null
        try {
          await dispatchMouseClick(tab.id, boxResult, 1, context)
        } catch (error) {
          if (!isDeadlineExceeded(error)) throw error
          cdpError = error
        }
        let observed
        try {
          observed = await finishObservedClick(tab.id, resolvedSelector, frameSelector, context)
        } catch (error) {
          if (cdpError) throw cdpError
          throw error
        }
        // 已收到任一鼠标事件就不能再 DOM click；即使 CDP 回执丢失，也只能报告原错误。
        if (cdpError && (!observed?.found || observed.events.length > 0)) throw cdpError
        domFallback = observed?.domClicked === true
        // CDP 鼠标事件没有命中目标且可点性检查判定目标不可达：不再用不可靠的 DOM click()
        // 回退冒充成功，抛结构化错误并带上遮挡证据与可操作建议。
        if (observed?.domFallbackBlocked === true) {
          throw createDomFallbackBlockedError(selector, 'CLICK_NOT_DELIVERED', {
            status: 'not_delivered',
            reason: observed.blockerReason || 'obstructed',
            events: observed.events,
            blocker: readClickBlocker(observed.blocker),
            dispatchedAt: { x: boxResult.x, y: boxResult.y },
          })
        }
        // AntD Select 的恢复严格限定在"observed DOM click 回退 + 目标位于 .ant-select"，
        // 其它 DOM 回退（Monaco、不可测量坐标、verify 路径）都不经过这里
        if (domFallback && observed?.antSelect === true) {
          const recovered = await recoverAntSelectDropdown(
            tab.id,
            resolvedSelector,
            frameSelector,
            observed.selectOpen === true,
            context,
          )
          antSelectEvidence = {
            selectOpen: recovered.selectOpen,
            ...(recovered.selectFallback ? { selectFallback: 'ArrowDown' } : {}),
          }
        }
      } else {
        // 坐标拿不到（display:none 等不可见元素）时回退到页面内 node.click()
        context?.throwIfCancelled()
        const { value: jsResult } = await evaluateInTabContext<ElementActionResult>(
          tab.id,
          `(() => {
          ${MONACO_INPUT_HELPER_SOURCE}
          ${DOM_CLICK_PRECHECK_SOURCE}
          ${DOM_FALLBACK_CLICK_SOURCE}
          const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
          if (!node) return { found: false };
          const downloadHint = node.hasAttribute('download') || (typeof node.href === 'string' && /\\/dl(?:\\/|$)|\\.(epub|mobi|pdf|zip|rar|7z|mp3|mp4)(?:$|[?#])/i.test(node.href));
          const downloadUrl = typeof node.href === 'string' ? node.href : undefined;
          // 目标不可点（禁用/不可见/零尺寸/离屏/被遮挡）时不执行 node.click()，回传原因由上层报错
          const blocked = checkDomClickTarget(node);
          if (blocked) {
            return {
              found: true,
              blocked: true,
              blockerReason: blocked.reason,
              ...(blocked.blocker ? { blocker: blocked.blocker } : {})
            };
          }
          // 同上：先补齐 Monaco 隐藏输入的焦点，再补 focus + pointer/mouse 序列，最后触发 DOM click
          const monaco = findMonacoInput(node);
          if (monaco) focusMonacoInput(monaco);
          dispatchDomFallbackClick(node);
          node.click();
          return { found: true, downloadHint, downloadUrl, selector: ${JSON.stringify(selector)} };
        })()`,
          withFrameSelectorOptions(
            frameSelector,
            context !== undefined ? { commandContext: context } : {},
          ),
        )

        if (!jsResult?.found) {
          throw createElementNotFoundError(selector)
        }
        if (jsResult.blocked === true) {
          throw createDomFallbackBlockedError(selector, 'CLICK_NOT_READY', {
            status: 'not_ready',
            reason:
              typeof jsResult.blockerReason === 'string' ? jsResult.blockerReason : 'not_visible',
            events: [],
            blocker: readClickBlocker(jsResult.blocker),
          })
        }
        downloadHint ||= jsResult.downloadHint === true
        downloadUrl ||= typeof jsResult.downloadUrl === 'string' ? jsResult.downloadUrl : undefined
        // 确实走了页面内 node.click() 兜底，与 CDP 观测回退路径保持同一 domFallback 标记
        domFallback = true
      }
    }

    // 点击可能触发导航（链接/表单提交），两条路径统一在这里检测并等待页面稳定
    context?.throwIfCancelled()
    const navigated = await navigation.detectNavigationAfterClick(tab.id, beforeEpoch, beforeUrl)
    let downloadEvidence = clickDownloadEvidence(state, tab.id, previousDownloads, previousRequests)
    const hasNewDocumentRequest = state.network.requests.some(
      (request) =>
        !previousRequests.has(request) &&
        request.tabId === tab.id &&
        request.resourceType === 'Document',
    )
    // 下载重定向可能晚于 500ms 导航窗口；只在已有下载提示或 Document 请求时延长观察。
    if (!navigated && !downloadEvidence && (downloadHint || hasNewDocumentRequest)) {
      const deadline = Date.now() + 2500
      while (!downloadEvidence && Date.now() < deadline) {
        context?.throwIfCancelled()
        await new Promise((resolve) => setTimeout(resolve, 100))
        downloadEvidence = clickDownloadEvidence(state, tab.id, previousDownloads, previousRequests)
      }
    }
    const origin = originFromUrl(beforeUrl)
    if (!downloadEvidence && downloadHint) {
      downloadEvidence = {
        downloadExpected: true,
        downloadState: 'unknown',
        ...(downloadUrl ? { downloadUrl } : {}),
        suggestedAction:
          "The clicked link is expected to start a download, but its browser state is unknown. Use 'downloads list' or save it explicitly with 'download <url> <output-path>'; this click does not prove the file was saved." +
          buildDownloadExpectedAutoDownloadHint(origin),
      }
    }

    // target=_blank / window.open 打开的新标签：只报告，不动当前目标。
    // 是否接管新标签由调用方决定（CLI 的 --follow-new-tab 才显式跟随）。
    const newTabId = await detectNewTabAfterClick(
      state,
      tab.id,
      clickStartedAt,
      followNewTab,
      sleep,
      context,
    )
    const newTabEvidence =
      typeof newTabId === 'number'
        ? { newTabId, newTabHandle: getOrCreateTabHandle(state, newTabId) }
        : {}
    // 记录本次点击的下载观测并判定是否疑似被多文件自动下载保护静默拦截：
    // 只有该 tab 近期确实成功过 >=2 次 Blob 下载且本次安静无下载时才触发，普通页面点击不会满屏提示。
    const newBrowserDownloads = state.session.downloads.filter(
      (item) => !previousDownloads.has(item.id),
    )
    const evidenceDownloadUrl =
      typeof downloadEvidence?.downloadUrl === 'string' ? downloadEvidence.downloadUrl : undefined
    const blobDownloadUrl = [evidenceDownloadUrl, downloadUrl].find(
      (value) => typeof value === 'string' && value.startsWith('blob:'),
    )
    const downloadAssessment = clickDownloadTracker.observeClick({
      tabId: tab.id,
      origin,
      navigated,
      newTabOpened: typeof newTabId === 'number',
      newDownloads: newBrowserDownloads,
      ...(blobDownloadUrl ? { downloadUrl: blobDownloadUrl } : {}),
      ...(typeof downloadEvidence?.browserDownloadId === 'number'
        ? { browserDownloadId: downloadEvidence.browserDownloadId }
        : {}),
    })
    if (downloadAssessment.blockedPossible) {
      const blockedSuggestion = buildDownloadBlockedSuggestion(origin)
      const existingSuggestion =
        typeof downloadEvidence?.suggestedAction === 'string'
          ? downloadEvidence.suggestedAction
          : ''
      downloadEvidence = {
        ...downloadEvidence,
        downloadBlockedPossible: true,
        suggestedAction: existingSuggestion
          ? `${existingSuggestion} ${blockedSuggestion}`
          : blockedSuggestion,
      }
    }
    if (navigated) {
      const settle = await navigation.waitForPageSettled(tab.id, {
        timeoutMs,
        commandContext: context,
      })
      let currentUrl: string | null = null
      try {
        const currentTab = await getTargetTab(tab.id)
        currentUrl = currentTab.url || null
      } catch {
        // 点击后 tab 被关闭（如 window.open + 原页关闭），保持 null
      }
      return {
        found: true,
        selector,
        ...(domFallback ? { domFallback: true } : {}),
        ...antSelectEvidence,
        ...(delivery ? { delivery } : {}),
        navigatedToUrl: currentUrl,
        settled: settle.settled,
        ...(settle.settled ? {} : { settleReason: settle.settleReason || 'page did not settle' }),
        ...newTabEvidence,
        ...downloadEvidence,
      }
    }
    return {
      found: true,
      selector,
      ...(domFallback ? { domFallback: true } : {}),
      ...antSelectEvidence,
      ...(delivery ? { delivery } : {}),
      ...newTabEvidence,
      ...downloadEvidence,
    }
  }

  async function doubleClickSelector(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const box = await getElementBox(tabId, selector, frameSelector, false, context)
    if (!box) {
      throw createElementNotFoundError(selector)
    }

    const tab = await getTargetTab(tabId)
    await dispatchMouseClick(tab.id, box, 2, context)

    return { found: true, selector, doubleClicked: true }
  }

  async function hoverElement(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const box = await getElementBox(tab.id, selector, frameSelector, false, context)
    if (!box) {
      throw createElementNotFoundError(selector)
    }

    context?.throwIfCancelled()
    const { value } = await evaluateInTabContext<boolean>(
      tab.id,
      `(() => {
        const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const win = node.ownerDocument.defaultView;
        const opts = { bubbles: true, cancelable: true, view: win, clientX: x, clientY: y };
        node.dispatchEvent(new PointerEvent('pointerover', opts));
        node.dispatchEvent(new MouseEvent('mouseover', opts));
        node.dispatchEvent(new PointerEvent('pointerenter', opts));
        node.dispatchEvent(new MouseEvent('mouseenter', opts));
        node.dispatchEvent(new MouseEvent('mousemove', opts));
        return true;
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )

    if (value) {
      return { found: true, selector }
    }

    context?.throwIfCancelled()
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseMoved',
        x: box.x,
        y: box.y,
        button: 'none',
        clickCount: 0,
      },
      context,
    )

    return { found: true, selector }
  }

  async function dragElement(
    tabId: TabInput,
    startSelector: string,
    endSelector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    let startBox = await getElementBox(tabId, startSelector, frameSelector, false, context)
    if (!startBox) {
      throw new Error(`start element not found: ${startSelector}`)
    }

    let endBox: ElementBox
    if (endSelector) {
      const resolvedEndBox = await getElementBox(tabId, endSelector, frameSelector, false, context)
      if (!resolvedEndBox) {
        throw new Error(`end element not found: ${endSelector}`)
      }
      const tab = await getTargetTab(tabId)
      if (resolveEffectiveFrameSelector(state, tab, frameSelector)) {
        // 终点滚动后起点坐标也可能变化；只重新测量，避免再次滚动使终点失效。
        startBox = await getElementBox(tab.id, startSelector, frameSelector, 'none', context)
        if (!startBox) throw new Error(`start element not found: ${startSelector}`)
      }
      endBox = resolvedEndBox
    } else {
      endBox = {
        x: startBox.x,
        y: startBox.y + 100,
        width: startBox.width,
        height: startBox.height,
      }
    }

    const tab = await getTargetTab(tabId)

    context?.throwIfCancelled()
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: startBox.x,
        y: startBox.y,
        button: 'left',
        clickCount: 1,
      },
      context,
    )

    const steps = 10
    const mouseRelease = {
      type: 'mouseReleased',
      x: endBox.x,
      y: endBox.y,
      button: 'left',
      clickCount: 1,
    }
    try {
      for (let i = 1; i <= steps; i++) {
        context?.throwIfCancelled()
        const x = startBox.x + (endBox.x - startBox.x) * (i / steps)
        const y = startBox.y + (endBox.y - startBox.y) * (i / steps)
        await sendDebuggerCommand(
          tab.id,
          'Input.dispatchMouseEvent',
          {
            type: 'mouseMoved',
            x,
            y,
            button: 'left',
            clickCount: 1,
          },
          context,
        )
      }
    } catch (error) {
      // 拖拽途中失败或被取消：按下的左键必须释放，页面不能停留在拖拽状态
      await sendDebuggerCommand(tab.id, 'Input.dispatchMouseEvent', mouseRelease).catch(() => {})
      throw error
    }

    await sendDebuggerCommand(tab.id, 'Input.dispatchMouseEvent', mouseRelease)

    return { found: true, dragged: true }
  }

  async function dropData(
    tabId: TabInput,
    selector: string,
    data: Record<string, string>,
    files: Array<{ name: string; mimeType: string; dataBase64: string }>,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const { value } = await evaluateInTabContext<{ found?: boolean; dropped?: boolean }>(
      tabId,
      `(() => {
        const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        const transfer = new DataTransfer();
        const textData = ${JSON.stringify(data)};
        for (const [mimeType, text] of Object.entries(textData)) transfer.setData(mimeType, text);
        const files = ${JSON.stringify(files)};
        for (const fileData of files) {
          const binary = atob(fileData.dataBase64);
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
          transfer.items.add(new File([bytes], fileData.name, { type: fileData.mimeType }));
        }
        const rect = node.getBoundingClientRect();
        const clientX = rect.left + rect.width / 2;
        const clientY = rect.top + rect.height / 2;
        for (const type of ['dragenter', 'dragover', 'drop']) {
          node.dispatchEvent(new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: transfer,
            clientX,
            clientY
          }));
        }
        return { found: true, dropped: true };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )
    if (!value?.found) throw createElementNotFoundError(selector)
    return { ...value, selector, textItems: Object.keys(data).length, fileCount: files.length }
  }

  async function mouseMove(
    tabId: TabInput,
    x: number,
    y: number,
    context?: CommandExecutionContext,
  ) {
    const tab = await getTargetTab(tabId)
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y },
      context,
    )
    mousePositions.set(tab.id, { x, y })
    return { moved: true, x, y }
  }

  async function mouseButton(
    tabId: TabInput,
    pressed: boolean,
    button: string,
    context?: CommandExecutionContext,
  ) {
    const tab = await getTargetTab(tabId)
    const point = mousePositions.get(tab.id) || { x: 0, y: 0 }
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchMouseEvent',
      {
        type: pressed ? 'mousePressed' : 'mouseReleased',
        ...point,
        button,
        clickCount: 1,
      },
      context,
    )
    return { pressed, button, ...point }
  }

  async function mouseWheel(
    tabId: TabInput,
    deltaX: number,
    deltaY: number,
    context?: CommandExecutionContext,
  ) {
    const tab = await getTargetTab(tabId)
    const point = mousePositions.get(tab.id) || { x: 0, y: 0 }
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchMouseEvent',
      { type: 'mouseWheel', ...point, deltaX, deltaY },
      context,
    )
    return { scrolled: true, deltaX, deltaY, ...point }
  }

  return {
    clickSelector,
    doubleClickSelector,
    dragElement,
    dropData,
    getElementBox,
    hoverElement,
    mouseButton,
    mouseMove,
    mouseWheel,
  }
}
