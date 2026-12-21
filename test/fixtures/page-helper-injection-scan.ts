import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** 源码里 getXxxSource() 的一次调用点（相对仓库根的文件、行号、字符偏移与访问器名）。 */
export interface HelperAccessorCall {
  file: string
  line: number
  accessor: string
  /** 调用点在整份文件文本里的字符偏移，用于回溯模板字符串与花括号深度 */
  position: number
}

/** 注入点 + 模板文本内花括号深度；depth 为 null 表示调用点前没有未闭合的模板字符串 */
export interface HelperInjectionSite extends HelperAccessorCall {
  templateStart: number
  depth: number | null
  /** 模板起点到调用点的前若干字符（换行转义），用于失败时定位 */
  templateSnippet: string
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim()
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  )
}

async function collectSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(full)))
      continue
    }
    if (entry.name.endsWith('.ts') && !entry.name.endsWith('.generated.ts')) files.push(full)
  }
  return files
}

/**
 * 找出 getXxxSource() 的调用点（不是定义），跳过注释行与访问器定义行。
 * 只做调用点识别，不解析 JS 模板文本，因此注释里提到访问器名不会误报。
 */
export async function collectHelperAccessorCalls(rootDir: string): Promise<HelperAccessorCall[]> {
  const files = [
    ...(await collectSourceFiles(path.join(rootDir, 'extension'))),
    ...(await collectSourceFiles(path.join(rootDir, 'src'))),
  ]
  const calls: HelperAccessorCall[] = []
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    const relative = path.relative(rootDir, file).split(path.sep).join('/')
    const lines = text.split('\n')
    let offset = 0
    for (const [index, line] of lines.entries()) {
      if (!isCommentLine(line)) {
        const pattern = /\b(get[A-Za-z0-9_$]+Source)\s*\(/g
        let match: RegExpExecArray | null
        while ((match = pattern.exec(line))) {
          const accessor = match[1]!
          if (line.includes(`function ${accessor}(`) || line.includes(`function ${accessor} (`)) {
            continue
          }
          calls.push({
            file: relative,
            line: index + 1,
            accessor,
            position: offset + match.index,
          })
        }
      }
      offset += line.length + 1
    }
  }
  return calls
}

/**
 * 向前找最近的未闭合模板字符串起点：统计调用点之前的反引号奇偶即可。
 * 返回 -1 表示调用点不在模板字符串里。
 */
export function findTemplateStart(text: string, callPosition: number): number {
  let backticks = 0
  let lastBacktick = -1
  for (let index = 0; index < callPosition; index += 1) {
    const char = text[index]!
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '`') {
      backticks += 1
      lastBacktick = index
    }
  }
  return backticks % 2 === 1 ? lastBacktick : -1
}

/**
 * 从模板起点到调用点统计模板文本内的 `{` / `}` 净深度。
 *
 * `${...}` 插值的定界花括号不属于模板文本：完整插值（含闭合 `}`）净贡献为 0，直接跳过；
 * 包含调用点的那个未闭合插值同样不贡献深度 —— 否则顶层裸拼 `${helper}` 会因为 `${` 的 `{`
 * 被误判成深度 1，守卫就失效了。插值内部字符串字面量里的花括号属于已知噪声，这里不处理：
 * 旧完整词法扫描器的复杂度正来自这些边界，当前所有注入点模板文本里也没有这种噪声掩盖裸拼。
 */
export function templateBraceDepth(
  text: string,
  templateStart: number,
  callPosition: number,
): number | null {
  let depth = 0
  let index = templateStart + 1
  while (index < callPosition) {
    const char = text[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '`') return null
    if (char === '$' && text[index + 1] === '{') {
      let cursor = index + 2
      let braces = 1
      let quote: string | null = null
      while (cursor < callPosition && braces > 0) {
        const inner = text[cursor]!
        if (inner === '\\') {
          cursor += 2
          continue
        }
        if (quote) {
          if (inner === quote) quote = null
          cursor += 1
          continue
        }
        if (inner === '"' || inner === "'" || inner === '`') {
          quote = inner
          cursor += 1
          continue
        }
        if (inner === '{') braces += 1
        else if (inner === '}') braces -= 1
        cursor += 1
      }
      if (braces === 0) {
        index = cursor
        continue
      }
      // 调用点就在这个未闭合插值里：插值表达式不贡献模板文本的块深度
      break
    }
    if (char === '{') depth += 1
    else if (char === '}') depth -= 1
    index += 1
  }
  return depth
}

/** 收集所有调用点并计算其模板文本内花括号深度（供白名单与深度检查共用）。 */
export async function collectHelperInjectionSites(rootDir: string): Promise<HelperInjectionSite[]> {
  const calls = await collectHelperAccessorCalls(rootDir)
  const texts = new Map<string, string>()
  const sites: HelperInjectionSite[] = []
  for (const call of calls) {
    let text = texts.get(call.file)
    if (text === undefined) {
      text = await readFile(path.join(rootDir, call.file), 'utf8')
      texts.set(call.file, text)
    }
    const templateStart = findTemplateStart(text, call.position)
    const depth = templateStart >= 0 ? templateBraceDepth(text, templateStart, call.position) : null
    const templateSnippet =
      templateStart >= 0
        ? text
            .slice(templateStart, Math.min(call.position, templateStart + 120))
            .replace(/\n/g, '\\n')
        : ''
    sites.push({ ...call, templateStart, depth, templateSnippet })
  }
  return sites
}
