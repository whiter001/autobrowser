# eval、CDP 与页面脚本边界

## eval 使用边界

- **按源码形态强制分流，不要先试内联转义**：`eval --expr '<script>'`（位置参数同理）只用于简单单行表达式。只要源码包含 CSS 选择器、JSON、正则、模板字符串或多行语句中的任意一种，就直接选 `--file` 或 `--stdin`，不要先用反斜杠或双引号拼一版内联再试。
  - 一次性脚本优先 `--stdin`：PowerShell 单引号 here-string 原样进管道，源码不经过任何 shell 转义。
  - 需要复用或留档的脚本写成 `.js` 文件，用 `--file <path>`。
  - `--base64` 只用于机器生成的传输（调用方已经持有编码后的字节），不要作为人工手写的默认写法。
- `eval` 适合执行小段页面上下文 JS，用于只读提取、状态检查或轻量验证。
- `eval` 在**隔离世界**执行：`window.fetch`、`XMLHttpRequest` 这类被页面或扩展改写过的接口，在 `eval` 里通常仍是原生实现，页面自己的埋点/拦截改写也看不到。要验证主世界的 monkey patch（例如插件是否改写了 `window.fetch`）或调用主世界函数，用 `cdp Runtime.evaluate`（不传 `contextId` 即页面主世界）；不要因为 `eval` 读出原生 `fetch` 就断言页面没有被改写，也不要反过来用 `eval` 的结果否定主世界行为。
- 脚本默认在隔离的函数作用域里执行：顶层 `const`/`let`/`var`/`function` 不会写进页面全局，同一个脚本可以原样重复执行，不需要手工包 IIFE。单个表达式仍返回 completion value（最后一个表达式的值）。多语句脚本可以直接写顶层 `await`（按 REPL 条目求值，顶层 await 合法且保留完成值）和顶层 `return`（按 async 函数体求值，结果由 `return` 给出），都不需要手工包装 async IIFE；两种混用时以 `return` 为准。注意顶层 `await` 的 REPL 路径下 `var` 与 `function` 声明会落到页面全局，需要严格隔离时自己包一层 async IIFE。
- CSS 属性选择器的值本身必须按 CSS 语法带引号，例如 `a[href*="/n/"]`——这正是最容易被命令行层层吞掉的一类源码。`not a valid selector` 表示脚本已解析并运行、页面拒绝了 CSS：原因既可能是引号被转义吃掉，也可能是选择器本身非法，不要把所有 selector 错误都归因成命令行引号问题。
- PowerShell 用双引号包内联脚本会静默改写源码：`$USERPROFILE` 这类 `$` 变量会被插值（常见结果是空串且不报错），嵌套的 `"` 会被吃掉，`document.querySelector(".ant-tabs-tab")` 到达页面时变成不带引号的选择器并抛 `PAGE_EVALUATION_EXCEPTION`。凡是多行、含引号或含 `$` 的脚本一律走 `--stdin`/`--file`；结果"看起来没有数据"时先核对脚本实际传入的内容，不要先怀疑页面。

PowerShell 一次性脚本的标准写法（`@'` 与结束的 `'@` 都必须独占行首，不能缩进）：

```powershell
# Windows PowerShell 5.1 默认用 ASCII 编码管道输入，源码含非 ASCII 字符时先切到 UTF-8
$OutputEncoding = [System.Text.UTF8Encoding]::new()
@'
const links = Array.from(document.querySelectorAll('a[href*="/n/"]'), (a) => a.href)
return links.slice(0, 10)
'@ | autobrowser.exe eval --stdin
```

- 页面执行启用 `awaitPromise`，可直接使用顶层 `await` 或返回 async IIFE / Promise 结果，不需要为异步采集手工拆成同步片段；长任务仍需设置合理 `--timeout-ms`。
- 顶层 `await` 的脚本按 REPL 条目求值，返回值是最后一条表达式语句的值；如果最后一句返回的是 Promise 而没有 `await`，这个 Promise 不会被自动等待（结果是 `null`），需要显式写成 `await r.text()`。
- 返回值必须可 JSON 序列化：`undefined`、DOM 节点、函数和循环引用都拿不到有效结果。提取时返回字符串、数字或普通对象（`el.textContent`、`Array.from(nodes).map((n) => n.textContent)`），不要把节点本身当返回值，否则看起来像"没取到数据"。
- 脚本内抛异常返回 `PAGE_EVALUATION_EXCEPTION`（退出码 1，选择器没命中就取属性最常见），与参数错误 `CLI_INVALID_ARGUMENT` 不同：前者要修脚本里的判空和选择器，按参数问题重试只会重复失败。报错回执的 `suggestedAction` 会按异常类型与是否带运行期调用栈区分：编译/解析期失败（无调用栈）提示用 `--file`/`--stdin` 排查 shell 转义；运行期异常中的非 JSON 解析失败与通用运行期异常（CSS 选择器非法除外，它仍会提示用 `--file`/`--stdin` 隔离 CSS/JS/shell 引号）不再推 `--file`/`--stdin` 修转义，其中 `fetch(...).then(r => r.json())` 报 `Unexpected token '<' ... is not valid JSON` 或空响应 `Unexpected end of JSON input` 时会明确指出响应多半不是 JSON 而是 HTML 错误页/登录页/WAF 挑战页或空响应。eval 内请求接口的标准兜底写法是先 `const text = await r.text()`（可带 `r.status` 判断）再 `try { JSON.parse(text) } catch { return { ok: false, status: r.status, preview: text.slice(0, 200) } }`，把非 JSON 响应降级为返回值而不是抛异常。
- 如果 eval 内触发导航或关闭标签页，执行上下文被销毁会返回 `EVAL_CONTEXT_DESTROYED`：先用 `get url` 和 `wait` 确认新页面，再重新执行 eval。不要把导航和结果提取混在同一个脚本里，也不要自动重放导航前可能有副作用的脚本。
- `--timeout-ms <ms>` 只在确认脚本本身是长任务时使用；不要把它作为复杂流程失败后的默认处理。`concise` 默认限制 eval 结果为 32KiB（按 UTF-8 字节计，中文正文每字约 3 字节，几万字符极易顶爆），`detailed` 默认用 33554432 字节（32 MiB）硬预算挡住病态大结果；显式 `--max-result-bytes <n>` 会覆盖两者，超限得到 `EVAL_RESULT_TOO_LARGE` 和实际字节数，不会静默截断。返回值嵌套超过 128 层，或访问的值与键超过预检访问预算（最多 4000000 个；该预算不随 --max-result-bytes 放大）时得到 `EVAL_RESULT_TOO_COMPLEX`：值本身可序列化，只是结构过于复杂，改用 `--offset`/`--limit` 分页或只返回需要的字段；循环引用或 BigInt 这类无法 JSON 化的值得到 `EVAL_RESULT_UNSERIALIZABLE`。搬运 storage 等大状态时在页面侧先过滤 key、聚合或分页，不要默认提高上限；结果超过 256 KiB 时会走 upload，并与命令共享 deadline。
- 结果确实要一次拿全（整篇正文、成批明细）就用 `--output <path>` 落盘：完整结果写成 2 空格缩进的 JSON（末尾换行），stdout 只回 `{ path, format: "json", bytes }` 这个小型摘要（保留 meta），正文不再进终端。输出始终是 JSON，与文件扩展名无关，推荐统一使用 `.json`，不要按 `.txt` 等扩展名猜测内容格式。相对路径按当前目录解析，同名文件直接覆盖，写文件失败按普通 CLI 错误返回。指定 `--output` 且未显式写 `--response-format` 时按 `detailed` 执行，所以一次 67KiB 的正文只加 `--output` 即可；显式 `concise` 仍保留 32KiB 上限，显式 `--max-result-bytes` 始终优先。落盘后再用本地文件工具解析，不要为了看内容把文件整个 cat 回上下文。脚本常用 `return JSON.stringify(...)` 返回结果：若原始返回值是字符串且 `JSON.parse` 能得到对象或数组，落盘会写解包后的对象/数组（2 空格缩进 JSON + 末尾换行），stdout 摘要额外带 `unwrappedJsonString: true`；纯文本字符串和标量 JSON 仍按 `JSON.stringify(result, null, 2)` 落盘，是带引号的合法 JSON 字符串（`JSON.parse` 后得到原文文本）；非字符串结果照旧；`payload.ok === false` 时不写文件。`--file` 的 `scriptFile` 元信息在 `--output` 摘要 `result.meta.scriptFile` 中始终回显（字符串结果也回显），落盘文件本身只写结果正文、不额外套 meta 包装。
- 抓整篇正文的标准范式：`eval --file <脚本路径> --file-mtime <刚写入文件的 mtime ISO> --output out.json`（或把 `--file-mtime` 换成 `--file-max-age-ms 60000`），落盘后用本地脚本 `JSON.parse` 一次读取；脚本返回的 `JSON.stringify` 字符串已自动解包，`result.meta.scriptFile` 含 `path/mtime/size/ageMs` 可核对实际跑的脚本版本。
- 含多轮点击、每步 `await sleep(...)` 的长循环不要塞进一个 eval：即使 `--timeout-ms 90000`，显式 eval 也会在超时后报 `EVALUATION_TIMEOUT`（该路径会发送 `Runtime.terminateExecution`），且超时前可能已经点击、写入或发请求；先核对页面和 command 历史，不要原样重放。内部探测只返回超时，不会终止页面脚本。拆成多条独立 autobrowser 命令，每步核验结果后再发下一步；外部节奏优先 `wait time <ms>`（例如 `wait time 2500`）或带单位后缀的 `wait 2.5s` / `wait 2500ms`，它比把 sleep 写进脚本更容易定位是哪一步慢。
- 复杂交互优先拆成更小的 autobrowser 命令或脚本步骤，保留原任务目标逐步推进。页面里的 `setTimeout` 属于文档定时器：后台/隐藏标签会被 Chrome 节流（最小 1s，密集节流可达 1 分钟），页面整页刷新或文档销毁时 Promise 还会永久悬挂直到 `EVALUATION_TIMEOUT`；因此不要在 eval 里 `await new Promise(r => setTimeout(r, ...))` 做等待，改为纯同步动作 + 下一条 `wait time <ms>` / `wait <selector>` 命令。
- 在 eval 里 `fetch` 接口时给请求加超时（如 `fetch(url, { signal: AbortSignal.timeout(15000) })`）：同一接口可能在某个域名/标签下挂起，不加超时会一直等到 `EVALUATION_TIMEOUT` 才报超时而看不出是接口未返回；超时后用页面 DOM 状态或后续请求结果交叉核对是否已生效。
- ant-select 虚拟下拉项 `find text` 报 `not_rendered` 时，可直接用 `click '.ant-select-item-option[title="..."]'`（CSS 选择器会穿透 open shadow root）。
- `eval --file <path>` 的对象结果会带 `meta.scriptFile`（`{ path, mtime, size, ageMs }`；不加 `--output` 时非对象结果如标量/字符串/数组不在 `result` 上附加，但 `--output` 摘要的 `result.meta.scriptFile` 始终回显）：执行前先确认 `size`/`mtime`/`ageMs` 是刚写的脚本，防止文件覆盖失败时静默执行旧脚本得到假阳性结果。`--file` 的 `stat` 失败会直接报错且不发送 eval。需要严格校验脚本版本时用 `--file-mtime <iso8601|epoch毫秒>`（断言期望 mtime，允许 2ms 容差；非法值报 `invalid --file-mtime value`）或 `--file-max-age-ms <正整数>`（文件年龄 `Date.now() - mtime` 超过上限即拒绝），二者都要求同时有 `--file` 且可组合；不匹配时在发送 eval 前抛 `SCRIPT_FILE_STALE`（`retryable: false`，`details` 含 `{path, expectedMtime, actualMtime, actualSize}` 或 `{path, maxAgeMs, actualAgeMs, actualMtime}` 及 `suggestedAction`），页面脚本不执行，stdout JSON `{ok:false,...}`、退出码 1。同一脚本连续批量执行多个页面、总时长可能超过 `--file-max-age-ms` 预算时，不要设过短的年龄上限：写一次脚本后取一次 mtime，后续改用固定 `--file-mtime` 断言脚本未被改动（或适当放宽 `--file-max-age-ms`），避免后续步骤误报超龄。此外脚本返回对象里自写的 `meta` 键会被命令级 `meta` 覆盖，想自带业务元信息请换键名（如 `info`）。
- eval 结果按 JSON 编码输出：半角双引号显示为 `\"`，全角引号（如 `“”`）原样输出，肉眼只看 stdout 容易把全角/半角或近形字誊错。需要逐字整理长正文时不要人工誊写：用 `eval --output out.json` 落盘后用脚本抽取/转换，再与源文本程序化 diff（长度 + 首个差异位置）。
- 针对单个元素执行函数脚本时用 `eval --element <selector|@eN> 'el => el.textContent'`，保留 stale/frame 检查。`locator <selector>` 会生成并验证唯一 locator；`highlight <selector> [--style <outline>]` 做不改布局的高亮，单元素恢复用 `highlight <selector> --hide`，全部恢复用 `highlight --hide`。

## eval 参数注入与结果分页

- 需要把外部值带进页面脚本时不要拼接源码：用可重复的 `--arg <key=value>` 注入局部变量 `args`，例如 `autobrowser eval --arg keyword=shoes --expr 'args.keyword'`；键值很多时改用 `--args-json '<json-object>'` 一次传入整个对象。两者互斥，同时使用按参数错误拒绝。
- `--arg` 的值始终是字符串，key 必须非空且不能包含点号；重复 key 直接报错，不会静默覆盖。需要数字或对象时用 `--args-json`，在脚本里自行转换（例如 `Number(args.page)`）。
- 三条求值路径都提供 `args`：direct eval 在脚本外层作用域定义，replMode（顶层 `await`）在脚本前补声明，async IIFE（顶层 `return`）把它作为形参；脚本自身声明 `args` 不会导致脚本被执行两次。`--element` 的函数第一个参数仍是 `el`，`args` 是第二个参数：`(el, args) => el.textContent.includes(args.keyword)`。
- 大结果先用 `--offset <非负整数>` / `--limit <正整数>` 分页，只有在显式指定其中之一时才分页（缺省 offset=0、limit=10000）。只支持字符串和数组：字符串按 Unicode code point 切片，不会把 emoji 的代理对切成两半；数组按元素切片。其它结果类型返回 `INVALID_COMMAND_ARGS`，应改写脚本让它返回字符串（如 `JSON.stringify`）或数组。
- 分页响应是 `{ value, pagination: { kind: "text"|"array", offset, limit, total, nextOffset, truncated } }`。`offset` 超过尾部时 `value` 为空、`nextOffset` 为 `null`；`truncated` 表示是否还有后续，续读用返回的 `nextOffset`。不指定 offset/limit 时结果结构与旧版本完全一致。
- 返回形状随是否分页而变：**未指定 `--offset`/`--limit` 时，结果就是脚本的原始返回值**（标量就是标量、对象就是对象，CLI 输出里统一放在 `result` 字段下）；指定 `--offset`/`--limit` 时才返回 `{ value, pagination: { kind, offset, limit, total, nextOffset, truncated } }`。脚本要稳定拿到对象结构时自己返回固定结构，不要依赖外层包装。
- `--max-result-bytes` 检查的是分页后的结果与响应大小，所以先用小 `limit` 分页可以绕开"整段结果先撞上限"的困境；不要把提高上限当成默认解法。
- 目标标签停在 `chrome-error://` 错误页时 `eval` 不会执行脚本，直接返回 `NAVIGATION_FAILED`，`details.url` 是当前错误页地址。先重新导航（`goto <url>` 或 `reload`），再用 `get url` 确认，然后重试 eval；不要把它当成脚本或选择器问题反复调参。

## CDP 使用边界

- `cdp <Domain.method> [json]` 用于现有命令无法覆盖的 tab 级 CDP 场景，例如 `cdp Runtime.evaluate '{"expression":"6 * 7","returnByValue":true}'`；复杂参数也可使用 `--params '<json>'`。`Browser/Target/SystemInfo` 与 `Debugger.disable` 始终拒绝；`Runtime/Network/Page/Console` 的 `disable` 默认拒绝（避免关掉 autobrowser 依赖的基线域导致后续命令异常），确有意关闭时才加 `--allow-domain-disable`（协议参数 `allowDomainDisable:true`）放行，用完自行重新 `enable`。
- Windows 上传复杂 JSON 时不要让 PowerShell 拼引号：用 argv 数组直接传（如 Node/Bun `spawnSync(cmd, ['cdp', 'Runtime.evaluate', json])`，把调用写进脚本或调用方代码里，而不是在命令行里拼引号）。`--base64` 只是 `eval` 的传输编码，不是 JSON 参数：把 base64 传给 `--params` 或位置参数会按 JSON 解析失败，不要试图用编码绕开引号问题。
- CDP 仅允许 tab 级方法，拒绝 `Browser/Target/SystemInfo` 和 `Debugger.disable`。它可能产生页面副作用，断连后的未知结果不能盲目重放；优先使用语义明确的普通命令，不要把 CDP 当成默认操作方式。

## DOM 定位失败时的探测

- 列表页/详情页的常见选择器落空时，先用 `eval` 从目标文本节点逐级 `parentElement` 打印 DOM 层级链（节点写成 `tagName#id.class`），再按真实层级写选择器；层级只是当前页面的结构，不是工具契约，不要固化成站点专属选择器。
- 这类探测脚本一长就按「eval 使用边界」改用 `--stdin` 或 `--file`，不要继续在命令行上调引号；`not a valid selector` 的归因同样以该节为准。
- 先锚定目标容器再查子节点：标签页、表格这类组件在外层页面往往也存在同名结构，`document.querySelector('.x')` 容易命中外层高度为 0 的节点，测出全 0/空值，看起来像"组件没渲染"。从弹窗/面板根节点开始向下查，不要直接在整个 `document` 上取第一个匹配。tabs 类面板要以当前可见的根节点（如 `.ant-tabs-tabpane-active`）为起点，全局取第一个多半是未激活面板里的残留节点。
- 容器的 `querySelector` 只匹配后代、不含容器自身：判断容器本身是否带某个类要用 `el.matches(...)`；在容器里再查它自己的类名会得到 `null`，随后取属性直接抛错。
- 每个 `querySelector`/`querySelectorAll` 结果先判空或检查 `length` 再取值：一个 `null` 就会中断整个测量脚本，得到的是 `PAGE_EVALUATION_EXCEPTION`，并不等于页面没有数据。
- 反查某元素的生效样式时，不要先按 `rule.selectorText` 里的关键字过滤：真正命中该元素的规则可能根本不含你按组件类名猜测的关键字（例如命中的是一条通用属性选择器）。应遍历所有包含目标声明（如 `style.display`）的规则，再用 `el.matches(rule.selectorText)` 逐个验证命中。`document.styleSheets` 之外还要检查 `document.adoptedStyleSheets`，样式注入方式随构建工具/组件库不同而变；伪元素选择器上的 `matches` 会抛错，跳过即可。
- `eval` 超时或页面内异常时保持原任务目标，不要换方案；先用 `status`、`snapshot`、`console`、`errors` 诊断页面状态和脚本问题，再围绕原任务重试。
