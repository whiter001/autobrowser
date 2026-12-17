import { htmlResponse, jsonResponse, textResponse } from './core/protocol.js'
import { getExtensionUrl } from './core/extension.js'
import { createRuntime, type Runtime } from './core/runtime.js'
import { ResponseUploadError } from './core/response-upload.js'
import { FileUploadError } from './core/file-upload.js'
import { errorRetryable } from './core/tool-error.js'
import { describeErrorCode } from './core/error-actions.js'

function escapeHtml(value: string): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

interface SnapshotData {
  token: string
  relayPort: number
  ipcPort: number
  startedAt: string
  extensionConnected: boolean
}

// token 不出现在公开端点，只在已鉴权的 /command status 中返回
function publicSnapshot(runtime: Runtime) {
  const { token: _token, ...publicStatus } = runtime.snapshot()
  return publicStatus
}

function connectPage(
  snapshot: SnapshotData,
  extensionId?: string | null,
  options: { revealToken?: boolean } = {},
): string {
  // 本机任何进程都能访问 /connect，明文回吐 token 等于绕过 ~/.autobrowser/token 的文件权限，
  // 所以只有带正确 ?token= 的请求（CLI 打开时）才渲染凭证面板与扩展深链。
  const revealToken = options.revealToken === true
  const token = revealToken ? escapeHtml(snapshot.token) : ''
  const relayUrl = `ws://127.0.0.1:${snapshot.relayPort}/ws`
  const ipcUrl = `http://127.0.0.1:${snapshot.ipcPort}`
  const extensionConnectUrl = getExtensionUrl(
    '/connect.html',
    {
      token: snapshot.token,
      relayPort: snapshot.relayPort,
      ipcPort: snapshot.ipcPort,
    },
    extensionId,
  )

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>autobrowser connect</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0b1020;
        --panel: #121a2f;
        --panel-2: #17213a;
        --text: #e6edf7;
        --muted: #98a6c7;
        --accent: #6ee7ff;
        --accent-2: #9b7bff;
        --border: rgba(255,255,255,0.08);
      }
      body {
        margin: 0;
        min-height: 100vh;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: radial-gradient(circle at top left, rgba(110, 231, 255, 0.15), transparent 30%),
          radial-gradient(circle at top right, rgba(155, 123, 255, 0.16), transparent 34%), var(--bg);
        color: var(--text);
        display: grid;
        place-items: center;
      }
      .card {
        width: min(900px, calc(100vw - 40px));
        padding: 28px;
        border: 1px solid var(--border);
        border-radius: 24px;
        background: linear-gradient(180deg, rgba(255,255,255,0.04), rgba(255,255,255,0.02));
        box-shadow: 0 20px 80px rgba(0,0,0,0.35);
      }
      h1 {
        margin: 0 0 8px;
        font-size: 34px;
      }
      p {
        margin: 0 0 12px;
        color: var(--muted);
        line-height: 1.6;
      }
      code, pre {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      }
      pre {
        overflow: auto;
        padding: 16px;
        border-radius: 16px;
        background: rgba(0, 0, 0, 0.22);
        border: 1px solid var(--border);
      }
      .grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
        margin-top: 18px;
      }
      .panel {
        padding: 16px;
        border-radius: 16px;
        border: 1px solid var(--border);
        background: rgba(255,255,255,0.03);
      }
      .label {
        color: var(--muted);
        font-size: 12px;
        text-transform: uppercase;
        letter-spacing: 0.12em;
      }
      .value {
        margin-top: 8px;
        font-size: 16px;
        word-break: break-all;
      }
      .actions {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        margin-top: 18px;
      }
      button, a.button {
        appearance: none;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: linear-gradient(180deg, rgba(110,231,255,0.18), rgba(155,123,255,0.18));
        color: var(--text);
        padding: 12px 18px;
        font: inherit;
        cursor: pointer;
        text-decoration: none;
      }
      .small {
        font-size: 12px;
        color: var(--muted);
      }
      @media (max-width: 720px) {
        .grid { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>autobrowser 已启动</h1>
      <p>本地 relay server 正在运行。直接打开扩展连接页即可自动保存 token 和 relay 端口，然后让扩展连到下面的 WebSocket 地址。</p>

      <div class="grid">
        <section class="panel">
          <div class="label">Relay WebSocket</div>
          <div class="value"><code>${relayUrl}</code></div>
        </section>
        <section class="panel">
          <div class="label">CLI API</div>
          <div class="value"><code>${ipcUrl}</code></div>
        </section>
        <section class="panel">
          <div class="label">Token</div>
          <div class="value">${
            revealToken
              ? `<code id="token">${token}</code>`
              : '<span class="small">hidden — run <code>autobrowser connect</code> for the credential page</span>'
          }</div>
        </section>
        <section class="panel">
          <div class="label">Current status</div>
          <div class="value">${snapshot.extensionConnected ? 'extension connected' : 'waiting for extension'}</div>
        </section>
      </div>

      <div class="actions">
        ${
          revealToken
            ? `<button id="copy-extension-url" data-url="${escapeHtml(extensionConnectUrl)}">Copy extension page URL</button>`
            : ''
        }
        ${revealToken ? '<button id="copy-token">Copy token</button>' : ''}
        <a class="button" href="/status">Open status JSON</a>
      </div>
      ${
        revealToken
          ? '<p class="small">Chrome/Edge 禁止网页直接跳转 chrome-extension://（会落到 chrome-extension://invalid/）。点上面的按钮复制地址后粘贴到地址栏，或直接运行 autobrowser connect。</p>'
          : ''
      }

      <pre>${
        revealToken
          ? `1. 点 Copy extension page URL，把地址粘贴到浏览器地址栏打开。
2. 页面会自动保存 token 与 relay 端口。
3. 若仍不自动连接，去 chrome://extensions 重新加载扩展。
4. CLI 地址：http://127.0.0.1:${snapshot.ipcPort}`
          : `1. 本页未携带 token，仅展示连接信息。
2. 运行 autobrowser connect 可打开自动带上 token 的引导页。
3. 需要手动粘贴时，token 见 ~/.autobrowser/token。
4. CLI 地址：http://127.0.0.1:${snapshot.ipcPort}.`
      }</pre>
      ${
        revealToken
          ? '<p class="small">If the browser cannot open the extension page directly, you can still copy the token and paste it in the options page.</p>'
          : ''
      }
    </main>

    <script>
      document.getElementById("copy-token")?.addEventListener("click", async () => {
        const token = document.getElementById("token")?.textContent || "";
        await navigator.clipboard.writeText(token);
      });
      // 网页无法直接导航到 chrome-extension://（会被浏览器拦成 chrome-extension://invalid/），
      // 只能复制地址让用户在地址栏里发起导航。
      document.getElementById("copy-extension-url")?.addEventListener("click", async (event) => {
        const button = event.currentTarget;
        await navigator.clipboard.writeText(button.dataset.url || "");
        button.textContent = "Copied - paste it into the address bar";
      });
    </script>
  </body>
</html>`
}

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

interface RelaySocketData {
  extensionId: string | null
  userAgent: string | null
  version: string | null
}

interface ErrorWithCode extends Error {
  code?: string
  retryable?: boolean
  details?: unknown
  suggestedAction?: string
}

function readBearerToken(request: Request): string {
  const authorization = request.headers.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(authorization)
  return match?.[1]?.trim() || ''
}

function validateHost(request: Request, listenerPort: number | undefined): Response | null {
  const host = request.headers.get('host') || ''
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(host)
  if (!match || Number(match[1] || 80) !== listenerPort) {
    return textResponse('forbidden host', { status: 403 })
  }
  return null
}

function unauthorizedResponse(): Response {
  return jsonResponse(
    { ok: false, error: { message: 'unauthorized', code: 'UNAUTHORIZED' } },
    { status: 401 },
  )
}

interface UploadRouteErrorLike extends Error {
  code: string
  httpStatus: number
  receivedBytes?: number
}

interface UploadRouteProgress {
  receivedBytes: number
  totalBytes: number
}

interface UploadRouteHandler {
  /** 路径命中时返回 transferId，否则返回 null。 */
  match: (pathname: string) => string | null
  handle: (request: Request, transferId: string) => Promise<Response>
}

/**
 * responses 与 files 上传路由同构：GET 查偏移、POST 执行上传、其它方法 405，
 * 异常统一包装成对应错误类并按 httpStatus 返回错误 JSON。
 */
function createUploadRouteHandler<Offset, Result extends UploadRouteProgress>(options: {
  pathPattern: RegExp
  offset: (transferId: string) => Offset
  upload: (transferId: string, request: Request) => Promise<Result>
  toError: (error: unknown) => UploadRouteErrorLike
}): UploadRouteHandler {
  return {
    match(pathname) {
      return options.pathPattern.exec(pathname)?.[1] ?? null
    },
    async handle(request, transferId) {
      try {
        if (request.method === 'GET') {
          return jsonResponse({ ok: true, result: options.offset(transferId) })
        }
        if (request.method === 'POST') {
          const result = await options.upload(transferId, request)
          return jsonResponse(
            { ok: true, result },
            { status: result.receivedBytes === result.totalBytes ? 200 : 202 },
          )
        }
        return textResponse('method not allowed', { status: 405 })
      } catch (error) {
        const uploadError = options.toError(error)
        return jsonResponse(
          {
            ok: false,
            error: { message: uploadError.message, code: uploadError.code },
            receivedBytes: uploadError.receivedBytes,
          },
          { status: uploadError.httpStatus },
        )
      }
    },
  }
}

export async function startServers(options: ServerOptions = {}): Promise<StartServersResult> {
  const runtime = await createRuntime(options)
  const uploadRoutes = [
    createUploadRouteHandler({
      pathPattern: /^\/responses\/([A-Za-z0-9_-]{16,128})$/,
      offset: (transferId) => runtime.responseUploadOffset(transferId),
      upload: (transferId, request) => runtime.uploadResponse(transferId, request),
      toError: (error) =>
        error instanceof ResponseUploadError
          ? error
          : new ResponseUploadError('Response upload failed', 500),
    }),
    createUploadRouteHandler({
      pathPattern: /^\/files\/([A-Za-z0-9_-]{16,128})$/,
      offset: (transferId) => runtime.fileUploadOffset(transferId),
      upload: (transferId, request) => runtime.uploadFile(transferId, request),
      toError: (error) =>
        error instanceof FileUploadError ? error : new FileUploadError('File upload failed', 500),
    }),
  ]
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
    relayServer?.stop(true)
    ipcServer?.stop(true)
    relayServer = null
    ipcServer = null
    options.onShutdown?.()
  }

  relayServer = Bun.serve<RelaySocketData>({
    hostname: '127.0.0.1',
    port: runtime.runtime.relayPort,
    async fetch(request, server) {
      const invalidHost = validateHost(request, server.port)
      if (invalidHost) {
        return invalidHost
      }
      const url = new URL(request.url)

      for (const route of uploadRoutes) {
        const transferId = route.match(url.pathname)
        if (!transferId) continue
        if (readBearerToken(request) !== runtime.runtime.token) return unauthorizedResponse()
        return route.handle(request, transferId)
      }

      if (url.pathname === '/ws') {
        if (url.searchParams.get('token') !== runtime.runtime.token) {
          return textResponse('unauthorized', { status: 401 })
        }

        const upgraded = server.upgrade(request, {
          data: {
            extensionId: url.searchParams.get('extensionId') || null,
            userAgent: request.headers.get('user-agent'),
            version: url.searchParams.get('version') || null,
          },
        })

        return upgraded ? undefined : textResponse('upgrade failed', { status: 400 })
      }

      if (url.pathname === '/connect' || url.pathname === '/') {
        // 只有带正确 token 的请求才拿到凭证页；无凭证访问得到脱敏版本，并且不缓存。
        const revealToken = url.searchParams.get('token') === runtime.runtime.token
        return htmlResponse(connectPage(runtime.snapshot(), options.extensionId, { revealToken }), {
          headers: { 'cache-control': 'no-store' },
        })
      }

      if (url.pathname === '/status') {
        return jsonResponse(publicSnapshot(runtime))
      }

      return textResponse('not found', { status: 404 })
    },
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
      message(socket, message) {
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
      fetch(request, server) {
        const invalidHost = validateHost(request, server.port)
        if (invalidHost) {
          return invalidHost
        }
        const url = new URL(request.url)

        if (url.pathname === '/status' && request.method === 'GET') {
          return jsonResponse(publicSnapshot(runtime))
        }

        if (url.pathname === '/shutdown' && request.method === 'POST') {
          if (readBearerToken(request) !== runtime.runtime.token) {
            return unauthorizedResponse()
          }

          requestShutdown()
          return jsonResponse({ ok: true, result: { stopping: true } })
        }

        if (url.pathname === '/command' && request.method === 'POST') {
          if (readBearerToken(request) !== runtime.runtime.token) {
            return unauthorizedResponse()
          }

          return request
            .json()
            .then(async (body: unknown) => {
              const data = body as {
                command?: string
                args?: Record<string, unknown>
              } | null
              const command = String(data?.command || '').trim()
              const args = data?.args && typeof data.args === 'object' ? data.args : {}

              if (!command) {
                return jsonResponse(
                  { ok: false, error: { message: 'missing command' } },
                  { status: 400 },
                )
              }

              if (command === 'status') {
                return jsonResponse({ ok: true, result: runtime.snapshot() })
              }

              try {
                const result = await runtime.dispatchCommand(command, args)
                return jsonResponse({ ok: true, result })
              } catch (error) {
                const err = error as ErrorWithCode
                runtime.setError(err.message)
                return jsonResponse(
                  {
                    ok: false,
                    // Preserve completed work carried by the extension's error details.
                    ...(err.details && typeof err.details === 'object' && 'result' in err.details
                      ? { result: err.details.result }
                      : {}),
                    error: {
                      message: err.message,
                      code: err.code || 'COMMAND_FAILED',
                      retryable: err.retryable ?? errorRetryable(err.code || 'COMMAND_FAILED'),
                      details: err.details,
                      suggestedAction:
                        err.suggestedAction ||
                        describeErrorCode(err.code || 'COMMAND_FAILED')?.action,
                    },
                  },
                  { status: 500 },
                )
              }
            })
            .catch((error: Error) =>
              jsonResponse({ ok: false, error: { message: error.message } }, { status: 400 }),
            )
        }

        return textResponse('not found', { status: 404 })
      },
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
