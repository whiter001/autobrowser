import { resolveAgentSelector } from '../../src/core/agent-selectors.js'
import { withFrameSelectorOptions } from './targeting.js'
import type { CommandExecutionContext } from './command-queue.js'
import type { FrameSelector, TabInput } from './types.js'
import type { ElementActionResult, FillFormField, PageInputContext } from './page-input-context.js'
import { createElementNotFoundError } from './page-input-helpers.js'
import { getFillValueHelperSource, getPageContextHelpersSource } from './page-script-sources.js'
import { MONACO_INPUT_HELPER_SOURCE } from './page-input-monaco.js'

// 元素读取与填写：属性读取、状态判定、焦点/选中/勾选、填充与滚动

// 勾选后等受控组件重渲染的时长：只需覆盖一次 React 提交，不能依赖页面内定时器
const CHECK_RENDER_SETTLE_MS = 100

/**
 * 创建元素操作命令：click、fill、type、select、hover 等。
 */
export function createElementCommands(pageContext: PageInputContext) {
  const {
    state,
    getTargetTab,
    resolveElementSelectorForTab,
    getFrameExecutionContext,
    evaluateInTabContext,
    sendDebuggerCommand,
  } = pageContext

  async function focusElement(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()
    const { value } = await evaluateInTabContext<ElementActionResult>(
      tab.id,
      `(() => {
        ${MONACO_INPUT_HELPER_SOURCE}
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        const monaco = findMonacoInput(node);
        if (monaco) return { found: true, monaco: true, ...focusMonacoInput(monaco) };
        node.focus();
        return { found: true, focused: isDeepActiveElement(document, node) };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )

    if (value?.found) {
      return value
    }

    throw createElementNotFoundError(selector)
  }

  async function selectOption(
    tabId: TabInput,
    selector: string,
    value: string,
    frameSelector: FrameSelector,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const { value: result } = await evaluateInTabContext<ElementActionResult>(
      tab.id,
      `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        node.focus();
        // React 会在元素自身包装 value setter 并追踪旧值，直接赋值会被当成无变化；
        // 优先用 HTMLSelectElement 原型上的原生 setter，再派发可跨 shadow 边界的 composed 事件。
        const view = node.ownerDocument && node.ownerDocument.defaultView;
        const descriptor = view && view.HTMLSelectElement
          ? Object.getOwnPropertyDescriptor(view.HTMLSelectElement.prototype, 'value')
          : null;
        if (descriptor && typeof descriptor.set === 'function') {
          descriptor.set.call(node, ${JSON.stringify(value)});
        } else {
          node.value = ${JSON.stringify(value)};
        }
        node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        node.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        return { found: true, value: node.value };
      })()`,
      withFrameSelectorOptions(frameSelector),
    )

    if (result?.found) {
      return result
    }
    throw createElementNotFoundError(selector)
  }

  async function checkElement(
    tabId: TabInput,
    selector: string,
    checked: boolean,
    frameSelector: FrameSelector,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const { value: first } = await evaluateInTabContext<
      ElementActionResult & { clicked?: boolean }
    >(
      tab.id,
      `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        const current = node.checked === true;
        // 已经是目标状态就直接返回：幂等，不聚焦、不点击、不派发事件，
        // 避免重复勾选触发受控组件的额外提交或校验。
        if (current === ${checked}) return { found: true, checked: current, clicked: false };
        node.focus();
        // 受控组件（Ant Design / React）只认原生 click 激活产生的原生事件；直接写 checked
        // 或手工 dispatch 会被其状态模型忽略，重渲染时又覆盖回旧值。
        node.click();
        return { found: true, checked: current, clicked: true };
      })()`,
      withFrameSelectorOptions(frameSelector),
    )

    if (!first?.found) {
      throw createElementNotFoundError(selector)
    }
    if (first.clicked !== true) {
      return { found: true, checked: first.checked === true }
    }

    // 等待框架把新状态渲染回 DOM。等待放在扩展侧：页面内的 rAF/setTimeout 在后台标签页
    // 会被节流甚至永不回调，曾导致命令挂到求值超时。
    await pageContext.sleep(CHECK_RENDER_SETTLE_MS)

    // 重渲染可能替换节点，重新查询拿当前节点的真实状态；节点被移除时保持既有语义，
    // 回显请求值而不是伪报找不到。
    const { value: current } = await evaluateInTabContext<ElementActionResult>(
      tab.id,
      `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: true, checked: ${checked} };
        return { found: true, checked: node.checked === true };
      })()`,
      withFrameSelectorOptions(frameSelector),
    )
    return current?.found ? current : { found: true, checked }
  }

  async function scrollElement(
    tabId: TabInput,
    selector: string | null,
    deltaX = 0,
    deltaY = 100,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    let resolvedSelector = ''
    if (selector) {
      ;({ resolvedSelector } = await resolveElementSelectorForTab(tabId, selector))
    }
    context?.throwIfCancelled()
    const { value } = await evaluateInTabContext<ElementActionResult>(
      tabId,
      `(() => {
        ${
          selector
            ? `
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        try {
          node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch (error) {
          // jsdom/旧实现可能不认 behavior 选项，回退原参数保持可用。
          node.scrollIntoView({ block: 'center', inline: 'center' });
        }
        `
            : ''
        }
        try {
          window.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
        } catch (error) {
          // CSS scroll-behavior: smooth 会让滚动异步进行、后台 rAF 节流时可能完全不生效，
          // 优先 instant；不支持 options 的 mock/jsdom 回退到两参数形式。
          window.scrollBy(${deltaX}, ${deltaY});
        }
        return { found: true, scrolled: true };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )

    if (selector && value && value.found === false) {
      throw createElementNotFoundError(selector)
    }

    return value || { found: true, scrolled: true }
  }

  async function checkIsState(
    tabId: TabInput,
    selector: string,
    stateType: string,
    frameSelector: FrameSelector,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const checkJs = {
      visible: `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        const style = node.ownerDocument.defaultView.getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 &&
          style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      })()`,
      enabled: `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        return node && !node.disabled;
      })()`,
      checked: `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return false;
        if ('checked' in node) return node.checked === true;
        return typeof node.getAttribute === 'function' && node.getAttribute('aria-checked') === 'true';
      })()`,
      disabled: `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        return node && node.disabled === true;
      })()`,
      focused: `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        return node && isDeepActiveElement(document, node);
      })()`,
    }

    const normalizedStateType = stateType as keyof typeof checkJs
    const js = checkJs[normalizedStateType]
    if (!js) {
      throw new Error(`unknown state type: ${stateType}`)
    }

    const { value } = await evaluateInTabContext(
      tab.id,
      js,
      withFrameSelectorOptions(frameSelector),
    )
    return {
      found: true,
      state: stateType,
      value,
    }
  }

  async function getAttribute(
    tabId: TabInput,
    selector: string,
    attrName: string,
    frameSelector: FrameSelector,
  ) {
    if (attrName === 'cdp-url') {
      if (!state.connection.token) {
        throw new Error('missing token')
      }

      return {
        found: true,
        value: `ws://127.0.0.1:${state.connection.relayPort}/ws?token=${encodeURIComponent(state.connection.token)}`,
      }
    }

    const selectorContext = ['title', 'url'].includes(attrName)
      ? null
      : await resolveElementSelectorForTab(tabId, selector)
    const resolvedSelector = selectorContext?.resolvedSelector || resolveAgentSelector(selector)
    const resolvedTabId = selectorContext?.tab.id ?? tabId

    // 依赖目标元素的读取统一走这里：节点不存在时抛带分类的错误，
    // 避免把"元素不存在"静默伪装成 found:true + value:null
    async function readElementValue<TValue>(valueExpression: string): Promise<TValue> {
      const { value } = await evaluateInTabContext<{ found: boolean; value: TValue }>(
        resolvedTabId,
        `(() => {
          const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
          if (!node) return { found: false };
          return { found: true, value: (${valueExpression}) };
        })()`,
        withFrameSelectorOptions(frameSelector),
      )
      if (!value?.found) {
        throw createElementNotFoundError(selector)
      }
      return value.value
    }

    if (attrName === 'text') {
      return { found: true, value: await readElementValue('node.textContent') }
    }

    if (attrName === 'html') {
      return { found: true, value: await readElementValue('node.innerHTML') }
    }

    if (attrName === 'value') {
      return { found: true, value: await readElementValue('node.value') }
    }

    // title/url 是标签页元信息：没有 frame selector 时走 tabs API 读取，
    // 这样即便 debugger 无法附加（页面里嵌了其他扩展的 frame）这两条只读命令仍然可用；
    // 指定了 frame 时仍要进页面上下文取对应 frame 的 title/location。
    if (attrName === 'title' || attrName === 'url') {
      const hasFrame = typeof frameSelector === 'string' && frameSelector.trim().length > 0
      if (!hasFrame) {
        const tab = await getTargetTab(resolvedTabId)
        const value = attrName === 'title' ? tab.title : tab.url
        return { found: true, value: value ?? '' }
      }
      const { value } = await evaluateInTabContext(
        resolvedTabId,
        attrName === 'title' ? 'document.title' : 'window.location.href',
        withFrameSelectorOptions(frameSelector),
      )
      return { found: true, value }
    }

    if (attrName === 'count') {
      const { value } = await evaluateInTabContext(
        resolvedTabId,
        `(() => {
          return deepQuerySelectorAll(document, ${JSON.stringify(resolvedSelector)}).length;
        })()`,
        withFrameSelectorOptions(frameSelector),
      )
      return { found: true, value }
    }

    if (attrName === 'box') {
      return {
        found: true,
        value: await readElementValue(`(() => {
          const rect = node.getBoundingClientRect();
          return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        })()`),
      }
    }

    if (attrName === 'styles') {
      return {
        found: true,
        value: await readElementValue(`(() => {
          const styles = window.getComputedStyle(node);
          return Object.fromEntries(Array.from(styles).map((name) => [name, styles.getPropertyValue(name)]));
        })()`),
      }
    }

    return {
      found: true,
      value: await readElementValue(`node.getAttribute(${JSON.stringify(attrName)})`),
    }
  }

  /** 单字段填充核心：解析 selector → 页面内执行三分支 fill 逻辑 → 按结果抛错 */
  async function fillElement(
    tabId: TabInput,
    selector: string,
    value: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<ElementActionResult> {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()
    const { value: result } = await evaluateInTabContext<ElementActionResult>(
      tab.id,
      `(() => {
        ${getFillValueHelperSource()}
        ${MONACO_INPUT_HELPER_SOURCE}
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) {
          return { found: false };
        }
        const monaco = findMonacoInput(node);
        if (monaco) return { found: true, monaco: true, ...focusMonacoInput(monaco) };

        const result = applyFillValue(node, ${JSON.stringify(value)});
        return { ...result, selector: ${JSON.stringify(selector)} };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )

    if (result?.found) {
      if (result.monaco === true) {
        requireMonacoFocus(result, selector)
        await dispatchInputKey(tab.id, 'a', 'KeyA', 65, result.isMac ? 4 : 2, context)
        if (value === '') {
          await dispatchInputKey(tab.id, 'Backspace', 'Backspace', 8, 0, context)
        } else {
          context?.throwIfCancelled()
          await sendDebuggerCommand(tab.id, 'Input.insertText', { text: value }, context)
        }
        return { found: true, selector, inputSource: 'monaco' }
      }
      return result
    }

    if (result?.reason) {
      throw new Error(`cannot fill ${selector}: ${result.reason}`)
    }

    throw createElementNotFoundError(selector)
  }

  function requireMonacoFocus(result: ElementActionResult, selector: string) {
    if (!result.focused) {
      throw new Error(
        `cannot input into Monaco ${selector}: focus its tab with tab select or set focus on`,
      )
    }
    if (result.readOnly)
      throw new Error(`cannot input into Monaco ${selector}: editor is read-only`)
  }

  async function dispatchInputKey(
    tabId: number,
    key: string,
    code: string,
    keyCode: number,
    modifiers: number,
    context?: CommandExecutionContext,
  ) {
    const params = {
      key,
      code,
      modifiers,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    }
    context?.throwIfCancelled()
    try {
      await sendDebuggerCommand(
        tabId,
        'Input.dispatchKeyEvent',
        { ...params, type: 'keyDown' },
        context,
      )
    } finally {
      await sendDebuggerCommand(tabId, 'Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
  }

  async function readBackMonaco(
    tabId: number,
    selector: string,
    expectedValue: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    let observedValue: string | null = null
    const focus = await focusElement(tabId, selector, frameSelector, context)
    if (focus.monaco === true && focus.focused) {
      const { resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
      await dispatchInputKey(tabId, 'a', 'KeyA', 65, focus.isMac ? 4 : 2, context)
      const { value } = await evaluateInTabContext<{ text: string | null; focused: boolean }>(
        tabId,
        `(() => {
          ${MONACO_INPUT_HELPER_SOURCE}
          const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
          const monaco = node && findMonacoInput(node);
          const focused = hasMonacoInputFocus(monaco?.input);
          return { focused, text: focused ? copyMonacoSelection(monaco.input) : null };
        })()`,
        withFrameSelectorOptions(
          frameSelector,
          context !== undefined ? { commandContext: context } : {},
        ),
      )
      observedValue = value?.text ?? null
      // 读回不可用时也不能把全选留给下一次 type；焦点已转移时不要向其他控件发按键。
      if (value?.focused) await dispatchInputKey(tabId, 'ArrowRight', 'ArrowRight', 39, 0, context)
    }
    return {
      expectedValue,
      observedValue,
      matched:
        observedValue !== null &&
        observedValue.replace(/\r\n/g, '\n') === expectedValue.replace(/\r\n/g, '\n'),
      source: 'monaco',
      ...(observedValue === null ? { reason: 'monaco-model-unavailable' } : {}),
    }
  }

  const READ_BACK_TIMEOUT_MS = 500
  const READ_BACK_INTERVAL_MS = 50

  async function readBackValue(
    tabId: TabInput,
    selector: string,
    expected: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
    inputSource?: unknown,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    if (inputSource === 'monaco') {
      return await readBackMonaco(tab.id, selector, expected, frameSelector, context)
    }
    let observedValue: string | null = null
    // 先让受控组件完成当前事件循环，避免读到尚未回滚的中间 DOM 值。
    await new Promise((resolve) => setTimeout(resolve, READ_BACK_INTERVAL_MS))
    for (
      let elapsed = READ_BACK_INTERVAL_MS;
      elapsed <= READ_BACK_TIMEOUT_MS;
      elapsed += READ_BACK_INTERVAL_MS
    ) {
      context?.throwIfCancelled()
      const { value } = await evaluateInTabContext<{ observedValue: string | null }>(
        tab.id,
        `(() => {
          const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
          if (!node) return { observedValue: null };
          const current = node.type === 'checkbox' || node.type === 'radio'
            ? String(node.checked)
            : node.isContentEditable && !('value' in node)
              ? node.textContent ?? ''
              : node.value ?? '';
          return { observedValue: String(current) };
        })()`,
        withFrameSelectorOptions(
          frameSelector,
          context !== undefined ? { commandContext: context } : {},
        ),
      )
      observedValue = value?.observedValue ?? null
      if (observedValue === expected) {
        return { expectedValue: expected, observedValue, matched: true }
      }
      if (elapsed < READ_BACK_TIMEOUT_MS)
        await new Promise((resolve) => setTimeout(resolve, READ_BACK_INTERVAL_MS))
    }
    return { expectedValue: expected, observedValue, matched: false }
  }

  async function replaceValueWithKeyboard(
    tabId: TabInput,
    selector: string,
    value: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()
    await evaluateInTabContext(
      tab.id,
      `(() => {
        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        if (!node) return { found: false };
        node.focus();
        return { found: true };
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )
    await sendDebuggerCommand(
      tab.id,
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        key: 'a',
        code: 'KeyA',
        modifiers: 2,
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      },
      context,
    )
    await sendDebuggerCommand(tab.id, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'a',
      code: 'KeyA',
      modifiers: 2,
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    })
    await sendDebuggerCommand(tab.id, 'Input.insertText', { text: value }, context)
  }

  async function fillSelector(
    tabId: TabInput,
    selector: string,
    value: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
    expectedValue?: string,
  ) {
    const result = await fillElement(tabId, selector, value, frameSelector, context)
    if (expectedValue === undefined) return result

    let readBack = await readBackValue(
      tabId,
      selector,
      expectedValue,
      frameSelector,
      context,
      result.inputSource,
    )
    if (!readBack.matched && result.inputSource !== 'monaco') {
      // 受控日期/文本组件可能拒绝脚本赋值；只补一次真实键盘覆盖，避免重复提交或无限重试。
      await replaceValueWithKeyboard(tabId, selector, value, frameSelector, context)
      readBack = await readBackValue(tabId, selector, expectedValue, frameSelector, context)
    }
    return { ...result, readBack }
  }

  /** 批量填表：逐 field 串行执行 fillElement，单个失败不中断（语义同 batch 的
   *  continueOnError）。全部失败时也照常 200 返回，由 succeeded/failed 统计体现 */
  async function fillFields(
    tabId: TabInput,
    fields: FillFormField[],
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ): Promise<{
    results: Array<{ selector: string; ok: boolean; error?: string }>
    succeeded: number
    failed: number
  }> {
    const results: Array<{ selector: string; ok: boolean; error?: string }> = []
    let succeeded = 0
    let failed = 0
    for (const field of fields) {
      // 取消后不再填下一个字段，也不能把取消误报成普通字段失败
      context?.throwIfCancelled()
      try {
        await fillElement(tabId, field.selector, field.value, frameSelector, context)
        context?.throwIfCancelled()
        results.push({ selector: field.selector, ok: true })
        succeeded += 1
      } catch (error) {
        context?.throwIfCancelled()
        results.push({
          selector: field.selector,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
        failed += 1
      }
    }
    return { results, succeeded, failed }
  }

  async function scrollIntoViewSelector(
    tabId: TabInput,
    selector: string,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()
    const { value } = await evaluateInTabContext<ElementActionResult>(
      tab.id,
      `(() => {
        try {
          const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
          if (!node) return { found: false, reason: 'element not found' };
          try {
            node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          } catch (error) {
            node.scrollIntoView({ block: 'center', inline: 'center' });
          }
          return { found: true, selector: ${JSON.stringify(selector)} };
        } catch (error) {
          return {
            found: false,
            reason: error instanceof Error ? error.message : 'failed to scroll into view',
          };
        }
      })()`,
      withFrameSelectorOptions(
        frameSelector,
        context !== undefined ? { commandContext: context } : {},
      ),
    )

    if (value?.found) {
      return value
    }

    // 页面内执行异常（如滚动画廊报错）与元素缺失区分开，避免误报 STALE_REFERENCE
    if (value?.reason && value.reason !== 'element not found') {
      throw new Error(`failed to scroll into view: ${selector}: ${value.reason}`)
    }

    throw createElementNotFoundError(selector)
  }

  async function uploadFiles(
    tabId: TabInput,
    selector: string,
    filePaths: string[],
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    const { resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    const { tab, executionContextId } = await getFrameExecutionContext(tabId, frameSelector)
    const result = await sendDebuggerCommand<{
      result?: { objectId?: string }
      exceptionDetails?: {
        text?: string
        exception?: { description?: string }
      }
    }>(
      tab.id,
      'Runtime.evaluate',
      {
        expression: `(() => {
        ${getPageContextHelpersSource()}

        const node = deepQuerySelectorPreferVisible(document, ${JSON.stringify(resolvedSelector)});
        return node && node.tagName === 'INPUT' && node.type === 'file' ? node : null;
      })()`,
        awaitPromise: true,
        returnByValue: false,
        ...(executionContextId ? { contextId: executionContextId } : {}),
      },
      context,
    )

    // evaluate 抛异常时 result 是异常对象，其 objectId 若传给 setFileInputFiles 会产生误导性报错
    if (result?.exceptionDetails) {
      const details = result.exceptionDetails
      throw new Error(
        `failed to resolve file input ${selector}: ${details.exception?.description || details.text || 'unknown error'}`,
      )
    }

    const objectId = result?.result?.objectId
    if (!objectId) {
      throw new Error(`file input not found: ${selector}`)
    }

    try {
      context?.throwIfCancelled()
      await sendDebuggerCommand(
        tab.id,
        'DOM.setFileInputFiles',
        {
          files: filePaths,
          objectId,
        },
        context,
      )
    } finally {
      await sendDebuggerCommand(tab.id, 'Runtime.releaseObject', {
        objectId,
      }).catch(() => {})
    }

    return { found: true, files: filePaths }
  }

  return {
    checkElement,
    checkIsState,
    fillElement,
    readBackValue,
    fillFields,
    fillSelector,
    focusElement,
    requireMonacoFocus,
    getAttribute,
    scrollElement,
    scrollIntoViewSelector,
    selectOption,
    uploadFiles,
  }
}
