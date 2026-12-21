import type { DialogState, ExtensionState, SendDebuggerCommand } from './types.js'
import { getPageEpoch } from './targeting.js'
import type { createPlaywrightCdpBridge } from './playwright-cdp.js'
import type { Lazy } from './lazy.js'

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
  handlePageNavigation: (tabId: number) => void
  handleDebuggerDetach: (tabId: number) => void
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
        frame?: { parentId?: string | null }
      }

      if (
        typeof source?.tabId === 'number' &&
        ((method === 'Page.frameNavigated' && !navigationParams.frame?.parentId) ||
          method === 'Page.navigatedWithinDocument')
      ) {
        handlePageNavigation(source.tabId)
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
        pushBounded(
          state.session.pageErrors,
          {
            error:
              exceptionParams.exceptionDetails?.exception?.description ||
              exceptionParams.exceptionDetails?.text ||
              '',
            url: exceptionParams.exceptionDetails?.url || null,
            ...(errorLine !== undefined ? { line: errorLine } : {}),
            ...(errorColumn !== undefined ? { column: errorColumn } : {}),
            timestamp: Date.now(),
            tabId: typeof source?.tabId === 'number' ? source.tabId : null,
            pageEpoch: typeof source?.tabId === 'number' ? getPageEpoch(state, source.tabId) : null,
          },
          100,
        )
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
