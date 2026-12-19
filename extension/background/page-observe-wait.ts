import { createToolError } from '../../src/core/tool-error.js'
import { escapeRegExp } from '../../src/core/text.js'
import type { CommandExecutionContext } from './command-queue.js'
import type { PageObserveDependencies } from './page-observe-context.js'
import { waitForDelay } from './page-input-navigation-helpers.js'
import { PAGE_CONTEXT_HELPERS_SOURCE } from './page-script-sources.js'
import { withFrameSelectorOptions } from './targeting.js'
import { sleep } from './timers.js'
import type { FrameSelector, TabInput } from './types.js'

function withCommandContextOptions(context?: CommandExecutionContext) {
  return context ? { commandContext: context } : {}
}

async function pollUntil<TResult>(
  timeout: number,
  step: () => Promise<TResult | null>,
  timeoutMessage: string,
  context?: CommandExecutionContext,
): Promise<TResult> {
  const startTime = Date.now()

  while (true) {
    context?.throwIfCancelled()
    const result = await step()
    context?.throwIfCancelled()
    if (result !== null) {
      return result
    }

    const elapsed = Date.now() - startTime
    if (elapsed >= timeout) break
    // 最后一次睡眠后仍再确认一次：条件可能在预算边界前刚满足，不能在此时直接退出循环。
    // 等待间隔同样可被取消即时唤醒，避免取消后仍按 100ms 节奏继续探测。
    await waitForDelay(Math.min(100, timeout - elapsed), sleep, context)
  }

  throw createToolError('WAIT_NOT_CONFIRMED', timeoutMessage, { details: { timeoutMs: timeout } })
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

function globToRegExp(pattern: string): RegExp {
  const escaped = escapeRegExp(pattern)
    .replaceAll('\\*\\*', '.*')
    .replaceAll('\\*', '[^/]*')
    .replaceAll('\\?', '.')
  return new RegExp(`^${escaped}$`)
}

function matchesUrlPattern(currentUrl: string, pattern: string): boolean {
  const normalizedPattern = String(pattern || '').trim()
  if (!normalizedPattern) {
    return false
  }

  if (currentUrl.includes(normalizedPattern)) {
    return true
  }

  if (normalizedPattern.includes('*') || normalizedPattern.includes('?')) {
    try {
      return globToRegExp(normalizedPattern).test(currentUrl)
    } catch {
      return false
    }
  }

  // 不将用户输入当作 RegExp 执行，避免 ReDoS 和意外语义；子串匹配已覆盖绝大多数 URL 等待场景。
  return false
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
    timeout = 100000,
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
    timeout = 100000,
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
    state = 'visible',
    timeout = 100000,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    const { tab, resolvedSelector } = await resolveElementSelectorForTab(tabId, selector)
    context?.throwIfCancelled()
    const hidden = state === 'hidden'

    const getVisibleSignature = async () => {
      const { value } = await evaluateInTabContext<{ signature: string } | null>(
        tab.id,
        `(() => {
${PAGE_CONTEXT_HELPERS_SOURCE}

          const visibleNodes = Array.from(deepQuerySelectorAll(document, ${JSON.stringify(resolvedSelector)})).filter((node) => {
            if (!(node instanceof HTMLElement)) {
              return false;
            }

            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) {
              return false;
            }

            const style = node.ownerDocument.defaultView.getComputedStyle(node);
            return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') !== 0;
          });

          if (visibleNodes.length === 0) {
            return null;
          }

          const fingerprint = visibleNodes
            .slice(0, 5)
            .map((node) => {
              const text = collapseWhitespace(node.innerText || node.textContent || '').slice(0, 80);
              const rect = node.getBoundingClientRect();
              const href = typeof node.href === 'string' ? node.href : node.getAttribute('href') || '';
              return [text, href, Math.round(rect.top), Math.round(rect.left), Math.round(rect.width), Math.round(rect.height)].join('~');
            })
            .join('|');

          return { signature: String(visibleNodes.length) + ':' + fingerprint };
        })()`,
        withFrameSelectorOptions(frameSelector, withCommandContextOptions(context)),
      )

      return value?.signature || null
    }

    if (state === 'stable') {
      let previousSignature: string | null = null
      let stableRounds = 0

      return await pollUntil(
        timeout,
        async () => {
          const signature = await getVisibleSignature()

          if (!signature) {
            previousSignature = null
            stableRounds = 0
            return null
          }

          if (signature === previousSignature) {
            stableRounds += 1
          } else {
            previousSignature = signature
            stableRounds = 0
          }

          return stableRounds >= 1
            ? { waited: true, condition: 'selector-stable', selector, state }
            : null
        },
        `wait stable timeout: ${selector}`,
        context,
      )
    }

    if (state === 'new') {
      let baselineSignature: string | null = null

      return await pollUntil(
        timeout,
        async () => {
          const signature = await getVisibleSignature()

          if (!signature) {
            return null
          }

          if (baselineSignature === null) {
            baselineSignature = signature
            return null
          }

          return signature !== baselineSignature
            ? { waited: true, condition: 'selector-new', selector, state }
            : null
        },
        `wait new timeout: ${selector}`,
        context,
      )
    }

    return await pollUntil(
      timeout,
      async () => {
        const { value } = await evaluateInTabContext(
          tab.id,
          `(() => {
${PAGE_CONTEXT_HELPERS_SOURCE}

            const node = deepQuerySelector(document, ${JSON.stringify(resolvedSelector)});
            const visible = Boolean(node) && (() => {
              const rect = node.getBoundingClientRect();
              const style = node.ownerDocument.defaultView.getComputedStyle(node);
              return rect.width > 0 && rect.height > 0 &&
                style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
            })();
            return ${hidden ? '!visible' : 'visible'};
          })()`,
          withFrameSelectorOptions(frameSelector, withCommandContextOptions(context)),
        )

        return value === true ? { waited: true, condition: 'selector', selector, state } : null
      },
      `wait selector timeout: ${selector}`,
      context,
    )
  }

  async function waitForUrl(
    tabId: TabInput,
    urlPattern: string,
    timeout = 100000,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await pollUntil(
      timeout,
      async () => {
        const { value } = await evaluateInTabContext<string>(
          tabId,
          'window.location.href',
          withFrameSelectorOptions(frameSelector, withCommandContextOptions(context)),
        )
        const currentUrl = value || ''
        if (!matchesUrlPattern(currentUrl, urlPattern)) {
          return null
        }

        return {
          waited: true,
          condition: 'url',
          url: currentUrl,
          pattern: urlPattern,
        }
      },
      `wait url timeout: ${urlPattern}`,
      context,
    )
  }

  async function waitForText(
    tabId: TabInput,
    text: string,
    timeout = 100000,
    frameSelector: FrameSelector,
    gone = false,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await pollUntil(
      timeout,
      async () => {
        // 匹配在页面内完成，每轮 poll 只回传布尔值，避免整页 innerText 经 CDP 回传。
        // 文本判断复用深度遍历：document.body.innerText 不含 open shadow root 内的业务文本。
        // gone 时条件取反：body 不存在也视为"已消失"，与 textGone 语义对齐
        const { value } = await evaluateInTabContext<boolean>(
          tabId,
          `(() => {
${PAGE_CONTEXT_HELPERS_SOURCE}

            const found = document.body
              ? deepTextIncludes(document, ${JSON.stringify(text)})
              : false;
            return ${gone ? '!found' : 'found'};
          })()`,
          withFrameSelectorOptions(frameSelector, withCommandContextOptions(context)),
        )
        return value === true
          ? { waited: true, condition: gone ? 'text-gone' : 'text', text }
          : null
      },
      `wait ${gone ? 'text-gone' : 'text'} timeout: ${text}`,
      context,
    )
  }

  async function waitForExpression(
    tabId: TabInput,
    expression: string,
    timeout = 100000,
    frameSelector: FrameSelector,
    context?: CommandExecutionContext,
  ) {
    context?.throwIfCancelled()
    return await pollUntil(
      timeout,
      async () => {
        const { value } = await evaluateInTabContext(
          tabId,
          `((async () => {
            try {
              return Boolean(await Promise.resolve(Function('return (' + ${JSON.stringify(expression)} + ')')()));
            } catch (error) {
              return false;
            }
          })())`,
          // 单次 poll 的 evaluate 上限比 wait 自身超时更长：长 wait 不会被默认 60s 掐断，
          // 整体超时由 pollUntil 自己兜底并给出明确的 wait timeout 错误
          withFrameSelectorOptions(frameSelector, {
            timeoutMs: timeout + 5000,
            ...withCommandContextOptions(context),
          }),
        )

        return value === true ? { waited: true, condition: 'fn', expression } : null
      },
      `wait fn timeout: ${expression}`,
      context,
    )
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
