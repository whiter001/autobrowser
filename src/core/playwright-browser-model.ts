/*
 * Copyright (c) Microsoft Corporation.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Ported from microsoft/playwright via playwright-extension-cli:
 * packages/playwright-core/src/tools/mcp/browserModel.ts
 */

export type CDPMessage = {
  id?: number
  sessionId?: string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message: string }
}

type SendCommand = (method: string, params: unknown) => Promise<unknown>
type SendToCDPClient = (message: CDPMessage) => void

/** Target.getTargetInfo 的返回结构；未知字段由调用方按原样透传。 */
export type CDPTargetInfo = {
  targetId: string
  [key: string]: unknown
}

export type DebuggerSession = {
  tabId?: number
  extensionId?: string
  targetId?: string
  sessionId?: string
}
export type Debuggee = { tabId?: number; extensionId?: string; targetId?: string }
export type PlaywrightTab = {
  id?: number
  index: number
  windowId: number
  openerTabId?: number
  url?: string
  title?: string
  active: boolean
  pinned: boolean
}

type TabSession = {
  tabId: number
  sessionId: string
  targetInfo: CDPTargetInfo | undefined
  childSessions: Set<string>
}

function reportBridgeError(error: unknown): void {
  console.error('[autobrowser] Playwright bridge task failed:', error)
}

/** 把 chrome.tabs/debugger 的标识翻译成 Playwright 期待的 CDP target/session 模型。 */
export class PlaywrightBrowserModel {
  private _sendToExtension: SendCommand
  private _sendToCDPClient: SendToCDPClient | null = null
  private _knownTabs = new Map<number, PlaywrightTab>()
  private _tabSessions = new Map<number, TabSession>()
  private _autoAttach = false
  private _nextSessionId = 1

  constructor(sendCommand: SendCommand) {
    this._sendToExtension = sendCommand
  }

  connectOverCDP(sendToCDPClient: SendToCDPClient): void {
    this._sendToCDPClient = sendToCDPClient
  }

  private _emit(message: CDPMessage): void {
    this._sendToCDPClient?.(message)
  }

  onTabCreated(tab: PlaywrightTab): void {
    if (tab.id === undefined) return
    this._knownTabs.set(tab.id, tab)
    if (this._autoAttach) void this._attachTab(tab.id).catch(reportBridgeError)
  }

  onTabRemoved(tabId: number): void {
    this._knownTabs.delete(tabId)
    this._detachTab(tabId)
  }

  onDebuggerEvent(source: DebuggerSession, method: string, params: unknown): void {
    if (source.tabId === undefined) return
    const tabSession = this._tabSessions.get(source.tabId)
    if (!tabSession) return
    const childSessionId = (params as { sessionId?: string } | undefined)?.sessionId
    if (method === 'Target.attachedToTarget' && childSessionId)
      tabSession.childSessions.add(childSessionId)
    else if (method === 'Target.detachedFromTarget' && childSessionId)
      tabSession.childSessions.delete(childSessionId)
    const sessionId = source.sessionId || tabSession.sessionId
    this._emit({ sessionId, method, params })
  }

  onDebuggerDetach(source: Debuggee): void {
    if (typeof source.tabId === 'number') this._detachTab(source.tabId)
  }

  async enableAutoAttach(): Promise<void> {
    this._autoAttach = true
    const tabIds = [...this._knownTabs.keys()]
    await Promise.all(tabIds.map((tabId) => this._attachTab(tabId).catch(reportBridgeError)))
  }

  async closeTarget(targetId: unknown): Promise<{ success: boolean }> {
    const tabSession = targetId
      ? this._findTabSession((session) => session.targetInfo?.targetId === targetId)
      : undefined
    if (!tabSession) return { success: false }
    await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId])
    return { success: true }
  }

  getTargetInfo(sessionId: string | undefined): CDPTargetInfo | undefined {
    if (!sessionId) return undefined
    return this._findTabSession((session) => session.sessionId === sessionId)?.targetInfo
  }

  async sendBrowserCommand(method: string, params: unknown): Promise<unknown> {
    const tabSession = this._tabSessions.values().next().value
    if (!tabSession) throw new Error(`No attached tab to forward browser-level command: ${method}`)
    return await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId: tabSession.tabId },
      method,
      params,
    ])
  }

  async sendCommand(sessionId: string, method: string, params: unknown): Promise<unknown> {
    let tabSession = this._findTabSession((session) => session.sessionId === sessionId)
    let cdpSessionId: string | undefined
    if (!tabSession) {
      tabSession = this._findTabSession((session) => session.childSessions.has(sessionId))
      cdpSessionId = sessionId
    }
    if (!tabSession) throw new Error(`No tab found for sessionId: ${sessionId}`)
    return await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId: tabSession.tabId, sessionId: cdpSessionId },
      method,
      params,
    ])
  }

  private async _attachTab(tabId: number): Promise<TabSession> {
    const existing = this._tabSessions.get(tabId)
    if (existing) return existing
    await this._sendToExtension('chrome.debugger.attach', [{ tabId }, '1.3'])
    const result = await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId },
      'Target.getTargetInfo',
    ])
    const targetInfo = (result as { targetInfo?: CDPTargetInfo } | null | undefined)?.targetInfo
    const sessionId = `autobrowser-tab-${this._nextSessionId++}`
    const tabSession: TabSession = { tabId, sessionId, targetInfo, childSessions: new Set() }
    this._tabSessions.set(tabId, tabSession)
    this._emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: false,
      },
    })
    return tabSession
  }

  private _detachTab(tabId: number): void {
    const tabSession = this._tabSessions.get(tabId)
    if (!tabSession) return
    this._tabSessions.delete(tabId)
    this._emit({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: tabSession.sessionId,
        targetId: tabSession.targetInfo?.targetId,
      },
    })
  }

  private _findTabSession(predicate: (session: TabSession) => boolean): TabSession | undefined {
    for (const session of this._tabSessions.values()) {
      if (predicate(session)) return session
    }
    return undefined
  }
}
