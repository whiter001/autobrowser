import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { HELP_ROOT } from '../src/cli/help.js'

const BUNDLE_PATH = path.resolve(import.meta.dir, '../chrome/background.js')
const OFFSCREEN_SCRIPT_PATH = path.resolve(import.meta.dir, '../chrome/offscreen-recorder.js')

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

/**
 * 扩展入口产物必须是经典脚本：页面（options/connect/offscreen）用 <script src> 加载，
 * Service Worker 的 manifest 没声明 type: module，浏览器同样按经典脚本解析。
 * 入口一旦带 export，产物就会变成 ESM，经典脚本解析整体失败、入口静默不执行；
 * 实测后果是 offscreen 录制器不再注册消息监听，video 命令全部报
 * "Could not establish connection. Receiving end does not exist."。
 */
test.skipIf(!existsSync(OFFSCREEN_SCRIPT_PATH))(
  '扩展入口产物不含顶层 import/export，可按经典脚本加载',
  async () => {
    const scriptNames = [
      'background.js',
      'offscreen-recorder.js',
      'options.js',
      'connect.js',
      'uninstall-page.js',
    ]
    for (const name of scriptNames) {
      const scriptPath = path.resolve(import.meta.dir, '../chrome', name)
      if (!existsSync(scriptPath)) continue
      const script = await readFile(scriptPath, 'utf8')
      expect(script, name + ' 不能带顶层 export').not.toMatch(/^export\s/m)
      expect(script, name + ' 不能带顶层 import').not.toMatch(/^import\s/m)
    }
  },
)
