import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

interface ImportReference {
  specifier: string
  typeOnly: boolean
}

async function listTsFiles(dirRel: string): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(path.join(ROOT_DIR, dirRel), { withFileTypes: true })
  for (const entry of entries) {
    const rel = path.posix.join(dirRel, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(rel)))
    } else if (entry.name.endsWith('.ts')) {
      files.push(rel)
    }
  }
  return files.sort()
}

function extractImports(source: string): ImportReference[] {
  const imports: ImportReference[] = []
  const patterns: Array<{ regex: RegExp; typeGroup: number; specGroup: number }> = [
    {
      regex: /(?:import|export)\s+(type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g,
      typeGroup: 1,
      specGroup: 2,
    },
    { regex: /(?:^|\n)\s*import\s+(type\s+)?['"]([^'"]+)['"]/g, typeGroup: 1, specGroup: 2 },
    { regex: /import\(\s*['"]([^'"]+)['"]\s*\)/g, typeGroup: 0, specGroup: 1 },
  ]
  for (const { regex, typeGroup, specGroup } of patterns) {
    for (const match of source.matchAll(regex)) {
      imports.push({
        specifier: match[specGroup]!,
        typeOnly: Boolean(typeGroup > 0 && match[typeGroup]),
      })
    }
  }
  return imports
}

function resolveRelative(fromRel: string, specifier: string): string | null {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier))
  const candidates = [base]
  if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`)
  return candidates.find((candidate) => existsSync(path.join(ROOT_DIR, candidate))) ?? null
}

/**
 * 扩展依赖链禁止到达的模块：帮助树、帮助 flag 文案，以及会把它们拖进来的兼容门面。
 * 这是源码级守卫，不依赖 chrome/background.js 构建产物，CI 里任何阶段都能跑。
 */
const EXTENSION_FORBIDDEN_IMPORTS = [
  'src/core/commands/help-tree.ts',
  'src/core/commands/help-flags.ts',
  'src/core/cli-flags.ts',
  'src/core/command-definitions.ts',
] as const

/** 从入口目录出发，沿相对 import 图收集所有可达的仓库源码文件。 */
async function collectReachableFiles(entryDir: string): Promise<Set<string>> {
  const reachable = new Set<string>()
  const queue = await listTsFiles(entryDir)
  while (queue.length > 0) {
    const file = queue.pop()
    if (file === undefined || reachable.has(file)) continue
    reachable.add(file)
    const source = await readFile(path.join(ROOT_DIR, file), 'utf8')
    for (const { specifier } of extractImports(source)) {
      if (!specifier.startsWith('.')) continue
      const resolved = resolveRelative(file, specifier)
      if (resolved !== null && !reachable.has(resolved)) queue.push(resolved)
    }
  }
  return reachable
}

async function collectImportGraph(dirRel: string): Promise<Map<string, string[]>> {
  const files = await listTsFiles(dirRel)
  const fileSet = new Set(files)
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const source = await readFile(path.join(ROOT_DIR, file), 'utf8')
    const dependencies: string[] = []
    for (const { specifier } of extractImports(source)) {
      if (!specifier.startsWith('.')) continue
      const resolved = resolveRelative(file, specifier)
      if (resolved && fileSet.has(resolved)) dependencies.push(resolved)
    }
    graph.set(file, dependencies)
  }
  return graph
}

function findImportCycle(graph: Map<string, string[]>): string[] | null {
  const visited = new Set<string>()
  const onPath = new Set<string>()
  const pathStack: string[] = []

  const visit = (file: string): string[] | null => {
    visited.add(file)
    onPath.add(file)
    pathStack.push(file)
    for (const dependency of graph.get(file) ?? []) {
      if (onPath.has(dependency)) {
        const cycleStart = pathStack.indexOf(dependency)
        return [...pathStack.slice(cycleStart), dependency]
      }
      if (!visited.has(dependency)) {
        const cycle = visit(dependency)
        if (cycle) return cycle
      }
    }
    pathStack.pop()
    onPath.delete(file)
    return null
  }

  for (const file of graph.keys()) {
    if (visited.has(file)) continue
    const cycle = visit(file)
    if (cycle) return cycle
  }
  return null
}

async function collectBoundaryViolations(
  fromDir: string,
  allowedPrefixes: readonly string[],
  options: { allowNodeBuiltins?: boolean } = {},
): Promise<string[]> {
  const violations: string[] = []
  for (const file of await listTsFiles(fromDir)) {
    const source = await readFile(path.join(ROOT_DIR, file), 'utf8')
    for (const { specifier } of extractImports(source)) {
      if (!specifier.startsWith('.')) {
        if (!options.allowNodeBuiltins && /^(?:node:|bun(?::|$))/.test(specifier)) {
          violations.push(`${file} imports ${specifier}`)
        }
        continue
      }
      const resolved = resolveRelative(file, specifier)
      if (!resolved) {
        violations.push(`${file} has unresolved import ${specifier}`)
        continue
      }
      if (!allowedPrefixes.some((prefix) => resolved.startsWith(prefix))) {
        violations.push(`${file} imports ${resolved}`)
      }
    }
  }
  return violations
}

describe('module boundaries', () => {
  test('src/core only contains isomorphic modules with no Node or Bun imports', async () => {
    const violations = await collectBoundaryViolations('src/core', ['src/core/'])
    expect(violations).toEqual([])
  })

  test('extension code only imports extension files and src/core', async () => {
    const violations = await collectBoundaryViolations('extension', ['extension/', 'src/core/'])
    expect(violations).toEqual([])
  })

  test('src/node only imports src/node and src/core', async () => {
    const violations = await collectBoundaryViolations('src/node', ['src/node/', 'src/core/'], {
      allowNodeBuiltins: true,
    })
    expect(violations).toEqual([])
  })

  test('extension/background modules have no import cycles', async () => {
    const graph = await collectImportGraph('extension/background')
    const cycle = findImportCycle(graph)
    expect(cycle === null ? null : cycle.join(' -> ')).toBeNull()
  })

  test('extension import graph never reaches CLI help modules or command-definitions facade', async () => {
    const reachable = await collectReachableFiles('extension')
    // 防呆：禁止清单里的模块必须真实存在，避免路径写错后守卫静默失效。
    for (const file of EXTENSION_FORBIDDEN_IMPORTS) {
      expect(existsSync(path.join(ROOT_DIR, file))).toBe(true)
    }
    const violations = EXTENSION_FORBIDDEN_IMPORTS.filter((file) => reachable.has(file))
    expect(violations).toEqual([])
  })
})
