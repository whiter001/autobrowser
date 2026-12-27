/**
 * history 时间过滤参数的共享解析器（协议校验器与扩展域共用，保证两层 100% 同口径）。
 *
 * 只放纯函数，禁止依赖 node/bun 或扩展运行时；失败时返回带 reason 的判别联合，
 * 由调用方按自身错误码包装，避免跨层用 Error 实例耦合。
 */

const PURE_DIGITS = /^\d+$/
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|[+-]\d{2}:?\d{2})?$/
const OFFSET_PATTERN = /^([+-])(\d{2}):?(\d{2})$/

/** Date 可表示的最大 epoch 毫秒（与 ECMAScript Date 范围上限一致）。 */
export const HISTORY_MAX_EPOCH_MS = 8.64e15

export type HistoryTimeParseResult =
  | { ok: true; ms: number | undefined }
  | { ok: false; reason: string }

interface DateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
}

/**
 * 按 UTC 构造时间戳并做日历/时间往返校验：构造后逐项核对年月日时分秒毫秒，
 * 借此拒绝 2026-02-30、2026-13-01 这类会被 Date 自动进位的非法输入。
 */
function buildUtcMs(parts: DateParts): number | null {
  if (parts.month < 1 || parts.month > 12) return null
  if (parts.day < 1 || parts.day > 31) return null
  if (parts.hour < 0 || parts.hour > 23) return null
  if (parts.minute < 0 || parts.minute > 59) return null
  if (parts.second < 0 || parts.second > 59) return null
  if (parts.millisecond < 0 || parts.millisecond > 999) return null

  // 用 setUTCFullYear 而非 Date.UTC，避免 0..99 年被 Date.UTC 当成 1900+year。
  const date = new Date(0)
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  date.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond)
  const time = date.getTime()
  if (!Number.isFinite(time)) return null
  if (
    date.getUTCFullYear() !== parts.year ||
    date.getUTCMonth() !== parts.month - 1 ||
    date.getUTCDate() !== parts.day ||
    date.getUTCHours() !== parts.hour ||
    date.getUTCMinutes() !== parts.minute ||
    date.getUTCSeconds() !== parts.second ||
    date.getUTCMilliseconds() !== parts.millisecond
  ) {
    return null
  }
  return time
}

function validEpochResult(ms: number): HistoryTimeParseResult {
  if (!Number.isFinite(ms) || ms < 0 || ms > HISTORY_MAX_EPOCH_MS) {
    return {
      ok: false,
      reason: 'must resolve to a finite non-negative epoch timestamp in milliseconds',
    }
  }
  return { ok: true, ms }
}

/**
 * 解析 history 的 startTime/endTime，返回判别联合：
 * - undefined：未提供，返回 { ok: true, ms: undefined }；
 * - number：有限且 >= 0 的 epoch 毫秒；
 * - 纯数字字符串：按 epoch 毫秒解析，要求有限非负且 <= 8.64e15；
 * - YYYY-MM-DD（严格 10 位）：按 UTC 零点解析并做日历往返校验；
 * - YYYY-MM-DDTHH:mm 或 YYYY-MM-DDTHH:mm:ss[.SSS]，可带 Z/z 或 ±HH:MM/±HHMM 偏移；
 *   不带时区后缀时明确按 UTC 解析（不按宿主机本地时区）；
 * - 其它字符串（如 12/01/2026、英文月份）与 null/布尔/对象一律非法；
 * - epoch ms 结果必须有限、非负且在 Date 有效范围内；0（1970-01-01）合法。
 */
export function parseHistoryTimeMs(value: unknown): HistoryTimeParseResult {
  if (value === undefined) return { ok: true, ms: undefined }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      return { ok: false, reason: 'must be a finite non-negative epoch timestamp in milliseconds' }
    }
    return validEpochResult(value)
  }

  if (typeof value !== 'string') {
    return { ok: false, reason: 'must be an ISO 8601 date/timestamp or epoch milliseconds' }
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return {
      ok: false,
      reason: 'must be a non-empty ISO 8601 date/timestamp or epoch milliseconds',
    }
  }

  if (PURE_DIGITS.test(trimmed)) {
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > HISTORY_MAX_EPOCH_MS) {
      return {
        ok: false,
        reason: 'must be an epoch timestamp in milliseconds within the valid date range',
      }
    }
    return { ok: true, ms: parsed }
  }

  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed)
  if (dateOnly) {
    const base = buildUtcMs({
      year: Number(dateOnly[1]!),
      month: Number(dateOnly[2]!),
      day: Number(dateOnly[3]!),
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    })
    if (base === null) {
      return { ok: false, reason: 'is not a valid calendar date (expected YYYY-MM-DD)' }
    }
    return validEpochResult(base)
  }

  const dateTime = DATE_TIME_PATTERN.exec(trimmed)
  if (dateTime) {
    const year = Number(dateTime[1]!)
    const month = Number(dateTime[2]!)
    const day = Number(dateTime[3]!)
    const hour = Number(dateTime[4]!)
    const minute = Number(dateTime[5]!)
    const second = dateTime[6] !== undefined ? Number(dateTime[6]) : 0
    const millisecond = dateTime[7] !== undefined ? Number(dateTime[7]!.padEnd(3, '0')) : 0
    const zone = dateTime[8]

    let offsetMs = 0
    if (zone !== undefined && zone !== 'Z' && zone !== 'z') {
      const offset = OFFSET_PATTERN.exec(zone)
      if (!offset) return { ok: false, reason: 'has an invalid timezone offset' }
      const offsetHours = Number(offset[2]!)
      const offsetMinutes = Number(offset[3]!)
      if (offsetHours > 23 || offsetMinutes > 59) {
        return { ok: false, reason: 'has an invalid timezone offset' }
      }
      offsetMs = (offset[1] === '+' ? 1 : -1) * (offsetHours * 60 + offsetMinutes) * 60_000
    }

    const wallTime = buildUtcMs({ year, month, day, hour, minute, second, millisecond })
    if (wallTime === null) {
      return { ok: false, reason: 'is not a valid calendar date and time' }
    }
    return validEpochResult(wallTime - offsetMs)
  }

  return {
    ok: false,
    reason: 'must be YYYY-MM-DD, YYYY-MM-DDTHH:mm[:ss[.SSS]][Z|±HH:MM] or epoch milliseconds',
  }
}
