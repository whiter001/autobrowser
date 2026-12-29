# 诊断、等待与查询

## 诊断与自动 snapshot

- `tracing start` / `tracing stop [output.json]` 记录目标 tab 的 CDP trace，最大 32MiB；超限明确失败，不静默截断。CLI 把 trace 落盘并返回路径，避免大段数据进入模型上下文。
- `video start` / `video stop [output.webm]` 使用 Chrome tabCapture + offscreen MediaRecorder 录制 WebM，默认最长 10 分钟、文件上限 64MiB。录制前必须先在目标标签页点击一次 autobrowser 扩展图标（真实用户调用才授予 activeTab；脚本注入与 openPopup 都不算），否则 `video start` 返回 `VIDEO_TAB_NOT_INVOKED`（retryable=true，按 suggestedAction 提示用户点图标后重试）；`video status` 的只读字段 `invokedTabId`/`invokedAt` 显示用户最近一次在哪个标签页调用过扩展。`video chapter <title>` 添加章节，JSON sidecar 在 `video stop` 时输出；`video show-actions` / `video hide-actions` 控制后续动作 callout 和目标高亮。录制编码默认优先 vp8（vp9 / 通用 webm 作为不同平台与版本的兼容回退）。默认（有 GPU）下首个非空分片通常在录制开始后 ~3.5s 才出现，根因是 GPU 视频编码器初始化（不是 offscreen 启动、getUserMedia 或 timeslice 参数）；建议录制时长 ≥ 5 秒，短于这个量级很容易得到 `bytes:0`/空 `data`（`video stop` 本身仍成功，不是失败）。无 GPU 环境（如 `--disable-gpu` 启动）首帧约 0.3s，行为不同，不要把 0.3s 当作普遍预期。延长录制不保证一定有数据，遇到空数据不要按相同时长反复重试。浏览器不支持 tabCapture 时按错误信息诊断，不伪造视频结果。
- `actions [list|clear]` 查看或清理有界动作时间线，包含命令、目标、耗时和错误，但不保存参数值，密码、脚本、cookie 等不会进入日志。
- `set auto-snapshot on|off` 控制动作后自动 snapshot，默认关闭；只覆盖导航和输入动作，snapshot 失败通过 `snapshotError` 返回，不覆盖原动作结果。开启后会显著增加输出，排查完应关闭。
- `set focus on|off` 只对目标 tab 设置 CDP 焦点仿真（内部就是 `Emulation.setFocusEmulationEnabled`，无需手写 `cdp` 命令），可在隐藏标签页测量依赖可见性或动画的弹窗；不会激活标签页，测量后应 `set focus off` 关闭。标签已 `tab select` 但窗口最小化/被遮挡导致 `visibilityState` 仍为 `hidden` 时，开 `set focus on` 可让可见性立即变 `visible` 并触发防抖查询，验证完记得关闭并 `tab detach`。

## 等待语义

- `wait time 3`、`wait ms 3` 和 `wait 3` 都表示 **3 毫秒**。
- 如果要等 3 秒，请写成 `wait time 3000`。
- 超时参数单位均为毫秒，正式名统一为 `--timeout-ms <ms>`；`--timeout <ms>` 是 `wait`/`goto`/`open`/`tab new`/`eval`/`run`/`reload` 都接受的兼容别名。`goto`/`open`/`tab new`/`eval`/`run`/`reload` 发往 relay 的字段是 `timeoutMs`；`wait` 仍映射到既有的 `args.timeout`。同一条命令里混用两个名字或重复同名会按参数错误拒绝（`CLI_INVALID_ARGUMENT`，不发送请求），不要靠重复传入来覆盖前值。`tab new` 的 `--timeout-ms`/`--timeout` 必须搭配等待选项（`--wait`/`--wait-until`/`--settle-timeout`/`--dom-quiet-ms`/`--wait-for`）使用；只配 `--no-wait` 仍会报错。
- 页面有持续后台请求（日志检索、监控看板、轮询/长轮询类页面）时，不要指望 `networkidle`：优先等待具体 DOM 状态或关键文本（`wait <selector> --state new|stable`、`wait --text <text>`），或确认目标请求已出现在 `network requests` 中。
- `wait --load networkidle` 超时只表示该窗口内网络没有空闲，**不等于**导航失败或业务查询失败。先查 `pageEpoch` 是否推进、`snapshot`/`get url` 是否已到目标页面、`command status` 的最终状态；页面已经就绪就沿原任务继续，不要重放 `reload`/`goto` 去"修"这个超时。
- `goto/open/reload/tab new` 可用 `--wait-until none|commit|domcontentloaded|interactive|load|networkidle|domquiet` 选择等待阶段，并可追加 `--wait-for url <pattern>` 或 `--wait-for selector <sel>` 等最终结果。`tab new` 固定等待新建 handle；`--wait` 按默认 `domquiet` 等待新页导航（可配 `--timeout-ms`），`--no-wait` 跳过导航等待（即使同时给了 `--wait-until`），同时带 `--wait-for` 仍等待目标条件；协议 `tab.new` 只接受 `url` 等通用字段（等待字段由 CLI 本地编排，batch 中拆成 `tab.new` 与 `goto`/`wait` 步骤）。等待失败仍在 `result.tab` 保留新 tab。等待成功后 `result.tab`/`result.meta` 会刷新为最后观察到的页面状态，`wait.meta` 仍可用于核对等待时的上下文。旧扩展缺少 wait 执行证明时 CLI 返回失败，不伪造已等待。
- Vite/HMR 开发页的 `load`/`domcontentloaded` 可能因导航观测迟迟不到完成点而 `COMMAND_DEADLINE_EXCEEDED`，日志里往往显示已经导航成功。这类页面改用 `--wait-until commit` 让它尽快返回，紧接着 `wait <该路由独有的 selector>` 或 `wait --text <独有文案>` 等业务渲染；commit 只表示文档已提交，不能当成渲染完成，也不要凭它就去点击或断言空态。等待失败先看 `pageEpoch`、`get url` 和 `command status`，再决定下一步。

## 导航回执语义

`goto`/`open`/`reload` 的回执带一组容易误读的字段：`outcome`（`dispatched`/`partial`/`completed`）、`phase`（`dispatch`/`commit`/`settle`）、`committed`、`settled`、`settleReason`，以及观测组 `observedUrl`/`observedTitle`/`baselineEpoch`/`observedEpoch`。

- `phase` 只表示**流程停在哪一步**，不表示结果状态：`phase:"commit"` 也可能是 `committed:false`（没等到提交），`phase:"settle"` 表示提交已经通过、只是页面没稳定。判断有没有导航成功要看 `committed` 与 `observedUrl`。
- 这些字段**按需写入**，没给定的可选字段不会出现在回执里。`goto`/`open` 的 `--wait false`（等价 `--wait-until none`）只发导航就返回，只有 `outcome:"dispatched"`/`phase:"dispatch"`；`--wait-until commit` 成功时写 `committed:true`、`settled:true`。`reload` 的 CLI 只认 `--wait-until`/`--timeout`/`--wait-for`（没有 `--wait`），回执带 `reloaded`（分发前预算不足时是 `reloaded:false`），`--wait-until commit` 成功时同样写 `committed:true`、`settled:true`。
- `committed:false` 配 `settleReason:"navigation never committed"` 表示**这次没观察到新的文档提交**（页面 epoch 未推进且 `chrome.tabs` 观测到的 tab URL 也未偏离原地址），不等于"页面没导航成功"。`goto` 的 commit 等待同时看 `Page.frameNavigated` 推进的 epoch 与 `chrome.tabs` 的 URL 变化兜底（防 CDP 超时重连/漏事件导致误判），`waitUntil: "commit"` 成功回执也会显式带 `committed:true`。仍报 `navigation never committed` 的常见原因：响应被浏览器转成下载（`Content-Disposition: attachment`，导航永不提交，文件要走 `download`）、导航被浏览器或扩展拦下、提交等待超时。同一地址再次导航仍会产生新提交（epoch 推进）；只有 hash 变化才是同文档导航，这时回执带 `navigationType:"same-document"` + `documentReloaded:false`，SPA 路由没渲染时等路由专属 selector 或显式 `reload`。`tab new <url>` 回执是创建时刻的快照（`status` 常为 `loading`），后续若落地 `about:blank` 多为目标站跳转/拒绝加载，操作前先 `tab list` 核对实际 URL。
- `committed:false` 但 `observedUrl` 已经是目标地址时，按"已经在页面上"处理：用 `get url` / `snapshot` 核对实际落地页，再决定要不要继续等元素，不要凭 `committed` 重放 `goto`。
- `outcome:"partial"` 且 `committed:true`、`settled:false` 是"提交了但没等到稳定"：`observedUrl` 已是目标地址就继续等业务元素（`wait <selector>` / `wait --text`），别盲目 `reload`。observer 瞬断（如 SPA 二次跳转替换 document）扩展会在剩余预算内自动重装重试；带 SSE/长轮询的页面若只是等不到 DOM 静默，可改用 `--wait-until domcontentloaded`。
- 未显式传 `--tab` 时，`goto`/`open` 作用于兜底解析出的目标标签：回执里的 `tabHandle`（及 `meta.tabHandle`）就是实际执行导航的标签，后续用 `--tab <handle>` 继续操作它是确定的。`targetFallback` 是未显式指定目标时的历史固定提示文案（不代表一定落到非活动标签，也不一定操作错页），不要仅凭它就重发 `open`。
- `tab new <url>` 默认**不等导航完成**就返回，回执里 `tab.status` 通常是 `loading`、`tab.url` 可能还是请求地址或空。要等落地页就带 `--wait` / `--wait-until` / `--wait-for url <pattern>` / `--wait-for selector <sel>`（`--no-wait` 显式跳过导航等待，即使同时给了 `--wait-until` 也不等待）；不加等待选项时先 `tab list` 或 `get url` 核对真实落地地址，尤其是带重定向的域名。

## 搜索、引用与歧义恢复

- `search "error" --context 3 --limit 20` 只读搜索当前已加载文档的可见文本，查询词是位置参数，没有 `--text` 选项。它不是 Bing 等 Web 搜索引擎封装，不能改写搜索引擎实际采用的分词、纠错、`site:`/`OR` 语义，也不负责搜索结果分页或跨站去重。`context` 为 0–50；`limit` 限制匹配窗口数（默认 20、最大 200；0 不返回窗口或续读游标），但每次仍最多返回 200 行、100000 UTF-8 字节，单个合并窗口也可能截断。
- 普通 query 始终按字面量匹配，`|`、`*`、`(`、`?`、`\` 等正则元字符都只是普通字符；正则必须写成 `/pattern/flags`，例如 `search "/签到|打卡|抽奖/" --context 2 --limit 20`。`g` 标志会被忽略，非法正则直接报错。`emptyReason:NO_MATCH` 只表示当前匹配模式（字面量或正则）在范围内无结果，不代表页面没有内容。
- 字面量查询含正则元字符且在有文本的页面上零命中时，结果会带 `hint`：它说明本次按字面量匹配、元字符不是操作符，并给出 `/pattern/flags` 改写示例（如 `签到|打卡|抽奖` -> `/签到|打卡|抽奖/`）。有命中、显式正则、无元字符的普通查询和 `NO_DATA` 都不会带该字段；看到 `hint` 就先按提示改用正则重试，而不是断言页面没内容。
- `--start-line <n>` 是 1 起算的正安全整数，默认 1。若 `truncated:true` 且有 `nextStartLine:201`，保持查询和 tab/frame 不变，运行 `search "error" --context 3 --limit 20 --start-line 201` 续读。页面变更后行号可能变化，应重新搜索确认。
- 微前端壳页的顶层 `snapshot`/`search` 不包含 iframe 内部 DOM；先根据顶层结果的 `frames[]` 和 frame `src` 确认路由，再执行 `frame <@fN|selector>`。frame 选择会持续生效；回到壳页用 `frame top`，跨文档点击优先使用刚观察到的 ref 或显式 `--frame`，不要依赖不同文档中相同的 `@eN` 编号。
- qiankun 等使用 open shadowRoot 的子应用无需先退回手写 eval：`snapshot`/`find` 会穿透嵌套 open root，`wait --text` 也读取其中的文本。结果的 `shadowRootsVisited` 证明实际进入的 root 数，`unvisitedShadowRoots` 表示被深度上限截断；closed root 对页面脚本不可见，无法承诺穿透。大 DOM 仍有节点与输出预算，未命中时结合这些字段、目标 frame 和可见性判断，不要直接当成元素不存在。
- `snapshot`/`find` 在同一 document 内不复用已分配 ref；这不代表被删除节点仍有效。导航后 ref stale，删除/重渲染后先刷新 snapshot。
- `snapshot --changed` 包含 checked/disabled 等状态变化与 `removedRefs`；基线按 document/frame 隔离。输出有 200000 UTF-8 字节预算，`truncated` 时用 `--target`/`--role` 收窄或 `--changed` 查看后续变化；只有实际交付的元素进入基线。页面元素多导致抽屉/表单字段排在截断之外时，直接用 `snapshot --target '.ant-drawer' --changed`（或位置参数 `snapshot '.ant-drawer'`）定点抓子树；文档/刷新导致 `documentId` 变化时 `--changed` 返回 `full:true` 是设计行为，不是 diff 失效。
- `find --name` 默认 substring，不是 exact；需要精确匹配用 `--exact`，`exact-name` 策略恒精确。只读 locate/text 默认取 first；写操作多匹配且未显式 position 时返回 `AMBIGUOUS_TARGET` 和候选。先检查 `--candidates 3`、收窄条件，再明确选择 `--position first|last|nth=N` 或使用确认后的 ref，不盲目重复写操作。

## 多 AI 场景诊断

- `command list` / `command status <id>` 的历史条目包含 `command`、`workspace`、`requestedAt`（relay 发出请求）、`receivedAt`（扩展收到）、`enqueuedAt`（进入队列）、`startedAt`（开始执行）、`deadlineAt` 和 `finishedAt`。多 AI 共用一个浏览器时，用这些字段把延迟拆成四段：`receivedAt - requestedAt` 是传输与扩展接收开销，`enqueuedAt - receivedAt` 包含 workspace 解析和目标固定，`startedAt - enqueuedAt` 是同 tab 排队等待，`finishedAt - startedAt` 是实际执行。它们也可与 `deadlineAt` 对比，判断超时发生在入队前还是执行中。历史不保存 URL、eval 脚本、selector 等参数。
- 历史元数据上限 500 条，迟到结果只保留最新 25 份。较旧的 `completed_late` 会删除 `result` 并标 `resultEvicted:true`，但 `id`、状态和时间戳仍在，仍可用于判断命令是否执行。`command list/status` 返回 `diagnostics`（`historyLimit`、`lateResultLimit`、`restoredCount`、`evictedCount`、`lastPersistError`、`lastPersistedAt`、`lastRestoreError`）；`command status <id>` 的 `evicted:true` 表示该 id 曾被记录但已被上限淘汰，`evicted:false` 且 `commands` 为空只表示“当前扩展历史与有界淘汰清单均未命中”，不能绝对证明扩展从未收到该 id（旧版本记录、淘汰清单有界、恢复失败都可能未命中）。`lastPersistError` 非空只说明最近一次历史落盘失败，不代表命令失败；`lastRestoreError` 非空说明本次启动读取历史失败，此时查不到历史不代表没有历史。
- 历史是所有 AI 共用的一份，默认按最旧优先返回，第一页往往不是刚跑过的命令。找自己的最近命令用 `command list --sort newest`（最近的排前面），只看某个标签页用 `command list --for-tab <tN>`（接受 `tN` 句柄或裸 tabId），只看某个 workspace 用 `command list --for-workspace <id>`；显式指定全局 `--workspace <id>` 时也会自动按该 workspace 过滤，默认 auto workspace 不改变全局视图。这些条件可同时使用，筛选条件不同导致的 cursor 不可混用。
- 同一标签的页面命令按 FIFO 串行，前面的长等待会挡住同 tab 后续页面命令（如 `snapshot`/`click`/`wait`）。只读诊断 `console`、`errors`、`network requests`、`network request` 以及控制面 `command`/`diagnose`/`tab list` 不占 tab FIFO：长 `wait` 或 `open --wait-for` 卡住时可直接运行它们排查，也可 `command cancel <id>` 终止队头等待。不要并发堆积多个长等待：需要多次等待或轮询时，一条一条发、核对结果后再发下一条，否则多条等待会互相压过 deadline，也无法判断是哪一条超时。
- 命令超时或结果未知时，先 `command status <id>` 看最终状态，再用 `get url`、`eval document.readyState` 或 `snapshot` 核对页面；确认副作用前不要重发写操作。
- 需要失败现场时用 `diagnose <commandId>`：它按原命令 id、tab 和时间窗聚合 actions、console error、页面异常及网络错误。`atFailure` 是历史日志，`current` 是实时查询，不能混用；URL 去掉 query/hash，默认不含 DOM 正文、请求头和响应体。诊断只读、不重放，详细 JSON 可用 `--output <path>` 落盘。
- 写操作（click/fill/type/扣款、提交、删除）前核对 URL 和页面内容，尤其是在复用来的共享标签上；不要假设页面仍停留在上一次操作的状态。
- `extension reload`、`extension reconnect`、`server stop` 是全局操作，会影响所有 AI；执行前先确认其他 workspace 是否在用。`extension reload <extension-id>` 会短暂停用并重载目标未打包扩展，同样先确认目标扩展没有其他 AI 正在使用。
- 后台标签页的定时器和轮询可能被浏览器节流，导致当前页面任务延迟；多 AI 切换活动页会间接放大这种漂移。依赖可见性或定时器结果的验证可 `tab select` 保持前台（若窗口最小化/遮挡仍 `hidden`，配合 `set focus on` 强制可见性仿真），或改用独立 `--session`；`set focus on` 只做 CDP 焦点/可见性仿真，不保证消除所有后台定时器节流。
- 表格（尤其 surely-table 等依赖 rAF 的虚拟列表）在标签不在前台或窗口尺寸为 0/隐藏时可能一行都不渲染（出现“暂无数据”假象，但接口返回 200）。看到表格空白先查标签是否前台、窗口是否正常可见，再怀疑接口或数据；必要时切前台并刷新。若窗口无法还原而页面 `document.hidden` 导致 rAF 暂停，可连续 2~3 次 `screenshot`（CDP `Page.captureScreenshot` 强制 BeginFrame）驱动虚拟列表出帧后再读 DOM。
- `tab attach` 偶发 `warnings: ["state persistence timed out; attachment kept in memory"]` 表示内存归属已经生效，只是 `storage.local` 写超过 2 秒未完成：写仍会在后台继续，单次写超过 5 秒会自动超时解锁串行持久化队列（不会永久卡死后续写入）。若写完成前 service worker 重建，该归属可能未落盘，重新 `tab attach` 即可恢复；频繁出现时检查 storage 写入延迟。断连频繁时先看 `status --json` 的 `snapshot.lastDisconnect.reason`（`"replaced"` = 另一连接抢占，优先查多浏览器/多 profile 重复加载同一扩展；`"socket-closed"` = socket 关闭，再结合 closeCode 与 `extension info` 判断）；普通 WebSocket 断连重连不会清空内存 network 历史或重置 `pageEpoch`，两者同时丢失（`page_epoch` 回 1）说明发生了 service worker 重建。
- 任务结束时用 `tab detach` 或 `workspace release` 释放自己的标签，保留登录、表单等现场；不要关闭或重置其他 AI 仍在使用的页面。

## 查询无匹配契约

- 查询无匹配不是失败：`empty:true` 配合 `emptyReason:NO_DATA|NO_MATCH|FILTERED_OUT|NOT_ATTACHED|EPOCH_FILTERED`，`ok:true`、退出码 0；按原因调整查询、过滤条件或先等待数据。网络结果为 `EPOCH_FILTERED` 时尝试 `--all-epochs`；`NOT_ATTACHED` 表示早期请求已错过、无法补回，应由 `tab new` 创建受管标签页或提前启动 HAR。`network requests` 默认只列当前 tab 的当前 epoch 且只包含 debugger attach 并启用 `Network` 之后到达的事件，所以“`performance.getEntriesByType('resource')` 里有、列表里少”常见原因是跨 epoch（加 `--all-epochs` 核对）或发生在 attach 之前/来自未附着的子 target。`--filter` 的普通文本是不区分大小写的字面子串匹配；写成 `/pattern/flags` 且尾部全是合法正则 flag 字符（如 `/queryUnit/i`）则按 JavaScript 正则匹配（`g` 剥离，不写 `i` 时区分大小写），而 `/api/items` 这类多段 URL 路径尾部含非 flag 字母，仍按字面子串匹配；非法正则报 `INVALID_COMMAND_ARGS`。**Windows Git Bash 陷阱**：以 `/` 开头的参数（如 `/api/items` 或 `/pattern/`）会被 MSYS 路径转换改写成 `C:/Program Files/Git/...`，导致过滤落空；`FILTERED_OUT` 时会专门提示加 `MSYS_NO_PATHCONV=1`（前置 `MSYS_NO_PATHCONV=1 autobrowser ...` 运行即可，`appliedFilters` 可直接核对实际送达值）。列表会回显 `appliedFilters` 与 `scope` 方便核对；`EPOCH_FILTERED` 表示匹配项被当前 epoch 或 tab 范围排除（按结果顶层 `suggestedAction` 加 `--all-epochs` 或 `--all-tabs --all-epochs`），`FILTERED_OUT` 表示忽略 tab/epoch 后仍无匹配 filter 的记录。范围/过滤/performance 兜底提示统一在**结果顶层 `suggestedAction`**（不在 `result.meta` 里，因为路由末尾 `attachCommandMeta` 会整体覆盖 `result.meta`）。`EPOCH_FILTERED` 中被隐藏记录含失败请求时还会返回 `hiddenFailedCount`，并在 `suggestedAction` 附最多 2 条失败 URL 与状态/errorText。`console`/`errors` 空结果也遵循同一契约（`empty:true`、`emptyReason:EPOCH_FILTERED|NO_DATA|FILTERED_OUT`、`currentEpoch` 与顶层 `suggestedAction`，`EPOCH_FILTERED` 时附隐藏条数与最近一条摘要）。`errors` 除 `Runtime.exceptionThrown` 外也收集 CDP `Log` 域 error（覆盖模块脚本 404、MIME、CORS 等不会触发 JS exception 的浏览器级报错；扩展未 attach 或早期加载阶段错过的错误仍不可补回）。`network request <rN>` 若 `responseBody` 为空，看 `summary.responseBodyError`（非空时出现）了解 `Network.getResponseBody` 失败原因，可重读一次详情触发重新抓取，仍无则结合页面 DOM 核对。`find ... locate` 无匹配也走这一契约，但 `find ... click/fill/type` 缺目标是 `ELEMENT_NOT_FOUND`、退出码 1。

## 总预算与重试

- 请求预算默认 100 秒；显式 eval/run/navigation/click `timeoutMs`、wait `timeout`/`ms` 加 5 秒传输余量，且不低于默认预算。例外：`open`/`goto`/`reload` 带 `--wait-for` 且未传 `--timeout-ms` 时，导航与等待各按 30s 默认预算计，relay 总预算为 `30000×2+5000=65000ms`（不再按 100s 翻倍成 205s）；显式传 `--timeout-ms` 时它同时作用于导航与等待两段，预算按 `2×timeoutMs+5000`（且不低于 100s）计算。导航的 relay 截止时间包含入队前耗时，dispatch/commit/settle 会按剩余时间等比收缩并预留回执时间，内部预算耗尽返回带阶段的 `partial`，不要靠统一加大默认超时掩盖；慢页面可显式提高该命令预算。feed 将 `maxScrolls` 限制为最多 40，按滚动次数 × `pauseMs` + 60 秒执行余量 + 5 秒传输余量计算，不低于默认预算，超过 30 分钟则拒绝。batch 合成逐步预算、重试、延迟和嵌套预算；总上限 30 分钟，**包含余量**，超大或非有限值会被拒绝。
- 已发送命令断连时结果可能未知。仅 `snapshot/get/tab.list/status` 等白名单只读命令会在重连后按剩余预算自动重试一次；点击、填写、导航等副作用命令不会自动重放。先检查 `status`、`command list` 与页面实际状态，确认副作用后再决定是否重试；取消/超时阻止后续 batch 步骤，但不能撤销已发生的操作或所有在途 CDP 调用。
- batch 显式 `retries` 可能重复失败步骤已发生的副作用，不是幂等保证。提交、付款、删除等动作不要仅因报错就重放。
