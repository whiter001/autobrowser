import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { HELP_ROOT } from '../src/cli/help.js'

const BUNDLE_PATH = path.resolve(import.meta.dir, '../chrome/background.js')

/**
 * 扩展 Service Worker 只需要命令 schema（能力判定/描述符），不需要 CLI 帮助文案。
 * 产物级断言防止以后有人把 help-tree / help-flags 重新接回扩展依赖链；
 * 源码级守卫在 test/module-boundaries.test.ts 始终执行，本文件在缺少 chrome/background.js 时 skip。
 * CI（.github/workflows/ci.yml）先跑 `bun run build` 再跑 `bun test`，因此 CI 里本断言也会真正执行。
 */
test.skipIf(!existsSync(BUNDLE_PATH))(
  'chrome/background.js 不包含 CLI 帮助文案与 HELP_ROOT.options 标志串',
  async () => {
    const bundle = await readFile(BUNDLE_PATH, 'utf8')

    expect(bundle).not.toContain('通过扩展控制')
    expect(bundle).not.toContain(HELP_ROOT.summary)
    expect(bundle).not.toContain('全局选项：')
    // 这两条是裸 flag / flag 占位串，扩展自身的错误建议里合法地也会出现
    // （如 "pass complex source with --file or --stdin"），不能作为帮助树泄漏的判据；
    // 其余带说明的选项行与所有其它 HELP_ROOT.options 行必须整体缺席。
    const extensionOwnFlagHints = new Set(['--stdin', '--file <path>'])
    for (const option of HELP_ROOT.options ?? []) {
      if (extensionOwnFlagHints.has(option)) continue
      expect(bundle).not.toContain(option)
    }
  },
)
