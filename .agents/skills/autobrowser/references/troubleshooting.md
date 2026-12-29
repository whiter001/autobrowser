# 故障排查、安装与维护

## connect 与页面判断

- `connect` 会打开扩展连接页，并自动保存 token、relay port，以及后续运行所需的浏览器配置。
- 操作系统都不为 `chrome-extension://` 注册协议关联，打开扩展页必须显式指定浏览器（`--browser-command`，首次传入后会写进 `~/.autobrowser/config.json` 复用）；没指定时 CLI 直接报错并改为打开 relay 的 `/connect` 页，不会交给系统弹窗。
- 如果 `connect` 传入了有效 token 且扩展已经报告 `connected`，连接页可能会自动关闭；这通常表示连接成功。
- `connect` 打开连接页后会输出确认，但这只表示页面已打开；如果连接页自动关闭，优先用 `status` 检查连接结果，不要反复等待页面。
- 如果 `connect` 没有打开或没有连上，确认浏览器命令指向已加载解包扩展的配置文件，必要时显式传 `--browser-command`。
- 如果页面看起来空白或不对，先确认是不是登录页、验证码页，或者虚拟滚动列表。
- 浏览器证书 interstitial（隐私错误页，如 `NET::ERR_CERT_AUTHORITY_INVALID` 的"高级 → 继续访问"页）和 `chrome://`、`edge://`、`devtools://` 页面都不在可附加范围：`snapshot`/`click` 会报 `Cannot access chrome:// or edge:// URLs` 或 `Cannot attach to this target`。它们不是普通 DOM 页面，autobrowser 也不能替你点"继续访问"：把情况告诉用户，由用户手动放行（或换成受信的本地证书），放行后再 `tab list` 找到一个真实业务标签继续。不要对同一地址反复重试、反复截图等待，更不要因此改用其他自动化框架。
- `extension reload` 后浏览器可能额外打开自己的扩展管理页（`edge://extensions` 等）并成为 active 标签；它同样不可附加。用 `tab list` 找回原业务标签，不要对这个页面发命令，也别把它当成重载失败。

## extension info 字段

- 重载后先用 `status` 确认恢复，再用 `extension info` 确认实际加载的版本/构建；返回 `extensionId`、`version`、`buildTime`、`commit`、`userAgent`，以及 `diagnostics`（连接状态、心跳、`keepalive.alarmFires`/`lastAlarmAt`）。版本来自 manifest，构建版本与 `package.json` 同步，buildTime/commit 构建时生成；旧构建缺文件、读取失败或字段非法时对应构建字段为 `null`。`capabilities` 继续负责功能兼容协商，不用版本号代替能力判断。info 同样不绑定 tab、不进入页面队列。`extension info <extension-id>` 则返回该已安装扩展的管理信息（`id`/`name`/`version`/`enabled`/`installType`/`permissions`/`hostPermissions` 等），未安装报 `EXTENSION_NOT_FOUND`；查看其它插件列表也可用 `extension list` 过滤。

## extension reload 目标与错误

- `extension reload` 不带 id 时重载 autobrowser 自身（异步回执，按 `status` → `extension info` 确认）；`extension reload <extension-id>` 重载其他扩展，仅支持 `extension list` 中 `installType: "development"`、已启用且可禁用的未打包扩展。内部执行禁用→启用让 Chrome 从磁盘重读代码，等待完成才返回 `{id, reloaded:true, installType:"development"}`。
- 带 id 重载期间目标扩展会短暂停用；重读的是脚本与页面，`manifest.json` 的变更不会生效，需要扩展自身调用 `chrome.runtime.reload()` 或在 `chrome://extensions` 手动重新加载。
- `EXTENSION_NOT_FOUND`：id 不在已安装列表，先用 `extension list` 核对；`EXTENSION_RELOAD_UNSUPPORTED`：目标不是 development 未打包扩展、处于禁用状态或不可禁用，非开发扩展去扩展管理页手动重载，禁用扩展先 `extension enable`；`EXTENSION_RELOAD_FAILED`：禁用后重新启用失败，按 `suggestedAction` 检查，必要时用 `extension enable <extension-id>` 恢复。

## 参数形态与命令恢复

- `screenshot` 的输出路径是位置参数：`screenshot [path]`，不是 `screenshot --path <path>`；误用 `--path` 时错误会直接给出正确形式。batch 步骤使用 `{"command":"screenshot","args":{"path":"C:\\tmp\\x.png"}}`；path 由 CLI 在收到截图后落盘，回执保留 path 并移除内联 base64，嵌套 batch 同样适用。
- `tab attach <tN>` 报 `COMMAND_DEADLINE_EXCEEDED` 时不要先重试：先按 `error.details.commandId` 执行 `command status <id>`（`completed_late` 说明迟到但已执行），再用 `status` 和 `tab list` 核对 active/target 以及目标是否已经 attach；目标已经指向该标签就按已完成继续。注意 `attach` 只写归属/目标、不改 active，真正切换活动标签的是 `tab select`/`target set`；重复 attach 会重复占用/续租并影响共用浏览器的其他 AI，重复 select 才会造成重复切换。控制面超时后提示也会要求先核对，不要重复 attach/select。
- attach 之后若抛出 `DEBUGGER_DOMAIN_INIT_FAILED` 或 `INIT_SCRIPT_REPLAY_FAILED`（均为 `retryable: true`），表示必需 CDP 域（Runtime/Console/Network/Page）启用或 init script 重放失败；扩展已回滚该 tab 的就绪标记并发起释放调试器（detach 异步发出，重试会自动重新 attach），可直接重试一次命令；反复失败再执行 `tab detach` 后 `tab attach`，或换一个 tab/重开页面建立干净会话。
- 导航命令用 `open`/`goto`，`navigate` 是 `goto` 的等价别名：`autobrowser navigate <url>` 与 `autobrowser goto <url>` 行为一致（需要时加 `--wait-until commit`）。
- 页面命令超时或结果未知时，先读 `error.details.commandId`。断连后 relay 会在剩余预算内自动等待重连并查询该 id；已有保留结果的 `completed_late` 会直接恢复原命令结果，不会重放原命令。仍返回 unknown 时再执行 `command status <id>`：`completed_late`/`failed_late` 能直接说明命令最终是否执行、结果或错误是什么；确认后再看 `status`、`command list` 和页面。标签页控制走独立控制面，可继续用 `tab list`、`target clear`、`tab close <tN>` 恢复；不要连续重试并堆积命令。运行中的 `eval` 被取消或超时后会定向执行 `Runtime.terminateExecution`，其他 CDP 操作仍可能继续在浏览器侧完成。`status.lastError` 保留历史最后错误，可结合 `lastSuccessAt` 判断它是否早于最近成功。反复出现 `socket-closed`（closeCode 1000/1001）时，除 `lastDisconnect.reason` 外，可用 `diagnose` 报告 `correlation.bootId` 是否变化区分 MV3 service worker 重建（bootId 变化，伴随内存 network 历史清空、`pageEpoch` 重计）与同一次 service worker 内的 socket 断开（bootId 不变）。`reason:"replaced"` 表示被另一条扩展连接顶替（如 Chrome 与 Edge/另一个 profile 同时加载了同一扩展并连同一 relay）：被顶替方收到 `displaced` 后不会自动重连或靠 alarm 重拨，避免无限互踢；若 `extension info` 报 `displaced by another extension connection`，先关掉多余浏览器/profile 里的扩展连接（或停用其中一个扩展），再在要保留的实例上执行 `autobrowser extension reconnect` 恢复。

## 哈希路由、截图与幂等复核

- `screenshot` 的 JSON 回执除 `path` 外还带 `result.tabId` 与 `meta.tabHandle`/`meta.url`/`meta.title`：多标签或命令走了兜底选标签时，先用这两个字段确认截图确实来自目标页面，再拿图验收；字段缺失说明是老扩展或 WebDriver 通道，不要凭路径猜目标，必要时显式 `--tab <tN>` 重截。

- 用 `eval` 直接改 `location.hash` 切路由可能被守卫重定向（例如被弹回 `#/workbench`）：改完立刻 `eval location.hash` 回读实际落地值，不一致就走左侧菜单点击或 `open <完整 URL>`，不要沿用改之前的目标继续操作。`open` 超时后同样先回读 hash 与 `status`，它可能稍后才真正执行，不要立刻重发。
- `screenshot` 在弹窗淡入动画或页面重载期间容易得到半透明叠加、只有加载动画的图，甚至报 `CDP_DEADLINE_EXCEEDED`（例如 60000ms 内没等到 `Page.captureScreenshot` 回执）。截图前先 `wait <真实内容容器> --state stable`（重载后等业务容器出现，而不是只看 `document.readyState` 变成 complete）。首次超时同样先查 `command status`，再发一次轻量 `eval document.readyState` 探活（只证明执行上下文有响应，不代表渲染完成）：页面有响应就补截，仍失败再核对弹窗动画或重载；不要据此判定页面卡死，也不要改用其他截图方式。
- `cdp Emulation.setDeviceMetricsOverride` 是原始 CDP 覆盖：`innerWidth` 变化不代表 vxe 等组件已重算布局，连续覆盖也可能受页面生命周期影响。需要按新视口验收时重新 `reload` 并等目标容器稳定后再测量；结束后用 `cdp Emulation.clearDeviceMetricsOverride {}` 还原，避免后续人工操作仍停留在模拟视口。
- 多层弹窗同时打开时，截图可能只拍到上层或两层遮挡，不能据此判断目标弹窗样式。一次只保留一个待验收弹窗，先用可见标题/真实内容容器确认目标在最上层，再截图。
- 修改页面源码后立即 eval 可能撞上 HMR 换装或执行上下文销毁。先用 `wait` 等目标页面元素恢复，再执行验证；不要在热更新窗口连续堆放命令，也不要把一次超时直接归因于工具不可用。

## 网络 mock 的通配与复查

- `network route <pattern>` 的 pattern 作用于完整 URL（scheme/host/path/query）：`**` 匹配任意字符（含 `/`），`*` 只在本段内、不跨 `/`，不含通配符时按 URL 子串匹配；fragment 不参与比较。所以 `**/queryAutoDeclareFailedList` 能命中 `http://localhost:5174/common-trade/a/b/queryAutoDeclareFailedList?x=1`，而 `*/queryAutoDeclareFailedList` 不会跨过 host 后的多级路径。
- mock 是否生效不要只看页面：用 `network requests --filter <接口片段>` 找到该请求，再 `network request <rN>` 确认 `routeAction: mock` 且 `responseBody` 是 mock 内容。没有命中先 `network route list` 核对已注册 pattern 和归属 `tabId`（route 只作用于目标 tab，请确认当前 `--tab` 与规则的 `tabId` 一致），不要先怀疑前端。
- 页面可能缓存旧响应，单纯 `reload` 不一定重新发请求：切到别的 hash 路由再切回（或重新挂载组件），然后 `network requests --sort newest` 复查是否出现新请求；必要时 `network unroute` 后重新 `network route`。

## 启动器、PATH 与 npm 安装

- 如果命令报 `command not found` 或退出码 127，这是链接产物或 PATH 的问题，**不是 autobrowser 不可用**：先确认 `bun` 目录在当前 shell 的 PATH 里；Windows 使用 `autobrowser.exe <子命令>`（Windows 没有无扩展名入口），其他平台使用 `autobrowser <子命令>`。这是 shell 解析问题，修好之后继续用 autobrowser，不要因此换方案。
- npm 全局安装在 postinstall 中用原生入口替换 npm shim：Windows `<prefix>/autobrowser.exe`，POSIX `<prefix>/bin/autobrowser`，支持 macOS/Linux/Windows x64/arm64。启动器只用参数数组启动 Bun + `dist/autobrowser.js`，不重写业务、不经过 shell；仍需 PATH 中的 Bun >= 1.4.4 或 `AUTOBROWSER_BUN_PATH`，JS 路径可用 `AUTOBROWSER_DIST_ENTRY` 覆盖。源码 `link:bun` 默认在 POSIX 安装指向仓库 `dist/autobrowser.js` 的可执行 symlink（Bun + JS，无原生 autobrowser CDHash），`build:cli` 后自动使用新 JS；Windows 默认安装 Bun + JS native launcher（内嵌 Bun 与 dist 路径，保留 Windows 参数/引号语义）。需要完整单文件时显式 `link:bun -- --aot`：用当前 Bun 的 `--compile --aot` 把完整 CLI（build-info、`.agents/skills/autobrowser` 资产与 Playwright）编译成单文件 AOT 可执行文件，不再依赖仓库 `dist/`，日常运行不需要另一个 Bun；`--aot` 与 Windows native launcher 构建需要 Bun >= 1.5，低版本会直接报错而不是静默产出没有 AOT 的启动器。`link:bun -- --go` 保留 Go fallback（Go 启动器调用 Bun 运行仓库 `dist/autobrowser.js`），npm/release 启动器行为不变。Windows 上升级时，正在运行的 `autobrowser.exe`（例如 `--aot` 安装后的 standalone relay，或仍在执行的 CLI 命令）会锁住目标文件，导致 `link:bun` 无法替换；遇到这种失败先运行 `autobrowser server stop`（会停止本机默认/相关 autobrowser relay，影响正在使用它的 workspace），等待进程退出后重新执行 `bun run link:bun`，安装完成后再用原命令恢复 relay。Bun AOT 当前不能交叉编译，完整六目标构建的非本机目标自动使用 Go；`build:launcher -- --current` 只构建本机 AOT，强制 Go 备选用 `link:bun -- --go` 或 `build:launcher:go`。
- 禁用 npm 安装脚本时仍是旧 shim，**不保证存在 exe**；放行脚本后 `npm rebuild -g @whiter001/autobrowser`。缺少预编译文件/不支持平台/非全局才沿用旧修正；原生复制失败会明确报错，不静默回退。不要显式调用 `autobrowser.cmd`，PowerShell → cmd.exe 会破坏引号和 `& | ^` 参数。原生入口也不能还原调用方 shell 的展开，复杂 eval 按「eval 使用边界」走 `--stdin` 或 `--file`。
- 卸载 npm 包后清理 npm 未登记的 Windows `<prefix>/autobrowser.exe`、回退 `.bat`，POSIX 检查 `<prefix>/bin/autobrowser` 是否残留；prefix 可用 `npm prefix -g` 查询。

## 问题跟踪

- 执行中发现或复现 autobrowser 工具本身的问题时，先用 `gf issue list -R whiter001/autobrowser --platform github` 查重；确认是新问题再 `gf issue create` 提交（没有 gf 时用 `gh issue create`），写明完整命令、实际输出、预期行为、运行环境和初步根因，区分已复现问题与推测；网络超时先确认是否已创建成功，不要盲目重复提交。
- 修复后回 issue 评论验证结果并关闭；仅提出优化方向但未确认的问题，明确标注为建议。
