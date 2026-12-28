# AGENTS

autobrowser 主要方向是用 AI操作浏览器和抓取页面里的数据

生成代码时，只在非显而易见的地方添加注释，重点解释业务意图、为什么选择这种实现、边缘case处理和任何权衡。避免逐行解释简单语句。使用中文注释

编辑代码后，优先补跑相关校验：类型改动后运行 `bun run typecheck`，格式相关改动后运行 `bun run fmt`，必要时补 `bun run lint`；如果改动面较小，只修复本次编辑引入的问题，不扩散到无关文件。

autobrowser的提示宗旨,为了让AI更好的了解和使用autobrowser的操作逻辑,而不是让AI执行失败之后觉得不行改换别的方案

## 类型检查配置

三个工程配置都继承 `tsconfig.base.json`：`tsconfig.json`（`src/`）、`extension/tsconfig.json`（扩展）、`tsconfig.tools.json`（`scripts/` 与 `test/`）。共用严格项统一写在 base 里，只改其中一个工程会导致三项漂移。

已启用的严格项包括 `noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`erasableSyntaxOnly`、`noUnusedLocals`/`noUnusedParameters`、`noImplicitReturns`、`noFallthroughCasesInSwitch`、`verbatimModuleSyntax`。按这套标准写代码，不要绕过去：

- 下标访问要么显式收窄，要么在循环下标、长度已校验、`find` 已知必然命中等不变量成立处用 `!`；不要用 `as any` 掩盖。
- 可选属性要么把声明放宽成 `prop?: T | undefined`，要么在调用点用条件展开省略该键，不要直接传 `undefined`。
- 不写 enum、namespace 和参数属性（`constructor(private readonly x: T)`）；参数属性拆成显式字段声明加构造函数赋值。

## 模块边界

- `src/core/` 只放 CLI、relay 与浏览器扩展共享的同构模块，禁止导入 `node:`/`bun` 或反向依赖 `src/node`；仅 CLI/relay 使用的 Node 运行时模块放 `src/node/`。
- 扩展代码只能依赖 `extension/` 与 `src/core/`，边界由 `test/module-boundaries.test.ts` 校验；其中源码级 import 图守卫断言扩展依赖链不得到达 `commands/help-tree.ts`、`commands/help-flags.ts`、`cli-flags.ts`、`command-definitions.ts`（不依赖 `chrome/` 构建产物，CI 必跑）。
- 命令面按依赖侧拆分，`src/core/command-definitions.ts` 仍是唯一兼容入口门面（只 re-export，不放实现）：
  - `src/core/commands/schema.ts`：CLI 与扩展共享的结构与能力（命令结构树 `COMMAND_TREE`、action 表、默认 action、实现组、协议命令的 `CommandDescriptor` 记录：tab/frame 目标、对话框守卫、队列跳过、workspace 分类、readonly 与超时预算策略，以及能力判定函数），**不得引入任何帮助文案**；
  - `src/core/commands/help-tree.ts`：仅 CLI 依赖的帮助树（`HelpNode`/`HELP_ROOT` 全部文案，结构来自 `COMMAND_TREE`）；
  - `src/core/commands/help-flags.ts`：全局 flag 的帮助文案（CLI 侧）；flag 名称/解析元数据在 `src/core/commands/flag-specs.ts`，**当前只锁契约**（`test/command-metadata.test.ts` 逐项校验 `takesValue`/`onlyBeforeCommand` 与真实 `parseCli` 行为一致），`src/cli/flags.ts` 解析器仍逐条硬编码、尚未由元数据驱动；`src/core/cli-flags.ts` 只是兼容门面；
  - `src/core/command-spec.ts`：参数校验兼容门面，各命令域校验拆在 `src/core/command-spec/*.ts`。
  扩展实际只依赖 `extension/` 自身、`commands/schema.ts`（及其派生的 `commands/descriptor-seeds.ts`）、`command-spec/index.ts` 与 `command-spec/protocol-actions.ts` 等 `command-spec/` 域模块，以及 `command-budget.ts`、`feed.ts`、`wait.ts`、`har.ts`、`snapshot.ts`、`timeouts.ts` 等 `src/core/` 共享模块；不得 import `commands/help-tree.ts`、`commands/help-flags.ts`、`cli-flags.ts`、`command-definitions.ts` 或帮助文案模块。源码级守卫在 `test/module-boundaries.test.ts`（无构建产物也执行，CI 必跑）；产物级断言 `test/extension-bundle.test.ts` 检查 `chrome/background.js` 不含帮助文案，仅在产物存在时执行，CI 已调整为先 `bun run build` 再 `bun test` 以真正跑到它（干净 checkout 单独 `bun test` 时该断言会 skip）。不要在别处重复维护命令名、action 列表或能力名单；`help.ts`、`commands/index.ts`、`command-catalog.ts`、`commands/actions.ts` 只做渲染、加载或转发。

## 代码校验与 lint

- `bun run lint` 是语法级 lint，走 Bun 1.5 内置的 oxlint（`bun lint --no-script`），不依赖全局安装的 oxlint，本地和 CI 跑同一版本。
- `bun run lint:types` 是类型感知 lint（`bun lint --type-aware`）。只有这一档才会真正执行需要类型信息的规则（`typescript/no-floating-promises`、`no-unsafe-*` 等），目前只覆盖 `src/` 和 `extension/`；`test/` 噪音太大，靠 `.oxlintrc.json` 的 `overrides` 关掉。
- `bun run check` = typecheck + lint + lint:types + fmt --check，CI 与 pre-commit 都跑这一条。
- 类型感知规则会把“未知值直接 String()”判成 `no-base-to-string`：外部来源（CLI 参数、页面载荷、storage）的值先用 `src/core/text.ts` 的 `toTextValue` 收窄成文本，对象按空值处理，避免产出 `[object Object]`。
- **页面注入 helper 由构建期编译**：会被注入页面的纯 helper 函数放在 `extension/background/` 的纯模块里（入口与 bindings 清单见 `scripts/lib/page-scripts.ts` 的 `PAGE_SCRIPT_SPECS`，不要在此处手工维护模块清单），由 `bun run build:page-scripts` 通过 `Bun.build` 编译成自包含 IIFE 源码，写入 `extension/background/page-script-sources.generated.ts`；运行时统一从 `extension/background/page-script-sources.ts` 取源码，不要在页面脚本里用 `fn.toString()` 拼源码。`page-script-sources.generated.ts` 不要手改，测试会校验重新生成结果与仓库内文件一致。CLI/relay 也会注入页面的脚本（如 `extract`、collect 的 feed 签名）同样放在 `extension/background/` 纯模块并走 `scripts/page-script-entries/` 入口编译；由于 `src/node`/`src/core` 不能反向导入 `extension/`，这部分产物写到 `src/core/page-script-sources.generated.ts`（`CORE_PAGE_SCRIPT_SOURCES_FILE`），运行时从该文件取。`bun run build:page-scripts` 一次生成两份文件、都不要手改。
  纯 helper 模块只能依赖其它纯 helper 模块和 `src/core/` 的纯逻辑，不能导入扩展运行时状态、chrome API、生成文件或 Node/Bun 模块；直接写在注入脚本模板字符串里的代码只能使用模板局部变量和注入的 helper，不能引用模块作用域。修改页面注入 helper 后重新运行 `bun run build:page-scripts`。

## 取消与 deadline 的负责方模型

- **relay 是 deadline 的唯一权威**：`src/core/command-budget.ts` 的 `resolveCommandExecutionPlan` 算出预算，`resolveCommandDeadlineAtMs` 把它换算成绝对截止时间（`deadlineAt`，ISO 绝对时刻），随命令消息下发并带 `deadlineSource: 'relay'`。relay 自己的超时计时器也锚定同一时刻；relay 超时返回稳定的 `COMMAND_DEADLINE_EXCEEDED`（`retryable: false`，details 带 `commandId`/`deadlineAt`/`deadlineSource`），并向扩展发送 `cancel`。
- **扩展不得按参数重算预算/deadline**：`extension/background/command-router/execution-context.ts` 的 `resolveCommandDeadline` 与 `command-router/entry.ts` 只消费消息里的 `deadlineAt`；父 batch 的子步骤继承父命令 context 的 deadline，不另算一份。只有消息与父 context 都没有 `deadlineAt` 时才回落到 `DEFAULT_REQUEST_TIMEOUT_MS` 本地默认值，并把 `deadlineSource` 记为 `'local-fallback'`（`'relay'` 表示来自 relay）。来源写入队列历史条目、deadline 错误 details 与 `diagnose` 报告，用于观测何时走了回落路径。
- **队列项必须被 settle，且只结算一次**：`extension/background/command-queue.ts` 的 `settleDeadlineExceeded` 是 deadline 到期的唯一结算路径（运行中、排队到期与 relay 超时 cancel 都走它）。`operation-context.ts` 降级为 deadline 消费者：它的计时器到点只调用队列注入的 `onDeadline`（无注入的独立测试用法退化为只 abort signal）；即使定时器回调因事件循环拥塞晚到，只要 `Date.now()` 已过 `deadlineAt`，`cancelled`/`throwIfCancelled` 也会触发同一条 `onDeadline` 路径。队列在同一条路径里把项从 `running`/`queued` 转入 `failed` 终态、abort context signal、`reject` 队列 Promise（连接层据此回传错误响应）、写入历史（含 `errorCode` 与 `deadlineSource`）并释放 FIFO。`item.settled` 守卫 + 迟到结果不再改写终态，保证同一 `commandId` 只有一个终态响应；不允许留下永远 `running` 的僵尸项。
- **命令级 deadline 错误语义**：统一由 `src/core/command-deadline.ts` 的 `createCommandDeadlineError` 构造 —— `code: 'COMMAND_DEADLINE_EXCEEDED'`、`retryable: false`（结果未知，绝不可自动重放，与 README 的"已发送但结果未知的命令不会自动重放"一致）、`details: { commandId, command?, deadlineAt, deadlineSource }`。各域自己的超时（`EVALUATION_TIMEOUT`、`WAIT_NOT_CONFIRMED`、`CDP_DEADLINE_EXCEEDED` 等）保留原错误码；`page-evaluation.ts`、`page-observe-wait-condition.ts` 等不再自行判定命令级 deadline：它们响应 context 的 abort（并据此以命令级错误返回），域内计时器只保留域预算且不越过命令 deadline。
- **取消传播**：relay 的 `cancel` → `extension/background/connection.ts` → `command-router` 的 `cancelCommandAfterReady` → `commandQueue.cancel`（`COMMAND_CANCELLED`）。relay 因命令级 deadline 到期发来的 `cancel`（`reason: 'relay timeout'`）走 `commandQueue.expireDeadline`，与本地 deadline 计时器同一条 `settleDeadlineExceeded` 路径（终态 `failed` + `COMMAND_DEADLINE_EXCEEDED`），避免 relay 计时器抢跑时留下 `cancelled`/`failed_late` 的分叉语义；父 batch 的 context signal 通过 `parentSignal` 联动取消未执行的子步骤；已执行的副作用不可撤销。
- `test/cancellation-contract.test.ts` 锁定这套契约：排队/执行中取消、运行中 deadline 到期必须 settle 为 `failed`（旧语义"只 abort signal、队列项仍 running"已被有意替换）、deadline 边界（正好到期 / 差 1ms）、父子取消传播、扩展重载恢复、relay↔扩展断连清理与迟到结果恢复、不重复结算（同一 commandId 唯一终态）、deadline 错误 `retryable=false` 与稳定形状。修改 deadline/取消/队列语义时必须同步更新并跑该文件。

### 错误码改名与迁移

- **`COMMAND_TIMEOUT` 已拆分**，旧码不再由生产代码产出：
  - 命令级 deadline 超时 → `COMMAND_DEADLINE_EXCEEDED`（`src/core/command-deadline.ts` 的 `createCommandDeadlineError`、`src/node/runtime.ts` 的 relay 兜底计时器、`extension/background/command-queue.ts` 的 `settleDeadlineExceeded`；`retryable: false`，结果未知绝不自动重放）。
  - Playwright 脚本桥自身的域内超时（等待在途页面命令收尾 / 脚本执行超时）→ `PLAYWRIGHT_SCRIPT_TIMEOUT`（`extension/background/command-router/page-command-tracker.ts` 的 `waitForTabCommandsIdle`、`src/node/tab-run-lock.ts` 的 `TabRunLock.acquireRun`、`src/node/playwright-runner.ts` 的 `withTimeout`；中央表默认 `retryable: true`，`playwright-runner.ts` 因副作用可能已发生显式覆盖为 `false`）。
- **legacy alias 保留**：`COMMAND_TIMEOUT` 仍留在 `src/core/error-actions.ts` 的 `ERROR_ACTIONS` 中，`retryable: false`（对齐"结果未知绝不自动重放"），`action` 与 `COMMAND_DEADLINE_EXCEEDED` 共用同一文案。新代码不得再产出该码；它只为兼容旧 agent / 外部脚本按码字符串判断保留，不要删除。
- **`mapDiagnoseCause` 不新增取值**：`COMMAND_DEADLINE_EXCEEDED` 与 legacy `COMMAND_TIMEOUT` 显式映射为 `unknown`（命令级超时结果未知，宁可给 `unknown` 也不猜），不修改 `DiagnoseCause` 集合与既有 cause 文案。
- **迁移规则**：新增/修改代码只产出新码；测试与文档按新码书写；旧码只出现在 legacy alias 的兼容性断言中。

## 测试稳定性约定

- bun 默认单用例超时是 5 秒。进程级 / 环境依赖型慢用例（真实跑 CLI 主流程并触发进程树查询、起临时目录与改环境变量、spawn 外部 shell / launcher、真实 socket、等待真实计时器窗口等）在负载下会超过 5 秒，**必须显式给 `test(name, fn, timeoutMs)` 第三参数**，取值 20~30 秒（如 `30_000`）。
- 保持断言不变，不要靠放宽断言或跳过测试来"解决"超时；不属于进程级 / 环境依赖型的快用例保持默认预算，不要无差别加超时。

## 本仓库安装与升级约定

在本仓库安装或升级本机 autobrowser 时，默认使用当前源码构建并全局链接，不使用 `npm i -g @whiter001/autobrowser`、`npm rebuild -g` 等 npm 发布包安装方式，也不要把 `bun run src/cli.ts` 当成安装后的日常入口。

标准流程：

```bash
git pull --ff-only
bun install
bun run build:cli
bun run build:chrome
bun run link:bun
autobrowser server restart
```

后台 relay 在进程启动时加载 `dist/autobrowser.js` 的代码与参数校验表，`autobrowser extension reload` 只会重载浏览器扩展、不会重启 relay；升级或重新构建 CLI 后不执行 `autobrowser server restart`，仍在运行的旧 relay 可能用旧校验规则把新命令拦截为 `unsupported command`。若本机当前还没有运行中的 relay（例如 Windows 文件锁场景已先 `autobrowser server stop`），`autobrowser server restart` 会提示无运行服务，可跳过该步或改用 `autobrowser server` 启动。server restart 完成后再按下面流程执行 `autobrowser extension reload`，并用 `autobrowser status` 确认连接、`autobrowser version` 核对 CLI、扩展与 relay 构建一致。

`link:bun` 默认在 macOS/Linux 等 POSIX 平台安装指向仓库 `dist/autobrowser.js` 的可执行 symlink（Bun + JS，无原生 autobrowser CDHash），`bun run build:cli` 后自动使用新 JS；Windows 默认安装 Bun + JS native launcher（内嵌 Bun 与 dist 路径，保留 Windows 参数/引号语义），放到全局 PATH 可访问的位置（Bun 旁边）。Windows 任意目录使用 `autobrowser.exe`，其他平台使用 `autobrowser`。需要完整单文件时显式运行 `bun run link:bun -- --aot`（所有平台把完整 CLI、build-info、`.agents/skills/autobrowser` 资产与 Playwright 编译成单文件 Bun AOT，日常运行不需要另一个 Bun）；`bun run link:bun -- --go` 保留 Go fallback。Windows 上升级时，正在运行的 `autobrowser.exe`（例如 `--aot` 安装后的 standalone relay，或仍在执行的 CLI 命令）会锁住目标文件，导致 `link:bun` 无法替换；遇到这种失败先运行 `autobrowser server stop`（会停止本机默认/相关 autobrowser relay，影响正在使用它的 workspace），等待进程退出后重新执行 `bun run link:bun`，安装完成后再用原命令恢复 relay。安装或升级后用 `autobrowser extension reload` 重载扩展（`build:chrome` 只重建磁盘上的 `chrome/` 目录，浏览器里已加载的扩展不会自动更新；回执 `reloading:true` 只代表异步开始，稍后用 `autobrowser status` 确认 `extension: connected`），再用 `autobrowser version` 与 `autobrowser extension info` 核对 CLI、扩展和仓库 HEAD 的 commit 一致（`extension` 是命令组，必须带上子命令，否则会被当成扩展端命令而报 unsupported command）。

`link:bun -- --aot`、Windows 默认 native launcher 与 `build:launcher` 的原生启动器走 `bun build --compile --aot`，**需要 Bun >= 1.5**（仓库 `engines.bun` 钉 `>=1.5.0 <1.6.0`）。Bun 1.4.x 不认识 `--aot` 却不会报错，只会静默忽略并产出没有 AOT 的启动器，所以这些构建都会先校验 Bun 版本并明确报错；POSIX 默认 JS symlink 不经过 AOT。Bun 1.5.0 已发正式版，本机按下面「升级本机 bun」装或升到 1.5.x；仍停留在 1.5 之前的机器可用 Go 备选：`bun run link:bun -- --go`（仍走旧方式：Go 启动器调用 Bun 运行当前仓库 `dist/autobrowser.js`，嵌入 Bun 与 dist 路径）。npm 发布包自带预编译的原生启动器，行为不变，运行时只要求 PATH 里有 Bun >= 1.4.4，不需要 1.5。

### 升级本机 bun

`bun upgrade` 在国内会长时间挂起：GitHub release 资源被限速到接近 0 字节。改用仓库内脚本，它通过镜像 CDN 下载并用 GitHub release API 的 `asset.digest` 校验（canary 是滚动标签，同标签的 `SHASUMS256.txt` 可能滞后于资产本身，不能作为校验依据）：

```bash
pwsh -File scripts/upgrade-bun.ps1
```

脚本默认装最新稳定版；常用参数：`-Channel latest` 装最新稳定版（默认），`-Channel canary` 装 canary 滚动构建（只在追 canary 上的 bugfix 时用），`-Force` 在已是最新时也强制重装，`-Baseline` 用于不支持 AVX2 的老 CPU。脚本会先备份旧版本到 `~/.bun/bin/bun-<版本>.exe.bak`，安装后回读 `bun --version` 与 `bun --revision` 校验。