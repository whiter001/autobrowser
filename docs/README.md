# autobrowser 文档

这里存放 `autobrowser` 生命周期较长的使用指南。这是本目录**唯一**的文档索引，新增或移动文档都在这里登记，`overview.md` 等页面只链接回本页，不再各自维护一份清单。

## 保持可维护性

- 把 `src/cli/help.ts` 里的命令树当作命令名、标志位和语法的权威来源。
- 一段工作流只在它所属的页面里更新，不要在多个文件里重复相同示例。
- 根目录 `README.md` 只保留高层概览，详细使用问题导向这里。

## 使用指南

- [`overview.md`](overview.md) — 核心流程、常用命令和功能地图。
- [`install.md`](install.md) — 从源码构建（推荐）与 npm 安装、未打包扩展的加载、升级后用 `extension reload` 重载 autobrowser 自身或用 `extension reload <extension-id>` 重载其他已启用的 development 未打包扩展、已保存连接配置、Firefox/WebKit 兜底路径。
- [`windows-demo.md`](windows-demo.md) — 面向 Windows 的原生 exe 启动示例。
- [`bun-link.md`](bun-link.md) — Bun 包装器行为和 `link:bun` 脚本细节。

## 问题记录

- [`known-issues.md`](known-issues.md) — 2026-08 至 2026-11 实际使用中遇到的历史问题及处理结论，按现象一句话 + 结论 + skill reference 组织。
- [`usability-open-issues.md`](usability-open-issues.md) — 易用性评估里仍未处理的条目（帮助树与信息架构），修完即从此页删除。

## 归档

- [`archive/agent-design.md`](archive/agent-design.md) — 2026-04-25 的面向 agent 的历史设计草稿；其中的缺口和建议不代表当前实现状态。
