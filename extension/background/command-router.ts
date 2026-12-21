/**
 * 命令路由器兼容门面：只做 re-export，不放实现。
 *
 * 执行管线按职责拆在 ./command-router/ 下：入口编排（entry）、目标解析（targets）、
 * 守卫（guards）、队列（queue）、上下文/meta（execution-context）、记录（records），
 * 页面命令计数与 idle 等待者归 page-command-tracker 唯一持有。
 * 外部 import 站点（extension/background-main.ts 与测试）保持原路径不变。
 */
export { createCommandRouter } from './command-router/entry.js'
