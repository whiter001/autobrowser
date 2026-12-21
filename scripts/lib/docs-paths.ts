import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * 文档里的源码路径校验。
 *
 * README/AGENTS/技能文档里的路径写错不会让构建或类型检查报错，却会把后续维护者
 * 引到已迁移或根本不存在的文件；这里只做一件事：把文档里明确写成仓库路径的
 * token 解析出来并确认文件仍在，失败时给出文件与行号。
 */
export interface DocumentationPathIssue {
  file: string
  line: number
  message: string
}

const ROOT_DOCS = ['README.md', 'AGENTS.md'] as const
const REPO_PATH_PREFIXES = [
  'src/',
  'extension/',
  'scripts/',
  'test/',
  '.agents/',
  'chrome/',
  'dist/',
  'launchers/',
] as const
/**
 * dist/、chrome/、launchers/ 是 build 产物目录（被 .gitignore 忽略），干净 checkout
 * 里可能尚不存在；文档提到它们是在描述构建输出，不是指向源码文件，故跳过存在性检查。
 */
const BUILD_OUTPUT_PREFIXES = ['dist/', 'chrome/', 'launchers/'] as const
const FILE_LIKE = /\.(?:ts|tsx|mjs|js|json|md|ps1|html)$/
const IGNORED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'chrome', 'launchers', 'tmp'])

async function collectMarkdownFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [...ROOT_DOCS].filter((file) => existsSync(path.join(rootDir, file)))
  const agentsDir = path.join(rootDir, '.agents')
  if (!existsSync(agentsDir)) return files
  const walk = async (relativeDir: string): Promise<void> => {
    const entries = await readdir(path.join(rootDir, relativeDir), { withFileTypes: true })
    for (const entry of entries) {
      const relativePath = path.posix.join(relativeDir, entry.name)
      if (entry.isDirectory()) {
        await walk(relativePath)
      } else if (entry.name.endsWith('.md')) {
        files.push(relativePath)
      }
    }
  }
  await walk('.agents')
  return files
}

async function collectRepositoryFiles(rootDir: string): Promise<string[]> {
  const files: string[] = []
  const walk = async (relativeDir: string): Promise<void> => {
    const entries = await readdir(path.join(rootDir, relativeDir), { withFileTypes: true })
    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue
      const relativePath = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name
      if (entry.isDirectory()) await walk(relativePath)
      else files.push(relativePath)
    }
  }
  await walk('')
  return files
}

interface DocumentToken {
  token: string
  line: number
}

/** 提取行内代码与 Markdown 链接目标里的路径 token。 */
function extractDocumentTokens(text: string): DocumentToken[] {
  const tokens: DocumentToken[] = []
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      tokens.push({ token: match[1]!.trim(), line: index + 1 })
    }
    for (const match of line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      tokens.push({ token: match[1]!.trim(), line: index + 1 })
    }
  }
  return tokens
}

function normalizePathToken(token: string): string {
  return token
    .replace(/^\.\//, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
}

function isBuildOutputPath(token: string): boolean {
  return BUILD_OUTPUT_PREFIXES.some((prefix) => token.startsWith(prefix))
}

function tokenIsCheckedRepoPath(token: string): boolean {
  if (!token || /\s/.test(token) || token.includes('*') || token.includes('://')) return false
  if (token.includes('<') || token.includes('>') || token.includes('[')) return false
  if (token.startsWith('~') || token.startsWith('/')) return false
  return REPO_PATH_PREFIXES.some((prefix) => token.startsWith(prefix))
}

function isBareFileReference(token: string): boolean {
  if (!token || /\s/.test(token) || token.includes('://') || token.includes('*')) return false
  if (token.includes('<') || token.includes('>') || token.includes('[')) return false
  if (token.startsWith('~') || token.startsWith('/') || token.startsWith('.')) return false
  return FILE_LIKE.test(token)
}

async function collectCommandTreePointerIssues(rootDir: string): Promise<DocumentationPathIssue[]> {
  const readmePath = path.join(rootDir, 'README.md')
  if (!existsSync(readmePath)) return []
  const issues: DocumentationPathIssue[] = []
  // 命令树内容已经从 src/cli/help.ts 迁到 schema.ts + help-tree.ts；文件仍在所以
  // 普通存在性检查看不出来，这里额外锁住 README 的指向不再退回渲染层。
  const expectedPointers = ['src/core/commands/help-tree.ts', 'src/core/commands/schema.ts']
  const content = await readFile(readmePath, 'utf8')
  for (const [index, line] of content.split('\n').entries()) {
    if (!line.includes('完整命令树')) continue
    const missing = expectedPointers.filter((pointer) => !line.includes(pointer))
    if (missing.length > 0) {
      issues.push({
        file: 'README.md',
        line: index + 1,
        message:
          `命令树指向已过期：文档写 "${line.trim()}"；` +
          `当前实现位于 ${expectedPointers.join('、')}（缺少 ${missing.join('、')}）`,
      })
    }
  }
  return issues
}

export async function collectDocumentationPathIssues(
  rootDir: string,
): Promise<DocumentationPathIssue[]> {
  const issues: DocumentationPathIssue[] = []
  const repositoryFiles = await collectRepositoryFiles(rootDir)
  const repositoryFileSet = new Set(repositoryFiles)
  const markdownFiles = await collectMarkdownFiles(rootDir)
  for (const file of markdownFiles) {
    const content = await readFile(path.join(rootDir, file), 'utf8')
    for (const { token: rawToken, line } of extractDocumentTokens(content)) {
      const token = normalizePathToken(rawToken)
      if (!token) continue
      if (tokenIsCheckedRepoPath(token)) {
        if (isBuildOutputPath(token)) continue
        if (!existsSync(path.join(rootDir, token))) {
          issues.push({
            file,
            line,
            message: `文档引用的路径不存在：${rawToken}（文档指向已失效或文件已迁移）`,
          })
        }
        continue
      }
      if (!isBareFileReference(rawToken)) continue
      const found =
        repositoryFileSet.has(rawToken) ||
        repositoryFiles.some((candidate) => candidate.endsWith(`/${rawToken}`))
      if (!found) {
        issues.push({
          file,
          line,
          message: `文档引用的文件不存在：${rawToken}（文档指向已失效或文件已迁移）`,
        })
      }
    }
  }
  issues.push(...(await collectCommandTreePointerIssues(rootDir)))
  return issues
}
