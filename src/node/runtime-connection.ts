import type { ErrorWithCode, ExtensionMetadata, RuntimeState, Snapshot } from './runtime-types.js'

/**
 * 扩展连接的生命周期管理：连接接管、心跳超时检测与连接等待队列。
 *
 * 连接模块只维护"当前连接是谁"，不关心命令分发与传输状态；
 * 连接丢失时通过 onConnectionLost 通知运行时清理 pending 请求与传输登记，
 * 连接状态变化时通过 onConnectionChanged 触发持久化。
 */

/** 连接丢失的原因：被新连接顶替，或扩展主动断开 */
type ExtensionConnectionLostReason = 'replaced' | 'disconnected'

interface ExtensionConnectionOptions {
  /** 运行时状态对象，连接模块直接维护 extensionSocket / extensionId */
  runtime: RuntimeState
  /** 共享快照对象，连接模块直接维护 snapshot.extension */
  snapshot: Snapshot
  /** 心跳超时时长；<=0 表示不启用超时检测 */
  heartbeatTimeoutMs: number
  /** 连接断开或被替换时清理传输状态并拒绝 pending 命令 */
  onConnectionLost: (reason: ExtensionConnectionLostReason) => void
  /** 连接状态变化后需要持久化快照 */
  onConnectionChanged: () => void
}

export interface ExtensionConnection {
  /** 关联一个新的扩展连接，并接管旧连接 */
  attach: (socket: Bun.ServerWebSocket<ExtensionMetadata>, meta?: ExtensionMetadata) => void
  /** 断开扩展连接；传入 socket 时仅当它是当前连接才断开（防重连竞态） */
  detach: (
    socket?: Bun.ServerWebSocket<ExtensionMetadata>,
    details?: { reason?: string; closeCode?: number; closeReason?: string },
  ) => void
  /** 等待扩展连接；已连接时立即返回当前连接 */
  waitForConnection: (timeoutMs: number) => Promise<Bun.ServerWebSocket<ExtensionMetadata>>
  /** 处理心跳消息：刷新心跳时间、重置超时计时并回执 */
  handleHeartbeat: (sentAt: unknown) => void
  /** 当前扩展连接，没有连接时为 null */
  getSocket: () => Bun.ServerWebSocket<ExtensionMetadata> | null
}

interface ConnectionWaiter {
  resolve: (socket: Bun.ServerWebSocket<ExtensionMetadata>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** 扩展未连接（或连接已断开）时使用的错误 */
export function createExtensionDisconnectedError(
  message: string = 'no extension is connected',
): Error {
  const error = new Error(message) as ErrorWithCode
  error.code = 'EXTENSION_DISCONNECTED'
  return error
}

/**
 * 维护扩展 WebSocket 的连接状态与心跳超时，向上层提供等待连接、
 * 等待断开以及“扩展是否在线”的统一视图。
 */
export function createExtensionConnection(
  options: ExtensionConnectionOptions,
): ExtensionConnection {
  const { runtime, snapshot, heartbeatTimeoutMs } = options
  const connectionWaiters = new Set<ConnectionWaiter>()
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 当前 socket 最近一次收到心跳（或 attach 时刻）的墙钟毫秒时间戳。
   * 计时器回调据此复核真实静默时长：relay 事件循环可能被大响应序列化/解析阻塞几十秒，
   * 使超时回调先于已排队的 heartbeat 消息执行；只看计时器触发会误杀健康连接。
   */
  let lastHeartbeatAtMs = 0

  function getSocket(): Bun.ServerWebSocket<ExtensionMetadata> | null {
    return runtime.extensionSocket
  }

  function resolveConnectionWaiters(socket: Bun.ServerWebSocket<ExtensionMetadata>): void {
    for (const waiter of connectionWaiters) {
      connectionWaiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(socket)
    }
  }

  function clearHeartbeatTimeout(): void {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  function scheduleHeartbeatTimeout(socket: Bun.ServerWebSocket<ExtensionMetadata>): void {
    clearHeartbeatTimeout()
    if (!(heartbeatTimeoutMs > 0)) {
      return
    }

    // 按距离上次真实心跳的剩余静默预算排期，而不是每次都重新计满一个周期
    const silentMs = Date.now() - lastHeartbeatAtMs
    const delayMs = Math.max(0, heartbeatTimeoutMs - silentMs)
    const timer = setTimeout(() => {
      // 重连竞态：定时器触发时可能已经换了连接，只对当前 socket 生效
      if (runtime.extensionSocket !== socket) {
        return
      }
      // 只清理仍是当前登记的句柄，避免已排队/已清理的旧回调清掉新计时器的引用
      if (heartbeatTimer === timer) {
        heartbeatTimer = null
      }

      // 计时器可能因事件循环拥塞提前触发（heartbeat 消息还在队列里没被处理）；
      // 用真实墙钟再算一次静默时长，没达到阈值就按剩余时间重排，不 detach
      const currentSilentMs = Date.now() - lastHeartbeatAtMs
      if (currentSilentMs < heartbeatTimeoutMs) {
        scheduleHeartbeatTimeout(socket)
        return
      }

      // 先 detach 再 close：Bun 的 close() 会同步触发 server 的 close 回调，
      // 先置空当前连接可让回调里的 detach(socket) 身份校验失败，避免把原因覆盖成 socket-closed；
      // close 失败也不影响已经完成的 detach 清理
      detach(socket, { reason: 'heartbeat-timeout' })
      try {
        if (typeof socket.close === 'function') {
          socket.close()
        }
      } catch {
        // 连接可能已断开，忽略关闭失败
      }
    }, delayMs)
    heartbeatTimer = timer
  }

  function recordDisconnect(reason: string, closeCode?: number, closeReason?: string): void {
    const extension = snapshot.extension
    snapshot.lastDisconnect = {
      at: new Date().toISOString(),
      reason,
      extensionId: extension?.extensionId ?? runtime.extensionId,
      connectionGeneration: snapshot.connectionGeneration,
      lastHeartbeatAt: extension?.lastHeartbeatAt ?? null,
      ...(closeCode === undefined ? {} : { closeCode }),
      ...(closeReason ? { closeReason } : {}),
    }
  }

  function attach(
    socket: Bun.ServerWebSocket<ExtensionMetadata>,
    meta: ExtensionMetadata = {},
  ): void {
    const previousSocket = runtime.extensionSocket
    const displacedSocket = previousSocket && previousSocket !== socket ? previousSocket : null
    if (displacedSocket) {
      // 在切换前记录：replaced 的 lastDisconnect 必须保留旧连接的扩展信息与 generation
      recordDisconnect('replaced')
      options.onConnectionLost('replaced')
    }

    runtime.extensionSocket = socket
    runtime.extensionId = typeof meta.extensionId === 'string' ? meta.extensionId : null
    snapshot.connectionGeneration += 1
    snapshot.extension = {
      extensionId: runtime.extensionId,
      connectedAt: new Date().toISOString(),
      userAgent: (meta.userAgent as string) || null,
      lastHeartbeatAt: null,
      connectionGeneration: snapshot.connectionGeneration,
      version: typeof meta.version === 'string' && meta.version ? meta.version : null,
    }
    resolveConnectionWaiters(socket)
    // attach 时刻视为静默起点：新连接接管时重新计满一个心跳超时周期
    lastHeartbeatAtMs = Date.now()
    scheduleHeartbeatTimeout(socket)
    options.onConnectionChanged()

    if (displacedSocket) {
      // 先切换当前连接再通知/关闭旧连接：Bun 的 close() 会同步触发 server 的 close 回调，
      // 此时 detach(displacedSocket) 身份校验不通过，不会覆盖刚写入的新连接状态与 lastDisconnect
      try {
        const displacedPayload = JSON.stringify({
          type: 'displaced',
          reason: 'A new extension instance connected and took over this connection.',
        })
        if (typeof displacedSocket.send === 'function') {
          displacedSocket.send(displacedPayload)
        }
      } catch {
        // 旧连接可能已断开，忽略发送失败
      }
      try {
        displacedSocket.close()
      } catch {
        // 旧连接可能已断开，忽略关闭失败
      }
    }
  }

  function detach(
    socket?: Bun.ServerWebSocket<ExtensionMetadata>,
    details: { reason?: string; closeCode?: number; closeReason?: string } = {},
  ): void {
    if (socket && runtime.extensionSocket !== socket) {
      // 重连竞态：旧 socket 的 close 事件晚于新连接 attach 到达，不能把新连接踢掉
      return
    }
    if (runtime.extensionSocket || snapshot.extension) {
      recordDisconnect(details.reason || 'disconnected', details.closeCode, details.closeReason)
    }
    runtime.extensionSocket = null
    runtime.extensionId = null
    snapshot.extension = null
    clearHeartbeatTimeout()
    options.onConnectionLost('disconnected')
    // 断开时立即唤醒等待连接的 waiter，否则它们只能干等超时
    // reject 内的 settle 会把 waiter 从 Set 删除，Set 迭代期间删除当前元素是安全的
    for (const waiter of connectionWaiters) {
      waiter.reject(
        createExtensionDisconnectedError('extension disconnected while waiting for connection'),
      )
    }
    options.onConnectionChanged()
  }

  function waitForConnection(timeoutMs: number): Promise<Bun.ServerWebSocket<ExtensionMetadata>> {
    if (runtime.extensionSocket && runtime.extensionSocket.readyState === WebSocket.OPEN) {
      return Promise.resolve(runtime.extensionSocket)
    }

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(createExtensionDisconnectedError())
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let waiter: ConnectionWaiter

      const settle = (callback: () => void): void => {
        if (settled) {
          return
        }

        settled = true
        clearTimeout(waiter.timer)
        connectionWaiters.delete(waiter)
        callback()
      }

      const timer = setTimeout(() => {
        settle(() => reject(createExtensionDisconnectedError()))
      }, timeoutMs)

      waiter = {
        timer,
        resolve(socket) {
          settle(() => resolve(socket))
        },
        reject(error) {
          settle(() => reject(error))
        },
      }

      connectionWaiters.add(waiter)
    })
  }

  function handleHeartbeat(sentAt: unknown): void {
    // 心跳每 15s 一次（EXTENSION_HEARTBEAT_INTERVAL_MS），lastHeartbeatAt 是运行时状态无需持久化；只更新内存，避免每次都全量落盘
    if (snapshot.extension) {
      snapshot.extension.lastHeartbeatAt = new Date().toISOString()
    }

    // 收到心跳说明连接仍健康，刷新墙钟时间并重置超时计时
    if (runtime.extensionSocket) {
      lastHeartbeatAtMs = Date.now()
      scheduleHeartbeatTimeout(runtime.extensionSocket)
    }

    if (runtime.extensionSocket && runtime.extensionSocket.readyState === WebSocket.OPEN) {
      runtime.extensionSocket.send(
        JSON.stringify({
          type: 'heartbeat',
          sentAt: typeof sentAt === 'string' ? sentAt : null,
          receivedAt: new Date().toISOString(),
        }),
      )
    }
  }

  return {
    attach,
    detach,
    waitForConnection,
    handleHeartbeat,
    getSocket,
  }
}
