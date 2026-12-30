import type { DialogState, ExtensionState, SendDebuggerCommand } from './types.js'
import { getPageEpoch } from './targeting.js'
import type { createPlaywrightCdpBridge } from './playwright-cdp.js'
import type { Lazy } from './lazy.js'
import { toTextValue } from '../../src/core/text.js'
import { isRecord } from '../../src/core/record.js'

export interface NetworkDomain {
  handleRequestPaused: (tabId: number, params: unknown) => Promise<void>
  handleEvent: (source: { tabId?: number }, method: string, params: unknown) => Promise<void>
}

export interface DebuggerEventBridgeDependencies {
  state: ExtensionState
  network: Lazy<NetworkDomain>
  /** 未构造 tracing 说明没有进行中的录制，事件直接跳过，不为每条 CDP 事件构造域。 */
  tracing?:
    | Lazy<{
        handleEvent: (source: { tabId?: number }, method: string, params: unknown) => void
        handleDetach: (tabId: number) => void
      }>
    | undefined
  video?: Lazy<{ handleDetach: (tabId: number) => void }> | undefined
  /** 未构造桥接说明没有 Playwright run，debugger 事件无需转交。 */
  playwrightCdp?: Lazy<ReturnType<typeof createPlaywrightCdpBridge>> | undefined
  sendDebuggerCommand: SendDebuggerCommand
  handlePageNavigation: (tabId: number, crossDocument: boolean) => void
  handleDebuggerDetach: (tabId: number) => void
}

/** 浏览器级 Log 错误文本上限，避免巨型消息撑爆 pageErrors */
const LOG_ERROR_MAX_TEXT_LENGTH = 2000
/** 同一未捕获 JS 异常会同时触发 Runtime.exceptionThrown 与 Log.entryAdded，按时间窗去重 */
const PAGE_ERROR_DEDUPE_WINDOW_MS = 2000

type PageErrorItem = NonNullable<ExtensionState['session']['pageErrors'][number]>
type PageErrorItemWithSource = PageErrorItem & {
  source?: 'log' | 'exception' | undefined
  logSource?: string | undefined
}

function truncateLogErrorText(text: string): string {
  return text.length > LOG_ERROR_MAX_TEXT_LENGTH
    ? `${text.slice(0, LOG_ERROR_MAX_TEXT_LENGTH)}...`
    : text
}

/**
 * 判断两条错误文本是否指向同一异常：Log 条目有时带 "Uncaught " 前缀或只含首行，
 * 而 exceptionThrown 的 description 带完整堆栈，因此归一化后允许包含匹配。
 */
function isSameErrorText(a: string, b: string): boolean {
  const left = a.replace(/^Uncaught\s+/i, '').trim()
  const right = b.replace(/^Uncaught\s+/i, '').trim()
  if (!left || !right) return false
  if (left === right) return true
  const shorter = left.length <= right.length ? left : right
  const longer = left.length <= right.length ? right : left
  // 太短的文本（如 "Error"）做包含匹配容易误判，只允许完全相等
  return shorter.length >= 8 && longer.includes(shorter)
}

/**
 * 检查时间窗内是否已有匹配的 pageError；onlyLogSourced 用于让 exceptionThrown
 * 只跳过已由 Log 写入的重复项，不改变既有异常记录口径。
 */
function hasRecentMatchingPageError(
  state: ExtensionState,
  tabId: number | null,
  text: string,
  url: string,
  now: number,
  onlyLogSourced: boolean,
): boolean {
  return state.session.pageErrors.some((existing) => {
    if (existing.tabId !== tabId) return false
    if (now - existing.timestamp > PAGE_ERROR_DEDUPE_WINDOW_MS) return false
    if (onlyLogSourced && (existing as PageErrorItemWithSource).source !== 'log') return false
    // 不同 URL 的同文案（例如多个模块都 404）是不同错误，URL 都已知时必须一致
    if (existing.url && url && existing.url !== url) return false
    return isSameErrorText(existing.error, text)
  })
}

function pushBounded<T>(list: T[], item: T, maxSize: number): void {
  list.push(item)
  if (list.length > maxSize) {
    list.splice(0, list.length - maxSize)
  }
}

function stringifyRemoteValue(value: unknown): string {
  if (!value) {
    return ''
  }

  const remoteValue = value as {
    value?: unknown
    unserializableValue?: string
    description?: string
    type?: string
  }

  if (Object.prototype.hasOwnProperty.call(remoteValue, 'value')) {
    if (typeof remoteValue.value === 'string') {
      return remoteValue.value
    }

    try {
      return JSON.stringify(remoteValue.value)
    } catch (error) {
      console.debug('failed to stringify remote value', error)
      return String(remoteValue.value)
    }
  }

  if (remoteValue.unserializableValue) {
    return remoteValue.unserializableValue
  }

  return remoteValue.description || remoteValue.type || ''
}

export function createDebuggerEventBridge({
  state,
  network,
  tracing,
  video,
  playwrightCdp,
  sendDebuggerCommand,
  handlePageNavigation,
  handleDebuggerDetach,
}: DebuggerEventBridgeDependencies): { setupDebuggerEventListeners: () => void } {
  function setupDebuggerEventListeners() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (tracing?.isInitialized()) tracing().handleEvent(source, method, params)
      const navigationParams = params as {
        frame?: { parentId?: string | null; loaderId?: string }
      }

      const tabId = source?.tabId
      const isMainFrameCommit =
        method === 'Page.frameNavigated' && !navigationParams.frame?.parentId
      if (
        typeof tabId === 'number' &&
        (isMainFrameCommit || method === 'Page.navigatedWithinDocument')
      ) {
        // Page.enable 后会补发当前文档的 frameNavigated：首次见到 loaderId 只建基线，避免把刚 attach 抓到的请求切进新代次
        let networkCrossDocument = false
        if (isMainFrameCommit) {
          const loaderId = navigationParams.frame?.loaderId
          if (typeof loaderId === 'string' && loaderId) {
            const loaderIds =
              state.targeting.networkLoaderIds ??
              (state.targeting.networkLoaderIds = new Map<number, string>())
            const previousLoaderId = loaderIds.get(tabId)
            loaderIds.set(tabId, loaderId)
            networkCrossDocument = previousLoaderId !== undefined && previousLoaderId !== loaderId
          } else {
            networkCrossDocument = true
          }
        }
        // 只有主框架跨文档导航才推进 networkEpoch；navigatedWithinDocument 仍会让 pageEpoch 与元素引用失效
        handlePageNavigation(tabId, networkCrossDocument)
      }

      if (method === 'Runtime.consoleAPICalled') {
        const consoleParams = params as {
          type?: string
          args?: unknown[]
        }

        // 控制台消息可能含巨型数组（如 rAF 每帧打印的动画数据），逐项 stringify 开销过大，
        // 这里直接限制每个参数的字符串长度

        const messageText = Array.isArray(consoleParams.args)
          ? consoleParams.args
              .map((item: unknown) => {
                try {
                  const text = stringifyRemoteValue(item)
                  return text.length > 500 ? text.slice(0, 500) + '...' : text
                } catch {
                  return ''
                }
              })
              .join(' ')
          : ''

        pushBounded(
          state.session.consoleMessages,
          {
            type: String(consoleParams.type || ''),
            text: messageText,
            timestamp: Date.now(),
            tabId: typeof source?.tabId === 'number' ? source.tabId : null,
            pageEpoch: typeof source?.tabId === 'number' ? getPageEpoch(state, source.tabId) : null,
          },
          500,
        )
      }

      if (method === 'Runtime.exceptionThrown') {
        const exceptionParams = params as {
          exceptionDetails?: {
            exception?: { description?: string }
            text?: string
            url?: string
            lineNumber?: number
            columnNumber?: number
          }
        }

        const errorLine = exceptionParams.exceptionDetails?.lineNumber
        const errorColumn = exceptionParams.exceptionDetails?.columnNumber
        const errorText =
          exceptionParams.exceptionDetails?.exception?.description ||
          exceptionParams.exceptionDetails?.text ||
          ''
        const errorUrl = exceptionParams.exceptionDetails?.url || ''
        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        const now = Date.now()
        // 同一异常可能先由 Log.entryAdded 写入（source: 'log'），避免 errors 翻倍
        if (!hasRecentMatchingPageError(state, tabId, errorText, errorUrl, now, true)) {
          const record: PageErrorItemWithSource = {
            error: errorText,
            url: errorUrl || null,
            ...(errorLine !== undefined ? { line: errorLine } : {}),
            ...(errorColumn !== undefined ? { column: errorColumn } : {}),
            timestamp: now,
            tabId,
            pageEpoch: tabId === null ? null : getPageEpoch(state, tabId),
            source: 'exception',
          }
          pushBounded<PageErrorItem>(state.session.pageErrors, record, 100)
        }
      }

      if (method === 'Log.entryAdded') {
        const logParams = params as { entry?: unknown } | null | undefined
        const entry = isRecord(logParams?.entry) ? logParams.entry : null
        // 只把 error 级浏览器日志写入 pageErrors；warning/info 不污染 errors
        if (entry && toTextValue(entry.level) === 'error') {
          const text = truncateLogErrorText(toTextValue(entry.text))
          if (text) {
            const url = toTextValue(entry.url)
            const tabId = typeof source?.tabId === 'number' ? source.tabId : null
            const now = Date.now()
            // 同一异常可能已由 Runtime.exceptionThrown 写入，重复的 Log 条目跳过
            if (!hasRecentMatchingPageError(state, tabId, text, url, now, false)) {
              const line = typeof entry.lineNumber === 'number' ? entry.lineNumber : undefined
              const column = typeof entry.columnNumber === 'number' ? entry.columnNumber : undefined
              const logSource = toTextValue(entry.source)
              const record: PageErrorItemWithSource = {
                error: text,
                url: url || null,
                ...(line !== undefined ? { line } : {}),
                ...(column !== undefined ? { column } : {}),
                timestamp: now,
                tabId,
                pageEpoch: tabId === null ? null : getPageEpoch(state, tabId),
                source: 'log',
                ...(logSource ? { logSource } : {}),
              }
              pushBounded<PageErrorItem>(state.session.pageErrors, record, 100)
            }
          }
        }
      }

      if (method === 'Page.javascriptDialogOpening') {
        const dialogParams = params as {
          type?: string
          message?: string
          defaultPrompt?: string
          url?: string
        }

        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        const dialogState: DialogState = {
          open: true,
          type: String(dialogParams.type || ''),
          message: String(dialogParams.message || ''),
          defaultPrompt: String(dialogParams.defaultPrompt || ''),
          url: dialogParams.url ? String(dialogParams.url) : null,
          openedAt: new Date().toISOString(),
        }
        if (tabId !== null) {
          state.session.dialogs.set(tabId, dialogState)
        }

        if (
          ['alert', 'beforeunload'].includes(dialogState.type) &&
          tabId !== null &&
          state.session.dialogAutoAccept !== false
        ) {
          void sendDebuggerCommand(tabId, 'Page.handleJavaScriptDialog', {
            accept: true,
          })
            .then(() => {
              state.session.dialogs.delete(tabId)
              state.session.lastDialog = {
                tabId,
                type: dialogState.type,
                message: dialogState.message,
                handledBy: 'auto-accept',
                accepted: true,
                openedAt: dialogState.openedAt,
                handledAt: new Date().toISOString(),
              }
            })
            .catch((error) => {
              // auto-accept 失败时同样清理 dialog，避免状态残留影响后续命令诊断
              state.session.dialogs.delete(tabId)
              state.session.lastDialog = {
                tabId,
                type: dialogState.type,
                message: dialogState.message,
                handledBy: 'auto-accept',
                accepted: false,
                openedAt: dialogState.openedAt,
                handledAt: new Date().toISOString(),
              }
              console.error('failed to auto accept dialog', error)
            })
        }
      }

      if (method === 'Page.javascriptDialogClosed') {
        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        if (tabId !== null) {
          const openDialog = state.session.dialogs.get(tabId)
          if (openDialog) {
            // 未被自动 accept 或 dialog 命令处理时，把关闭事件记为 page-closed。
            // auto-accept/dialog 命令的写入路径若后到会覆盖这里，最终记录保持一致
            state.session.dialogs.delete(tabId)
            state.session.lastDialog = {
              tabId,
              type: openDialog.type,
              message: openDialog.message,
              handledBy: 'page-closed',
              accepted: false,
              openedAt: openDialog.openedAt,
              handledAt: new Date().toISOString(),
            }
          } else {
            state.session.dialogs.delete(tabId)
          }
        }
      }

      if (method === 'Fetch.requestPaused') {
        const tabId = typeof source?.tabId === 'number' ? source.tabId : null
        // 只有 start 完成 Fetch.disable 接管后（ownsFetch）才交给 Playwright；start 等待在途命令期间仍由扩展放行
        if (
          tabId !== null &&
          !(playwrightCdp?.isInitialized() && playwrightCdp().ownsFetch(tabId))
        ) {
          void network()
            .handleRequestPaused(tabId, params)
            .catch((error) => {
              console.error('failed to handle paused network request', error)
            })
        }
      }

      if (
        method === 'Network.requestWillBeSent' ||
        method === 'Network.responseReceived' ||
        method === 'Network.loadingFinished' ||
        method === 'Network.loadingFailed'
      ) {
        void network()
          .handleEvent(source, method, params)
          .catch((error) => {
            console.error('failed to record network event', error)
          })
      }

      if (playwrightCdp?.isInitialized()) {
        playwrightCdp().handleDebuggerEvent(source, method, params)
      }
    })

    chrome.debugger.onDetach?.addListener((source) => {
      if (typeof source?.tabId !== 'number') {
        return
      }

      if (tracing?.isInitialized()) tracing().handleDetach(source.tabId)
      if (video?.isInitialized()) video().handleDetach(source.tabId)
      if (playwrightCdp?.isInitialized()) playwrightCdp().handleDebuggerDetach(source)
      handleDebuggerDetach(source.tabId)
    })
  }

  return { setupDebuggerEventListeners }
}
