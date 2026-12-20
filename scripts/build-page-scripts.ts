import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  buildCorePageScriptsSource,
  buildPageScriptsSource,
  CORE_PAGE_SCRIPT_SOURCES_FILE,
  PAGE_SCRIPT_SOURCES_FILE,
} from './lib/page-scripts.js'

const rootDir = path.resolve(import.meta.dir, '..')
const targets = [
  { file: PAGE_SCRIPT_SOURCES_FILE, content: await buildPageScriptsSource(rootDir) },
  { file: CORE_PAGE_SCRIPT_SOURCES_FILE, content: await buildCorePageScriptsSource(rootDir) },
]
const checkOnly = process.argv.includes('--check')

if (checkOnly) {
  let stale = false
  for (const target of targets) {
    let existing = ''
    try {
      existing = await readFile(path.join(rootDir, target.file), 'utf8')
    } catch {
      existing = ''
    }
    if (existing !== target.content) {
      console.error(
        `${target.file} is out of date; run "bun run build:page-scripts" to regenerate it.`,
      )
      stale = true
    } else {
      console.log(`${target.file} is up to date`)
    }
  }
  if (stale) process.exitCode = 1
} else {
  for (const target of targets) {
    await writeFile(path.join(rootDir, target.file), target.content, 'utf8')
    console.log(`generated ${target.file}`)
  }
}
