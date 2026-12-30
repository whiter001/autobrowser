import type { DialogState, EmulationOverrides, ExtensionState } from './types.js'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../../src/core/har.js'
import { createWorkspaceState } from '../../src/core/workspaces.js'
import { createPersistenceTracker, discardedRuntimeStateIds } from './state-persistence.js'

/**
 * 初始化扩展运行时状态：连接、目标、网络、媒体等子状态各自带默认值。
 */
export function createExtensionState(defaultRelayPort: number): ExtensionState {
  return {
    connection: {
      socket: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      heartbeatTimer: null,
      heartbeatTimeoutTimer: null,
      connecting: false,
      suppressCloseError: false,
      shouldReconnect: true,
      displaced: false,
      token: '',
      relayPort: defaultRelayPort,
      status: 'idle',
      error: null,
      lastSocketClose: null,
      lastCommandError: null,
      lastHeartbeatAt: null,
      lastHeartbeatSentAt: null,
      keepalive: { alarmFires: 0, lastAlarmAt: null },
      connectionId: null,
      fileUploadSupported: false,
    },
    targeting: {
      attachedTabs: new Set<number>(),
      selectedFrames: new Map<number, string>(),
      targetTabId: null,
      tabHandles: new Map<number, string>(),
      tabIdsByHandle: new Map<string, number>(),
      pageEpochs: new Map<number, number>(),
      networkEpochs: new Map<number, number>(),
      networkLoaderIds: new Map<number, string>(),
      elementRefFrames: new Map<string, string | null>(),
      recentlyCreatedTabs: [],
    },
    session: {
      dialogs: new Map<number, DialogState>(),
      lastDialog: null,
      consoleMessages: [],
      pageErrors: [],
      emulation: new Map<number, EmulationOverrides>(),
      mediaEmulation: new Map(),
      // 默认自动 accept alert/beforeunload，保持历史行为兼容；仅运行期内存状态
      dialogAutoAccept: true,
      downloads: [],
      actionLog: [],
      autoSnapshot: false,
    },
    network: {
      routes: [],
      requests: [],
      requestMap: new Map(),
      requestIndex: new Map(),
      nextRequestRef: 0,
      pendingBodyFetches: new Set(),
      inFlightByTab: new Map(),
      lastActivityByTab: new Map(),
      harRecording: false,
      harStartedAt: null,
      harMaxRequests: DEFAULT_HAR_MAX_REQUESTS,
      harMaxBodyBytes: DEFAULT_HAR_MAX_BODY_BYTES,
    },
    initScripts: [],
    workspaces: createWorkspaceState(),
    persistence: createPersistenceTracker(),
  }
}

/**
 * SW 重启后显式清空「可丢弃」的运行期状态，避免留下半恢复状态。
 *
 * 这些状态本来就不持久化，新后台上下文里天然为空；这里仍显式重置，防止将来有人误接持久化
 * 或复用旧 state 对象时残留旧数据。对话框属于「必须重建」的实时状态，同样清空后等重新 attach
 * 由浏览器事件重建；workspaces / initScripts 等持久化配置不在此处触碰。
 * 清空的可丢弃清单通过 discardedRuntimeStateIds() 在诊断里标注「因 SW 重启丢失」。
 */
export function resetDiscardedRuntimeState(state: ExtensionState): string[] {
  state.session.dialogs.clear()
  state.session.lastDialog = null
  state.session.consoleMessages = []
  state.session.pageErrors = []
  state.session.emulation.clear()
  state.session.mediaEmulation.clear()
  state.network.routes = []
  state.network.requests = []
  state.network.requestMap.clear()
  state.network.requestIndex.clear()
  state.network.nextRequestRef = 0
  state.network.pendingBodyFetches.clear()
  state.network.inFlightByTab.clear()
  state.network.lastActivityByTab.clear()
  state.network.harRecording = false
  state.network.harStartedAt = null
  state.network.harMaxRequests = DEFAULT_HAR_MAX_REQUESTS
  state.network.harMaxBodyBytes = DEFAULT_HAR_MAX_BODY_BYTES
  return discardedRuntimeStateIds()
}
