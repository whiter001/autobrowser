import { describe, expect, test } from 'bun:test'
import { ERROR_ACTIONS, describeErrorCode } from '../src/core/error-actions.js'

const SOURCE_DIRS = ['src', 'extension']
const CODE_PATTERN = /(?:code = |code: )'([A-Z][A-Z0-9_]+)'/g

async function collectSourceCodes(): Promise<string[]> {
  const codes = new Set<string>()
  const glob = new Bun.Glob('**/*.ts')
  for (const dir of SOURCE_DIRS) {
    for await (const file of glob.scan({ cwd: `${import.meta.dir}/../${dir}` })) {
      if (file.includes('node_modules')) continue
      const text = await Bun.file(`${import.meta.dir}/../${dir}/${file}`).text()
      for (const match of text.matchAll(CODE_PATTERN)) {
        codes.add(match[1]!)
      }
    }
  }
  return [...codes].sort()
}

describe('error action table', () => {
  test('every statically assigned error code has a next step', async () => {
    // 新增错误码却忘了给动作时，这条会失败——这正是"单一事实来源"要挡住的漂移
    const missing = (await collectSourceCodes()).filter((code) => !(code in ERROR_ACTIONS))
    expect(missing).toEqual([])
  })

  test('describes known codes and falls back generically for unknown ones', () => {
    expect(describeErrorCode('STALE_ELEMENT_REF')?.action).toContain('snapshot')
    expect(describeErrorCode('MODAL_OPEN')?.action).toContain('dialog')
    expect(describeErrorCode('SOME_FUTURE_CODE')).toMatchObject({ retryable: false })
    expect(describeErrorCode('SOME_FUTURE_CODE')?.action).toContain('status')
    expect(describeErrorCode(null)).toBeNull()
    expect(describeErrorCode('')).toBeNull()
  })

  test('marks genuinely retryable failures so callers do not treat them as fatal', () => {
    expect(describeErrorCode('PLAYWRIGHT_SCRIPT_TIMEOUT')?.retryable).toBe(true)
    // 命令级 deadline 超时结果未知，绝不能自动重放
    expect(describeErrorCode('COMMAND_DEADLINE_EXCEEDED')?.retryable).toBe(false)
    expect(describeErrorCode('COMMAND_DEADLINE_EXCEEDED')?.action).toContain('command status')
    expect(describeErrorCode('EXTENSION_DISCONNECTED')?.retryable).toBe(true)
    expect(describeErrorCode('DEBUGGER_DOMAIN_INIT_FAILED')?.retryable).toBe(true)
    expect(describeErrorCode('INIT_SCRIPT_REPLAY_FAILED')?.retryable).toBe(true)
    expect(describeErrorCode('STALE_TAB_HANDLE')?.retryable).toBe(false)
    expect(describeErrorCode('COMMAND_EXECUTION_UNKNOWN')?.retryable).toBe(false)
    expect(describeErrorCode('DOWNLOAD_INVALID_STATE')?.action).toContain('canResume')
    expect(describeErrorCode('DOWNLOAD_FILE_ERROR')?.action).toContain('exists')
  })

  test('registers VIDEO_TAB_NOT_INVOKED as retryable with a click-the-extension-icon next step', () => {
    // 该错误在录制开始前抛出：用户点一次扩展图标后重试即可，所以 retryable=true；
    // 文案必须给出「在目标标签页点击扩展图标」这个唯一可行动作，而不是透传 Chromium 原文。
    const entry = describeErrorCode('VIDEO_TAB_NOT_INVOKED')
    expect(entry).not.toBeNull()
    expect(entry?.retryable).toBe(true)
    expect(entry?.action).toContain('toolbar icon')
    expect(entry?.action).toContain('activeTab')
    expect(entry?.action).toContain('retry')
    expect(ERROR_ACTIONS.VIDEO_TAB_NOT_INVOKED).toBeDefined()
  })

  test('keeps COMMAND_TIMEOUT as a non-retryable legacy alias aligned with COMMAND_DEADLINE_EXCEEDED', () => {
    const legacy = describeErrorCode('COMMAND_TIMEOUT')
    const deadline = describeErrorCode('COMMAND_DEADLINE_EXCEEDED')
    expect(legacy).not.toBeNull()
    expect(legacy?.retryable).toBe(false)
    expect(legacy?.action).toBe(deadline?.action)
    expect(legacy?.action).toContain('command status')
  })

  test('production code no longer emits the legacy COMMAND_TIMEOUT code', async () => {
    // 静态扫描只能识别直接字面量赋值；命令级 deadline 码通过常量工厂产出，由 runtime/queue 测试锁定。
    const codes = await collectSourceCodes()
    expect(codes).toContain('PLAYWRIGHT_SCRIPT_TIMEOUT')
    expect(codes).not.toContain('COMMAND_TIMEOUT')
  })
})
