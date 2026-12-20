# 网络请求与 HAR

## 网络请求查询

- 未启动 HAR 时只自动监控网络元数据，不预取 body；`network request <id>` 按需通过 CDP 获取 body，历史请求或失效 CDP 会话可能无法补取，须查看获取失败信息。`--include-details` 只包含已存储的详情，不保证 body 完整。
- SPA 路由导致的 pageEpoch 变化不再自动判定 body 不可读：只要请求在 `requestMap` 中仍是 live，仍会调用 `Network.getResponseBody`，由 CDP 决定是否还能读取；不可用时把真实错误写入 detail 的 `responseBodyError`，HAR 对应 entry 的 `response.content.comment` 同步说明。HAR body 始终是 best effort，仍建议在页面和请求稳定后再采集，不要承诺整页导航后一定可补 body。
- `network requests` 在解析出目标 tab 时默认只看该 tab 的当前页面 epoch；跨 tab 或跨页面历史必须显式使用 `--all-tabs` / `--all-epochs`，headers/body 用 `network request <id>` 或 `--include-details` 获取。默认按最旧记录分页（每页 50，`--page` / `--page-size` 调页；`--limit` 是 `--page-size` 的别名），调试最新流量加 `--sort newest`；`total` 是过滤后的总数，不是当前页条数。
- 列表侧过滤用 `network requests` 自己的参数：`--filter <子串>`（在 URL、方法、资源类型、状态文本等字段里做子串匹配）、`--type <xhr,fetch>`、`--method`、`--status <2xx>`、`--sort newest`，例如 `network requests --filter centralized/policy --type xhr,fetch --sort newest --limit 30`。`--include-pattern`/`--exclude-pattern` 只属于 `network har start`，传给 `network requests` 会报 `CLI_INVALID_ARGUMENT`；需要收窄结果就换 `--filter`/`--type`，不要因为参数写错就重放整条列表或改去抓 HAR。
- `emptyReason: FILTERED_OUT` 表示已有请求历史但被当前过滤条件全部排除，**不代表请求没有发生**；`EPOCH_FILTERED` 才是被页面 epoch 过滤。前者先放宽或去掉 `--filter`/`--type`/`--method`/`--status` 并核对分页范围，后者再试 `--all-epochs`；最后用 `total`、`snapshot` 和页面自身状态判断，不要把空列表当成接口失败或"页面没发请求"的依据。
- `performance.getEntriesByType('resource')` 不是完整的 XHR 事实源：它只反映当前执行上下文里性能缓冲还留存的条目，buffer 满、请求发自别的 frame 或微前端子应用、缓冲被清理后都会缺失，空数组不代表页面没发请求。查请求用 `network requests --filter <片段>` 定位 `rN`，再 `network request rN` 读请求与响应 body。
- CLI 输出的 JSON 详情把请求放在 `result.request` 下（`{ok, result:{request:{...}}}`）：解析 `requestBody`/`responseBody` 时取 `result.request`，不要直接把 `result` 当请求对象。
- `network route <pattern> --body ...` 的静态 mock 默认带 `Access-Control-Allow-Origin/Methods/Headers: *`，OPTIONS 预检与实际请求走同一套默认头；需要收紧时通过重复 `--header "Name: Value"` 按头名大小写不敏感覆盖。带凭据或特定非简单头时仍应按真实客户端要求显式配置，并分别核对预检和实际请求，不要只看 OPTIONS 200。
- `network route` / `network unroute` 按**当前解析出的目标 tab**（`--tab` 或工作区目标）生效：新增 route 带 `tabId` 字段，只拦截该 tab 的请求（不会影响其它 tab/工作区，也不自动作用于后续新建的 tab）；`route list` 列出所有 tab 的路由及各自 `tabId`，`unroute [url]` 只移除作用于当前目标 tab 的路由。若报 `NETWORK_INTERCEPTION_REFRESH_FAILED`，说明目标 tab 的 `Fetch` 拦截开关失败，规则未生效（内存已回滚），先核对 debugger attach 状态再重试。
- 跨全部 tab 和历史 epoch 查询超时只代表结果未知，不代表接口未调用：先按 `error.details.commandId` 查 `command status <id>`，再缩小到当前 tab/epoch、更具体的 `--filter` 和分页范围；记录淘汰后只能依据现有历史与页面状态判断，不要盲目重放产生请求的写操作。
- 结果里的 `scope` 说明过滤范围：`{allTabs:false, tabId}` 表示只查询该 tab；`{allTabs:true, targetTabId}` 表示跨 tab 聚合，`targetTabId` 是当前目标（可能来自兜底）。无目标时兜底优先当前活动标签页，其次才是最后一个非活动标签；此时列表本身仍是跨 tab 的，不能把 `targetFallback` 提示当成"这些请求都来自该 tab"。
- 返回带 `targetFallback: "fell back to last non-active tab"` 时，说明这次命令没有显式目标、由兜底选中了某个标签页（该文案是固定历史值；现在兜底优先活动标签页，不代表一定非活动）：核对 `scope.targetTabId`、`meta.url` 和 `meta.tabHandle` 是否符合当前任务。需要确定的来源就显式 `--tab <tN>`（或先 `tab select <tN>`）；跨 tab 结果按 `requests[].tabId` 过滤，不要拿错误标签的流量下结论。

## HAR 采集限额与 body

- `network har start` 可以在采集前显式设置限额：
  - `--har-max-requests <n>`
  - `--har-max-body-bytes <n>`
  - `--har-unlimited`
- HAR body 获取使用 4 个本地并发槽和每次 30 秒逻辑超时；超时会归还本地槽、作废旧尝试，底层 CDP 即使迟到落地也不能覆盖后续结果。对超时请求再次运行 `network request <rN>` 会真正补采；不会自动无限重试。`stop` 只等待本次 capture 的有界任务。
- `--har-max-body-bytes` 只限制 body 存储大小，不限制 CDP 下载或传输量。
- `--har-unlimited` 不限制 autobrowser 自身保存的 body 大小，但不是绕过 CDP/传输资源上限；若浏览器 CDP 对 `Network.getResponseBody` 触发配额错误，HAR 仍会导出，并在对应 entry 的 `response.content.comment` 标明 body 获取失败原因。

## stop、过滤与恢复

- 同一时刻只允许一个活动 capture。活动 capture 存在时再次 `network har start` 会失败并返回 `HAR_CAPTURE_BUSY`（错误 details 带当前 `captureId` 与 `captureTabId`），原 capture 不受影响——扩展不会静默重置或替换它。默认等待或交给持有者处理；只有确认该 capture 由本工作流启动并持有时，才可用它的 `--capture-id <id>` 执行 `network har stop` 后再 start，绝不能停止其他工作流的 capture。因此「先 `network har status` 再 `network har start`」不再是调用方必须依赖的防覆盖手段：start 自身会串行检查并拒绝；只有确实没有活动 capture 时（哪怕只剩一个 stale checkpoint）start 才会成功。
- `network har start` 返回 `checkpoint.saved:false` 时 capture 已经启动，调用方必须保留同时返回的 `captureId`；checkpoint 只影响恢复能力，不应把该结果当成未启动而盲目重试。正常结束后仍按 captureId stop。
- 恢复副本（`chrome.storage.local` 里的 checkpoint）有独立的大小上限：整份 UTF-8 JSON 最多 4MiB，单条 `postData`/`responseBody` 最多 16KiB。超过总上限时优先保留最新请求、丢弃最老请求；文本 body 截断并置 `postDataTruncated`/`responseBodyTruncated`，base64 body 沿用清空 body + truncated 语义，恢复出的 HAR entry 自带既有 `comment`。这些上限**只作用于恢复副本**，正常 `network har stop` 返回的 HAR 与 `requestCount` 仍基于完整 retained，不受裁剪影响。
- `network har start/stop/status/recover` 都会暴露裁剪情况：start/stop 的 `checkpoint.recovery`、status 的 `checkpoint.recovery`、recover 结果顶层的 `recovery` 给出 `truncated`、`originalRequestCount`、`storedRequestCount`、`droppedRequestCount`、`bodiesTruncated`、`maxBytes`、`maxBodyBytes`（未裁剪时 `truncated:false`；`bodiesTruncated` 是被截断的 body 字段数）。看到 `truncated:true` 即表示恢复数据不完整，需要完整数据应使用 capture 正常结束时 stop 返回的 HAR。
- `network har stop [output.har]` 的输出路径可放在选项前后；等大结果在 relay 支持时走“WebSocket 控制消息 + 本地鉴权 HTTP 数据通道”：扩展发送响应元数据，HTTP 按字节范围上传，relay 落盘并校验 SHA-256 后重组；中断会从已确认偏移续传，30 秒无数据进度才判定传输停滞，整体仍受原命令预算约束。旧 relay 或小响应自动沿用 WebSocket 内联/分片协议，CLI 返回格式不变；传输超限明确报错，不静默截断。CLI 只会在面对较旧扩展时回退到重新组装网络请求。
- HAR start 默认包含目标 tab 的全部请求，可用 `--include-pattern <text>` 只采 URL 子串命中项，或用 `--exclude-pattern <text>` 排除页面播放器/无关流量；过滤不会删除全局请求历史。保存 start 返回的 captureId，stop 传 `--capture-id <id>` 防止误停其他 capture——captureId 同时标明「当前是哪一个 capture」，是防误停的依据；stop 加 `--include-urls` 可直接返回本次捕获的去重 URL。中断或 stop 超时后先查 `network har status` 的 `checkpoint.recoverable`，再用 `network har recover [output.har]`；大采集可用 `--timeout-ms <ms>` 延长预算。stop/recover 的 `meta.har` 回显 captureId、原 capture tab 和请求数。
- 在旧扩展上，`network har stop` 可能只返回元数据；CLI 会自动兜底重建 HAR。
- `network har status` 里有两个 `recording`，语义不同：顶层 `recording` 是扩展当前运行时的实时状态，`checkpoint.recording` 是上一次落盘时的持久化状态。扩展运行态重建（例如 service worker 重启）后内存状态会被清空，顶层可能已是 `false`，而 checkpoint 仍记着 `true`；这不代表 capture 还在进行。此时 `checkpoint.stale` 为 `true`，并会在顶层返回 `suggestedAction`：可 `network har recover` 导出旧检查点，或 `network har start` 开始新捕获（start 会替换旧检查点）。除「顶层无实时录制且 `checkpoint.recording===true`」外，`stale` 恒为 `false`，正常 stop 后两者都是 `false`。
- 关闭 tab 本身不等于顶层 `recording` 变成 `false`：想结束捕获请显式执行 `network har stop`，不要用 tab 是否关闭来推断 capture 状态。
