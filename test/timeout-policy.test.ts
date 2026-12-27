import { describe, expect, test } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as timeouts from '../src/core/timeouts.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 超时默认值必须与改造前逐一相等，任何调整都应显式更新这里的契约。 */
const EXPECTED_TIMEOUT_VALUES: Record<string, number> = {
  DEFAULT_REQUEST_TIMEOUT_MS: 100_000,
  MAX_REQUEST_TIMEOUT_MS: 1_800_000,
  COMMAND_TRANSPORT_ALLOWANCE_MS: 5_000,
  MAX_SINGLE_STAGE_TIMEOUT_MS: 1_795_000,
  DEFAULT_WAIT_TIMEOUT_MS: 100_000,
  CLICK_DEFAULT_TIMEOUT_MS: 30_000,
  NAVIGATION_DEFAULT_TIMEOUT_MS: 30_000,
  NAVIGATION_SETTLE_DEFAULT_TIMEOUT_MS: 30_000,
  NAVIGATION_DISPATCH_TIMEOUT_MS: 5_000,
  PAGE_EVALUATE_DEFAULT_TIMEOUT_MS: 60_000,
  READ_PAGE_MAX_TIMEOUT_MS: 120_000,
  READ_PAGE_DEFAULT_TIMEOUT_MS: 60_000,
  FEED_EXECUTION_ALLOWANCE_MS: 60_000,
  WAIT_CONDITION_EVALUATE_ALLOWANCE_MS: 5_000,
  WEBMCP_EVALUATE_TIMEOUT_MS: 100_000,
  RESPONSE_SEND_TIMEOUT_MS: 100_000,
  FILE_UPLOAD_REGISTRATION_TIMEOUT_MS: 100_000,
  RESPONSE_UPLOAD_DEFAULT_TIMEOUT_MS: 100_000,
  RESPONSE_UPLOAD_IDLE_TIMEOUT_MS: 30_000,
  FILE_UPLOAD_IDLE_TIMEOUT_MS: 30_000,
  MAX_DOWNLOAD_RETRY_DELAY_MS: 60_000,
  DEFAULT_HEARTBEAT_TIMEOUT_MS: 45_000,
  EXTENSION_HEARTBEAT_INTERVAL_MS: 30_000,
  EXTENSION_HEARTBEAT_TIMEOUT_MS: 10_000,
  RECONNECT_MAX_DELAY_MS: 60_000,
  CONNECTION_WAIT_TIMEOUT_MS: 30_000,
  CLICK_READY_MAX_WAIT_MS: 15_000,
  NEW_TAB_WINDOW_MS: 30_000,
  DEBUGGER_ATTACH_TIMEOUT_MS: 30_000,
  DEBUGGER_COMMAND_DEFAULT_TIMEOUT_MS: 60_000,
  DEBUGGER_INPUT_TIMEOUT_MS: 5_000,
  DEBUGGER_RECOVERY_TIMEOUT_MS: 5_000,
  NETWORK_BODY_FETCH_TIMEOUT_MS: 30_000,
  PLAYWRIGHT_CDP_START_IDLE_WAIT_TIMEOUT_MS: 30_000,
  DIALOG_HANDLE_TIMEOUT_MS: 10_000,
  TRACING_COMPLETION_TIMEOUT_MS: 30_000,
  VIDEO_DEFAULT_MAX_DURATION_MS: 600_000,
  IDENTITY_POSIX_TIMEOUT_MS: 5_000,
  IDENTITY_WINDOWS_TIMEOUT_MS: 30_000,
  HLS_DEFAULT_TIMEOUT_MS: 120_000,
  HLS_TOOL_PROBE_TIMEOUT_MS: 15_000,
  SERVER_SHUTDOWN_WATCHDOG_MS: 5_000,
  SERVER_CONTROL_DEFAULT_TIMEOUT_MS: 5_000,
  STALE_TEMP_FILE_MAX_AGE_MS: 5_000,
  RECIPE_MAX_TIMEOUT_MS: 1_800_000,
}

/** 视为“超时魔法数字”的字面量数值集合；新增超时默认值时应同时迁移到 core/timeouts。 */
const TIMEOUT_LITERAL_VALUES = new Set([
  5_000, 10_000, 15_000, 30_000, 45_000, 60_000, 100_000, 120_000, 180_000, 300_000, 600_000,
  900_000, 1_800_000,
])

/**
 * 非超时语义的合理例外：结构上限、字符/字节上限等。
 * 每条都写明理由，避免把真正的超时默认值混进白名单。
 */
const NON_TIMEOUT_LITERAL_ALLOWLIST: ReadonlyArray<{
  file: string
  pattern: RegExp
  reason: string
}> = [
  {
    file: 'extension/background/workspaces.ts',
    pattern: /WORKSPACE_PERSIST_WRITE_TIMEOUT_MS\s*=\s*5_000/,
    reason:
      '扩展侧单次 workspace storage 写的超时上限（5s），依赖 chrome.storage 运行时而不在 core/timeouts 默认值契约清单内',
  },
  {
    file: 'src/core/command-budget.ts',
    pattern: /MAX_BATCH_NODES\s*=\s*10_000/,
    reason: 'batch 结构节点上限（命令数量），不是超时',
  },
  {
    file: 'src/core/read-page.ts',
    pattern: /READ_PAGE_MAX_CHARS_LIMIT\s*=\s*60_000/,
    reason: '单次响应字符上限，不是超时',
  },
  {
    file: 'src/core/read-page.ts',
    pattern: /READ_PAGE_PDF_MAX_PAGES\s*=\s*5_000/,
    reason: 'PDF 页数上限，不是超时',
  },
  {
    file: 'src/node/extract.ts',
    pattern: /EXTRACT_MAX_LIMIT\s*=\s*10_000/,
    reason: 'extract 条目上限，不是超时',
  },
  {
    file: 'extension/background/command-router/targets.ts',
    pattern: /ELEMENT_REF_SCAN_NODE_LIMIT\s*=\s*5000/,
    reason: '元素引用扫描节点上限，不是超时',
  },
  {
    file: 'extension/background/network-records.ts',
    pattern: /GLOBAL_REQUEST_HARD_CAP\s*=\s*10_000/,
    reason: '网络请求条数硬上限，不是超时',
  },
  {
    file: 'extension/background/page-input-eval-result.ts',
    pattern: /DEFAULT_EVAL_PAGE_LIMIT\s*=\s*10_000/,
    reason: 'eval 分页条数上限，不是超时',
  },
  {
    file: 'extension/background/page-input-helpers.ts',
    pattern: /EVAL_RESULT_MAX_VISITS\s*=\s*4_000_000/,
    reason: 'eval 返回值遍历访问上限，不是超时',
  },
  {
    file: 'extension/background/page-observe-pdf.ts',
    pattern: /options\.maxPages\s*:\s*5_000/,
    reason: 'PDF 页数默认上限，不是超时',
  },
  {
    file: 'extension/background/page-observe-ref-helpers.ts',
    pattern: /key === 'text'\s*\?\s*5000\s*:\s*1024/,
    reason: '页面文本截断长度，不是超时',
  },
  {
    file: 'extension/background/page-observe-search.ts',
    pattern: /responseFormat === 'detailed'\s*\?\s*100_000\s*:\s*32_768/,
    reason: '搜索结果字节上限，不是超时',
  },
  {
    file: 'extension/background/history.ts',
    pattern: /MAX_SEARCH_WINDOW_CAP\s*=\s*500_000/,
    reason: 'chrome.history.search 结果窗口上限，不是超时',
  },
  {
    file: 'extension/background/history.ts',
    pattern: /MIN_SEARCH_WINDOW\s*=\s*10_000/,
    reason: 'chrome.history.search 结果窗口下限，不是超时',
  },
  {
    file: 'src/core/history-time.ts',
    pattern: /offsetHours \* 60 \+ offsetMinutes\)\s*\*\s*60_000/,
    reason: '时区偏移分钟到毫秒的单位换算，不是超时',
  },
  {
    file: 'extension/background/page-search-match-helper.ts',
    pattern: /byteMax\s*=\s*100_000/,
    reason: '搜索结果字节上限，不是超时',
  },
]

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'in',
  'of',
  'new',
  'else',
  'do',
  'yield',
  'await',
  'instanceof',
])

/**
 * 把注释、字符串、模板字面量原文与正则字面量替换成空格（保留换行以保持行号），
 * 只留下可执行的代码 token，避免帮助文案或注入脚本里的数字造成误报。
 * 模板里的 `${...}` 表达式仍属于代码，会继续参与扫描。
 */
function stripNonCode(source: string): string {
  const out: string[] = []
  let index = 0
  const length = source.length
  const pushRemoved = (char: string | undefined): void => {
    out.push(char === '\n' ? '\n' : ' ')
  }

  function skipLineComment(): void {
    while (index < length && source[index] !== '\n') {
      pushRemoved(source[index])
      index += 1
    }
  }

  function skipBlockComment(): void {
    out.push(' ', ' ')
    index += 2
    while (index < length && !(source[index] === '*' && source[index + 1] === '/')) {
      pushRemoved(source[index])
      index += 1
    }
    if (index < length) {
      out.push(' ', ' ')
      index += 2
    }
  }

  function skipQuoted(quote: string): void {
    out.push(' ')
    index += 1
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        pushRemoved(char)
        index += 1
        if (index < length) {
          pushRemoved(source[index])
          index += 1
        }
        continue
      }
      pushRemoved(char)
      index += 1
      if (char === quote) break
    }
  }

  function skipRegex(): void {
    out.push(' ')
    index += 1
    let inCharClass = false
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        pushRemoved(char)
        index += 1
        if (index < length) {
          pushRemoved(source[index])
          index += 1
        }
        continue
      }
      if (char === '\n') break
      if (char === '[') inCharClass = true
      else if (char === ']') inCharClass = false
      else if (char === '/' && !inCharClass) {
        out.push(' ')
        index += 1
        break
      }
      pushRemoved(char)
      index += 1
    }
  }

  function skipTemplate(): void {
    out.push(' ')
    index += 1
    while (index < length) {
      const char = source[index]
      if (char === '\\') {
        pushRemoved(char)
        index += 1
        if (index < length) {
          pushRemoved(source[index])
          index += 1
        }
        continue
      }
      if (char === '`') {
        out.push(' ')
        index += 1
        return
      }
      if (char === '$' && source[index + 1] === '{') {
        out.push(' ', ' ')
        index += 2
        stripCode(true)
        continue
      }
      pushRemoved(char)
      index += 1
    }
  }

  const canStartRegex = (prev: string): boolean =>
    prev === '' || '([{,:;=!&|?+-*%^~<>'.includes(prev)

  function stripCode(stopAtClosingBrace: boolean): void {
    let braceDepth = 0
    let prevSignificant = ''
    while (index < length) {
      const char = source[index]!
      const next = source[index + 1]
      if (char === '/' && next === '/') {
        skipLineComment()
        continue
      }
      if (char === '/' && next === '*') {
        skipBlockComment()
        continue
      }
      if (char === "'" || char === '"') {
        skipQuoted(char)
        prevSignificant = '"'
        continue
      }
      if (char === '`') {
        skipTemplate()
        prevSignificant = '`'
        continue
      }
      if (char === '/' && canStartRegex(prevSignificant)) {
        skipRegex()
        prevSignificant = '/'
        continue
      }
      if (/[A-Za-z_$]/.test(char)) {
        let word = ''
        while (index < length && /[A-Za-z0-9_$]/.test(source[index]!)) {
          const wordChar = source[index]!
          out.push(wordChar)
          word += wordChar
          index += 1
        }
        prevSignificant = REGEX_PREFIX_KEYWORDS.has(word) ? '(' : 'a'
        continue
      }
      if (/[0-9]/.test(char)) {
        while (index < length && /[0-9A-Za-z_.]/.test(source[index]!)) {
          out.push(source[index]!)
          index += 1
        }
        prevSignificant = '0'
        continue
      }
      if (char === '{') {
        braceDepth += 1
        out.push(char)
        index += 1
        prevSignificant = char
        continue
      }
      if (char === '}') {
        if (stopAtClosingBrace && braceDepth === 0) {
          out.push(char)
          index += 1
          return
        }
        if (braceDepth > 0) braceDepth -= 1
        out.push(char)
        index += 1
        prevSignificant = char
        continue
      }
      out.push(char)
      if (!/\s/.test(char)) prevSignificant = char
      index += 1
    }
  }

  stripCode(false)
  return out.join('')
}

async function listSourceFiles(dirRel: string): Promise<string[]> {
  const files: string[] = []
  const entries = await readdir(path.join(ROOT_DIR, dirRel), { withFileTypes: true })
  for (const entry of entries) {
    const rel = path.posix.join(dirRel, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listSourceFiles(rel)))
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('page-script-sources.generated.ts')
    ) {
      files.push(rel)
    }
  }
  return files.sort()
}

function isAllowlisted(relativeFile: string, originalLine: string): boolean {
  return NON_TIMEOUT_LITERAL_ALLOWLIST.some(
    (entry) => entry.file === relativeFile && entry.pattern.test(originalLine),
  )
}

describe('timeout policy single source', () => {
  test('core/timeouts 暴露的每个默认值与改造前完全一致', () => {
    for (const [name, expected] of Object.entries(EXPECTED_TIMEOUT_VALUES)) {
      expect(timeouts[name as keyof typeof timeouts]).toBe(expected)
    }
  })

  test('src/ 与 extension/ 不再出现裸超时魔法数字（除 core/timeouts 与白名单例外）', async () => {
    const files = [...(await listSourceFiles('src')), ...(await listSourceFiles('extension'))]
    const violations: string[] = []
    const numericToken = /\b\d[\d_]*(?:\.\d+)?\b/g

    for (const relativeFile of files) {
      if (relativeFile === 'src/core/timeouts.ts') continue
      const source = await readFile(path.join(ROOT_DIR, relativeFile), 'utf8')
      const strippedLines = stripNonCode(source).split('\n')
      const originalLines = source.split('\n')
      for (let lineIndex = 0; lineIndex < strippedLines.length; lineIndex += 1) {
        const strippedLine = strippedLines[lineIndex] ?? ''
        for (const match of strippedLine.matchAll(numericToken)) {
          const value = Number(match[0].replaceAll('_', ''))
          if (!TIMEOUT_LITERAL_VALUES.has(value)) continue
          const originalLine = originalLines[lineIndex] ?? ''
          if (isAllowlisted(relativeFile, originalLine)) continue
          violations.push(`${relativeFile}:${lineIndex + 1}: ${match[0]} -> ${originalLine.trim()}`)
        }
      }
    }

    expect(violations).toEqual([])
  })
})
