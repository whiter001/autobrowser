import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PAGE_SCRIPT_BUILD_TARGETS } from './lib/page-scripts.js'

const rootDir = path.resolve(import.meta.dir, '..')

/** 生成物与重新编译结果的差异定位；`--check` 与发布前校验共用同一套报错。 */
export interface PageScriptStaleness {
  file: string
  line: number
  expected: string | null
  actual: string | null
  missing: boolean
}

function previewLine(value: string | null): string {
  if (value === null) return '<EOF>'
  const line = value.endsWith('\r') ? value.slice(0, -1) : value
  return line.length > 120 ? `${line.slice(0, 120)}...` : line
}

/**
 * 逐行找第一处不一致：只报「文件不最新」会让人在几百 KB 的生成常量里盲找，
 * 报出首个差异行和期望/实际片段才能直接定位是哪个 helper 的构建结果漂了。
 */
function firstDifferentLine(
  expected: string,
  actual: string,
): { line: number; expected: string | null; actual: string | null } {
  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const max = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < max; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return {
        line: index + 1,
        expected: expectedLines[index] ?? null,
        actual: actualLines[index] ?? null,
      }
    }
  }
  return { line: 1, expected: expectedLines[0] ?? null, actual: actualLines[0] ?? null }
}

export function describePageScriptStaleness(issue: PageScriptStaleness): string {
  if (issue.missing) {
    return `生成文件缺失，运行 "bun run build:page-scripts" 重新生成`
  }
  return (
    `第 ${issue.line} 行与重新生成结果不一致（期望 ${JSON.stringify(previewLine(issue.expected))}，` +
    `实际 ${JSON.stringify(previewLine(issue.actual))}）；运行 "bun run build:page-scripts" 重新生成`
  )
}

export async function inspectPageScripts(
  targetRootDir: string = rootDir,
): Promise<PageScriptStaleness[]> {
  const issues: PageScriptStaleness[] = []
  for (const target of PAGE_SCRIPT_BUILD_TARGETS) {
    const expectedContent = await target.buildSource(targetRootDir)
    let existing: string | null = null
    try {
      existing = await readFile(path.join(targetRootDir, target.file), 'utf8')
    } catch {
      existing = null
    }
    if (existing === null) {
      issues.push({ file: target.file, line: 1, expected: null, actual: null, missing: true })
      continue
    }
    if (existing !== expectedContent) {
      const diff = firstDifferentLine(expectedContent, existing)
      issues.push({
        file: target.file,
        line: diff.line,
        expected: diff.expected,
        actual: diff.actual,
        missing: false,
      })
    }
  }
  return issues
}

export async function writePageScripts(targetRootDir: string = rootDir): Promise<void> {
  for (const target of PAGE_SCRIPT_BUILD_TARGETS) {
    const content = await target.buildSource(targetRootDir)
    await writeFile(path.join(targetRootDir, target.file), content, 'utf8')
    console.log(`generated ${target.file}`)
  }
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check')
  if (checkOnly) {
    const issues = await inspectPageScripts(rootDir)
    if (issues.length > 0) {
      for (const issue of issues) {
        console.error(`${issue.file}:${issue.line} ${describePageScriptStaleness(issue)}`)
      }
      process.exitCode = 1
    } else {
      for (const target of PAGE_SCRIPT_BUILD_TARGETS) {
        console.log(`${target.file} is up to date`)
      }
    }
  } else {
    await writePageScripts(rootDir)
  }
}

if (import.meta.main) {
  await main()
}
