---
name: autobrowser
description: '浏览器自动化与页面数据采集，替代 WebFetch 处理需登录或受限站点：点击/填写/输入、标签页和窗口、state/cookies/storage、收藏夹、截图与 PDF、网络拦截和 HAR。'
---

# autobrowser Skill

## 定位与不可替代原则

autobrowser 是面向 Chrome/Edge 的浏览器自动化 CLI，通过本地 relay + 扩展完成页面操作、状态读取与网络采集。用于启停服务、连接扩展、开关标签页/窗口/frame、点击填写拖拽上传、执行页面脚本、等待与截图/PDF、cookies/storage/clipboard、网络与 HAR。全量命令见 [commands.md](references/commands.md)。

- 命令失败（超时、找不到元素、弹窗、ref 过期）时按本文件恢复路径排查，**禁止**改用 Python/Selenium/Puppeteer 等其他框架脚本。
- `command not found` / 退出码 127 只是 shell 找不到启动器：Windows 用 `autobrowser.exe`，其他平台用 `autobrowser`，修好 PATH 后继续。
- 错误先读 `code`、`message`、`suggestedAction`（默认来自 `src/core/error-actions.ts`）；扩展给出的更具体建议优先。`retryable:true` 只表示检查状态后可重试。
- 解析期（缺参/多参/取值非法/未知选项）与运行期错误同一 JSON 契约：stdout 为 `{ok:false,error:{...}}`、退出码 1；参数错误 `CLI_INVALID_ARGUMENT`，未知命令 `CLI_UNKNOWN_COMMAND`（含 `details.candidates`），其余 CLI 层失败为 `CLI_ERROR`。除 `status`/`version` 默认输出人类可读摘要（脚本里用 `status --json`/`version --json`）外，stdout 始终是 JSON，不要从 stderr 猜。
- `empty:true` 不是失败（`ok:true`、退出码 0）：按 `emptyReason` 调整查询或等待数据。详见 [diagnostics-and-waiting.md](references/diagnostics-and-waiting.md)。

## 状态与版本确认

- `status` 最快确认扩展连接；`status --json` 的 `snapshot.connectionGeneration`/`snapshot.lastDisconnect` 区分重连代次并给出断开原因、心跳和 close code：`lastDisconnect.reason` 为 `"replaced"` 表示另一条扩展 socket 顶掉了旧连接（优先排查同机是否有第二个浏览器/profile 加载了同一扩展在连同一 relay）。被顶替的旧实例收到 `displaced` 后会停止自动重连、也不会被 30s keepalive alarm 重新拨号（防止两个实例无限互踢），需要把连接切回它时在该浏览器显式执行 `autobrowser extension reconnect`（会顶掉当前在线方，先确认只保留一个实例连同一 relay）；为 `"heartbeat-timeout"` 表示 relay 45s 未收到心跳；为 `"socket-closed"` 时结合 closeCode（1000 常见于主动关闭/心跳 ack 超时，1001 常见于 SW 被回收或扩展重载）与 `extension info` 走断连排查。`lastError` 是历史错误，比较 `lastError.at` 与 `lastSuccessAt` 判断是否已恢复；两次 `status --json` 的 `snapshot.pageEpochs[tabId]` 跳增说明该标签发生了整页导航/刷新，长表单/抽屉弹窗随时可能被页面自身刷新冲掉。
- `version` 给出 CLI version/commit/buildTime；relay 运行时带扩展 manifest 版本与 `versionSkew`。`consistent:false` 说明扩展未重载或 CLI 过旧：先 `bun run build:chrome` + `extension reload`（或升级 CLI）。扩展自身版本/commit 用 `extension info`（含 `diagnostics`、`keepalive`）；`capabilities` 负责能力协商，不要用版本号代替。
- 注意 `extension reload` 只重载扩展，**不重启本地 relay 进程**；`version`/`versionSkew` 也只对比 CLI 与扩展 commit，不含运行中的 relay。若协议/参数校验（`command-spec`）或 relay 侧逻辑刚更新、新参数仍被报旧版 `unexpected argument` 拒绝，说明运行中的 relay 还是旧进程：确认无其它 workspace 正在跑关键命令后执行 `autobrowser server restart`，再用 `status` 确认恢复。扩展在线时 `extension reload` 加载磁盘新代码，`extension reconnect` 只重建 relay 连接；`extension reload <extension-id>` 可重载其他已启用的 development 未打包扩展（禁用→启用，不重读 manifest 变更，等待完成）；`extension uninstall <extension-id>` 会新开扩展内确认页并在页面点「确认卸载」后才移除：Chrome 原生限制要求 `chrome.management.uninstall` 必须由真实用户手势触发，后台 Service Worker 直接调用必报 requires a user gesture；回执里的 `confirmRequired:true` 只表示确认页已打开（尚未卸载），不要当成已卸载，稍后用 `extension list` 或 `extension info <id>` 核实；不能卸载自身，慎用。这些操作均不绑 tab、不进入页面队列，与页面 `reload` 不同，仅用于 Chromium 扩展；它们和 `server stop` 会影响所有 AI，执行前确认其他 workspace 是否在用；重载其他扩展还会短暂停用目标扩展。
- reload/reconnect 回执（`reloading:true` 等）只表示约 50ms 后异步开始，不是恢复完成：稍等后用 `status` 确认，再 `tab list`、`snapshot` 刷新目标和 ref，不要重放原动作。离线时先修复连接；首次升级需手动在 chrome://extensions 重载。
- 扩展 30 秒 keepalive alarm 会在 service worker 被回收后自愈；`status` 持续 `waiting for extension` 超过 1 分钟再重载扩展或查 relay。
- `server` 启动 relay 与 IPC；`server stop` 只停止、不自动拉起，并等待 relay/IPC 端口释放；`server restart` 优雅停止后在同一组持久化或显式端口重启，服务未运行时需改用 `server`。`status` 若亲自拉起服务，会显示 `server: auto-started by this status command`，JSON 带 `serverAutoStarted:true`。`connect` 打开扩展连接页并保存 token/端口/浏览器配置。平台不注册 `chrome-extension://`，打开扩展页必须显式 `--browser-command`，否则 CLI 报错并改开 `/connect`；连接页自动关闭通常表示成功，用 `status` 确认。

## 目标与 workspace（最小必要）

- 未指定 `--tab` 使用当前 workspace 目标。Chromium 下 workspace 默认开启：共享 profile/登录态，隔离默认 tab 与操作权限；需要独立 home/profile/端口/token 用 `--session`。
- 解析优先级：显式 `--workspace` > 显式 `--caller-id` > 非 `off` 的 `AUTOBROWSER_WORKSPACE` > 默认 auto。`--no-workspace` 或 `AUTOBROWSER_WORKSPACE=off` 关闭隔离；`--no-workspace` 与 `--workspace`/`--caller-id` 同用、`--caller-id` 与 `--workspace` 同用都报 `CLI_INVALID_ARGUMENT`。`--engine firefox|webkit` 且无显式配置时无 workspace。
- 调用方身份要固定：`--caller-id <id>`（只能放在命令名之前）按 `ws_` + sha256(`caller:<id>`) 前 32 位 hex 直接派生稳定 workspace，与设 `AUTOBROWSER_CALLER_ID=<id>` 的 auto 结果一致但不查进程树，且优先于 `AUTOBROWSER_WORKSPACE`（含 off）与 `AUTOBROWSER_CALLER_ID`。Bash/PowerShell 的 `export`/`$env:` 在工具每次新起 shell 时不持久，最稳是每条命令显式带 `autobrowser --caller-id <固定id> ...`（或 PowerShell 包装函数 `function ab-sub-a { autobrowser --caller-id sub-a @args }`，再用 `ab-sub-a snapshot`）。不要只按当前目录或每条命令随 cwd 重算身份，否则同一工作流会分裂成多个 workspace；不同 AI 不共用 workspace，主/子 agent 并发时各用不同 `--caller-id`（或 `--workspace`）并各自显式 `--tab <tN>`，不要共用默认目标。
- 先 `tab list` 看 `workspace`/`attachment`/`origin`/`keep`/`attachable`/`ownedByYou`/`attachNote`（`attachable` 只表示是否是“未归属、可自动认领的空闲标签”，不是“当前调用方能不能用”；`ownedByYou:true` 表示标签属于你自己的 workspace，带 `--tab <tN>` 直接用即可、无需先 attach；`attachable:false` 时 `attachNote` 说明是被哪个 workspace 占用还是受限 URL），对合适的 `attachable:true` 现有标签用 `tab attach <tN>` 复用，保留登录/表单/筛选和排查现场；只有没有合适空闲标签或确需独立环境才 `tab new`/`open`/`session`。被占用是 `TAB_BUSY`，不要强接管；`--readonly` 写操作返回 `WORKSPACE_READONLY`。
- 普通页面命令无目标时自动认领空闲 tab（active 优先，其余按 tabId 升序，`TAB_BUSY` 换下一个）；`open` 例外：工作区已有目标则复用，没有目标则直接创建并绑定新标签，不会为导航认领用户现有页面。显式 `--tab <tN>` 指向未绑定标签时仍会直接认领并设为当前目标，无需先执行 `tab attach`。其他命令没有可用目标时报 `WORKSPACE_TARGET_REQUIRED`。用 `--no-auto-attach` 关闭普通命令的自动认领（batch 继承，不等于 `--no-workspace`），此时显式未绑定标签仍需先 attach；任何模式都不能抢占其他 workspace 的标签。
- `tab detach`/`workspace release`/租约过期只解除归属，不关闭或重置页面；默认租约 1 小时并随命令续约。任务结束释放自己的标签，不要关闭其他 AI 仍在用的页面。
- 交付/交接页面先 `tab mark <tN> deliverable|handoff` 再显式 `workspace finish`：finish 只关本轮 `origin=created`、无标记、非前台的活动临时页，借用页与标记页保留并 detach；关闭失败保留绑定且 `success=false`。不要指望任何命令自动收尾。
- 标签置顶/静音/复制用 `tab pin` / `tab unpin` / `tab mute` / `tab unmute` / `tab duplicate`（不传 `tN` 用当前目标标签；duplicate 不改当前目标）。窗口操作用 `window list`、`window focus <window-id>`、`window close <window-id>`：focus 会抢用户桌面焦点，close 必须显式给 id 且会关掉该窗口内全部标签页。
- 同一 tab 命令 FIFO 串行，不要并发堆长等待；写操作前核对 URL/页面；超时先 `command status` + 页面状态。`command list/status` 历史带 `command`、`workspace` 和 `requestedAt`/`receivedAt`/`enqueuedAt`/`startedAt`，可分段定位 relay→接收→入队→执行耗时；`diagnostics` 与 `evicted` 用于区分淘汰和当前未命中（`evicted:false` 且无记录不等于从未收到；`lastRestoreError` 非空说明历史读取失败）（不含 URL/selector/脚本）。
- 兜底目标跳过 `chrome-extension://`、`chrome://`、`edge://`、`devtools://`、`about:`。`tN` 由 Chrome tabId 派生（如 `t2058764132`），不是短序号；扩展重连、句柄表未重建时仍可用，已关闭 tab 报 `STALE_TAB_HANDLE`，先 `tab list`。证书 interstitial（隐私错误页）同样不可附加，只能由用户手动放行，不要当普通页面反复重试。
- `tab new`/`open` 建出的标签可能先停在 `about:blank`，此时首份 `snapshot` 为空不算失败：稍等后用 `tab list` 核对实际 `tN` 与最终 URL，句柄对不上就 `tab attach <tN>` 再重新 `snapshot`。新建或重连后立即操作报 `STALE_TAB_HANDLE`/`TAB_NOT_ATTACHED` 也走这条路径，不要复用旧句柄或改用别的方案重开。
- 会话清理、标签组、多 workspace、完整租约边界见 [sessions-workspaces.md](references/sessions-workspaces.md)。

## 派发给子 agent 的模板

- 优先分工：子 agent 默认只做离线工作（写抽取脚本、解析 `--output` 落盘文件、清洗数据），浏览器交互由主 agent 串行执行；这样完全不碰标签归属与并发竞争。
- 确需子 agent 并行操作浏览器时：每个子任务用**不同** `--caller-id`（不要与主 agent 相同，否则进程内子 agent 会算出同一 workspace、共用默认目标 tab），主 agent 先确认/分配好独立 `<tN>` 句柄（或让子 agent 自建），然后把下面模板原样复制进子 agent 的 prompt（替换 `<...>` 占位）：

```text
你用 autobrowser CLI 操作浏览器（不要改用 Python/Selenium/Puppeteer 脚本绕过它）：
1. 身份固定：每条 autobrowser 命令都写成 `autobrowser --caller-id <sub-task-id> ...`（`<sub-task-id>` 如 sub-task-1，字母/数字/中划线均可；放在命令名前，绝不省略、不改名，也不要与别的任务共用）。不要依赖上一条命令的 `export` 或 `$env:`，它们跨 shell 不保留。
2. 目标标签固定：
   - 先跑 `autobrowser --caller-id <sub-task-id> workspace current`（或 `tab list`）确认自己的 workspace id 与目标 `<tN>` 状态；不要对 `tab list`、`tab new`、`workspace current` 加 `--tab`。
   - 若 `<tN>` 不存在（已关闭），执行 `autobrowser --caller-id <sub-task-id> tab new` 自建并改用返回的新句柄。
   - 之后所有页面命令统一写成：`autobrowser --caller-id <sub-task-id> --tab <tN> <子命令> [参数]`。只要带上 `--tab <tN>` 就直接跑页面命令，不需要先 `tab attach`；不要省略 `--tab` 依赖默认目标或自动认领。
3. 归属边界（看 `tab list` 里该标签的 `ownedByYou` 或 `workspace` 字段）：
   - `ownedByYou:true`（或 `workspace` 等于你自己的 workspace id）：标签本来就是你的，直接用 `--tab <tN>` 跑页面命令。`attachable:false` 只表示它不是“未归属空闲候选”，不代表你不能用。若某条命令报 `TAB_NOT_ATTACHED`（需要 workspace 默认目标的场景），执行一次 `autobrowser --caller-id <sub-task-id> tab attach <tN>` 后重试即可，这不叫抢占。
   - `workspace` 是其它非空 workspace id：被别的调用方占用，会报 `TAB_BUSY`；不 attach、不抢占，改用自己的标签或 `autobrowser --caller-id <sub-task-id> tab new`。
   - 没有 `workspace` 且 `attachable:false`：通常是 `chrome://` 等受限页（看 `attachNote`），换普通网页标签。
   - 不关闭、不导航别人的标签。
4. 禁止全局操作：绝不执行 `server stop`、`server restart`、`extension reload`、`extension reconnect`、`kill-all`，也不要加 `--no-workspace` 绕过隔离。
5. 操作要点（下面省略外层时，实际执行都必须带齐 `autobrowser --caller-id <sub-task-id> --tab <tN>` 前缀）：
   - 观察/定位：先 `autobrowser --caller-id <sub-task-id> --tab <tN> snapshot`（抽屉或局部容器用 `snapshot --target '<css>'`，多容器首壳为空会回退其它可见非空容器并标 `targetMergedFromFallback`，空结果看 `emptyReason`/`warnings`），点击/填写用返回的 `@eN` ref；整页导航或刷新后 `@eN` 会失效，必须重新 `snapshot`。
   - 等待：条件等待用 `autobrowser --caller-id <sub-task-id> --tab <tN> wait <css>` 或 `wait --text '<文本>'`；固定时长写 `wait 3s`（裸写 `wait 3` 是 3 毫秒！）。
   - 导航：`autobrowser --caller-id <sub-task-id> --tab <tN> goto <url> --wait-for selector '<css>'` 或 `--wait-for text '<可见文本>'`；报 `WAIT_NOT_CONFIRMED` 时先看 `error.details.navigationCommitted` 和 `observedUrl`，页面已加载就换条件，不要盲目重发 goto/reload。
   - 大结果落盘：脚本文件与输出文件都用带 `<sub-task-id>` 的唯一文件名，执行 `autobrowser --caller-id <sub-task-id> --tab <tN> eval --file <sub-task-id>-extract.js --file-max-age-ms 60000 --output <sub-task-id>-out.json`（报 `SCRIPT_FILE_STALE` 说明文件不是刚写的，重新写好脚本再跑）；落盘后自己用脚本解析 JSON，不要整篇 cat 回上下文。
6. 收尾与汇报：临时自建页用 `autobrowser --caller-id <sub-task-id> tab close <tN>` 关闭；主 agent 交接给你复用的页面用 `autobrowser --caller-id <sub-task-id> tab detach <tN>` 保留现场。最终回复只写关键结论、数据文件路径和页面 URL，不要贴大段原始 JSON。
```

## 常用操作路由

- 观察：`snapshot`（concise 默认 50 元素/32KiB，`--limit 1..200` 只调元素上限、不提高字节预算；`--changed` 看状态变化与 `removedRefs`）。抽屉/弹窗/局部容器字段被整页导航与表格挤出截断时，用 `snapshot --target '.ant-drawer' --changed` 或 `snapshot '.ant-drawer'`（位置参数与 `--target` 等价，没有 `--selector`）定点抓取子树。同一 document 内 ref 不复用；导航或重渲染后先刷新 snapshot（`full:true` 表示首次或跨文档无基线可比，只能全量返回，不是 `--changed` 失效）。`@eN`/`@fN` 优先于脆弱 CSS。`snapshot`/`find` 返回的 `@eN` 会记录来源文档：之后省略 `--frame` 的 `click`/`fill`/`get`/`eval --element` 等按该 ref 的来源 frame 路由，而不是当前 selected frame；显式 `--frame` 仍优先。跨文档操作仍建议显式 `--frame top`/`<frame>` 或重新 snapshot，不要依赖同号 ref 巧合。后台不可见标签（`document.hidden`）下 `snapshot`/`find` 会先冲刷卡住的有限 CSS 过渡（`finish()` + 补发 `transitionend`/`animationend` 让 Vue 离场回调执行，不碰无限动画），快照非 changed 结果带 `visibilityState`/`backgroundTab`/`warnings`；若页面依赖真实可见渲染帧，用 `set focus on`（会让 `visibilityState` 变 `visible`，用完 `set focus off`）或切换激活标签。
- 定位：`find role|text|label|name`；只读 locate/text 默认 first，`find ... locate` 无匹配走 `empty:true`，写操作缺目标为 `ELEMENT_NOT_FOUND`。策略后的动作词（`locate`/`click`/`fill` 等）是位置参数，写成 `find --locate` 会被当成策略名并报 `CLI_INVALID_ARGUMENT`。`--name` 默认 substring，精确匹配用 `--exact`；没有可用 `--name` 时直接省略该参数，不要传空字符串。写操作只在多个候选都不精确时才需要处理歧义：唯一精确匹配会自动采用，dialog/document/tablist/radiogroup 等只因包含目标文本而命中的容器祖先会被剔除。仍有多匹配且未给 position 时返回 `AMBIGUOUS_TARGET`，先看 `--candidates 3`，再选 `--position first|last|nth=N`，或先 `find ... locate` 拿 ref 再 click。同名目标多时用可重复的 `--within <css|@eN>`（最多 6 层、从外到内，每层在上一层内唯一，如 `find role button click --name 删除 --within '.records' --within '#record-42'`）；容器层失败为 `WITHIN_SCOPE_NOT_FOUND`/`WITHIN_SCOPE_AMBIGUOUS`/`WITHIN_SCOPE_ESCAPE`，`details.layer`/`selector` 指明收窄哪一层，`within` 只保证容器内定位、不保证业务成功。
- 交互：`click`/`dblclick`/`fill`/`type`/`press`/`hover`/`focus`/`select`/`check`/`uncheck`/`scroll`/`scrollintoview`/`upload`，目标用 ref 或 CSS。PowerShell 里 ref 参数要加引号（如 `click '@e50'`），裸写 `@e50` 会被 PowerShell 当成 splat 运算符。`click` 不支持 `--role`/`--text`/`--name`/`--selector` 这类定位选项：按 role 定位先 `find role <role> <name>` 或 `snapshot` 取 ref，再 `click <ref>`。文本与 role name 匹配忽略 CJK 之间的空白与零宽空格 U+200B，`find text 新增 click` 和 `find role button click --name 确定` 可直接命中 `"新 增"`、`"确 定"` 按钮；下拉无 role 的 `li.el-select-dropdown__item` 等按 `option` 识别；按钮 accessible name 优先可见文本，不受长描述 `title` 抢占（aria-label 仍最优先）。`press` 只接受一个键名（`autobrowser press Enter`），不接受 selector：先 `click`/`focus <selector>` 聚焦目标再发送。受控 `fill` 可能回滚；DatePicker 文本录入先 `click` 后用 `type` 逐键输入并按 Enter，`fill` 回滚不等于不支持手动输入。toggle 控件先查状态，不要在 eval 里 `el.click()` 后又无条件 `click`。
- 等待：单位是毫秒：`wait time 3`、`wait ms 3`、`wait 3` 都是 **3 毫秒**，裸数字 `wait 3` 现在对所有正时长都会在 `result.warnings` 提示；推荐写 `wait 3s`（=3000ms）、`wait 500ms`、`wait time 3000`、`wait time 1.5s`（秒可小数）或 `wait ms 500`。条件等待用 `wait <selector> [--state new|stable]`、`wait --fn`、`wait --text`、`wait --load networkidle`；不要固定 sleep 后断言更新完成。有持续后台请求的页面优先等具体 DOM/文本或目标请求，`networkidle` 超时不等于导航或业务失败，先查 pageEpoch、snapshot、`command status`。
- 读取：`get`、`is`、`console`、`errors`、`search`。`search` 普通 query 按字面量，正则写 `/pattern/flags`；`truncated` 时用 `nextStartLine`/`--start-line` 续读。
- 收藏夹：`bookmark list` / `bookmark search <keyword>` / `bookmark folders` / `bookmark get <id>` / `bookmark add <url>` / `bookmark update <id>` / `bookmark delete <id>` — 浏览器 profile 级的收藏夹管理，不依赖标签页也不进页面队列。书签 id 由浏览器分配（不是自增序号），先用 `bookmark list` 或 `bookmark folders` 查 id 再更新/删除；`--folder <id>` 既是过滤条件，也是新增位置与移动目标，但只接受文件夹 id（传书签 id 会报 is not a folder，`--folder 0` 表示整棵树）；删除文件夹必须显式 `--recursive`，否则只报错不删除；报 BOOKMARKS_UNAVAILABLE 说明扩展还没拿到 bookmarks 权限，去 chrome://extensions 重载扩展并接受新权限。
- 阅读清单：`reading-list list` / `reading-list search <keyword>` / `reading-list get <url>` / `reading-list add <url>` / `reading-list update <url>` / `reading-list remove <url>` — 浏览器 profile 级的 Chrome 阅读清单（Chrome 120+），不依赖标签页也不进页面队列。条目以完整 URL（含 query 与 hash）唯一标识，没有数字 id，先用 `reading-list list` 查 URL 再操作；`--read`/`--unread` 过滤或设置已读状态（两者互斥）；本命令组只读写清单数据、不操控侧边栏 UI；报 READING_LIST_UNAVAILABLE 说明扩展还没拿到 readingList 权限，去 chrome://extensions 重载扩展并接受新权限。
- 历史记录：`history list` / `history search <keyword>` / `history visits <url>` / `history delete <url>` — 浏览器 profile 级的 Chrome 历史记录，不依赖标签页也不进页面队列。`--start`/`--end` 接受 ISO 8601 或 epoch 毫秒；分页用 `--limit`（默认 20）或 `--cursor` 续页（cursor 与 `--page-idx` 互斥）；条目同时返回 `lastVisitIso`，访问明细则带 `visitTimeIso`/`transition`/`referringVisitId` 可直接阅读；`history delete <url>` 按精确完整 URL 删除该 URL 的全部历史记录（不是按域名删除，不可恢复，先用 `history search` 查准 URL，精确 URL 不存在时报 `INVALID_COMMAND_ARGS`）；Chrome 只保留有限时间窗口的历史；报 HISTORY_UNAVAILABLE 说明扩展还没拿到 history 权限，去 chrome://extensions 重载扩展并接受新权限。
- 最近关闭：`tab closed list` / `tab closed restore [session-id]` — 查看或恢复 Chrome 最近关闭的标签页/窗口（`restore` 不传 session-id 时恢复最近一个关闭会话）。恢复能带回原窗口与浏览历史栈，优于用 `history` 重开 URL；Chrome 原生最多保留最近 25 条关闭记录；恢复出的标签不会自动绑定当前 workspace，也不改变当前目标，恢复后用 `tab list` 查新句柄。该能力需要扩展的 `sessions` 权限，升级后第一次用要在 chrome://extensions 重载扩展并接受新权限（未授权报 `SESSIONS_UNAVAILABLE`）；恢复失败报 `SESSION_RESTORE_FAILED`（多为 sessionId 已失效/已消费），先重新 `tab closed list` 取最新 sessionId 再决定是否重试。
- 按站点清理：`browsing-data remove --origin <origin> --types <type1,type2>` / `browsing-data settings` — 按 origin 清理站点缓存/存储数据或只读查看当前清理设置（例如 `autobrowser browsing-data remove --origin http://localhost:5173 --types localStorage,indexedDB`；profile 级数据，不依赖标签页也不进页面队列）。`--origin` 必填，可重复或逗号分隔，只接受 http/https origin；`--types` 必填，只开放 cookies、cache、localStorage、indexedDB、cacheStorage、serviceWorkers 六种网站存储/缓存类型，刻意不支持 history、downloads、formData、passwords，不能用于清登录密码或全局历史；`--since` 可选，只删该时间之后积累的数据（格式同 history 时间过滤）；清 cookies 按 Chrome 规则会清到整个注册域名（清 `sub.example.com` 可能影响 `example.com` 登录态），执行前确认范围；回执的 `notPermittedTypes` 非空表示浏览器策略阻止删除这些类型；删除失败报 `BROWSING_DATA_REMOVE_FAILED` 时结果未知，先 `reload`/`eval` 检查是否已清除，不要自动重放；该能力需要扩展的 `browsingData` 权限，未授权报 `BROWSING_DATA_UNAVAILABLE`，去 chrome://extensions 重载扩展并接受新权限。
- 当前代理：`proxy` / `proxy get` — 只读查看浏览器当前代理配置与控制权归属（不修改代理；裸 `proxy` 等于 `proxy get`，不支持 `proxy set`）。返回 levelOfControl（not_controllable 系统/企业策略锁死、controlled_by_other_extensions 其它扩展控制、controllable_by_this_extension 未被其它扩展覆盖、controlled_by_this_extension 当前槽位由本扩展占用）、mode、rules 摘要、pacScript 摘要（url/dataLength/hasData/mandatory，不回显 PAC 源码）与 proxyCapableExtensions（Chrome 不返回具体控制扩展 id，只列出已启用且声明了 proxy 权限的候选扩展，排除 autobrowser 自身）；适合排障出口代理/PAC 模式与谁接管了代理控制权。该命令只读，不支持 `proxy set`；扩展需要 proxy 权限，未授权报 PROXY_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限；读取失败报 PROXY_READ_FAILED，结果未知不要自动重放。
- 标签组：`tab-group list` / `tab-group create t1 t2 --title 工作 --color blue` / `tab-group update <group-id> --title 工作 --color blue --collapsed` / `tab-group add <group-id> <tN...>` / `tab-group ungroup <tN...>` — Chrome 原生标签组管理（tabGroups 权限已在 manifest 中，零新权限；不依赖标签页也不进页面队列）。`create` 用现有标签新建组（Chrome 没有创建空组 API），`update` 至少给一个修改字段且 `--collapsed`/`--expanded` 互斥，`ungroup` 移出标签后组内标签清空会由 Chrome 自动解散组（没有单独删空组 API）；所有写入先校验全部标签存在再执行，避免部分分组；颜色可选 grey/blue/red/yellow/green/pink/purple/cyan/orange；group-id 来自 `tab-group list`，handle 用 `tab list` 返回的 tN。只操作原生标签组，不认领 workspace 归属、不抢占当前目标标签；workspace groups 开启时可能与其自动分组互相覆盖，建议用于非 workspace 标签或先执行 `workspace groups off`。
- 下载管理：`downloads list` / `downloads clear` / `downloads pause <id>` / `downloads resume <id>` / `downloads cancel <id>` / `downloads remove-file <id>` — 列出/清空已跟踪的 Chrome 下载，或暂停/恢复/取消下载、删除已完成下载的磁盘文件（扩展 downloads 权限，不依赖标签页）。`id` 是 Chrome 下载的数字 id，先用 `downloads list` 确认；记录里的 `paused:true` 表示下载进行中但已暂停（`state` 仍为 `in_progress`），`canResume` 对齐 Chrome 的 DownloadItem.canResume，`exists` 表示文件是否仍在磁盘（remove-file 成功后为 false）；`resume` 可恢复 paused 的进行中下载，或 state=interrupted 且 canResume=true 的下载；`cancel` 只取消下载（记录变为 interrupted，未完成的临时文件由 Chrome 自行清理，不能用 remove-file）；`remove-file` 仅对 state=complete 且文件仍存在的下载有效，只删磁盘文件、保留浏览器下载历史记录；报 DOWNLOADS_UNAVAILABLE 说明扩展还没拿到 downloads 权限，去 chrome://extensions 重载扩展并接受新权限。连续程序化 `a.click()` 导出多个 Blob 文件被 Edge/Chrome 多文件自动下载保护静默拦截（后续文件既不落盘也不进 `downloads list`）时，`click` 回执会给 `downloadBlockedPossible:true` 与精确放行命令 `autobrowser set permission automaticDownloads --grant --origin '<origin>'`（写 `allow`），用完后 `set permission automaticDownloads --reset --origin '<origin>'` 恢复默认 `ask`（已在 Edge 实测 `ask` 拦截连续无手势 Blob 导出、`allow` 全部落盘）；不要反复重试点击。
- 系统通知：`autobrowser notification create --title 任务完成 --message "批次已跑完"` / `notification list` / `notification clear <id>` / `notification clear --all` — 长任务完成后弹系统通知提醒用户。`--icon-url` 自定义图标（默认扩展内置 icon128.png），`--id <notification-id>` 最长 500 字符、不传自动生成、同 id 已存在时先清旧再创建（覆盖更新）；固定 type: basic；裸 `notification` 等同 `notification list`；`clear` 的 id 与 `--all` 二选一，`--all` 只清本扩展自己的通知并返回 clearedIds/failedIds（failedIds 为空才代表全清成功）；`list` 只返回活动 id 集合与 permissionLevel（Chrome 不返回标题/正文）；`permissionLevel` 为 granted 也不保证弹横幅——macOS 系统设置里 Chrome 通知开关关闭或专注/勿扰模式会静默抑制，以 list 查到的活动 id 为准。该能力需要扩展的 `notifications` 权限，首次升级去 chrome://extensions 重载扩展并接受新权限（未授权报 NOTIFICATIONS_UNAVAILABLE）；`notification create` 失败报 NOTIFICATION_CREATE_FAILED 时结果未确认，不要自动重放，先用 `notification list` 核实。
- 长文：`read_page` 滚动扫描 DOM 或解析 PDF 文本层并分片返回全文（`--max-chars`/`--max-screens`/`--timeout-ms`/`--output`/`--cursor`）。**`ok:true` 不等于读到全文**：只有 `complete:true` 才代表扫到底，其余看 `stopReason`（`maxScreens`/`endlessFeed`/`renderFrozen`/`stalled`/`budgetExhausted`/`documentChanged`/`captureLimit`/`noText`）。`--cursor` 只回放已捕获缓存、不重新扫描，不能与 `--max-screens`/`--timeout-ms` 同用，页面变了会报 `STALE_READ_CURSOR`（重新不带 cursor 跑一次）。`--output` 把本次捕获的完整文本以 UTF-8 落盘、stdout 只回 `{path, bytes}`。PDF 返回 `pdfStatus`（`ok`/`loading`/`no_text`/`password`/`too_large`/`unavailable`）与 `pages`/`pagesRead`；顶层原生 PDF 取不到视图器时按原 URL 带登录态下载原始字节（上限 20MiB）并用内置 pdf.js 本地解析，无文本层只提示外部 OCR，autobrowser 不自动 OCR、不绕过密码。该命令只读（不点击/不提交/不激活标签，读完恢复滚动位置），可在只读 workspace 运行。
- 截图：`screenshot [path]` 截当前视口，`--full` 截整页；batch 的 screenshot 步骤可在 `args.path` 指定输出文件，CLI 落盘后移除回执中的 base64，嵌套 batch 同样支持；`screenshot --element <selector|@eN> [path]` 会先把目标滚到视口中心并短暂等待懒加载图片 decode，不修改视口尺寸，clip 只取元素与视口可见交集（单次 CDP 截图 20s 超时、元素/整页超时后不二次重试），超大元素不再无输出挂死。Chromium PDF 插件层 CDP 截图为灰块，现在顶层 PDF 页或 `--element` 指向 PDF `<iframe>` 会自动用内置 pdf.js 渲染真实页面图片（回执 `pdfRendered:true`、`pdfRenderMode:'direct'`），普通视口截图含可见 PDF iframe 时自动把渲染图合成覆盖灰块区域（`pdfRenderMode:'overlay'`，带 `pdfPages`/`pdfPage`/`pdfOverlays`），batch `args.pdfPage` 可指定页码；渲染失败回退普通截图并附 `warnings`/`suggestedAction`。JSON 回执带 `result.tabId` 与 `meta.tabHandle`/`meta.url`/`meta.title`，落盘后用它核对这张图实际来自哪个标签；同时开着多个标签时建议显式 `--tab <tN>`，不要依赖兜底选择。元素截图超时或 `CDP_DEADLINE_EXCEEDED` 后先 `command status` 看是否 `completed_late`，再核对页面/视口状态，不要重放或手工清 Emulation 覆盖。
- 脚本：单行表达式用 `eval --expr`；源码含 CSS 选择器、JSON、正则、模板字符串或多行语句时直接用 `--stdin`/`--file`，不要先试内联转义；`--base64` 只用于机器生成。可复用脚本放 `.js` 文件，并加 `--file-mtime <刚写入文件的 mtime ISO>` 或 `--file-max-age-ms 60000` 防止静默跑旧文件（不匹配在发送前报 `SCRIPT_FILE_STALE`）。抓整篇正文标准范式：`eval --file extract.js --file-mtime <mtime ISO> --output out.json`，落盘后用本地脚本 `JSON.parse` 一次读取；脚本返回的 `JSON.stringify` 对象/数组字符串已自动解包（摘要带 `unwrappedJsonString:true`），纯文本字符串落盘仍是 JSON 字符串（`JSON.parse` 后得到文本），`result.meta.scriptFile` 含 `path/mtime/size/ageMs` 可核对实际跑的脚本版本。外部值用 `--arg key=value`（可重复）或 `--args-json '<json-object>'`（互斥）注入局部变量 `args`，不要拼源码；大结果用 `--offset`/`--limit` 对字符串或数组分页（返回 `{ value, pagination }`）。支持顶层 `return`/`await`。目标停在 `chrome-error://` 时 eval 返回 `NAVIGATION_FAILED` 且不执行脚本，先重新导航。完整边界见 [eval-and-scripting.md](references/eval-and-scripting.md)。随 skill 分发的正则示例脚本可直接跑：[examples/eval-regex.sh](examples/eval-regex.sh)（bash）、[examples/eval-regex.ps1](examples/eval-regex.ps1)（PowerShell），改脚本里的 `patterns` 即可复用。
- `EVALUATION_TIMEOUT`：默认内部探测只返回超时错误，不终止页面脚本；只有用户显式 `eval` 路径才可能在超时后发送 `Runtime.terminateExecution`，且脚本超时前可能已经点击、写入或发请求。先核对页面与 command 历史，不要原样重放。
- 导航：`open`/`goto`（`navigate` 是 `goto` 的等价别名）可加 `--wait-for url <pattern>|selector <css>|text <text>`（`tab new` 也支持，含 text）；`--wait-for` 超时返回 `WAIT_NOT_CONFIRMED` 但导航可能已提交或未提交：先看 `error.details.navigationCommitted`/`observedUrl`/`observedTitle` 与页面，不要盲目重跑 goto/reload，可换 text/selector 条件；`back`/`forward`/`reload`；`tab new/select/close`；`frame <@fN|selector|top>`（选择持续有效，直到再次 `frame` 或导航/重载）；等待阶段 `--wait-until none|commit|domcontentloaded|interactive|load|networkidle|domquiet`。

## 输出体积控制

- 列表/查询默认 `concise`，需要完整字段才 `--response-format detailed`；不要为一次拿全量而省略分页。
- network/console/errors/actions/downloads/command 默认 20 条，`--limit` 最大 100；tab/route 默认 50。更多结果用 `pagination.nextCursor` + `--cursor`，过滤/排序不变。旧 `--page/--page-size` 仅兼容。
- network 合法 action 只有 `route|unroute|requests|request|export|har`：列请求用 `network requests`，`network list` 不存在（会报 `CLI_INVALID_ARGUMENT`）。列表优先用 `rN` 短引用再 `network request rN`，不要首选长 CDP ID；concise 详情已去掉重复 summary/HAR，body >16KiB 会标记截断。`network requests --filter` 普通文本是不区分大小写的字面子串，`/pattern/flags` 按正则匹配（默认区分大小写，需忽略大小写写 `/pattern/i`）；无结果时看 `emptyReason` 与结果顶层 `suggestedAction`（跨 epoch/tab 被排除会提示 `--all-epochs`/`--all-tabs`；在 Git Bash 下 `/` 开头被改写成 `C:/Program Files/Git/...` 时会自动还原为 `/...` 过滤，并在 `filterRecovery`（原始值/还原值）与 `warnings` 中回显，`appliedFilters.filter` 为实际生效值；也可前置 `MSYS_NO_PATHCONV=1` 避免改写）。
- `snapshot` 32KiB、`search` 默认 10 窗口/100 行/32KiB、`eval` concise 默认 32KiB。截断时用 `nextCursor`、`nextStartLine`、`--target/--role`、`--changed` 续读/收窄，不要改用无界输出。`eval` 本身支持 `--offset`/`--limit` 对字符串/数组分页（返回 `{value, pagination.nextOffset}`，无需自己写 slice 游标）；整篇正文一次取全用 `eval --file <脚本> --file-mtime <mtime ISO> --output out.json`（或 `--file-max-age-ms 60000`；`--output` 隐含 `detailed`，32MiB 预算），落盘后离线解析，不要从 stdout 肉眼誊写长文。

## 导航、断连与结果未知（核心恢复）

- `goto`/`open` 返回 `outcome`（dispatched|completed|partial）、`phase`（dispatch|commit|settle）、`settled`/`settleReason`；`reload` 另带 `committed`、`dispatchTimedOut`、`observedUrl`/`observedTitle`/`observedEpoch` 和回显 `waitUntil`；`back`/`forward` 返回 `navigated`/`settled`。
- 只改 hash 是同文档导航，不整页刷新（`navigationType:"same-document"`、`documentReloaded:false`）。`completed` 不代表 SPA 已渲染目标路由，用 `--wait-for selector <目标路由独有元素>` 验证；确实需要整页初始化才 `reload`。
- `partial` 先看字段：`phase:"commit"` + `committed:false` 是没提交；`phase:"settle"` + `committed:true` 是已提交但未稳定（长轮询常见，不等于失败）。先 `get url`、必要时 `eval document.readyState` 核实，**不要因为 partial 重发 `reload`**。
- `COMMAND_DEADLINE_EXCEEDED`（`error.details.commandId`）时导航往往已发生：用 `command status <id>` 查最终状态并核对页面。`completed_late` 的 `result` 是迟到结果，不要重复执行；`failed_late` 看 `error` 再检查页面。Playwright 脚本桥自身的域内超时（等待在途命令收尾 / 脚本执行超时）是 `PLAYWRIGHT_SCRIPT_TIMEOUT`，同样先用 `command status <id>` 核对现场，不要重放有副作用的脚本。
- `COMMAND_EXECUTION_UNKNOWN` 时 relay 会先在剩余预算内等重连，并按原 commandId 查询历史；若已有保留结果的 `completed_late`，会直接恢复原结果。仍返回 unknown 时再手工查 `command status` 和页面。只有 `snapshot/get/tab.list/status` 等白名单只读命令会在恢复失败后按剩余预算自动重试一次，点击/填写/导航等副作用绝不重放。batch 的 `retries` 不是幂等保证，提交/付款/删除不要仅因报错重放。
- `pageEpoch` 在整页导航/重载或 service worker 重建后重计（普通 WebSocket 断连重连不清内存 epoch，但 service worker 重建会从 1 重计并清空内存 network 历史），旧 `@eN#pX`/`@fN#pX` 会过期：先 `snapshot` 再操作，断连后不复用旧 `rN`/`@eN`。页面卡死时用 `command list`、`tab list`、`target clear`、`tab close <tN>` 恢复；页面仍可响应时再运行 `snapshot`，不要连续重试堆积命令。
- 请求预算默认 100 秒，显式超时加 5 秒传输余量；完整预算、feed/batch 上限见 [diagnostics-and-waiting.md](references/diagnostics-and-waiting.md)。

## 按需参考文档

只有任务涉及对应专题时才读取：

- [commands.md](references/commands.md) — 全量命令、参数互斥/`--`、`replay`。
- [sessions-workspaces.md](references/sessions-workspaces.md) — 命名会话清理、workspace 优先级/标签组/租约、`TAB_BUSY`。
- [network-and-har.md](references/network-and-har.md) — 请求 epoch/分页、HAR 限额/body/传输/recover。
- [media-download.md](references/media-download.md) — download/HLS、媒体作用域与溯源、MSE `blob:` 流程、X 视频选源与时长判据、传输上限。
- [engines-and-webmcp.md](references/engines-and-webmcp.md) — WebDriver 能力边界、媒体仿真/设备预设、WebMCP。
- [eval-and-scripting.md](references/eval-and-scripting.md) — eval 分流/PowerShell、`--element`、CDP、DOM 探测。
- [advanced-automation.md](references/advanced-automation.md) — feed/collect、Playwright `run`、组件交互、拖放、SPA 采集。
- [diagnostics-and-waiting.md](references/diagnostics-and-waiting.md) — tracing/video/actions、等待语义、search 正则、预算。
- [troubleshooting.md](references/troubleshooting.md) — connect/空白页、启动器/PATH/npm、问题跟踪。

## 随 skill 分发的示例脚本

`examples/` 随 skill 同步，可直接读取或运行：`eval-regex.sh`（bash）与 `eval-regex.ps1`（PowerShell）用 `eval --stdin` 或 here-string 演示多正则匹配页面文本，改脚本里的 `patterns` 即可复用。

## 技能资产的同步与更新

- `autobrowser skill sync` 把 `SKILL.md`、`references/`、`examples/` 同步到 agent 加载位置（默认 `~/.agents/skills/autobrowser/`，可用 `AUTOBROWSER_SKILL_DIR` 覆盖）；内容一致时跳过写入，不删除目标目录里的其它文件。
- `autobrowser skill status` 报告缺失或内容不同的资产；仓库更新后先 sync，再让 agent 按新指引操作。
