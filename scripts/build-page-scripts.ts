import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { buildPageScriptsSource, PAGE_SCRIPT_SOURCES_FILE } from './lib/page-scripts.js'

const rootDir = path.resolve(import.meta.dir, '..')
const outputPath = path.join(rootDir, PAGE_SCRIPT_SOURCES_FILE)
const generated = await buildPageScriptsSource(rootDir)
const checkOnly = process.argv.includes('--check')

if (checkOnly) {
  let existing = ''
  try {
    existing = await readFile(outputPath, 'utf8')
  } catch {
    existing = ''
  }
  if (existing !== generated) {
    console.error(
      `${PAGE_SCRIPT_SOURCES_FILE} is out of date; run "bun run build:page-scripts" to regenerate it.`,
    )
    process.exitCode = 1
  } else {
    console.log(`${PAGE_SCRIPT_SOURCES_FILE} is up to date`)
  }
} else {
  await writeFile(outputPath, generated, 'utf8')
  console.log(`generated ${PAGE_SCRIPT_SOURCES_FILE}`)
}
