import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { collectDocumentationPathIssues } from '../scripts/lib/docs-paths'
import { collectReleaseIssues, formatReleaseIssue } from '../scripts/verify-release'

describe('release verification', () => {
  test('current repository passes all release checks', async () => {
    expect(await collectReleaseIssues()).toEqual([])
  }, 60_000)

  test('documentation path check reports the doc file and line for a missing path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-docs-paths-'))
    try {
      await mkdir(path.join(dir, 'src', 'core', 'commands'), { recursive: true })
      await writeFile(path.join(dir, 'src', 'core', 'commands', 'help-tree.ts'), '', 'utf8')
      await writeFile(path.join(dir, 'src', 'core', 'commands', 'schema.ts'), '', 'utf8')
      await writeFile(
        path.join(dir, 'README.md'),
        '# probe\n\n完整命令树以 `autobrowser help`、[help](src/core/commands/help-tree.ts) 和 `src/core/commands/schema.ts` 为准。\n引用不存在的 `src/core/missing-file.ts`。\n',
        'utf8',
      )
      const issues = await collectDocumentationPathIssues(dir)
      expect(issues.map((issue) => `${issue.file}:${issue.line}`)).not.toContain('README.md:3')
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ file: 'README.md', line: 4 })
      expect(issues[0]!.message).toContain('src/core/missing-file.ts')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('release issue formatting keeps file:line and the concrete mismatch', () => {
    expect(
      formatReleaseIssue({
        location: 'extension/background/page-script-sources.generated.ts:6',
        message: '第 6 行与重新生成结果不一致',
      }),
    ).toBe('extension/background/page-script-sources.generated.ts:6: 第 6 行与重新生成结果不一致')
  })
})
