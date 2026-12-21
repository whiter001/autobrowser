import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import {
  buildScopedPageExpression,
  createPageInputContext,
} from '../extension/background/page-input-context.js'
import { getPageContextHelpersSource } from '../extension/background/page-script-sources.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type { EvaluateInTabContext } from '../extension/background/types.js'
import { stub } from './test-doubles.js'

const PROJECT_ROOT = path.resolve(import.meta.dir, '..')
const SCAN_ROOTS = ['extension', 'src']
/** 命中数下限：扫描器本身退化时（比如误判成没有插值）会让这条断言失败，而不是静默放过。 */
const MIN_INJECTION_SITES = 20

/** 在同一个全局作用域里连续求值两次，返回两次的结果。 */
function evaluateTwice(expression: string): unknown[] {
  const context = vm.createContext({})
  return [vm.runInContext(expression, context), vm.runInContext(expression, context)]
}

interface HelperInjection {
  file: string
  line: number
  /** 插值所在模板文本的花括号深度：0 表示落在页面脚本的顶层。 */
  depth: number
}

/** 上一个有效字符决定斜杠是正则字面量还是除号。 */
const REGEX_PRECEDING_CHARS = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '^',
  '~',
  '<',
  '>',
])

/** 关键字后面出现的斜杠一定是正则字面量。 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/** 跳过引号字符串（含转义），返回结束引号之后的位置。 */
function skipQuoted(source: string, start: number, quote: string): number {
  let index = start + 1
  while (index < source.length) {
    const char = source[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === quote) return index + 1
    index += 1
  }
  return index
}

/** 跳过正则字面量（含字符类与转义），返回结尾斜杠之后的位置。 */
function skipRegex(source: string, start: number): number {
  let index = start + 1
  let inCharacterClass = false
  while (index < source.length) {
    const char = source[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '[') inCharacterClass = true
    else if (char === ']') inCharacterClass = false
    else if (char === '/' && !inCharacterClass) return index + 1
    else if (char === '\n') return index
    index += 1
  }
  return index
}

/**
 * 跳过一段插值代码（美元符号加左花括号，到匹配的右花括号为止），返回匹配右花括号的位置。
 * 插值内部可能再出现字符串、模板字符串、正则与嵌套花括号，都要正确跳过。
 */
function findInterpolationEnd(source: string, start: number): number {
  let index = start
  let braces = 1
  let lastSignificant = ''
  let lastWord = ''
  while (index < source.length && braces > 0) {
    const char = source[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === "'" || char === '"') {
      index = skipQuoted(source, index, char)
      lastSignificant = '"'
      lastWord = ''
      continue
    }
    if (char === '`') {
      index = skipTemplateLiteral(source, index)
      lastSignificant = '"'
      lastWord = ''
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index)
      index = newline === -1 ? source.length : newline + 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      continue
    }
    if (char === '/' && isRegexStart(lastSignificant, lastWord)) {
      index = skipRegex(source, index)
      lastSignificant = '/'
      lastWord = ''
      continue
    }
    if (char === '{') braces += 1
    else if (char === '}') braces -= 1
    if (!/\s/.test(char)) {
      lastSignificant = char
      lastWord = /[A-Za-z]/.test(char) ? lastWord + char : ''
    }
    index += 1
  }
  return index - 1
}

/** 斜杠是否开启正则字面量：看前一个有效字符或关键字。 */
function isRegexStart(lastSignificant: string, lastWord: string): boolean {
  if (lastSignificant === '') return true
  if (REGEX_PRECEDING_CHARS.has(lastSignificant)) return true
  return REGEX_PRECEDING_KEYWORDS.has(lastWord)
}

/** 跳过一段模板字符串（从反引号开始），返回结束反引号之后的位置。 */
function skipTemplateLiteral(source: string, start: number): number {
  let index = start + 1
  while (index < source.length) {
    const char = source[index]!
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '`') return index + 1
    if (char === '$' && source[index + 1] === '{') {
      index = findInterpolationEnd(source, index + 2) + 1
      continue
    }
    index += 1
  }
  return index
}

/**
 * 扫出文件里所有 helper 源码插值点，并给出它所处的花括号深度。
 *
 * 深度只统计模板文本里的花括号：插值自身的花括号属于构建期代码，不计入。
 * 模板文本是要在页面里跑的代码，所以其中的字符串、注释、正则字面量里的花括号都不算嵌套，
 * 必须跳过，否则深度会被带偏（把顶层注入误判成有包裹）。
 *
 * 深度大于 0 表示插值落在某个块或函数体里 —— 这正是 helper 源码的 const 声明
 * 不会进入页面全局词法环境的必要条件；深度为 0 就是顶层注入，必须报错。
 */
function scanHelperInjections(source: string, file: string): HelperInjection[] {
  const found: HelperInjection[] = []
  let index = 0
  let inTemplate = false
  let depth = 0
  let lastSignificant = ''
  let lastWord = ''
  const templateStack: number[] = []
  while (index < source.length) {
    const char = source[index]!
    if (inTemplate) {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        inTemplate = false
        depth = templateStack.pop() ?? 0
        lastSignificant = '"'
        lastWord = ''
        index += 1
        continue
      }
      if (char === '$' && source[index + 1] === '{') {
        const end = findInterpolationEnd(source, index + 2)
        const inner = source.slice(index + 2, end)
        if (/\b(?:[A-Za-z_$][\w$]*_SOURCE|get[A-Za-z0-9_$]+Source)\b/.test(inner)) {
          found.push({ file, line: source.slice(0, index).split('\n').length, depth })
        }
        index = end + 1
        continue
      }
      if (char === '/' && source[index + 1] === '/') {
        const newline = source.indexOf('\n', index)
        index = newline === -1 ? source.length : newline + 1
        continue
      }
      if (char === '/' && source[index + 1] === '*') {
        const end = source.indexOf('*/', index + 2)
        index = end === -1 ? source.length : end + 2
        continue
      }
      if (char === '/' && isRegexStart(lastSignificant, lastWord)) {
        index = skipRegex(source, index)
        lastSignificant = '/'
        lastWord = ''
        continue
      }
      if (char === "'" || char === '"') {
        index = skipQuoted(source, index, char)
        lastSignificant = '"'
        lastWord = ''
        continue
      }
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      if (!/\s/.test(char)) {
        lastSignificant = char
        lastWord = /[A-Za-z]/.test(char) ? lastWord + char : ''
      }
      index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index)
      index = newline === -1 ? source.length : newline + 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      continue
    }
    if (char === '/' && isRegexStart(lastSignificant, lastWord)) {
      index = skipRegex(source, index)
      lastSignificant = '/'
      lastWord = ''
      continue
    }
    if (char === "'" || char === '"') {
      index = skipQuoted(source, index, char)
      lastSignificant = '"'
      lastWord = ''
      continue
    }
    if (char === '`') {
      inTemplate = true
      templateStack.push(depth)
      depth = 0
      lastSignificant = '"'
      lastWord = ''
      index += 1
      continue
    }
    if (!/\s/.test(char)) {
      lastSignificant = char
      lastWord = /[A-Za-z]/.test(char) ? lastWord + char : ''
    }
    index += 1
  }
  return found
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

describe('页面 helper 注入作用域', () => {
  test('同一页面重复求值不会因为顶层 const 重复声明而失败', () => {
    expect(evaluateTwice(buildScopedPageExpression('(() => 1)()'))).toEqual([1, 1])
  })

  test('旧的顶层拼接方式在同一环境里会复现重复声明', () => {
    // 固定测试前提：顶层 const 第二次声明确实会失败，与浏览器全局词法环境一致
    const legacy = `${getPageContextHelpersSource()}\n(() => 1)()`
    const context = vm.createContext({})
    expect(vm.runInContext(legacy, context)).toBe(1)
    expect(() => vm.runInContext(legacy, context)).toThrow()
  })

  test('helper 声明不落到页面全局', () => {
    const context = vm.createContext({})
    vm.runInContext(buildScopedPageExpression('1'), context)
    expect(vm.runInContext('typeof globalThis.collapseWhitespace', context)).toBe('undefined')
    expect(vm.runInContext('typeof collapseWhitespace', context)).toBe('undefined')
  })

  test('helper 对页面表达式可见', () => {
    const expression = buildScopedPageExpression('collapseWhitespace("  a   b ")')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe('a b')
  })

  test('语句列表可以原样包进去，完成值不变', () => {
    const expression = buildScopedPageExpression('const total = 1 + 2; total * 2')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe(6)
  })

  test('尾部多一个分号不会改变完成值', () => {
    const expression = buildScopedPageExpression('(() => 1)();')
    expect(vm.runInContext(expression, vm.createContext({}))).toBe(1)
  })

  test('真实装配路径把表达式包进块作用域', async () => {
    let expression = ''
    const context = createPageInputContext(
      stub<PageInputDependencies>({
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, source: string) => {
            expression = source
            return { value: null }
          },
        ),
      }),
    )
    await context.evaluateInTabContext(1, '(() => 1)()')
    expect(expression.startsWith('{\n')).toBe(true)
    expect(expression.endsWith('\n}')).toBe(true)
    // helper 必须在用户表达式之前，块才是真的把它包住了
    expect(expression.indexOf(getPageContextHelpersSource())).toBeLessThan(
      expression.indexOf('(() => 1)()'),
    )
  })

  test('守卫能识破顶层注入', () => {
    const topLevel = ['const a = `(() => {})();', '${PAGE_CONTEXT_HELPERS_SOURCE}', '`'].join('\n')
    expect(scanHelperInjections(topLevel, 'x.ts')[0]?.depth).toBe(0)
    const scoped = ['const b = `(() => {', '${PAGE_CONTEXT_HELPERS_SOURCE}', '})()`'].join('\n')
    expect(scanHelperInjections(scoped, 'x.ts')[0]?.depth).toBe(1)
  })

  test('守卫不被字符串、注释与正则里的花括号带偏', () => {
    const cases = [
      ['const c = `const s = "{";\n${PAGE_CONTEXT_HELPERS_SOURCE}`', 0],
      ['const d = `// {\n${PAGE_CONTEXT_HELPERS_SOURCE}`', 0],
      ['const e = `const re = /[\'"]/g;\n${PAGE_CONTEXT_HELPERS_SOURCE}`', 0],
      ['const f = `{ const s = "}";\n${PAGE_CONTEXT_HELPERS_SOURCE}`', 1],
    ] as const
    for (const [source, expected] of cases) {
      expect(scanHelperInjections(source, 'x.ts')[0]?.depth).toBe(expected)
    }
  })

  test('helper 注入点必须落在块或函数作用域内', async () => {
    const failures: string[] = []
    let total = 0
    for (const root of SCAN_ROOTS) {
      for (const file of await collectSourceFiles(path.join(PROJECT_ROOT, root))) {
        const source = await readFile(file, 'utf8')
        for (const injection of scanHelperInjections(source, path.relative(PROJECT_ROOT, file))) {
          total += 1
          if (injection.depth > 0) continue
          failures.push(`${injection.file}:${injection.line}`)
        }
      }
    }
    expect(failures).toEqual([])
    // 扫描器退化时命中数会掉到 0，必须显式失败而不是静默放过
    expect(total).toBeGreaterThanOrEqual(MIN_INJECTION_SITES)
  })
})
