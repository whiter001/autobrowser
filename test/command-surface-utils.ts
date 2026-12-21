import { readFile } from 'node:fs/promises'

/** 命令面测试共用的文档读取与排序工具。 */
export function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort()
}

export async function readWorkspaceFile(relativePath: string): Promise<string> {
  return await readFile(new URL(`../${relativePath}`, import.meta.url), 'utf8')
}

/** agent 按需读取的 skill 命令参考文档；主 skill 文件只保留指向它的链接。 */
export const COMMANDS_REFERENCE_PATH = '.agents/skills/autobrowser/references/commands.md'

/** commands.md 常用命令段落中的一条命令路径（保留源文件行号用于可读报错）。 */
export interface CommandReferenceEntry {
  path: string
  /** 该路径所在的完整行内代码片段（用于同时提取同一用法里的选项） */
  span: string
  line: number
}

export interface CommandReferenceLine {
  line: number
  text: string
  entries: CommandReferenceEntry[]
}

function commandPathFromSpan(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-')) return null
  const path = trimmed.split(/[<[{]/)[0]!.trim().replace(/\s+/g, ' ')
  return path || null
}

/**
 * 逐行解析「常用命令」段落：命令路径、整行文本与行号一起返回。
 * 只读命令名不够校验选项/默认值；行号保证文档与实现不一致时能直接带到具体行。
 */
export function extractCommandListLines(markdown: string): CommandReferenceLine[] {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.trim() === '## 常用命令')
  if (start === -1) return []
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  const sectionEnd = end === -1 ? lines.length : end
  const result: CommandReferenceLine[] = []
  for (let index = start + 1; index < sectionEnd; index += 1) {
    const text = lines[index]!
    if (!text.trimStart().startsWith('- ')) continue
    const entries: CommandReferenceEntry[] = []
    for (const match of text.matchAll(/`([^`\n]+)`/g)) {
      const span = match[1]!.trim()
      const path = commandPathFromSpan(span)
      if (path) entries.push({ path, span, line: index + 1 })
    }
    if (entries.length > 0) result.push({ line: index + 1, text, entries })
  }
  return result
}

/** 从「常用命令」清单提取命令路径；参数与旗标不属于命令路径。 */
export function extractCommandListPaths(markdown: string): string[] {
  return uniqueSorted(
    extractCommandListLines(markdown).flatMap((line) => line.entries.map((entry) => entry.path)),
  )
}

/** 提取文本中出现的 CLI 选项名（--foo），用于和实现元数据比对。 */
export function extractDocumentedFlags(text: string): string[] {
  return uniqueSorted([...text.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)].map((match) => match[0]))
}
