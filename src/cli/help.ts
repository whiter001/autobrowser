import { didYouMeanCommand } from './option-hints.js'

import { HELP_ROOT, type HelpNode } from '../core/command-definitions.js'
import { CLI_FLAG_SPECS, ROOT_HELP_FLAGS } from '../core/cli-flags.js'

export { HELP_ROOT, type HelpNode }

export function isHelpToken(value: string | undefined): boolean {
  return value === '--help' || value === '-h' || value === 'help'
}

/**
 * 顶层节点的别名等价于同名子命令：`autobrowser exit` 与 `autobrowser close` 同义，
 * `autobrowser attach` 与 `autobrowser session attach` 同义。帮助解析要能走到别名对应的节点，
 * 否则 agent 拿到的是 “未知的命令路径”。
 */
function findChildByNameOrAlias(node: HelpNode, part: string): HelpNode | undefined {
  const children = node.children ?? []
  return (
    children.find((child) => child.name === part) ??
    children.find((child) => child.aliases?.includes(part))
  )
}

function resolveHelpNode(
  node: HelpNode,
  pathParts: string[],
): { node: HelpNode; remainder: string[] } {
  let current = node
  let index = 0

  for (; index < pathParts.length; index += 1) {
    // 循环条件保证下标的元素存在
    const next = findChildByNameOrAlias(current, pathParts[index]!)
    if (!next) {
      break
    }
    current = next
  }

  return {
    node: current,
    remainder: pathParts.slice(index),
  }
}

const ONLY_BEFORE_COMMAND_FLAGS = new Set(
  CLI_FLAG_SPECS.filter((spec) => spec.onlyBeforeCommand).map((spec) => spec.name),
)

function optionTokens(source: string): string[] {
  return source.match(/--[a-z0-9-]+/gi) ?? []
}

/** 从命令实际展示的 usage/options 提取候选，避免纠错表与帮助文本各自漂移。 */
export function getCommandOptionCandidates(pathParts: string[]): string[] {
  const { node } = resolveHelpNode(HELP_ROOT, pathParts)
  // onlyBeforeCommand 的全局 flag 只在命令名之前被解析器消费：留在候选表里会让
  // 命令名之后的同名报错又建议用户写同一个 flag（如 tab list 后的 --workspace）。
  const rootCandidates = [...ROOT_HELP_FLAGS, ...(HELP_ROOT.options ?? [])]
    .flatMap(optionTokens)
    .filter((flag) => !ONLY_BEFORE_COMMAND_FLAGS.has(flag.toLowerCase()))
  // 节点自己的 usage/options 不过滤：storage 等命令确实把 --session 当作自己的选项。
  const nodeCandidates = [node.usage, ...(node.options ?? [])].flatMap(optionTokens)
  return [...new Set([...rootCandidates, ...nodeCandidates])]
}

function renderHelp(node: HelpNode, isRoot = false): string {
  const lines: string[] = []
  const newline = '\n'

  lines.push(node.name)
  lines.push('')
  lines.push(node.summary)
  lines.push('')
  lines.push('用法：')
  lines.push(`  ${node.usage}`)

  if (isRoot) {
    lines.push('')
    lines.push('全局选项：')
    for (const flag of ROOT_HELP_FLAGS) {
      lines.push(`  ${flag}`)
    }
  }

  if (!isRoot && node.options && node.options.length > 0) {
    lines.push('')
    lines.push('选项：')
    for (const option of node.options) {
      lines.push(`  ${option}`)
    }
  }

  if (node.children && node.children.length > 0) {
    lines.push('')
    lines.push('命令：')
    for (const child of node.children) {
      lines.push(`  ${child.name.padEnd(18)} ${child.summary}`)
      lines.push(`    ${child.usage}`)
    }
  }

  if (node.aliases && node.aliases.length > 0) {
    lines.push('')
    lines.push('别名：')
    lines.push(`  ${node.aliases.join(', ')}`)
  }

  return `${lines.join(newline)}${newline}`
}

export function printHelp(pathParts: string[] = []): string {
  const { node, remainder } = resolveHelpNode(HELP_ROOT, pathParts)
  const rendered = renderHelp(node, node === HELP_ROOT)
  if (remainder.length === 0) {
    return rendered
  }

  const candidates = didYouMeanCommand(remainder[0] ?? '', topLevelCommandNames())
  const hint = candidates.length > 0 ? ` 是否想用：${candidates.join(', ')}？` : ''
  return `${rendered}未知的命令路径：${remainder.join(' ')}。${hint}\r\n`
}

/** 顶层命令名（含别名），用于给写错的命令路径提供纠错候选。 */
function topLevelCommandNames(): string[] {
  const names: string[] = []
  for (const child of HELP_ROOT.children ?? []) {
    names.push(child.name)
    names.push(...(child.aliases ?? []))
  }
  return names
}
