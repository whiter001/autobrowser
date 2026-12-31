import { toTextValue } from '../../src/core/text.js'
import { RELAY_PORT_STORAGE_KEY, STORAGE_KEY, normalizeRelayPort } from '../shared.js'
import type { createPlaywrightCdpBridge } from './playwright-cdp.js'
import type { Lazy } from './lazy.js'
import type { ExtensionState } from './types.js'

// Chrome 允许的最小周期就是 0.5 分钟；用它做 MV3 service worker 的保活唤醒
const KEEPALIVE_ALARM_NAME = 'autobrowser-keepalive'
const KEEPALIVE_ALARM_PERIOD_MINUTES = 0.5

export interface ConnectionChromeListenerDependencies {
  state: ExtensionState
  playwrightCdp?: Lazy<ReturnType<typeof createPlaywrightCdpBridge>> | undefined
  clearTabRuntimeState: (tabId: number) => void
  detachDebugger: (tabId: number) => Promise<void>
  getDialogStatus: () => Record<string, unknown>
  getToken: () => Promise<string>
  saveToken: (token: string) => Promise<void>
  connect: () => Promise<void>
  requestReconnect: () => void
  persistDiagnostics: () => void
}

/**
 * 注册 Chrome runtime / storage / tabs 监听并维护 MV3 保活 alarm。
 * 连接动作与状态读写全部通过 controller 回调注入，避免与连接主模块互相引用。
 */
export function createConnectionChromeListeners({
  state,
  playwrightCdp,
  clearTabRuntimeState,
  detachDebugger,
  getDialogStatus,
  getToken,
  saveToken,
  connect,
  requestReconnect,
  persistDiagnostics,
}: ConnectionChromeListenerDependencies) {
  function registerChromeListeners(): void {
    chrome.runtime.onInstalled.addListener((details) => {
      // 只有首次安装且尚未配置 token 时才引导打开设置页；更新、chrome_update、
      // 解包扩展重载都会走到这里，不能抢用户当前焦点
      if (details?.reason !== 'install') {
        return
      }

      void getToken().then(
        (token) => {
          if (token) {
            return
          }
          chrome.runtime.openOptionsPage().catch(() => {})
        },
        (error) => {
          console.warn('failed to read token during install; skip opening options page', error)
        },
      )
    })

    chrome.runtime.onStartup.addListener(() => {
      connect().catch((error) => {
        console.error('failed to connect autobrowser extension on startup', error)
      })
    })

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === 'autobrowser.setToken') {
        saveToken(String(message.token || '')).then(
          () => sendResponse({ ok: true }),
          (error) => sendResponse({ ok: false, error: error.message }),
        )
        return true
      }

      if (message?.type === 'autobrowser.getStatus') {
        sendResponse({
          ok: true,
          connected: Boolean(
            state.connection.socket && state.connection.socket.readyState === WebSocket.OPEN,
          ),
          connectionStatus: state.connection.status,
          connectionError: state.connection.error,
          lastSocketClose: state.connection.lastSocketClose,
          lastCommandError: state.connection.lastCommandError,
          lastHeartbeatAt: state.connection.lastHeartbeatAt,
          lastHeartbeatSentAt: state.connection.lastHeartbeatSentAt,
          dialog: getDialogStatus(),
          token: state.connection.token || '',
          relayPort: state.connection.relayPort,
        })
        return false
      }

      return false
    })

    chrome.tabs.onRemoved.addListener((tabId) => {
      if (playwrightCdp?.isInitialized()) playwrightCdp().handleTabRemoved(tabId)
      clearTabRuntimeState(tabId)
      detachDebugger(tabId).catch(() => {})
    })

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') {
        return
      }

      let needsReconnect = false

      if (changes[STORAGE_KEY]) {
        state.connection.token = toTextValue(changes[STORAGE_KEY].newValue || '')
        needsReconnect = true
      }

      if (changes[RELAY_PORT_STORAGE_KEY]) {
        state.connection.relayPort = normalizeRelayPort(changes[RELAY_PORT_STORAGE_KEY].newValue)
        needsReconnect = true
      }

      if (needsReconnect) {
        requestReconnect()
      }
    })

    ensureKeepaliveAlarm()
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm?.name !== KEEPALIVE_ALARM_NAME) {
        return
      }

      // 记录触发次数：service worker 被回收后，这组计数是唯一能从外部确认
      // "alarm 确实在按时唤醒 worker"的证据（extension info 会带出来）。
      state.connection.keepalive.alarmFires += 1
      state.connection.keepalive.lastAlarmAt = new Date().toISOString()
      persistDiagnostics()
      reconnectIfDisconnected()
    })
  }

  /**
   * MV3 的 service worker 会被浏览器回收，没有 alarm 时只能等下一个用户事件才会重连，
   * 表现出来就是 CLI 长时间停在 "extension: waiting"。注册一个最小周期的 alarm，
   * 让被回收的 worker 也能定期醒来重新拨号。
   */
  function ensureKeepaliveAlarm(): void {
    void syncKeepaliveAlarm().catch((error) => {
      console.warn('failed to register autobrowser keepalive alarm', error)
    })
  }

  async function syncKeepaliveAlarm(): Promise<void> {
    const alarms = chrome.alarms
    if (!alarms || typeof alarms.create !== 'function') {
      return
    }

    // get-before-create：Chrome 语义下不带 when/delay 的 alarms.create 会把下次触发时间
    // 重置为 30s 后。SW 频繁启动时每次都无条件 create 会不断推后 alarm，反而拖延断线重连；
    // 已存在且周期一致时直接复用。测试 mock 缺 get 时退回原有 create 行为。
    if (typeof alarms.get === 'function') {
      const existing = await alarms.get(KEEPALIVE_ALARM_NAME)
      if (existing && existing.periodInMinutes === KEEPALIVE_ALARM_PERIOD_MINUTES) {
        return
      }
    }

    await alarms.create(KEEPALIVE_ALARM_NAME, {
      periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES,
    })
  }

  /** 只有当前没有可用连接时才重拨，避免把正常的连接打掉重来 */
  function reconnectIfDisconnected(): void {
    if (state.connection.displaced) {
      // 被其它实例顶替后不要靠 alarm 自动重拨，否则会和对方无限互踢
      return
    }

    const socket = state.connection.socket
    if (
      socket &&
      socket.readyState !== WebSocket.CLOSED &&
      socket.readyState !== WebSocket.CLOSING
    ) {
      return
    }

    connect().catch((error) => {
      console.error('failed to reconnect autobrowser extension on keepalive', error)
    })
  }

  return { registerChromeListeners }
}
