/**
 * 全局 CLI flag 的名称与解析元数据单一声明（不含任何帮助文案）。
 * 当前只锁契约：takesValue / onlyBeforeCommand 由 test/command-metadata.test.ts 对真实 parseCli
 * 行为逐项校验，但 src/cli/flags.ts 解析器仍逐条硬编码，尚未由本表驱动；
 * 帮助展示面的文案在 CLI 侧维护；本模块可被共享代码安全引用。
 */
export interface CliFlagSpec {
  /** 规范名，含 `--` 前缀。 */
  name: string
  /** 是否必须紧跟一个值。 */
  takesValue: boolean
  /** 是否只允许出现在命令名之前（命令名之后解析器不再把它当作全局 flag）。 */
  onlyBeforeCommand: boolean
}

/** 按 SUPPORTED_GLOBAL_FLAGS 的既有顺序排列；支持的全局 flag 全部在此声明。 */
export const CLI_FLAG_SPECS: readonly CliFlagSpec[] = [
  { name: '--json', takesValue: false, onlyBeforeCommand: false },
  { name: '--raw', takesValue: false, onlyBeforeCommand: false },
  { name: '--brief', takesValue: false, onlyBeforeCommand: false },
  { name: '--response-format', takesValue: true, onlyBeforeCommand: false },
  { name: '--stdin', takesValue: false, onlyBeforeCommand: false },
  { name: '--base64', takesValue: false, onlyBeforeCommand: false },
  { name: '--print-token', takesValue: false, onlyBeforeCommand: false },
  { name: '--tab', takesValue: true, onlyBeforeCommand: false },
  { name: '--frame', takesValue: true, onlyBeforeCommand: false },
  { name: '--file', takesValue: true, onlyBeforeCommand: false },
  { name: '--server', takesValue: true, onlyBeforeCommand: false },
  { name: '--session', takesValue: true, onlyBeforeCommand: true },
  { name: '--workspace', takesValue: true, onlyBeforeCommand: true },
  { name: '--caller-id', takesValue: true, onlyBeforeCommand: true },
  { name: '--no-workspace', takesValue: false, onlyBeforeCommand: false },
  { name: '--no-auto-attach', takesValue: false, onlyBeforeCommand: false },
  { name: '--engine', takesValue: true, onlyBeforeCommand: true },
  { name: '--webdriver-url', takesValue: true, onlyBeforeCommand: true },
  { name: '--relay-port', takesValue: true, onlyBeforeCommand: false },
  { name: '--ipc-port', takesValue: true, onlyBeforeCommand: false },
  { name: '--extension-id', takesValue: true, onlyBeforeCommand: false },
  { name: '--auto-connect', takesValue: false, onlyBeforeCommand: false },
  { name: '--browser-command', takesValue: true, onlyBeforeCommand: false },
  { name: '--browser-arg', takesValue: true, onlyBeforeCommand: false },
]

/** 解析器接受的全局参数清单（未知全局参数的报错文案与最近邻候选使用）。 */
export const SUPPORTED_GLOBAL_FLAGS: readonly string[] = CLI_FLAG_SPECS.map((spec) => spec.name)
