import { createToolError } from '../../src/core/tool-error.js'
import { DEFAULT_WAIT_STATE, DEFAULT_WAIT_TIMEOUT_MS } from '../../src/core/wait.js'
import type { CommandExecutionContext } from './command-queue.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { waitForPageCondition } from './page-observe-wait-condition.js'
import { waitForDelay } from './page-input-navigation-helpers.js'
import { withFrameSelectorOptions } from './targeting.js'
import { sleep } from './timers.js'
import type { FrameSelector, TabInput } from './types.js'

function withCommandContextOptions(context?: CommandExecutionContext) {
  return context ? { commandContext: context } : {}
}

function waitForDebuggerEvent<TResult>(
  tabId: number,
  timeout: number,
  enable: () => Promise<void>,
  matches: (source: { tabId?: number }, method: string, params?: unknown) => boolean,
  buildResult: () => TResult,
  timeoutMessage: string,
  context?: CommandExecutionContext,
): Promise<TResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null
    let listening = false

    // 统一在一处收敛 listener/timeout/abort 清理，避免新增等待类型时遗漏解除订阅。
    const cleanup = () => {
      if (listening) {
        chrome.debugger.onEvent.removeListener(listener)
        listening = false
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
      context?.signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const succeed = (result: TResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const onAbort = () => {
      if (!context) return
      try {
        context.throwIfCancelled()
      } catch (error) {
        fail(error)
      }
    }

    const listener = (source: { tabId?: number }, method: string, params?: unknown) => {
      if (settled) return
      if (source.tabId !== tabId || !matches(source, method, params)) return
      // 事件可能迟到在取消之后；已取消的 wait 不能用迟到事件完成。
      if (context?.cancelled) {
        onAbort()
        return
      }
      succeed(buildResult())
    }

    try {
      context?.throwIfCancelled()
    } catch (error) {
      reject(error)
      return
    }

    timeoutId = setTimeout(() => {
      fail(
        createToolError('WAIT_NOT_CONFIRMED', timeoutMessage, { details: { timeoutMs: timeout } }),
      )
    }, timeout)

    chrome.debugger.onEvent.addListener(listener)
    listening = true
    context?.signal.addEventListener('abort', onAbort, { once: true })
    // abort 可能落在 throwIfCancelled 与 listener 注册之间；AbortSignal 不会补发旧事件。
    if (context?.signal.aborted) onAbort()
    // 已经取消时不再 enable：否则 Page.enable 等命令仍会打到页面，白白留下副作用。
    if (settled) return
    enable().catch((error) => fail(error))
  })
}

/**
 * 创建等待能力：按条件轮询页面状态，带超时预算与取消支持。
 */
export function createWaitFeature({
  getTargetTab,
  resolveElementSelectorForTab,
  evaluateInTabContext,
  sendDebuggerCommand,
}: PageObserveDependencies) {
  async function waitForLoadEvent(
    tabId: TabInput,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    // 页面可能早已加载完成，之后不会再触发 load 事件，先查 readyState 避免空等到超时
    const { value: readyState } = await evaluateInTabContext<string>(
      tab.id,
      'document.readyState',
      withFrameSelectorOptions(null, withCommandContextOptions(context)),
    )
    context?.throwIfCancelled()
    if (readyState === 'complete') {
      return { waited: true, condition: 'load' }
    }

    return await waitForDebuggerEvent(
      tab.id,
      timeout,
      async () => {
        await sendDebuggerCommand(tab.id, 'Page.enable', {}, context)
      },
      (_, method) => method === 'Page.loadEventFired',
      () => ({ waited: true, condition: 'load' }),
      'wait load timeout',
      context,
    )
  }

  async function waitForNetworkIdle(
    tabId: TabInput,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    const tab = await getTargetTab(tabId)
    context?.throwIfCancelled()
    return await waitForDebuggerEvent(
      tab.id,
      timeout,
      async () => {
        await Promise.all([
          sendDebuggerCommand(tab.id, 'Page.enable', {}, context),
          sendDebuggerCommand(tab.id, 'Page.setLifecycleEventsEnabled', { enabled: true }, context),
        ])
      },
      (_, method, params) => {
        const lifecycleParams = params as { name?: string } | undefined
        return method === 'Page.lifecycleEvent' && lifecycleParams?.name === 'networkidle'
      },
      () => ({ waited: true, condition: 'networkidle' }),
      'wait networkidle timeout',
      context,
    )
  }

  async function waitForSelectorState(
    tabId: TabInput,
    selector: string,
    state = DEFAULT_WAIT_STATE,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()

    if (state === 'stable' || state === 'new') {
      const setupSource = `
        const getVisibleSignature = () => {
          const visibleNodes = Array.from(deepQuerySelectorAll(document, ${JSON.stringify(resolvedSelector)})).filter((node) => {
            if (!(node instanceof HTMLElement)) return false;
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = node.ownerDocument.defaultView.getComputedStyle(node);
            return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') !== 0;
          });
          if (visibleNodes.length === 0) return null;
          const fingerprint = visibleNodes.slice(0, 5).map((node) => {
            const text = collapseWhitespace(node.innerText || node.textContent || '').slice(0, 80);
            const rect = node.getBoundingClientRect();
            const href = typeof node.href === 'string' ? node.href : node.getAttribute('href') || '';
            return [text, href, Math.round(rect.top), Math.round(rect.left), Math.round(rect.width), Math.round(rect.height)].join('~');
          }).join('|');
          return String(visibleNodes.length) + ':' + fingerprint;
        };`
      const checkSource =
        state === 'stable'
          ? `
          const signature = getVisibleSignature();
          const now = Date.now();
          if (!signature) {
            previousSignature = null;
            stableRounds = 0;
            stableSince = 0;
            return null;
          }
          if (signature !== previousSignature) {
            previousSignature = signature;
            stableRounds = 0;
            stableSince = now;
            return null;
          }
          stableRounds += 1;
          return stableRounds >= 1 && now - stableSince >= 100
            ? { waited: true, condition: 'selector-stable', selector: ${JSON.stringify(selector)}, state: ${JSON.stringify(state)} }
            : null;`
          : `
          const signature = getVisibleSignature();
          if (!signature) return null;
          if (baselineSignature === null) {
            baselineSignature = signature;
            return null;
          }
          return signature !== baselineSignature
            ? { waited: true, condition: 'selector-new', selector: ${JSON.stringify(selector)}, state: ${JSON.stringify(state)} }
            : null;`
      return await waitForPageCondition({
        evaluateInTabContext,
        tabId: tab.id,
        frameSelector,
        timeout,
        timeoutMessage: `wait ${state} timeout: ${selector}`,
        ...(context ? { context } : {}),
        definition: {
          setupSource,
          checkSource,
          observeMutations: true,
          state: {
            initial: {
              previousSignature: null,
              stableRounds: 0,
              baselineSignature: null,
              stableSince: 0,
            },
            readSource: '({ previousSignature, stableRounds, baselineSignature, stableSince })',
          },
        },
      })
    }

    const hidden = state === 'hidden'
    return await waitForPageCondition({
      evaluateInTabContext,
      tabId: tab.id,
      frameSelector,
      timeout,
      timeoutMessage: `wait selector timeout: ${selector}`,
      ...(context ? { context } : {}),
      definition: {
        observeMutations: true,
        checkSource: `
          const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
          const visible = Boolean(node) && (() => {
            const rect = node.getBoundingClientRect();
            const style = node.ownerDocument.defaultView.getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 &&
              style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
          })();
          return ${hidden ? '!visible' : 'visible'}
            ? { waited: true, condition: 'selector', selector: ${JSON.stringify(selector)}, state: ${JSON.stringify(state)} }
            : null;`,
      },
    })
  }

  async function waitForUrl(
    tabId: TabInput,
    urlPattern: string,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await waitForPageCondition({
      evaluateInTabContext,
      tabId,
      frameSelector,
      timeout,
      timeoutMessage: `wait url timeout: ${urlPattern}`,
      ...(context ? { context } : {}),
      definition: {
        observeMutations: false,
        observeUrl: true,
        checkSource: `
          const currentUrl = window.location.href || '';
          return matchesWaitUrlPattern(currentUrl, ${JSON.stringify(urlPattern)})
            ? { waited: true, condition: 'url', url: currentUrl, pattern: ${JSON.stringify(urlPattern)} }
            : null;`,
      },
    })
  }

  async function waitForText(
    tabId: TabInput,
    text: string,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    frameSelector: FrameSelector,
    gone = false,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await waitForPageCondition({
      evaluateInTabContext,
      tabId,
      frameSelector,
      timeout,
      timeoutMessage: `wait ${gone ? 'text-gone' : 'text'} timeout: ${text}`,
      ...(context ? { context } : {}),
      definition: {
        observeMutations: true,
        checkSource: `
          // gone 时 body 不存在也视为已消失；深度遍历覆盖 open shadow root。
          const found = document.body
            ? deepTextIncludes(document, ${JSON.stringify(text)})
            : false;
          return ${gone ? '!found' : 'found'}
            ? { waited: true, condition: ${JSON.stringify(gone ? 'text-gone' : 'text')}, text: ${JSON.stringify(text)} }
            : null;`,
      },
    })
  }

  async function waitForExpression(
    tabId: TabInput,
    expression: string,
    timeout = DEFAULT_WAIT_TIMEOUT_MS,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await waitForPageCondition({
      evaluateInTabContext,
      tabId,
      frameSelector,
      timeout,
      timeoutMessage: `wait fn timeout: ${expression}`,
      ...(context ? { context } : {}),
      definition: {
        // fn 无法被事件驱动；若因 DOM 变化提前唤醒会与自身修改 DOM 形成无间隔忙等，
        // 因此保持 100ms 节拍（可见页页内 timer、隐藏页扩展侧短 evaluate）。
        observeMutations: false,
        checkSource: `
          try {
            const matched = Boolean(await Promise.resolve(Function('return (' + ${JSON.stringify(expression)} + ')')()));
            return matched
              ? { waited: true, condition: 'fn', expression: ${JSON.stringify(expression)} }
              : null;
          } catch (error) {
            return null;
          }`,
      },
    })
  }

  async function waitWithTimeout(_tabId: TabInput, ms: number, context?: CommandExecutionContext) {
    await waitForDelay(ms, sleep, context)
    context?.throwIfCancelled()
    return { waited: true, condition: 'time', ms }
  }

  return {
    waitForExpression,
    waitForLoadEvent,
    waitForNetworkIdle,
    waitForSelectorState,
    waitForText,
    waitForUrl,
    waitWithTimeout,
  }
}
