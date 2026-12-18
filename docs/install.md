# 扩展安装

本页讲解未打包浏览器扩展的安装流程，以及 `connect` 使用的已保存连接配置。

## 方式一：从源码构建（推荐）

在本仓库安装或升级本机 autobrowser 时，一律用当前源码构建并全局链接，不走 npm 发布包：

```bash
git pull --ff-only
bun install
bun run build:cli
bun run build:chrome
bun run link:bun
```

`link:bun` 会把原生启动器放到全局 PATH 可访问的位置，并链接当前仓库的 `dist/autobrowser.js`：Windows 任意目录用 `autobrowser.exe`，其他平台用 `autobrowser`。构建完成后在基于 Chromium 的浏览器中打开 `chrome://extensions`，用「加载已解压的扩展程序」把仓库里的 `chrome/` 目录加载进去。

这条路径需要 Bun >= 1.5：原生启动器用 `bun build --compile --aot` 构建，`--aot` 从 Bun 1.5 起才支持，Bun 1.4.x 会静默忽略该 flag 并产出没有 AOT 的启动器。Bun 1.5 尚未发正式版，可按仓库约定用 `pwsh -File scripts/upgrade-bun-canary.ps1` 装 GitHub canary；也可以用 `bun run link:bun -- --go` 走 Go 备选实现。

之后所有命令都直接用 `autobrowser`，例如 `autobrowser connect`。

## 升级后重载扩展

`bun run build:chrome` 只重建磁盘上的 `chrome/` 目录，浏览器里已加载的扩展不会自动更新。升级后用命令重载即可，不必手动去 `chrome://extensions` 点「重新加载」：

```bash
autobrowser extension reload
```

回执里的 `reloading:true` 只表示扩展将在约 50ms 后异步开始重载，**不代表重载已经完成**。稍等后用 `autobrowser status` 确认 `extension: connected`，再用 `autobrowser version` 核对 CLI 与扩展的 version/commit 一致（`versionSkew` 或 `consistent:false` 说明扩展还没加载新代码）。

`autobrowser extension reconnect` 只重建 relay 连接、复用现有代码，不加载新构建；只有重载代码才需要 `reload`。两个命令都不绑定标签页、不进入页面队列，但会影响所有正在使用扩展的调用方，执行前先确认其他 workspace 是否在用。

`extension reload` 也可以带一个 `extension-id`，重载当前 profile 中以开发者模式加载的**其他**未打包扩展（`extension list` 返回的 `installType` 为 `development` 且已启用、可禁用）：

```bash
autobrowser extension reload <extension-id>
```

Chrome 没有重载其他扩展的 API，这种用法通过禁用→启用让 Chrome 从磁盘重读脚本；期间目标扩展会短暂停用，且 `manifest.json` 的变更不会生效（需要扩展自身调用 `chrome.runtime.reload()`，或在 `chrome://extensions` 手动重新加载）。带 id 的调用会等待重载完成再返回，而不是异步回执。

重载后浏览器可能额外打开自己的扩展管理页（`edge://extensions` 等）并成为活动标签，这类页面无法附加，用 `autobrowser tab list` 找回原来的业务标签即可。

仓库内也可以用 `bun run src/cli.ts <子命令>` 直接运行源码，但它只用于开发调试，不是安装后的日常入口。

## 方式二：npm 全局安装（备选）

```bash
npm i -g @whiter001/autobrowser
```

npm 用户必须先安装 Bun >= 1.4.4（见 https://bun.sh）：发布的命令入口是 `dist/autobrowser.js`，其 shebang 是 `#!/usr/bin/env bun`，因此 `bun` 不在 PATH 里就会报 command not found。

装好之后**不需要**自己构建扩展——随包发布的已构建扩展就在 `$(npm root -g)/@whiter001/autobrowser/chrome`（Windows 上同样用 `npm root -g` 定位）。在基于 Chromium 的浏览器里打开 `chrome://extensions`，用「加载已解压的扩展程序」加载这个目录即可。

之后所有命令都直接用全局安装得到的 `autobrowser`，例如 `autobrowser connect`。这条安装路径只用于没有本仓库源码的场景，升级和排障仍推荐方式一。

## 连接配置

使用 `autobrowser connect` 可以打开扩展连接页，并自动保存中继配置。CLI 会把扩展 id 和浏览器启动器都持久化到 `~/.autobrowser/config.json`，因此首次成功运行后，后续就能在不重复指定的情况下重新连接。

你可以用 `autobrowser config` 查看已保存的路径和连接设置。

示例配置：

```json
{
  "extensionId": "bfccnpkjkbhceghimfjgnkigilidldep",
  "browserCommand": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
}
```

在 Windows 上，`browserCommand` 通常类似于 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`。

如果你想在 CLI 里设置这些值，可以在 `autobrowser connect` 后面传入 `--extension-id`、`--browser-command` 以及可选的 `--browser-arg`；这些值会写回配置文件，并在下次复用。`server` 命令只负责管理本地中继和 IPC 服务。仓库开发者如果是在仓库里直接运行源码，则改用 `bun run src/cli.ts connect`；npm 全局安装的用户直接用 `autobrowser connect`。

如果本地控制服务不存在，而你又在指向本地 IPC 端点，`connect` 会自动帮你启动它。若你希望在扩展断开连接时，CLI 主动打开扩展连接页，也可以加上 `--auto-connect`。

`options` 页面仍然是手动兜底入口，并会显示连接诊断信息。

## Firefox / WebKit（WebDriver）

Firefox 和 WebKit 不使用上面的 Chromium 扩展或 CDP，而是通过标准 WebDriver 连接。先启动对应 driver，再在命令名前选择引擎：

### Firefox

安装并启动 [geckodriver](https://github.com/mozilla/geckodriver)：

```bash
geckodriver --port 4444
autobrowser --engine firefox status
autobrowser --engine firefox open https://example.com
```

默认连接 `http://127.0.0.1:4444`，可用 `--webdriver-url` 覆盖。

### WebKit / Safari

在 Safari 的「开发」菜单中允许「远程自动化」，并按 Apple 的要求初始化、启动 `safaridriver`：

```bash
safaridriver -p 4723
autobrowser --engine webkit status
autobrowser --engine webkit open https://example.com
```

WebKit 默认连接 `http://127.0.0.1:4723`。当前核心适配范围是 `goto/open/back/forward/reload`、`snapshot`（不支持 `--changed`）、`click/fill/type/press`、`get/is`、`storage`、`cookies`、视口或单元素 PNG `screenshot` 和 `close/status`。`get` 的 `count`/`box`/`styles` 没有 WebDriver 专用实现，不能按 Chromium 语义使用。`full`、标注截图、JPEG、显式 tab/frame 目标、network、tracing、CDP、video、WebMCP 等尚未适配的能力会返回 `BROWSER_CAPABILITY_UNSUPPORTED`，不会静默降级成模拟结果。

能力拒绝目前不是全量参数校验：`goto/open` 的 `waitUntil`、`settleTimeoutMs`、`domQuietMs`、`timeoutMs` 会被接受但不会生效。需要这些等待或超时语义时请使用 Chromium，不要把成功回执当成选项已执行。

WebDriver sessionId 按当前 home 和引擎保存并复用；命名会话之间不会共享 sessionId。可用 `--session <name>` 与 `--engine` 组合。`close-all` 会结束对应 WebDriver 会话，之后下次命令会创建新会话。

仓库的可选真实浏览器 smoke 需要先启动 driver，再运行：

```bash
AUTOBROWSER_WEBDRIVER_LIVE=1 bun test test/webdriver-live.test.ts
```

可用 `AUTOBROWSER_FIREFOX_DRIVER_URL` 和 `AUTOBROWSER_WEBKIT_DRIVER_URL` 覆盖测试地址。未启用该环境变量时 smoke 会跳过，协议 mock 通过不代表本机真实浏览器已经验证。