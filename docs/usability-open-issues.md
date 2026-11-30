# 易用性待办：帮助树与信息架构

本页是 2026-11-07 横向易用性评估里**仍未处理**的条目。评估当时列了 15 条，其余 12 条已随代码合入修复（清单见文末），这里只保留仍需动手的三条，都是 CLI 帮助树的可发现性与信息架构问题。

- 评估对象：`bun src/cli.ts` 的真实输出，对照 `src/cli/help.ts` 的帮助树与 `src/cli/flags.ts` 的全局标志定义。
- 范围：只谈易用性（能不能用对、出错能不能自己爬起来、文档与实现是否一致），不涉及功能缺失或架构。
- 每条给出现状证据、根因定位和落地建议；修复后请把该条从这里删掉，而不是改成「已修」。

## 1. 根 help 漏掉关键全局标志位

实测 `autobrowser help` 的「全局选项」里**没有** `--session`、`--engine`、`--webdriver-url`、`--brief`，而 `src/cli/flags.ts` 的 `SUPPORTED_GLOBAL_FLAGS` 实际都支持这些标志；`--session` 更是命名会话和多 AI 隔离的前提，`README.md` 反复强调它必须放在命令名前。

根因是两份真值源不同步：`src/cli/help.ts` 的 `HELP_ROOT.options` 写对了这些标志，但 `renderHelp` 在根节点渲染时把它排除，真正渲染的是另一份手写常量 `ROOT_HELP_FLAGS`，后者没跟着 `flags.ts` 更新，也没有测试锁住两者关系。

**建议**：删掉 `ROOT_HELP_FLAGS`，根节点直接渲染 `HELP_ROOT.options`；更进一步，从 `flags.ts` 的 `SUPPORTED_GLOBAL_FLAGS` + 一份描述映射单源生成。补一条一致性测试：每个 `SUPPORTED_GLOBAL_FLAGS` 都必须出现在根 help 里。

## 2. 顶层命令平铺，没有分组

根 help 的「命令：」段是 81 个顶层命令逐行罗列（另有约 70 条子命令路径），没有任何分类。对照之下 `README.md` 已经按用途分好组（页面与导航 / 标签页与控制 / 浏览器、网络与状态 / 其他交互与诊断），唯独 CLI help 是平的——而这恰是新用户和新 agent 最先看到的视图。

**建议**：给 `HelpNode` 加一个 `category` 字段，根 help 按类别分段渲染（导航与标签页 / 元素交互 / 状态与诊断 / 网络与采集 / 媒体与下载 / 会话与服务）。分组后根 help 可以从 130 行降到 60 行以内。

## 3. 根 summary 是一段预算告警，不是一句定位

`src/cli/help.ts` 的根 summary 有 100 多词，讲的是 30 秒预算、5 秒传输余量、30 分钟上限、不自动重放——这些是边缘语义，却占满用户看到的第一屏。而「autobrowser 是什么」这句话反而不在 summary 里，只在 `README.md` 开头；同一段预算语义在 skill 的「总预算与重试」一节也已完整讲过。

**建议**：根 summary 改成一句定位（「通过浏览器扩展 + CDP 驱动 Chrome/Edge 的自动化 CLI」），预算语义下沉到 `help batch` / `help wait` 和 `docs/overview.md`。

## 已修复条目（不再跟踪，仅作记录）

以下 12 条已在 2026-11-07 之后的改动中处理，因此不再列入待办：

- 解析期错误统一 JSON 契约、错误码与 `suggestedAction`（`src/cli/cli-error.ts`）。
- 未知命令报错 + did-you-mean，不再打印整页 help。
- `wait` 裸数字毫秒歧义：`help wait` 明示单位，`0 < 裸数字 < 100` 时回 `warnings`。
- `help` 的 flag 列表补齐 `--limit`/`--cursor`/`--page`/`--page-size` 等分页 flag。
- `--timeout` 收敛为 `--timeout-ms` 别名并显式列出，`--page-size`/`--limit` 别名关系写明。
- `tab` 句柄示例改为真实形态（`t` + Chrome tabId），`README.md` 明示不是短序号。
- `network requests` 默认有上限（默认 20，最多 100）并回 `hasNextPage`。
- `STALE_REFERENCE` 与 `ELEMENT_NOT_FOUND` 拆分：裸选择器未匹配给 `ELEMENT_NOT_FOUND`。
- did-you-mean 在命令分发层统一接入（`src/cli.ts` 的 `addCommandOptionHint`）。
- 新增 `autobrowser doctor` 环境自检命令。
- `SKILL.md` 的逐字重复段已删。
- `docs/README.md` 索引漏项已补（本页即其后续）。
