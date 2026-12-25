/**
 * CLI 帮助面里全局 flag 的逐行文案（根帮助「全局选项」与 HELP_ROOT.options）。
 *
 * 只允许 CLI 侧模块引用：schema 与扩展依赖链不得引入本模块，否则帮助文案会被打进 Service Worker。
 * 两处展示面的文案与次序历史上并不一致（见 test/command-metadata.test.ts），刻意各自保留。
 */

/** 根帮助「全局选项」的逐行文案，顺序与既有输出一致。 */
export const ROOT_HELP_FLAGS: readonly string[] = [
  '--json        输出 JSON（默认）',
  '--raw         输出原始文本',
  '--brief       输出简洁文本',
  '--response-format <concise|detailed>  响应详细级别（默认 concise）',
  '--server URL  目标服务的基础地址，默认 http://127.0.0.1:57979',
  '--session <name>  选择命名会话（放在命令之前）',
  '--caller-id <id>  按固定调用方 ID 派生 workspace（放在命令之前）',
  '--engine <chromium|firefox|webkit>  使用 Chromium 扩展或 Firefox/WebKit WebDriver（放在命令之前）',
  '--webdriver-url <url>  覆盖 geckodriver/safaridriver 地址（放在命令之前）',
  '--relay-port <port> relay 服务端口',
  '--ipc-port <port> 控制服务端口',
  '--tab <tN|id>  指定目标标签页',
  '--frame <@fN|selector> 指定目标 frame',
  '--stdin       从 stdin 读取命令内容',
  '--file PATH   从文件读取命令内容',
  '--base64      解码 base64 形式的命令内容',
  '--extension-id <id> 浏览器扩展 id',
  '--browser-command <command> 浏览器启动命令',
  '--browser-arg <arg> 浏览器启动参数',
  '--auto-connect 断连时主动打开扩展连接页面',
  '--no-workspace 关闭工作区隔离，使用共享浏览器目标',
  '--no-auto-attach 禁用工作区自动占用标签页',
]

/** HELP_ROOT.options 的逐行文案，顺序与既有帮助树一致。 */
export const HELP_ROOT_OPTIONS: readonly string[] = [
  '--json',
  '--response-format <concise|detailed>  响应详细级别（默认 concise）',
  '--server <url>',
  '--session <name>  选择命名会话（放在命令之前）',
  '--workspace <id|auto>  在共享浏览器中隔离调用方目标（默认 auto，放在命令之前）',
  '--caller-id <id>  按固定调用方 ID 派生 workspace（放在命令之前）',
  '--no-workspace  关闭工作区隔离，使用共享浏览器目标',
  '--no-auto-attach  必须显式指定标签页目标，不自动占用空闲标签页',
  '--engine <chromium|firefox|webkit>  使用扩展或 WebDriver（放在命令之前）',
  '--webdriver-url <url>  覆盖 geckodriver/safaridriver 地址',
  '--relay-port <port>',
  '--ipc-port <port>',
  '--tab <tN|id>',
  '--frame <@fN|selector>',
  '--stdin',
  '--file <path>',
  '--base64',
  '--extension-id <id>',
  '--browser-command <command>',
  '--browser-arg <arg>',
]
