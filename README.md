# autobrowser

面向 AI 的浏览器自动化与页面数据采集 CLI：通过本地 relay 加 Chrome/Edge 扩展驱动真实浏览器，复用登录态，输出 token 友好的 JSON。

完整命令树以 `autobrowser help`、[`src/core/commands/help-tree.ts`](src/core/commands/help-tree.ts) 和 [`src/core/commands/schema.ts`](src/core/commands/schema.ts) 为准。

## 安装（从源码构建，推荐）

需要 [Bun](https://bun.sh) >= 1.5（仓库 `engines.bun`；完整单文件 AOT 与 Windows 默认 native launcher 用 `bun build --compile --aot` 构建，更老的 Bun 会静默忽略该 flag，产出非 AOT 启动器。POSIX 默认 JS symlink 不经过 AOT，完整单文件二进制日常运行也不需要另一个 Bun）。在本仓库执行：

```bash
git pull --ff-only        # 已有工作副本时
bun install
bun run build:cli
bun run build:chrome
bun run link:bun
autobrowser server restart
```

后台 relay 在进程启动时加载 CLI 构建的代码与参数校验表，`autobrowser extension reload` 只重载扩展、不会重启 relay；升级或重新构建 CLI 后需要执行 `autobrowser server restart` 让 relay 加载新代码，否则旧 relay 可能把新命令报成 `unsupported command`。本机没有运行中的 relay 时（例如 Windows 文件锁场景已先 `autobrowser server stop`）`server restart` 会提示无运行服务，可跳过该步或改用 `autobrowser server` 启动。

`link:bun` 默认在 macOS/Linux 等 POSIX 平台安装指向仓库 `dist/autobrowser.js` 的可执行 symlink（Bun + JS，无原生 autobrowser CDHash），`bun run build:cli` 后自动使用新 JS；Windows 默认安装 Bun + JS native launcher（内嵌 Bun 与 dist 路径，保留 Windows 参数/引号语义）。Windows 用 `autobrowser.exe`，其他平台用 `autobrowser`；确保 Bun 的 bin 目录在 `PATH` 中。需要完整单文件时显式运行 `bun run link:bun -- --aot`：所有平台把完整 CLI（含 build-info、`.agents/skills/autobrowser` 资产与 Playwright）编译成单文件 Bun AOT 可执行文件，之后不再依赖仓库 `dist/`，日常运行不需要另一个 Bun。`bun run link:bun -- --go` 保留 Go fallback（Go 启动器调用 Bun 运行当前仓库 `dist/autobrowser.js`）；npm/release 启动器行为不变。

Windows 上升级时，正在运行的 `autobrowser.exe`（例如 `--aot` 安装后的 standalone relay，或仍在执行的 CLI 命令）会锁住目标文件，导致 `link:bun` 无法替换；遇到这种失败先运行 `autobrowser server stop`（会停止本机默认/相关 autobrowser relay，影响正在使用它的 workspace），等待进程退出后重新执行 `bun run link:bun`，安装完成后再用原命令恢复 relay。

```bash
autobrowser version
autobrowser help
```

### 加载扩展

1. 打开 `chrome://extensions`，开启开发者模式。
2. 「加载已解压的扩展程序」选择仓库的 `chrome/` 目录。
3. 连接并确认：

```bash
autobrowser connect
autobrowser status      # 看到 extension: connected
autobrowser doctor
```

`connect` 打开扩展连接页并保存 token 与端口；页面打开不等于握手完成，以 `status` 为准。`autobrowser version` 与 `autobrowser extension info` 的 `commit` 应一致；不一致时重新 `bun run build:chrome`，再在 `chrome://extensions` 重载扩展。已加载扩展可用 `autobrowser extension reload` 重载 autobrowser 自身；其他开发者模式加载的未打包扩展可用 `autobrowser extension reload <extension-id>`（仅已启用、可禁用的 development 扩展，经禁用→启用重读代码，不重读 manifest 变更）。`autobrowser extension uninstall <extension-id>` 会在浏览器新开扩展内确认页：Chrome 原生要求 `chrome.management.uninstall` 必须由真实用户手势触发，后台 Service Worker 无法直接卸载；需用户在该页点击「确认卸载」按钮后扩展才会被移除，页面随后自动关闭。回执里的 `confirmRequired:true` 只表示确认页已打开（尚未卸载），之后用 `autobrowser extension list` 或 `extension info <extension-id>` 核实；该命令同样不能卸载 bridge 自身。

### npm 安装（备选）

不想克隆仓库时：

```bash
npm i -g @whiter001/autobrowser
```

扩展目录为 `$(npm root -g)/@whiter001/autobrowser/chrome`，按上面的方式加载。本机 PATH 仍需有 Bun >= 1.4.4；npm 包自带预编译启动器。

## 快速开始

```bash
autobrowser open https://example.com
autobrowser snapshot
```

`snapshot` 返回 `@e1` 元素、`@f1` frame 引用和页面 `pageEpoch`。后续操作优先用这些引用，而不是脆弱的 CSS。

### 页面与定位

```bash
autobrowser goto https://example.com/list
autobrowser snapshot --changed              # 只看新增/变化的元素
autobrowser find role button click --name "提交"
autobrowser find text "删除" click --within '.records' --within '#record-42'
autobrowser click @e2 --verify-delivery     # 用 trusted 事件确认点击真的送达
autobrowser fill @e5 "test@example.com"
autobrowser wait --text "完成"
autobrowser wait ".spinner" --state hidden
```

- `find` 支持 `role|text|label|placeholder|alt|title|test-id`。写操作命中多个时返回 `AMBIGUOUS_TARGET`，先用 `--candidates` 看候选，再用 `--position` 或确认后的 ref。
- `--within` 从外到内逐层收窄容器，最多 6 层，每层必须在上一层内唯一。
- `click` 打开新标签时默认只报告 `newTabId`/`newTabHandle`，加 `--follow-new-tab` 才切换目标。

### 长文与 PDF

```bash
autobrowser read_page --max-chars 20000 --output ./article.txt
autobrowser read_page --cursor rp_xxx --max-chars 20000
```

`read_page` 滚动扫描 DOM 或解析 PDF 文本层，返回 `text`、`chars`、`totalChars`、`complete`、`truncated`、`nextCursor`、`stopReason`。**`ok:true` 不等于读到全文**：只有 `complete:true` 才代表扫到底，其余看 `stopReason`。

`--cursor` 只回放已捕获缓存，不重新扫描；页面变化后返回 `STALE_READ_CURSOR`，需重新读取。`--output` 把本次捕获的完整文本落盘。PDF 返回 `strategy: "pdf"`、`pdfStatus` 与 `pages`/`pagesRead`。

### 结构化采集

```bash
# 单页列表转 JSONL
autobrowser extract ./spec.json --output items.jsonl
autobrowser feed collect 'article' --limit 50 --dedupe url

# 多页可恢复任务：追加式 JSONL + 小 checkpoint
autobrowser collect run ./spec.json
autobrowser collect resume ./spec.json

# 保存可复用脚本配方并记录验证时间
autobrowser recipe save daily-check ./check.json
autobrowser recipe run daily-check --arg user=alice
autobrowser recipe verify daily-check --arg user=alice
```

`extract` 按 JSON spec 静态读取 DOM，返回 `items` 与 `quality`。`feed` 采虚拟列表卡片，含 `author`/`handle`/`time`/`text`/`url`/`mediaUrls`/`adapter` 等字段。`collect` 每页只把新条目追加到 JSONL，中断后 `resume` 从失败页继续并按已落盘内容去重；`recipe run` 只执行，`recipe verify` 真实执行并记录 `lastVerified`。

采集 spec 可声明质量闸门：extract 的 `expect` 支持 `minItems`/`maxInvalidRatio`/`nonEmpty`/`pattern`/`range`；collect 用 `expect.page` 在追加前检查原始候选，用 `expect.final` 检查累计条数、唯一键和字段缺失率。失败返回 `QUALITY_GATE_FAILED`，不会把不达标数据当作成功结果。

### 多标签与收尾

```bash
autobrowser tab list
autobrowser tab new https://example.com
autobrowser tab attach t2058764180
autobrowser tab mark t2058764180 deliverable   # handoff 表示交给后续调用方
autobrowser tab unmark t2058764180
autobrowser workspace finish
```

`tN` 是 `t<Chrome tabId>` 稳定句柄，不是短序号。workspace 下优先 `tab attach` 复用已有页面，保留登录、表单和筛选；被其他 workspace 持有返回 `TAB_BUSY`。

标签控制另有 `tab pin [tN]` / `tab unpin [tN]` / `tab mute [tN]` / `tab unmute [tN]` / `tab duplicate [tN]`（不传 `tN` 用当前目标标签；duplicate 返回新 tab 摘要但不改变当前目标）。窗口操作用 `window list`、`window focus <window-id>`、`window close <window-id>`：`window focus` 会抢用户桌面焦点（最小化窗口会还原），`window close` 必须显式给 window-id 且会关闭该窗口内全部标签页。

`workspace finish` 绝不自动执行：只关闭本 workspace `origin=created`、无标记、且不在前台的普通临时页；借用页、`deliverable`、`handoff` 和前台标签保留并 detach。

需要独立的 home、profile、端口和登录态时用命名会话，而不是新建 workspace：

```bash
autobrowser session create research
autobrowser session attach research
autobrowser --session research open https://example.com
autobrowser session list
```

### 网络与媒体

```bash
autobrowser network requests --limit 20
autobrowser network request r12
autobrowser network har start --include-pattern api
autobrowser network har stop ./out.har --include-urls
autobrowser media list --selector 'article' --resolve
autobrowser download https://example.com/a.png ./out/a.png
autobrowser download https://example.com/v.m3u8 ./out/v.mp4 --quality best
```

`rN` 是会话内稳定的请求短引用。HLS 的清单与分片都经浏览器获取，本地 ffmpeg/ffprobe 只负责封装；失败会保留 checkpoint，相同命令可续传。

### 诊断

```bash
autobrowser status
autobrowser doctor
autobrowser console --level error
autobrowser errors
autobrowser command list
autobrowser command status <id>
autobrowser diagnose <id>             # 聚合该命令的失败现场，不重放
autobrowser screenshot ./shot.png --full
autobrowser tracing start && autobrowser tracing stop ./trace.json
autobrowser video start && autobrowser video stop ./out.webm
```

`doctor` 逐项检查 Bun、扩展连接、版本与浏览器目标，并给出修复命令。`screenshot` 用位置参数指定路径，`--element @e2` 只截元素。

### 脚本与批量

```bash
autobrowser eval --expr 'document.title'
autobrowser eval --file ./check.js --arg keyword=shoes
autobrowser run ./script.js               # async (page) => { ... }，独占该标签
autobrowser batch --file steps.json       # 顺序执行多条命令
autobrowser script add --file ./init.js   # 每次导航前注入
```

源码含 CSS 选择器、JSON、正则或多行语句时，`eval` 用 `--stdin`/`--file`，不要硬拼内联转义。`run` 是持有浏览器连接的本地不安全代码，不要运行不可信来源。

## Agent 约定

- **引用**：`@eN` 元素、`@fN` frame、`tN` 标签页。导航或重渲染后 `pageEpoch` 变化，旧引用失效，先重新 `snapshot`。
- **全局标志放在命令前**：`--tab`、`--frame`、`--session`、`--workspace`、`--engine`。例如 `autobrowser --tab t1 snapshot`。
- **输出**：列表与查询默认 `concise`（高信号字段 + 紧凑 JSON），需要完整字段时加 `--response-format detailed`。
- **错误**：失败时 stdout 是 `{ok:false,error:{code,message,suggestedAction,...}}`，先读 `code` 与 `suggestedAction`，按提示修，不要改换框架重写。
- **未知结果**：超时或断连后先 `autobrowser command status <id>` 和 `autobrowser status` 核对现场；副作用命令不会自动重放，也不要盲目重试。
- **`empty:true` 不是失败**：查询无匹配仍是 `ok:true`、退出码 0，按 `emptyReason` 调整条件或等待数据。

## 浏览器支持

- **Chromium（Chrome/Edge）**：完整能力，走扩展 + CDP，workspace、网络拦截、HAR、视频录制等均可用。扩展需要 Chrome 120+（低于此版本无法安装）：取流 API `getMediaStreamId({ targetTabId })` 需要 Chrome 116+，这里取 120 与仓库既有的 Chrome 120（阅读清单）对齐。
- **Firefox / WebKit**：走标准 WebDriver（`geckodriver`/`safaridriver`），支持导航、snapshot、点击/填写、状态、storage、cookies 与截图；Chromium 专有能力返回 `BROWSER_CAPABILITY_UNSUPPORTED`。

```bash
geckodriver --port 4444
autobrowser --engine firefox open https://example.com
```

## 其它能力

`cookies`、`storage`、`clipboard`、`pdf`、`set`（视口、UA、时区、离线等）、`state save|load`、`replay`、`skill sync`，以及实验性的 `webmcp` 页面工具调用。完整用法见 `autobrowser help <命令>`。

收藏夹管理（Chromium 扩展）用 `bookmark` 命令组：`bookmark list` 查看、`bookmark search <keyword>` 搜索、`bookmark add` / `bookmark update` / `bookmark delete` 增改删，`bookmark folders` 列出文件夹 id。收藏夹是浏览器 profile 级数据，不依赖标签页。该能力需要扩展的 bookmarks 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限。

阅读清单管理（Chromium 扩展，Chrome 120+）用 `reading-list` 命令组：`reading-list list` / `reading-list search <keyword>` 查看与搜索、`reading-list get <url>` 查看单条、`reading-list add` / `reading-list update` / `reading-list remove` 增改删，`--read` / `--unread` 过滤或设置已读状态（两者互斥）。阅读清单是浏览器 profile 级数据，不依赖标签页；条目以完整 URL（含 query 与 hash）唯一标识，没有数字 id。该能力需要扩展的 readingList 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限。

历史记录（Chromium 扩展）用 `history` 命令组：`history list` 列出、`history search <keyword>` 按标题或 URL 搜索、`history visits <url>` 查看某个 URL 的访问明细、`history delete <url>` 按精确完整 URL 删除该 URL 的全部历史记录（不可恢复；先用 `history search` 查准 URL，精确 URL 不存在时报 `INVALID_COMMAND_ARGS`，不是按域名删除），记录同时返回 `lastVisitTime` 与 `lastVisitIso`（访问明细带 `visitTimeIso`、`transition`、`referringVisitId`）。`--start` / `--end` 时间过滤接受 ISO 8601 或 epoch 毫秒（如 `2026-12-01T00:00:00Z`），列表与访问明细支持 `--limit`、`--page-idx`、`--page-size` 与 `--cursor` 分页。历史记录是浏览器 profile 级数据，不依赖标签页。该能力需要扩展的 history 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限；Chrome 只保留有限时间窗口的历史，更早的记录由浏览器自行清理。

当前代理查询（Chromium 扩展）用只读的 `proxy` 命令：`proxy` / `proxy get` 读取浏览器当前的 `levelOfControl`、代理 `mode`、规则摘要与 PAC 摘要（`pacScript` 只返回 url、dataLength、hasData、mandatory，不回显 PAC 源码）。`levelOfControl` 可区分代理是被系统/企业策略锁死（`not_controllable`）、由其它扩展控制（`controlled_by_other_extensions`）、未被覆盖（`controllable_by_this_extension`）还是由本扩展槽位占用（`controlled_by_this_extension`）；Chrome 不返回具体是哪个扩展控制了代理，回执里的 `proxyCapableExtensions` 只列出已启用且声明了 `proxy` 权限的候选扩展（排除 autobrowser 自身），供人工判断。适合排障出口代理/PAC 模式与谁接管了代理控制权。该命令只读，不支持 `proxy set`，要改代理请到系统设置或对应代理扩展里操作。该能力需要扩展的 `proxy` 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限（未授权报 `PROXY_UNAVAILABLE`；读取失败报 `PROXY_READ_FAILED` 且结果未知，不要自动重放）。

最近关闭（Chromium 扩展）用 `tab closed list` / `tab closed restore [session-id]`：`tab closed list` 列出 Chrome 最近关闭的标签页或窗口（最多 25 条），`tab closed restore` 不传 session-id 时恢复最近一个关闭会话，也可以传 `tab closed list` 返回的 `sessionId` 恢复指定条目。与用 `history` 重开 URL 不同，恢复能带回原窗口与浏览历史栈；恢复出的标签不会自动绑定当前 workspace，也不改变当前目标，恢复后用 `tab list` 查看新句柄。该能力需要扩展的 sessions 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限（未授权报 `SESSIONS_UNAVAILABLE`）；恢复失败报 `SESSION_RESTORE_FAILED`，多为 sessionId 已失效或已被消费，先重新 `tab closed list` 取最新 id 再决定是否重试。

按站点清理（Chromium 扩展）用 `browsing-data` 命令组：`browsing-data remove --origin <origin> --types <type1,type2>` 按 origin 清理指定站点的缓存/存储数据（例如 `autobrowser browsing-data remove --origin http://localhost:5173 --types localStorage,indexedDB`），`browsing-data settings` 只读查看当前选中的清理类型与浏览器策略允许清理的类型。该能力需要扩展的 browsingData 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限（未授权报 `BROWSING_DATA_UNAVAILABLE`）。清理只开放 cookies、cache、localStorage、indexedDB、cacheStorage、serviceWorkers 六种网站存储/缓存类型，刻意不支持 history、downloads、formData、passwords，因此不能用来清登录密码或全局历史；`--origin` 必填（可重复或逗号分隔），`--since` 可选、只删该时间之后积累的数据。注意按 Chrome 规则清 cookies 会清到整个注册域名（例如清 `sub.example.com` 可能影响 `example.com` 的登录态），执行前确认范围；回执中的 `notPermittedTypes` 非空表示浏览器策略阻止删除这些类型；失败报 `BROWSING_DATA_REMOVE_FAILED` 时结果未知，先用 `reload`/`eval` 检查站点数据是否已清除，不要自动重放删除命令。该命令组是浏览器 profile 级数据，不依赖标签页。

标签组管理（Chromium 扩展）用 `tab-group` 命令组：`tab-group list` 查看原生标签组，`tab-group create t1 t2 --title 工作 --color blue` 用现有标签新建标签组并设置标题/颜色/折叠，`tab-group update <group-id> --title 工作 --color blue --collapsed`（或 `--expanded`）修改已有标签组，`tab-group add <group-id> <tN...>` 把标签加入已有组，`tab-group ungroup <tN...>` 把标签移出所在组。tabGroups 权限已在扩展 manifest 中，零新权限；Chrome 没有创建空组或删除空组的独立 API，组由至少 1 个标签产生，组内标签清空后自动解散。所有写入命令先校验全部标签存在再执行，避免部分分组；颜色支持 grey、blue、red、yellow、green、pink、purple、cyan、orange（大小写不敏感）。该命令组只操作原生标签组，不认领 workspace 归属、不抢占当前目标标签，也不依赖标签页队列；workspace groups 开启时 workspace 会自动给它管理的标签分组/染色，手动 `tab-group` 操作可能互相覆盖，建议用于非 workspace 标签或先执行 `workspace groups off` 关闭自动分组。

下载管理（Chromium 扩展）用 `downloads` 命令组：`downloads list` 分页列出已跟踪的 Chrome 下载，`downloads clear` 清空跟踪缓冲区，`downloads pause <id>` / `downloads resume <id>` / `downloads cancel <id>` 暂停、恢复或取消下载，`downloads remove-file <id>` 删除已完成下载在磁盘上的文件。`id` 是 Chrome 下载的数字 id，先用 `downloads list` 确认；记录里的 `paused:true` 表示下载进行中但已暂停（此时 `state` 仍为 `in_progress`）。`resume` 可恢复暂停的进行中下载，或 state=interrupted 且 canResume=true 的下载；`cancel` 只取消下载、不删除已完成文件（记录变为 interrupted，未完成的临时文件由 Chrome 自行清理，不能用 remove-file 删除）；`remove-file` 仅对 state=complete 且文件仍存在的下载有效，只删除磁盘文件、不会清除浏览器下载历史记录（成功后记录里的 exists 变为 false）。该能力需要扩展的 downloads 权限。

系统通知（Chromium 扩展）用 `notification` 命令组：`autobrowser notification create --title 任务完成 --message "批次已跑完"` 发送系统通知（可用 `--icon-url` 自定义图标，默认使用扩展内置 `icon128.png`；`--id` 自定义通知 id，最长 500 字符，同 id 已存在时会先清旧再创建，相当于覆盖更新），`notification list`（裸 `notification` 亦等价）列出本扩展当前的活动通知 id 与通知权限级别，`notification clear <id>` 清除指定通知，`notification clear --all` 一次清除本扩展全部活动通知（不会清除别的扩展的通知）。典型场景是长任务完成后弹出系统通知提醒用户；该能力需要扩展的 `notifications` 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限（未授权报 `NOTIFICATIONS_UNAVAILABLE`）。Chrome 的通知 API 只返回活动通知 id 集合，不提供通知标题或正文；`permissionLevel` 为 `granted` 也不代表一定会弹出横幅——macOS 系统设置里 Chrome 的通知开关若关闭，或系统处于专注/勿扰模式，横幅可能被静默抑制，以 `notification list` 查到的活动 id 为准。`notification create` 失败报 `NOTIFICATION_CREATE_FAILED` 时结果未确认，不要自动重放，先用 `notification list` 核实是否已产生通知。

## 开发与验证

```bash
bun test           # 单元与集成测试，不会拉起真实浏览器
bun run check      # typecheck + lint + 格式检查
bun run build:cli
bun run build:chrome
bun run test:live  # 真实浏览器冒烟，opt-in，需要 Chrome for Testing
```

- Agent 操作指引在 [`.agents/skills/autobrowser/`](.agents/skills/autobrowser/)；`autobrowser skill sync` 可把技能资产同步到 `~/.agents/skills/autobrowser/`。
