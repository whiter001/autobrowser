import { getExtensionUrl } from '../node/extension.js'

/**
 * /connect 引导页的内联 HTML/CSS/JS。
 *
 * 这里用模板常量而不是构建期内联：该页面由 relay 直接渲染返回给浏览器，
 * 不注入任何页面脚本，也不与扩展共享，无需接入 scripts/page-script-entries 机制。
 */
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

export function connectPage(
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
