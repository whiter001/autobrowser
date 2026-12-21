import type { DialogState, EmulationOverrides, ExtensionState } from './types.js'
import { DEFAULT_HAR_MAX_BODY_BYTES, DEFAULT_HAR_MAX_REQUESTS } from '../../src/core/har.js'
import { createWorkspaceState } from '../../src/core/workspaces.js'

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
      token: '',
      relayPort: defaultRelayPort,
      status: 'idle',
      error: null,
      lastSocketClose: null,
      lastCommandError: null,
      lastHeartbeatAt: null,
      lastHeartbeatSentAt: null,
      keepalive: { alarmFires: 0, lastAlarmAt: null },
      fileUploadSupported: false,
    },
    targeting: {
      attachedTabs: new Set<number>(),
      selectedFrames: new Map<number, string>(),
      targetTabId: null,
      tabHandles: new Map<number, string>(),
      tabIdsByHandle: new Map<string, number>(),
      pageEpochs: new Map<number, number>(),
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
  }
}
