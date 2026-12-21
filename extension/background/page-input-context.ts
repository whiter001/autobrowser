import { getPageContextHelpersSource } from './page-script-sources.js'
import { sleep } from './timers.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  ExtensionState,
  GetFrameExecutionContext,
  GetTargetTab,
  ResolveElementSelectorForTab,
  ResolveFrameTarget,
  SendDebuggerCommand,
  TabInput,
} from './types.js'

export interface ElementBox {
  x: number
  y: number
  width: number
  height: number
  downloadHint?: boolean
  downloadUrl?: string
}

export interface ElementActionResult extends Record<string, unknown> {
  found: boolean
  reason?: string
}

export interface FillFormField {
  selector: string
  value: string
}

export interface PageInputDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  resolveElementSelectorForTab: ResolveElementSelectorForTab
  resolveFrameTarget: ResolveFrameTarget
  getFrameExecutionContext: GetFrameExecutionContext
  evaluateInTabContext: EvaluateInTabContext
  sendDebuggerCommand: SendDebuggerCommand
  updateTab?: (tabId: number, url: string) => Promise<unknown>
  reloadTab?: (tabId: number) => Promise<void>
}

// 各子域命令（导航 / eval / 元素 / 键鼠）共享的上下文：
// 依赖、页面求值入口和等待工具都从这里注入，子模块之间只通过参数互相依赖，不互相 import
export interface PageInputContext {
  state: ExtensionState
  getTargetTab: GetTargetTab
  resolveElementSelectorForTab: ResolveElementSelectorForTab
  resolveFrameTarget: ResolveFrameTarget
  getFrameExecutionContext: GetFrameExecutionContext
  evaluateInTabContext: EvaluateInTabContext
  evaluateInTabContextBase: EvaluateInTabContext
  sendDebuggerCommand: SendDebuggerCommand
  updateTab?: ((tabId: number, url: string) => Promise<unknown>) | undefined
  reloadTab?: ((tabId: number) => Promise<void>) | undefined
  sleep: (ms: number) => Promise<void>
}

/**
 * 把页面表达式与深 DOM helper 合成同一个块作用域后再求值。
 *
 * helper 源码形如 `const { collapseWhitespace, ... } = (() => {...})()`：直接拼在表达式前面时，
 * 这些 const 会留在页面的全局词法环境里。页面里第二次求值就会报
 * "Identifier 'collapseWhitespace' has already been declared"，
 * 之后 eval / click / fill 等所有走页面求值的命令全部失败（刷新页面才恢复）。
 *
 * 包进块作用域后声明只活在块里：页面全局不再被污染，每次求值都是干净作用域。
 * 块语句的完成值与原脚本一致，所以返回值语义不变；语句列表也能原样包进去，
 * 不再要求调用方把表达式写成单个表达式。replMode 用同一套包装：
 * REPL 里块内的顶层 await 与完成值都照常生效。
 */
export function buildScopedPageExpression(expression: string): string {
  // 表达式末尾可能是行注释，闭合花括号必须另起一行
  return `{\n${getPageContextHelpersSource()}\n${expression}\n}`
}

/**
 * 组装页面输入类命令的共享上下文（目标标签、元素选择器解析、页面求值入口），
 * 让各子域不必互相 import。
 */
export function createPageInputContext({
  state,
  getTargetTab,
  resolveElementSelectorForTab,
  resolveFrameTarget,
  getFrameExecutionContext,
  evaluateInTabContext: evaluateInTabContextBase,
  sendDebuggerCommand,
  updateTab,
  reloadTab,
}: PageInputDependencies): PageInputContext {
  // 页面表达式默认带上深 DOM 遍历 helper；只有 readyState 这类极短表达式走 base
  const evaluateInTabContext = <TValue = unknown>(
    tabId: TabInput,
    expression: string,
    options?: EvaluateInTabContextOptions,
  ) => {
    return evaluateInTabContextBase<TValue>(tabId, buildScopedPageExpression(expression), options)
  }

  return {
    state,
    getTargetTab,
    resolveElementSelectorForTab,
    resolveFrameTarget,
    getFrameExecutionContext,
    evaluateInTabContext,
    evaluateInTabContextBase,
    sendDebuggerCommand,
    updateTab,
    reloadTab,
    sleep,
  }
}
