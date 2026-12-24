import { escapeRegExp } from './text.js'

/**
 * network requests 的 --filter 解析规格（与 search 的 /pattern/flags 约定一致）。
 */
export interface NetworkFilterSpec {
  /** true 表示大小写不敏感的字面子串匹配，false 表示用户显式写了 /pattern/flags 正则 */
  literal: boolean
  regex: RegExp
  /** 去掉首尾斜杠后的原始模式；字面量形式就是 trim 后的输入 */
  pattern: string
  /** 归一化后的正则标志：g 被剥离（逐条 test 不需要全局匹配） */
  flags: string
}

// 尾部 flags 必须全是合法 JS 正则 flag 字符：否则 /api/items 这类 URL 路径会被误拆成
// pattern=api、flags=items 而报非法 flags（路径过滤比裸 /.../ 写法更常见，必须向后兼容字面量）。
const SLASH_REGEX_FORM = /^\/(.+)\/([dgimsuvy]*)$/

/**
 * 解析 network requests --filter：
 * - `/pattern/flags` 按 JavaScript 正则处理（g 被剥离；不写 i 时区分大小写，与 search 对齐）；
 * - 其余输入按大小写不敏感的字面子串处理（向后兼容旧行为）。
 * 空串返回 null；非法正则抛带 network 上下文的错误，避免复用 search 的错误文案。
 */
export function parseNetworkFilterSpec(filterText: string): NetworkFilterSpec | null {
  const query = filterText.trim()
  if (!query) return null

  const slashForm = SLASH_REGEX_FORM.exec(query)
  if (slashForm) {
    // 正则命中即保证两个捕获组都存在
    const pattern = slashForm[1]!
    const rawFlags = slashForm[2]!
    const flags = rawFlags.replace(/g/g, '')
    try {
      return {
        literal: false,
        regex: new RegExp(pattern, flags),
        pattern,
        flags,
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`invalid network filter regex: ${query} (${reason})`)
    }
  }

  return {
    literal: true,
    regex: new RegExp(escapeRegExp(query), 'i'),
    pattern: query,
    flags: 'i',
  }
}

/** 用已编译规格匹配单条文本；sticky 等带状态的标志在每次 test 前归零，避免跨记录串扰。 */
export function networkFilterMatches(spec: NetworkFilterSpec, text: string): boolean {
  if (spec.regex.global || spec.regex.sticky) {
    spec.regex.lastIndex = 0
  }
  return spec.regex.test(text)
}
