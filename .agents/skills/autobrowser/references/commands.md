# 命令清单与 CLI 调用约定

## 常用命令

- `help`
- `server`
- `server stop`
- `status`
- `version` / `--version`
- `connect`
- `extension list` / `extension info [extension-id]`（不带 id 查 bridge 构建信息，带 id 查指定已安装扩展的管理信息）/ `extension reload` / `extension reconnect`
- `extension reload <extension-id>` — 仅支持已启用的 development 未打包扩展：禁用→启用触发重读代码（等待完成，不重读 manifest 变更，期间短暂停用）；不带 id 重载 autobrowser 自身
- `extension enable <extension-id>` / `extension disable <extension-id>` — 用 `extension list` 获取 id；浏览器可能显示原生确认 UI；不能禁用 autobrowser 自身
- `extension uninstall <extension-id>` — 打开卸载确认页（Chrome 要求真实用户手势，后台不能直接卸载）；用户在页面点击「确认卸载」后才移除，页面自动关闭；支持已启用或禁用扩展；不能卸载自身（报 EXTENSION_SELF_UNINSTALL），策略保护报 EXTENSION_UNINSTALL_UNSUPPORTED；回执 confirmRequired:true 只代表确认页已打开，需用 `extension list` 核实结果
- `open <url>` / `goto <url>` / `navigate <url>`（`navigate` 是 `goto` 的等价别名；均可加 `--wait-for url <pattern>|selector <css>|text <text>`；text 等待可见文本出现且不带 state；等待超时返回 WAIT_NOT_CONFIRMED，但导航可能已提交或未提交：先看 error.details.navigationCommitted / observedUrl / observedTitle 与页面，不要盲目重跑 open/goto/reload，可换 text 或 selector 条件）
- `back` / `forward` / `reload [--wait-for url <pattern>|selector <sel>]`
- `tab list` / `tab new <url> [--wait|--no-wait] [--wait-until <mode>] [--wait-for url <pattern>|selector <css>|text <text>]` / `tab select <tN>` / `tab close [tN]` — tab list 的 attachable 只表示“未归属、可自动认领的空闲标签”，attachable:false 项带 attachNote 说明原因（属于当前 workspace 时额外带 ownedByYou:true 并提示直接带 --tab 使用或 tab attach 设为默认目标；被其他 workspace 占用 TAB_BUSY；或受限 URL）；`tab new` 默认不等导航完成；`--wait` 按默认 domquiet 等待新页导航（可配 `--timeout-ms`），`--no-wait` 跳过导航等待（即使同时给了 `--wait-until`），带 `--wait-for` 仍等待目标条件；tab new 的 --wait-for text 由 CLI 建 tab 后本地发 wait（协议 tab.new 本身仍不接受 waitFor）
- `tab attach <tN> [--readonly]` / `tab detach [tN]` — 在 workspace 里复用 / 解除已有页面归属
- `tab mark <tN> deliverable|handoff` / `tab unmark <tN>` — 标记交付或交接页面（收尾时保留），只对本 workspace 的 owned 标签生效
- `tab pin [tN]` / `tab unpin [tN]` / `tab mute [tN]` / `tab unmute [tN]` / `tab duplicate [tN]` — 置顶、静音（浏览器级标签静音，不限于 video 元素）、复制标签；不传 tN 时用当前目标标签，`tab duplicate` 返回新 tab 摘要但不改变当前目标标签
- `tab closed list [--limit <n>]` / `tab closed restore [session-id]` — 查看或恢复 Chrome 最近关闭的标签页/窗口（sessions 权限，最多 25 条关闭记录）；restore 不传 session-id 时恢复最近一个关闭会话，恢复能带回原窗口与浏览历史栈，优于用 history 重开 URL；未授权报 SESSIONS_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限
- `workspace current` / `workspace list` / `workspace release [workspace-id]` / `workspace groups [on|off|status]` / `workspace finish`
- `workspace finish` — 显式收尾：只关闭本 workspace 创建（origin=created）且无交付/交接标记、非当前活动/前台标签的普通临时页；借用页与保留页 detach 并恢复标签组，关闭失败保留绑定并返回 success=false
- `target show` / `target set <tN>` / `target active` / `target clear`
- `command list` / `command status <id>` / `command cancel <id>` / `command reset`
- `diagnose <commandId> [--output <path>]` — 按需聚合原命令时间窗内的错误日志与当前页面状态，只读、不重放；默认不含 DOM 正文、请求头或响应体
- `window new`
- `window list` / `window focus <window-id>` / `window close <window-id>` — `window list` 返回窗口 id/state/focused/tabCount；`window focus` 把窗口提到前台（最小化会还原）但会抢用户桌面焦点；`window close` 必须显式给 window-id 防止误关当前窗口，会关闭该窗口内全部标签页
- `frame <@fN|selector|top>` — 选择持续有效，直到下一次 `frame` 或页面导航/重载；`snapshot`/`find` 返回的元素 ref 会记录来源 frame，后续省略 `--frame` 的操作按来源路由，显式 `--frame` 仍优先。跨 iframe 连续操作建议显式 `--frame top` / `--frame <selector>` 或重新 `snapshot`。
- `click` / `dblclick` / `fill` / `find` / `type` / `press` / `keyboard` / `hover` / `focus` / `select` / `check` / `uncheck` / `scroll` / `scrollintoview` / `drag` / `drop` / `upload`
- `find <strategy> <query> [action] [value] [--within <css|@eN>]... [--timeout <ms>]` — --within 可重复、最多 6 层，从外到内嵌套容器（CSS 或 @eN），每层必须在上一层内唯一，同层多命中时优先唯一可见容器；0 命中 WITHIN_SCOPE_NOT_FOUND、多命中 WITHIN_SCOPE_AMBIGUOUS、目标只在容器外 WITHIN_SCOPE_ESCAPE，details.layer/selector/candidates 指明要收窄的层。--timeout 默认 2000ms 内对未命中/尚未可见元素自动重查，命中立即返回，0 为单次查询。batch 用 within: string|string[]。只保证容器内的语义定位，不保证业务提交成功
- `click [--verify-delivery|--timeout-ms <ms>]` — 先等可见/启用/视口内/未遮挡/几何稳定的 ready，再装捕获探针确认 trusted pointerdown/mousedown 落在目标上；成功多出 delivery:{status:"delivered",trusted:true,events:[...]}，失败为 CLICK_NOT_READY / CLICK_NOT_DELIVERED / CLICK_DELIVERY_UNKNOWN（details.delivery 带证据）。--timeout-ms 调整总预算（默认 30000，上限 1800000），ready 阶段取它与 15000ms 较小值。只证明输入送达，不证明业务提交成功；验证路径不做 DOM 回退，默认关闭时 click 行为不变。若返回 CDP_DEADLINE_EXCEEDED 但 details.delivery.status 为 "delivered"，说明探针已确认 trusted 点击落在目标上（常因点击处理器占住页面主线程导致 CDP 回执晚于 5s），点击副作用很可能已经发生：suggestedAction 会明确提示先查页面状态或运行 `diagnose <commandId>`，切勿把这类回执当成"没点上"而盲目重放开关/提交操作。不带 --verify-delivery 的默认 click 在有坐标但 CDP 未观测到鼠标事件时会回退 DOM click 并在回执标 domFallback:true；无坐标/不可见元素回退 node.click() 时只返回 found/selector（不带 domFallback 字段）。element.click() 仍会触发框架 click 处理器，不等于没点上。
- `press <key>` 只接受一个键名（例如 Enter），不接受 selector 位置参数；先 `click` 或 `focus` 聚焦目标，否则按键发给当前焦点元素。组合键用 + 连接，修饰前缀大小写不敏感并兼容别名：Control/Ctrl、Shift、Alt/Option、Meta/Cmd/Command（如 cmd+a、Command+A、ctrl+shift+z），特殊键名也兼容小写（如 enter、backspace）。替换输入框已有值优先用 `fill`，`type` 是追加输入；不要依赖按 cmd+a 后接 Backspace 清空受控输入框。
- `mousemove` / `mousedown` / `mouseup` / `mousewheel`
- `locator` / `highlight`
- `is`
- `get`
- `wait` — 单位是毫秒（wait 3 = 3ms，不是 3 秒），裸数字对所有正时长都会在 result.warnings 提示；推荐 wait 3s（=3000ms）、wait 500ms、wait time 3000、wait time 1.5s（秒可小数）或 wait ms 500；条件等待用 wait <selector>、--fn、--text、--load networkidle
- `snapshot` — `--target` 匹配多个元素时优先取第一个可见元素，没有可见匹配再回退第一个匹配（适合旧弹窗关闭过渡与新弹窗共存）
- `read_page [--cursor <id>] [--max-chars <1..60000>] [--max-screens <1..60>] [--timeout-ms <100..120000>] [--output <path>]` — 滚动扫描 DOM 或解析 PDF 文本层并分片返回长正文。ok:true 不等于全文，只有 complete:true 才是扫到底，其余看 stopReason（maxScreens/endlessFeed/renderFrozen/stalled/budgetExhausted/documentChanged/captureLimit/noText）。--cursor 只回放捕获缓存、不重新扫描，不能与 --max-screens/--timeout-ms 同用，失效时报 STALE_READ_CURSOR；--output 把本次捕获的完整文本以 UTF-8 落盘、stdout 只回 path 与 bytes。PDF 额外返回 pdfStatus 与 pages/pagesRead；顶层原生 PDF 的视图器不可达时按原 URL 带登录态下载原始字节（上限 20MiB）并用内置 pdf.js 本地解析，字节不外传。
- `screenshot [path] [--element <selector|@eN>] [--full]` — `--element` 会先把目标滚到视口中心并短暂等待懒加载图片 decode，不修改视口尺寸；超时后先用 `command status` 核验，不要重放
- `eval` — 用 --arg <key=value>（可重复）或 --args-json '<json-object>'（二者互斥）向脚本注入局部变量 args；用 --offset/--limit 对字符串或数组结果分页，返回 { value, pagination }。--file 读脚本时可用 --file-mtime <iso8601|epoch毫秒>（允许 2ms 容差）或 --file-max-age-ms <正整数> 校验脚本新鲜度，不匹配在发送前报 SCRIPT_FILE_STALE（retryable:false），页面脚本不执行；对象结果 meta.scriptFile 回显 path/mtime/size/ageMs，--output 落盘遇到 JSON.stringify 的对象/数组字符串会解包并标 unwrappedJsonString:true，纯文本仍是 JSON 字符串，payload.ok 为 false 时不写文件。目标停在 chrome-error:// 时返回 NAVIGATION_FAILED，不会执行脚本。
- `run <file.js>`
- `recipe save <name> <spec.json> [--force]` / `recipe list` / `recipe show <name>` / `recipe run <name> [--arg key=value ...|--args-json <object>] [--timeout-ms <100..1800000>]` / `recipe verify <name> ...` — 命名配方：保存 → run 验证 → verify 固化 lastVerified；存在当前 session 的 homeDir/recipes 目录，同源复用页面、跨源才 goto，script 是受信任的 async function body（CLI only）
- `cdp`
- `cookies`
- `storage`
- `console`
- `errors`
- `actions`
- `tracing`
- `video`
- `set`
- `pdf`
- `clipboard`
- `state`
- `bookmark list` / `bookmark search <keyword>` / `bookmark get <id>` / `bookmark folders [--limit <n>]` / `bookmark add <url> [--title <title>] [--folder <id>]` / `bookmark update <id> [--title <title>] [--url <url>] [--folder <id>]` / `bookmark delete <id> [--recursive]` — 浏览器收藏夹（profile 级，不依赖标签页、不进页面队列）；书签 id 由浏览器分配，先用 `bookmark list` 或 `bookmark folders` 查；`--folder` 只接受文件夹 id（传书签 id 会报 is not a folder），既是过滤条件，也是新增位置与移动目标；`--folder 0` 表示整棵树；删除文件夹必须显式 `--recursive`，否则只报错不删除；扩展需要 bookmarks 权限，未授权时报 BOOKMARKS_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限
- `reading-list list [--read|--unread] [--limit <n>]` / `reading-list search <keyword> [--read|--unread]` / `reading-list get <url>` / `reading-list add <url> [--title <title>] [--read|--unread]` / `reading-list update <url> [--title <title>] [--read|--unread]` / `reading-list remove <url>` — Chrome 阅读清单（profile 级，不依赖标签页、不进页面队列）；条目以完整 URL（含 query 与 hash）唯一标识，没有数字 id，先用 `reading-list list` 查 URL；`--read`/`--unread` 互斥；只读写清单数据、不操控侧边栏 UI；扩展需要 readingList 权限（Chrome 120+），未授权时报 READING_LIST_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限
- `history list [--start <iso|ms>] [--end <iso|ms>] [--limit <n>]` / `history search <keyword> [--start <iso|ms>] [--end <iso|ms>]` / `history visits <url> [--limit <n>]` — Chrome 历史记录（profile 级，不依赖标签页、不进页面队列）；--start/--end 接受 ISO 8601 或 epoch 毫秒；--limit 控制每页条数（默认 20），--cursor 续页且与 --page-idx 互斥；条目带 lastVisitIso，访问明细带 visitTimeIso/transition/referringVisitId；Chrome 只保留有限时间窗口的历史；扩展需要 history 权限，未授权时报 HISTORY_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限
- `browsing-data remove` / `browsing-data settings` — 按站点清理缓存/存储数据或查询当前清理设置（profile 级，不依赖标签页、不进页面队列）；remove 用法：browsing-data remove --origin <origin> [--origin <origin2>] --types <type1,type2> [--since <iso|ms>]；--origin 必填、可重复或用逗号分隔多个 origin，只接受 http/https origin；--types 必填，只开放 cookies、cache、localStorage、indexedDB、cacheStorage、serviceWorkers 六种网站存储/缓存类型，刻意不支持 history/downloads/formData/passwords 以防误清全局数据；--since 只删该时间之后积累的数据（格式同 history 时间过滤）；清 cookies 按 Chrome 规则会清到整个注册域名（清 sub.example.com 可能影响 example.com 登录态），执行前确认清理范围；删除失败报 BROWSING_DATA_REMOVE_FAILED 时先检查目标站点数据是否已清除，不要自动重放；扩展需要 browsingData 权限，未授权报 BROWSING_DATA_UNAVAILABLE，去 chrome://extensions 重载扩展并接受新权限
- `downloads list` / `downloads clear` / `downloads pause <id>` / `downloads resume <id>` / `downloads cancel <id>` / `downloads remove-file <id>` — 列出/清空已跟踪的 Chrome 下载，或暂停/恢复/取消下载、删除已完成下载的磁盘文件；id 是 Chrome 下载的数字 id（先用 downloads list 确认）；记录字段 paused 为 true 表示下载进行中但已暂停（state 仍为 in_progress），canResume 对齐 Chrome 的 DownloadItem.canResume，exists 表示文件是否仍在磁盘（remove-file 成功后为 false）；resume 可恢复 paused 的进行中下载或 state=interrupted 且 canResume=true 的下载；cancel 只取消下载（浏览器历史保留为 interrupted，未完成临时文件由 Chrome 自行清理，不能用 remove-file）；remove-file 仅对 state=complete 且文件仍存在的下载有效，只删磁盘文件且保留浏览器下载历史记录
- `download <url|--media <index>> [output-path]`
- `media list [--resolve] [--selector <css>] [--include-background]`
- `network route` / `network unroute` / `network requests` / `network request` / `network har start` / `network har stop` / `network har status` / `network har recover`（合法 action 仅 route|unroute|requests|request|export|har；network list 不存在，列请求用 `network requests`）
- `network route <url> --body-file <path>` 从 UTF-8 文件读取响应体 JSON（支持 BOM），与 `--body` 互斥；mock 大响应时优先用它，内联 JSON 会撞 Windows 命令行约 32KB 上限。
- `script add [--global] [--stdin|--file <path>|--base64] [--tab <id|tN>] <source>` — 默认只注册到当前目标 tab，`--global` 才注册到所有已附着和之后附着的 tab（与 `--tab` 互斥）；`script list` / `script remove <id|--all>` 无目标、不需要 attach
- `extract <spec.json>` / `collect <run|resume> <spec-or-checkpoint.json>` — spec 可用 expect 声明数据质量闸门。extract 支持 minItems/maxInvalidRatio/nonEmpty/pattern/range；collect 分 expect.page（追加前检查原始候选）与 expect.final（完成后检查累计数量、唯一键、缺失率）。QUALITY_GATE_FAILED 表示数据未满足明确契约，不等于浏览器操作失败。

## CLI 参数与回放

- batch 的 `args` 键是**协议字段名**，与 CLI 选项名不总是同名：eval 用 `script`（CLI 是 `--expr`）、type 与 fill 用 `value`、get 用 `attr`、cdp 用 `method`、wait 用 `ms`/`type`/`selector`/`url`/`text`/`fn`；`run`（`source`）、`download` 与 `browsing-data.remove` **不能**作为 batch 步骤，必须单独调用（`browsing-data.remove` 有不可自动重放的删除副作用，batch 重试可能重复删除；只读的 `browsing-data.settings` 可作为步骤）。步骤超时多数命令用 `timeoutMs`，但 `wait` 的超时上限字段是 `timeout`（`ms` 是固定等待时长）。协议预校验会拒绝未知命令、拼错的 `action`/`type`/`subaction` 和未声明的多余字段（`INVALID_COMMAND_ARGS`），不要指望多余字段被静默忽略；`details.allowed` 列出该分支合法字段，`details.allowedValues` 列出合法 action 值，按这两个清单改写后重发即可，不要原样重试。batch 的 `eval` 步骤不支持 `await` 字段（协议始终 await Promise，脚本里直接写顶层 `await` 与 `return`，超时字段是 `timeoutMs`），旧脚本传 `await:true` 会报 `unexpected argument` 并附改写提示；`wait` 误传 `timeoutMs` 同样会在报错里提示改用 `timeout`。batch 整体失败（`payload.ok:false`）时 CLI 退出码为 1；`continueOnError:true` 跑完所有步骤返回汇总结果时退出码为 0，调用方必须再检查 `summary.failed` 与各步骤状态，不能只看脚本自己的日志输出。协议 `tab.new` 只接受 `url` 等通用字段（预校验拒绝 `waitFor`/`timeoutMs` 等参数）；batch 中要开新页并等待导航或条件时，拆成 `tab.new`（可传 `url` 或 `about:blank`）与一个带 `waitUntil`/`waitFor`/`selector`（或 `waitUrl`）的 `goto` 步骤（`goto` 本身支持 `waitFor`）。队列上，batch 外层按其步骤实际目标归档：所有 tab 步骤落在同一目标 tab 时排在 `tab:<id>` 队列，与外部同 tab 命令串行；不同目标 tab 的 batch 互不串行；跨多个 tab、只含控制步骤或无法唯一确定目标（含 workspace 隐式目标）的 batch 走 `default` 队列。外层 batch 执行期间，每个占用 tab FIFO 的步骤仍按自己解析出的目标 tab 进入对应 `tab:<id>` FIFO，与外部同 tab 命令及排在前面的步骤串行（workspace 隐式目标按该 workspace 的目标 tab 入队）；与外层已持有同键的步骤原地执行，保持单目标 batch 的原子块。取消外层 batch 会联动取消仍在排队或运行中的子步骤。
- `--file`、`--stdin`、`--base64` 互斥；未知选项、冲突模式和缺参会返回非零退出码，不要把帮助文本或退出码 0 当成命令已执行。
- 全局 `--caller-id <id>` 只能放在命令名之前：按 ws_ + sha256("caller:<id>") 前 32 位 hex 派生稳定 workspace（与 AUTOBROWSER_CALLER_ID=<id> 一致，不查进程树）；优先级 --workspace > --caller-id > 非 off 的 AUTOBROWSER_WORKSPACE > 默认 auto；不能与 --workspace 或 --no-workspace 同用，重复/空值/缺值分别报 duplicate option: --caller-id / --caller-id must not be empty / missing value for --caller-id。
- CLI 的 wait 支持单位后缀：wait 3s（=3000ms）、wait 500ms、wait time 1.5s、wait ms 500；裸数字 wait 3 仍是 3 毫秒，但对所有正时长都会在 result.warnings 提示。
- 命令名写错时返回 `CLI_UNKNOWN_COMMAND` 并给出最接近的命令名（不再打印整页帮助），按 `details.candidates` 改写命令即可。
- 最终标准命令响应为 `ok:false` 时进程退出码为 1，JSON `error` 仍保留；脚本可同时检查 return code 和 JSON。goto fallback 的最终成功结果、batch 的最终聚合响应决定退出状态，内部已恢复步骤不会误报。
- 需要输入与选项同名的字面量时，在 `--` 后传值，例如 `type '#field' -- '--submit'`。
- `replay` 会拒绝包含 `[redacted]` 的历史命令，防止把脱敏占位符当成真实参数执行；需要重放敏感操作时重新检查页面并显式构造命令。

- `cookies list` 是 `cookies get` 的别名，支持同样的 `--domain` / `--path` 过滤。
