import { createRuntime, type Runtime } from './node/runtime.js'
import {
  createIpcFetchHandler,
  createRelayFetchHandler,
  createUploadRoutes,
  type RelaySocketData,
} from './server/routes.js'

interface ServerOptions {
  relayPort?: number
  ipcPort?: number
  homeDir?: string
  token?: string
  extensionId?: string | null
  /** 关闭流程完成（连接已断开、端口已释放）后同步回调；CLI 用它触发持久化收尾与进程退出 */
  onShutdown?: () => void
}

interface StartServersResult {
  runtime: Runtime
  relayServer: Bun.Server<RelaySocketData>
  ipcServer: Bun.Server<undefined>
  stop: () => void
}

export async function startServers(options: ServerOptions = {}): Promise<StartServersResult> {
  const runtime = await createRuntime(options)
  const uploadRoutes = createUploadRoutes(runtime)
  let shuttingDown = false
  let requestShutdown = () => {}
  let relayServer: Bun.Server<RelaySocketData> | null = null
  let ipcServer: Bun.Server<undefined> | null = null

  function performShutdown(): void {
    if (shuttingDown) {
      return
    }

    shuttingDown = true
    runtime.detachExtension()
    // stop(true) 会关闭仍处于活动状态的连接（relay 的 WebSocket、IPC 的 keep-alive），
    // 否则仅停掉监听后这些连接仍会让事件循环保持存活，--serve 进程无法自然退出
    void relayServer?.stop(true)
    void ipcServer?.stop(true)
    relayServer = null
    ipcServer = null
    options.onShutdown?.()
  }

  relayServer = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: runtime.runtime.relayPort,
    fetch: createRelayFetchHandler({ runtime, uploadRoutes, extensionId: options.extensionId }),
    websocket: {
      open(socket) {
        runtime.attachExtension(socket, socket.data)
        socket.send(
          JSON.stringify({
            type: 'hello',
            token: runtime.runtime.token,
            relayPort: runtime.runtime.relayPort,
            ipcPort: runtime.runtime.ipcPort,
            capabilities: { responseUpload: 1, fileUpload: 1 },
          }),
        )
      },
      message(_socket, message) {
        runtime.handleExtensionMessage(message)
      },
      close(socket, code, reason) {
        runtime.detachExtension(socket, {
          reason: 'socket-closed',
          closeCode: code,
          closeReason: reason,
        })
      },
    },
  })

  try {
    ipcServer = Bun.serve({
      hostname: '127.0.0.1',
      port: runtime.runtime.ipcPort,
      fetch: createIpcFetchHandler({ runtime, requestShutdown: () => requestShutdown() }),
    })
  } catch (error) {
    performShutdown()
    throw error
  }

  requestShutdown = () => {
    setTimeout(() => {
      performShutdown()
    }, 0)
  }

  return {
    runtime,
    relayServer,
    ipcServer,
    stop() {
      performShutdown()
    },
  }
}
