# 历史使用问题与处理结论

本页汇总 2026-08 至 2026-11 期间实际使用中暴露的 autobrowser 问题及其处理结论，用来回答「当时这个坑修了没有 / 现在该怎么绕」。细节和现行用法以各条指向的 skill reference 与 `src/cli/help.ts` 为准；这里只保留「现象一句话 + 结论 + 去哪儿看」。

- 这些问题来自真实站点实操与代码检查，多数已修复，少数是受浏览器/CDP 限制的已知边界。
- 现行问题跟踪走 GitHub Issues（`gf issue list -R whiter001/autobrowser`），见 skill 的 `troubleshooting.md`「问题跟踪」。本页不再追加新条目，只沉淀结论。
- 原始的三份记录（2026-08-20、2026-10-31、2026-11-06）已合并进本页，正文中的复现脚本、旧规避配方属于历史证据，不再保留。

## HAR 与网络采集

| 现象 | 结论 | 详见 |
|---|---|---|
| HAR 导出触发配额报错，`--har-unlimited` 未真正生效 | 部分处理：已修 stop 检查点状态顺序、quota/storage 失败返回 `suggestedAction`；CDP body 配额兜底抓取仍是已知边界 | `references/network-and-har.md`「HAR 采集限额与 body」 |
| `network har start` 静默抓错标签页，导出空 HAR 却 `ok: true` | 已处理：start/stop/recover 回显原 capture tab，`meta.har` 可见空结果警告与 `--tab` 建议 | `references/network-and-har.md`「stop、过滤与恢复」 |
| `--har-max-requests N` 静默截断全局请求历史 | 已处理：HAR 限额只收敛当前 capture 的导出窗口，全局历史仅受硬上限约束 | 同上 |
| `network har stop` 预算写死 30s 无法覆盖 | 已处理：`stop` / `recover` 支持 `--timeout-ms`，超时提示先查 status 再 recover | 同上 |
| `har status` 与 `har recover` 对「检查点可用」判定不一致 | 已处理：status 新增 `checkpoint.recoverable`，recover 继续拒绝空检查点 | 同上 |
| 采集被页面自身流量污染，stop 挂起时同 tab 后续命令超时 | 已处理：`har start` 支持 `--include-pattern` / `--exclude-pattern`，控制面独立于 per-tab 队列 | 同上 |
| `network requests` 默认返回空、缺少引导 | 已处理：默认空且未开 `--all-tabs`/`--all-epochs` 时返回 `meta.suggestedAction` | `references/network-and-har.md`「网络请求查询」 |
| `network requests` 默认返回最旧一页、`total` 在别的字段 | 已处理：保留 oldest 默认兼容，新增 `--sort newest`，文档补分页语义 | 同上 |
| `network requests` 的「当前 tab」是记忆 target 而非活动 tab | 已处理（最小方案）：无目标时兜底改为优先活动标签（其次才退回最后一个非活动标签）；结果新增 `scope` 明示 `allTabs`/`targetTabId`，空结果提示跨 tab 聚合可按 `requests[].tabId` 或 `--tab` 收窄。默认过滤契约不变，仍可用 `--tab` 覆盖 | `references/network-and-har.md`「网络请求查询」 |

## eval、脚本与 CDP

| 现象 | 结论 | 详见 |
|---|---|---|
| `eval` 命令行传参易触发语法错误且无引导 | 已处理：help 与页面语法错误会提示改用 `--file <path>` / `--stdin` | `references/eval-and-scripting.md`「eval 使用边界」 |
| `eval` 没有返回值体积上限，超 256KB 静默切 upload 通道 | 已处理：新增 `eval --max-result-bytes <n>`，超限返回 `EVAL_RESULT_TOO_LARGE` 和实际字节数 | `references/eval-and-scripting.md`「eval 参数注入与结果分页」 |
| 命令超时后同 tab 后续命令全部卡满 30s | 已处理 eval 场景：relay/取消 eval 时定向 `Runtime.terminateExecution`；其他 CDP 操作仍 best-effort | `references/eval-and-scripting.md`「CDP 使用边界」 |
| `cdp` 无法设置下载目录 | 受阻（Chromium 限制）：`chrome.debugger` 不暴露 browser target，需独立 CDP browser endpoint；`downloads set-path` 已撤回 | `references/media-download.md`「普通文件下载」 |

## 导航、等待与状态

| 现象 | 结论 | 详见 |
|---|---|---|
| SPA（hash 路由）页面 reload 等待语义不完整 | 已处理：`Page.navigatedWithinDocument` 推进 pageEpoch，same-document 导航可判 committed；支持 `reload --wait-for url|selector` | `references/troubleshooting.md`「哈希路由、截图与幂等复核」 |
| `reload` 报等待超时，页面实际已刷新 | 已处理：`reload`/`back`/`forward` 先 `Page.enable` 再导航，并加硬超时护栏，回显 `committed`/`dispatchTimedOut` | `references/troubleshooting.md`「connect 与页面判断」 |
| 扩展短暂断连后脚本注册与标签页状态不明 | 已处理：响应语义 + `initScripts` 跨 service worker 重启持久化 + 句柄解析兜底 | `references/troubleshooting.md`「connect 与页面判断」 |
| `status.lastError` 只增不消、跨 relay 重启保留 | 已处理：保留 `lastError`，新增并持久化 `lastSuccessAt`，比较两者判断错误是否早于最近成功 | `references/diagnostics-and-waiting.md`「诊断与自动 snapshot」 |

## 句柄、命名与稳定性

| 现象 | 结论 | 详见 |
|---|---|---|
| tab handle 在扩展 SW 重启后重排，旧号可能被静默复用 | 已处理：handle 直接由 Chrome tabId 派生，不依赖 SW 内存分配顺序 | `references/sessions-workspaces.md`「多 AI Workspace 与标签归属」 |
| `cookies` 子命令命名不一致 | 已处理：CLI/扩展支持 `list` 作为 `get` 别名，help 已同步 | `references/commands.md`「常用命令」 |
| Windows 下 `command-line.test.js` 存在 flaky 测试 | 已处理：`waitForServerStatus` 支持 abort，connect 竞争失败分支被取消 | 仓库 `test/` 相关用例 |
