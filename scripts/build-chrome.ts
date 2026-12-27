import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { EXTENSION_PUBLIC_KEY } from '../src/node/extension.js'
import { createBuildInfo, formatBuildVersionName, writeBuildInfoFile } from './lib/build-info.js'
import { buildPdfJsAssets } from './lib/pdfjs-assets.js'

const rootDir = process.cwd()
const extensionDir = path.join(rootDir, 'extension')
const outputDir = path.join(rootDir, 'chrome')

await rm(outputDir, { recursive: true, force: true })

const build = await Bun.build({
  entrypoints: [
    path.join(extensionDir, 'background.ts'),
    path.join(extensionDir, 'connect.ts'),
    path.join(extensionDir, 'options.ts'),
    path.join(extensionDir, 'offscreen-recorder.ts'),
    path.join(extensionDir, 'uninstall-page.ts'),
  ],
  outdir: outputDir,
  target: 'browser',
  // 扩展入口必须产出经典脚本：页面（options/connect/offscreen）用 <script src> 加载，
  // Service Worker 的 manifest 没声明 type:module，浏览器也按经典脚本解析。
  // 一旦入口带 export，产物会变成 ESM（末尾多出 export {}），经典脚本解析直接失败、
  // 整个入口静默不执行（例如 offscreen 录制器不再注册消息监听）。
  format: 'iife',
})

if (!build.success) {
  console.error(build.logs)
  process.exit(1)
}

const buildInfo = await createBuildInfo(rootDir)
await writeBuildInfoFile(outputDir, buildInfo)
await buildPdfJsAssets(outputDir, rootDir)

const manifestPath = path.join(outputDir, 'manifest.json')
const manifest = JSON.parse(
  await readFile(path.join(extensionDir, 'manifest.json'), 'utf8'),
) as Record<string, unknown>
manifest.key = EXTENSION_PUBLIC_KEY
// 数字 version 必须与 package.json 一致（Chrome 的版本比较依赖它），
// commit/buildTime 只能进展示用的 version_name。
manifest.version = buildInfo.version
manifest.version_name = formatBuildVersionName(
  buildInfo.version,
  buildInfo.buildTime,
  buildInfo.commit,
)
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
await copyFile(path.join(extensionDir, 'connect.html'), path.join(outputDir, 'connect.html'))
await copyFile(path.join(extensionDir, 'options.html'), path.join(outputDir, 'options.html'))
await copyFile(
  path.join(extensionDir, 'offscreen-recorder.html'),
  path.join(outputDir, 'offscreen-recorder.html'),
)
await copyFile(path.join(extensionDir, 'uninstall.html'), path.join(outputDir, 'uninstall.html'))
await mkdir(path.join(outputDir, 'icons'), { recursive: true })
await copyFile(
  path.join(extensionDir, 'icons/icon128.png'),
  path.join(outputDir, 'icons/icon128.png'),
)

console.log('Chrome extension built successfully to chrome/')
