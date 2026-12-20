/**
 * 数据质量闸门的共享校验与求值器。
 *
 * extract 的 expect 与 collect 的 expect.page/expect.final 共用同一套字段路径语义、
 * 正则/范围判定和失败聚合：两条链路的"质量"定义必须一致，否则同一个断言在两个命令里
 * 会得出不同结论，agent 也就无法根据失败信息定位问题。
 *
 * 失败按字段聚合并有界：一条断言失败不会展开成"每行一条错误"，否则大结果集的失败响应
 * 会膨胀到无法阅读，真正的原因反而被淹没。
 */

import { createHash } from 'node:crypto'
import { readDotPath } from './path.js'
import { isRecord } from '../core/record.js'

/** 数据质量闸门失败时使用的错误码。 */
export const QUALITY_GATE_FAILED = 'QUALITY_GATE_FAILED'

/** 失败列表的条目上限；超出部分只累加 failureCount。 */
export const QUALITY_MAX_FAILURES = 20

/** 单个字段的失败样本行号上限。 */
export const QUALITY_MAX_SAMPLES = 5

/** 比值比较的容差：避免 1/3 这类浮点误差把"刚好达标"判成失败。 */
const RATIO_EPSILON = 1e-9

/** 危险原型键：字段路径里出现这些段就可能读到原型上的东西。 */
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])

interface QualityRange {
  min?: number
  max?: number
}

/** extract 与 collect 页级共用的断言集合。 */
export interface QualityItemExpect {
  /** 有效条目数的下限。 */
  minItems?: number
  /** 无效条目占比上限，取值 0..1。 */
  maxInvalidRatio?: number
  /** 这些字段路径不允许是 null/undefined/空字符串。 */
  nonEmpty?: string[]
  /** 字段路径 → 正则源码；字符串化的标量必须匹配该正则。 */
  pattern?: Record<string, string>
  /** 字段路径 → 数值范围；只接受有限数值。 */
  range?: Record<string, QualityRange>
}

/** 页级断言集合：页级没有"无效条目"的概念，因此不含 maxInvalidRatio。 */
type QualityPageExpect = Omit<QualityItemExpect, 'maxInvalidRatio'>

/** 采集完成后的整体断言集合。 */
export interface CollectFinalExpect {
  /** 输出总条目数的下限。 */
  totalMinItems?: number
  /** 唯一性依据的字段路径；键缺失或重复都算失败。 */
  uniqueBy?: string
  /** 字段路径 → 允许的缺失占比上限，取值 0..1。 */
  maxMissingRatio?: Record<string, number>
}

/** collect 的 expect 顶层结构。 */
export interface CollectExpect {
  page?: QualityPageExpect
  final?: CollectFinalExpect
}

type QualityRule =
  | 'MIN_ITEMS'
  | 'MAX_INVALID_RATIO'
  | 'NON_EMPTY'
  | 'PATTERN'
  | 'RANGE'
  | 'TOTAL_MIN_ITEMS'
  | 'UNIQUE_BY'
  | 'MISSING_RATIO'

interface QualityFailure {
  /** 失败的断言规则名；它是闸门内部的细分原因，不是对外的错误码。 */
  rule: QualityRule
  /** 触发失败的字段路径；与字段无关的断言没有该字段。 */
  field?: string
  message: string
  /** 命中该失败的条目数。 */
  count: number
  /** 有界的样本行号，便于回到原始数据定位。 */
  samples: number[]
  expected?: unknown
  actual?: unknown
}

interface QualityStats {
  itemCount: number
  invalidCount: number
  invalidRatio: number
  /** 各字段的空值条目数。 */
  missingCounts: Record<string, number>
  /** 各字段的正则不匹配条目数。 */
  patternFailures: Record<string, number>
  /** 各字段的范围越界条目数。 */
  rangeFailures: Record<string, number>
}

interface QualityEvaluation {
  ok: boolean
  failures: QualityFailure[]
  /** 失败条目总数，可能大于 failures.length。 */
  failureCount: number
  failuresTruncated: boolean
  stats: QualityStats
}

export interface FinalQualityEvaluation {
  ok: boolean
  /** 参与评估的条目总数。 */
  totalCount: number
  failures: QualityFailure[]
  failureCount: number
  failuresTruncated: boolean
  /** 各字段的缺失条目数。 */
  missingCounts: Record<string, number>
  /** uniqueBy 命中的重复条目数。 */
  duplicateCount: number
  /** 唯一键存在但无法稳定序列化（循环引用、函数等）的条目数。 */
  unusableKeyCount: number
}

function readNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`)
  }
  return value
}

function readRatio(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a number between 0 and 1`)
  }
  return value
}

/**
 * 校验字段路径：点路径，每段非空且不能是危险原型键。
 *
 * 路径来自用户提供的 JSON，必须在这里就挡住原型键：否则 __proto__ 会被当成普通字段名，
 * 求值时读到的是原型上的值而不是数据。
 */
export function normalizeQualityPath(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  const segments = value.split('.').map((part) => part.trim())
  if (segments.length === 0 || segments.some((part) => !part)) {
    throw new Error(`${label} must be a non-empty dot path`)
  }
  for (const segment of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      throw new Error(`${label} must not contain the reserved segment "${segment}"`)
    }
  }
  return segments.join('.')
}

/**
 * 按点路径读取字段值，取不到时返回 undefined。
 *
 * 只读自有属性：原型链上的同名属性不算数据，避免路径意外读到继承来的字段。
 */
export function readQualityPath(value: unknown, path: string | readonly string[]): unknown {
  return readDotPath(value, path, {
    segmentMode: 'preserve',
    ownOnly: true,
  })
}

/** 规范化后的字段路径只在这里按点切分一次，供逐条求值复用。 */
function compileQualitySegments(path: string): readonly string[] {
  return path.split('.')
}

/** null/undefined/空字符串都算缺失。 */
function isQualityMissing(value: unknown): boolean {
  return value === null || value === undefined || value === ''
}

/** 标量转字符串；对象/数组等非标量返回 undefined（无法参与正则与范围断言）。 */
function stringifyScalar(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  return undefined
}

const ITEM_EXPECT_KEYS = new Set(['minItems', 'maxInvalidRatio', 'nonEmpty', 'pattern', 'range'])
const COLLECT_EXPECT_KEYS = new Set(['page', 'final'])
const FINAL_EXPECT_KEYS = new Set(['totalMinItems', 'uniqueBy', 'maxMissingRatio'])

/**
 * 校验并规范化条目级断言。
 *
 * 未知键一律拒绝：expect 是用户写的 JSON，拼错的键名如果被静默忽略，
 * 闸门就会在用户以为"已经断言过"的字段上放行。
 */
function normalizeQualityItemExpect(
  value: unknown,
  options: { allowMaxInvalidRatio: boolean; label: string },
): QualityItemExpect {
  const { label } = options
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!ITEM_EXPECT_KEYS.has(key)) {
      throw new Error(`unsupported option "${key}" in ${label}`)
    }
    if (key === 'maxInvalidRatio' && !options.allowMaxInvalidRatio) {
      throw new Error(`unsupported option "maxInvalidRatio" in ${label}`)
    }
  }

  const expect: QualityItemExpect = {}

  if (value.minItems !== undefined) {
    expect.minItems = readNonNegativeInteger(value.minItems, `${label} minItems`)
  }

  if (value.maxInvalidRatio !== undefined) {
    expect.maxInvalidRatio = readRatio(value.maxInvalidRatio, `${label} maxInvalidRatio`)
  }

  if (value.nonEmpty !== undefined) {
    if (!Array.isArray(value.nonEmpty)) {
      throw new Error(`${label} nonEmpty must be an array of field paths`)
    }
    const paths: string[] = []
    for (const [index, entry] of value.nonEmpty.entries()) {
      const path = normalizeQualityPath(entry, `${label} nonEmpty[${index}]`)
      if (!paths.includes(path)) paths.push(path)
    }
    expect.nonEmpty = paths
  }

  if (value.pattern !== undefined) {
    if (!isRecord(value.pattern)) throw new Error(`${label} pattern must be an object`)
    const pattern: Record<string, string> = {}
    for (const [field, source] of Object.entries(value.pattern)) {
      const path = normalizeQualityPath(field, `${label} pattern key`)
      if (typeof source !== 'string') {
        throw new Error(`${label} pattern.${field} must be a regular expression source string`)
      }
      try {
        new RegExp(source)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${label} pattern.${field} is not a valid regular expression: ${message}`)
      }
      pattern[path] = source
    }
    expect.pattern = pattern
  }

  if (value.range !== undefined) {
    if (!isRecord(value.range)) throw new Error(`${label} range must be an object`)
    const range: Record<string, QualityRange> = {}
    for (const [field, spec] of Object.entries(value.range)) {
      const path = normalizeQualityPath(field, `${label} range key`)
      if (!isRecord(spec)) throw new Error(`${label} range.${field} must be an object`)
      for (const key of Object.keys(spec)) {
        if (key !== 'min' && key !== 'max') {
          throw new Error(`unsupported option "${key}" in ${label} range.${field}`)
        }
      }
      const entry: QualityRange = {}
      if (spec.min !== undefined) {
        if (typeof spec.min !== 'number' || !Number.isFinite(spec.min)) {
          throw new Error(`${label} range.${field}.min must be a finite number`)
        }
        entry.min = spec.min
      }
      if (spec.max !== undefined) {
        if (typeof spec.max !== 'number' || !Number.isFinite(spec.max)) {
          throw new Error(`${label} range.${field}.max must be a finite number`)
        }
        entry.max = spec.max
      }
      if (entry.min !== undefined && entry.max !== undefined && entry.min > entry.max) {
        throw new Error(`${label} range.${field} min must not be greater than max`)
      }
      range[path] = entry
    }
    expect.range = range
  }

  return expect
}

/** 校验并规范化 extract 的 expect。 */
export function normalizeExtractExpect(value: unknown): QualityItemExpect {
  return normalizeQualityItemExpect(value, {
    allowMaxInvalidRatio: true,
    label: 'extract spec expect',
  })
}

/** 校验并规范化 collect 的 expect.final。 */
function normalizeCollectFinalExpect(value: unknown): CollectFinalExpect {
  const label = 'collect spec expect.final'
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!FINAL_EXPECT_KEYS.has(key)) throw new Error(`unsupported option "${key}" in ${label}`)
  }

  const expect: CollectFinalExpect = {}
  if (value.totalMinItems !== undefined) {
    expect.totalMinItems = readNonNegativeInteger(value.totalMinItems, `${label} totalMinItems`)
  }
  if (value.uniqueBy !== undefined) {
    expect.uniqueBy = normalizeQualityPath(value.uniqueBy, `${label} uniqueBy`)
  }
  if (value.maxMissingRatio !== undefined) {
    if (!isRecord(value.maxMissingRatio)) {
      throw new Error(`${label} maxMissingRatio must be an object`)
    }
    const ratios: Record<string, number> = {}
    for (const [field, ratio] of Object.entries(value.maxMissingRatio)) {
      const path = normalizeQualityPath(field, `${label} maxMissingRatio key`)
      ratios[path] = readRatio(ratio, `${label} maxMissingRatio.${field}`)
    }
    expect.maxMissingRatio = ratios
  }
  return expect
}

/** 校验并规范化 collect 的 expect（页级 + 最终）。 */
export function normalizeCollectExpect(value: unknown): CollectExpect | undefined {
  if (value === undefined) return undefined
  const label = 'collect spec expect'
  if (!isRecord(value)) throw new Error(`${label} must be an object`)
  for (const key of Object.keys(value)) {
    if (!COLLECT_EXPECT_KEYS.has(key)) throw new Error(`unsupported option "${key}" in ${label}`)
  }

  const expect: CollectExpect = {}
  if (value.page !== undefined) {
    expect.page = normalizeQualityItemExpect(value.page, {
      allowMaxInvalidRatio: false,
      label: `${label}.page`,
    })
  }
  if (value.final !== undefined) {
    expect.final = normalizeCollectFinalExpect(value.final)
  }
  return expect
}

function boundFailures(failures: QualityFailure[]): {
  failures: QualityFailure[]
  failureCount: number
  failuresTruncated: boolean
} {
  const bounded = failures.slice(0, QUALITY_MAX_FAILURES)
  return {
    failures: bounded,
    failureCount: failures.length,
    failuresTruncated: failures.length > bounded.length,
  }
}

/**
 * 对一批条目求值。
 *
 * itemCount 是有效条目数；invalidCount 是被判定为无效的条目数，
 * 无效占比 = invalidCount / (有效数 + 无效数)，分母为 0 时记 0。
 */
export function evaluateItemQuality(
  items: readonly unknown[],
  expect: QualityItemExpect,
  options: { invalidCount?: number } = {},
): QualityEvaluation {
  const itemCount = items.length
  const invalidCount = options.invalidCount ?? 0
  const denominator = itemCount + invalidCount
  const invalidRatio = denominator === 0 ? 0 : invalidCount / denominator

  const failures: QualityFailure[] = []
  const missingCounts: Record<string, number> = {}
  const patternFailures: Record<string, number> = {}
  const rangeFailures: Record<string, number> = {}

  if (expect.minItems !== undefined && itemCount < expect.minItems) {
    failures.push({
      rule: 'MIN_ITEMS',
      message: `expected at least ${expect.minItems} valid item(s) but got ${itemCount}`,
      count: expect.minItems - itemCount,
      samples: [],
      expected: expect.minItems,
      actual: itemCount,
    })
  }

  if (
    expect.maxInvalidRatio !== undefined &&
    invalidRatio > expect.maxInvalidRatio + RATIO_EPSILON
  ) {
    failures.push({
      rule: 'MAX_INVALID_RATIO',
      message: `invalid ratio ${invalidRatio} exceeds the allowed ${expect.maxInvalidRatio}`,
      count: invalidCount,
      samples: [],
      expected: expect.maxInvalidRatio,
      actual: invalidRatio,
    })
  }

  const nonEmptyRules = (expect.nonEmpty ?? []).map((field) => ({
    field,
    segments: compileQualitySegments(field),
    count: 0,
    samples: [] as number[],
  }))
  const patternRules = Object.entries(expect.pattern ?? {}).map(([field, source]) => ({
    field,
    source,
    regex: new RegExp(source),
    segments: compileQualitySegments(field),
    count: 0,
    samples: [] as number[],
  }))
  const rangeRules = Object.entries(expect.range ?? {}).map(([field, range]) => ({
    field,
    range,
    segments: compileQualitySegments(field),
    count: 0,
    samples: [] as number[],
  }))

  // 三类断言共用一趟条目遍历，路径分段与正则都在循环外准备好。
  if (nonEmptyRules.length > 0 || patternRules.length > 0 || rangeRules.length > 0) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      for (const rule of nonEmptyRules) {
        if (!isQualityMissing(readQualityPath(item, rule.segments))) continue
        rule.count += 1
        if (rule.samples.length < QUALITY_MAX_SAMPLES) rule.samples.push(index)
      }
      for (const rule of patternRules) {
        const text = stringifyScalar(readQualityPath(item, rule.segments))
        if (text !== undefined && rule.regex.test(text)) continue
        rule.count += 1
        if (rule.samples.length < QUALITY_MAX_SAMPLES) rule.samples.push(index)
      }
      for (const rule of rangeRules) {
        const value = readQualityPath(item, rule.segments)
        const withinRange =
          typeof value === 'number' &&
          Number.isFinite(value) &&
          (rule.range.min === undefined || value >= rule.range.min) &&
          (rule.range.max === undefined || value <= rule.range.max)
        if (withinRange) continue
        rule.count += 1
        if (rule.samples.length < QUALITY_MAX_SAMPLES) rule.samples.push(index)
      }
    }
  }

  // 失败顺序保持 NON_EMPTY → PATTERN → RANGE，统计键包含全部断言字段（含 0 失败）。
  for (const rule of nonEmptyRules) {
    missingCounts[rule.field] = rule.count
    if (rule.count === 0) continue
    failures.push({
      rule: 'NON_EMPTY',
      field: rule.field,
      message: `${rule.count} item(s) have an empty or missing "${rule.field}"`,
      count: rule.count,
      samples: rule.samples,
    })
  }

  for (const rule of patternRules) {
    patternFailures[rule.field] = rule.count
    if (rule.count === 0) continue
    failures.push({
      rule: 'PATTERN',
      field: rule.field,
      message: `${rule.count} item(s) do not match "${rule.source}" for "${rule.field}"`,
      count: rule.count,
      samples: rule.samples,
    })
  }

  for (const rule of rangeRules) {
    rangeFailures[rule.field] = rule.count
    if (rule.count === 0) continue
    failures.push({
      rule: 'RANGE',
      field: rule.field,
      message: `${rule.count} item(s) are outside the allowed range for "${rule.field}"`,
      count: rule.count,
      samples: rule.samples,
    })
  }

  const bounded = boundFailures(failures)
  return {
    ok: failures.length === 0,
    failures: bounded.failures,
    failureCount: bounded.failureCount,
    failuresTruncated: bounded.failuresTruncated,
    stats: {
      itemCount,
      invalidCount,
      invalidRatio,
      missingCounts,
      patternFailures,
      rangeFailures,
    },
  }
}

/**
 * 生成唯一键的规范化序列化：带类型标签、对象键序稳定。
 *
 * 直接用 JSON.stringify 当键会把数字 1 与字符串 "1"、对象与它的 JSON 文本、
 * 数组与它的 JSON 文本混成同一个键，唯一性断言会把两条不同的数据判成重复。
 * 这里给每种类型加标签，对象按键名排序，同结构的对象无论键序如何都得到同一个键。
 *
 * 返回 undefined 表示这个值无法稳定序列化（函数、Symbol、循环引用）：
 * 调用方必须把它当成"键不可用"处理，而不是悄悄当成空串继续比较。
 */
export function canonicalizeUniqueKey(value: unknown): string | undefined {
  // 只跟踪当前递归路径上的对象：同一个对象在兄弟字段里重复出现是合法的，
  // 只有绕回自身才是循环引用。
  const path = new Set<object>()

  const encode = (input: unknown): string | undefined => {
    if (input === null) return 'null'
    switch (typeof input) {
      case 'undefined':
        return 'undefined'
      case 'boolean':
        return input ? 'boolean:true' : 'boolean:false'
      case 'number':
        if (Number.isNaN(input)) return 'number:NaN'
        if (input === Number.POSITIVE_INFINITY) return 'number:Infinity'
        if (input === Number.NEGATIVE_INFINITY) return 'number:-Infinity'
        return `number:${Object.is(input, -0) ? '-0' : String(input)}`
      case 'bigint':
        return `bigint:${input.toString()}`
      case 'string':
        return `string:${JSON.stringify(input)}`
      case 'symbol':
      case 'function':
        return undefined
    }

    if (path.has(input)) return undefined
    path.add(input)
    try {
      if (Array.isArray(input)) {
        const parts: string[] = []
        for (const item of input) {
          const encoded = encode(item)
          if (encoded === undefined) return undefined
          parts.push(encoded)
        }
        return `array:[${parts.join(',')}]`
      }
      // 只结构化比较普通对象：Date、Map、类实例这类对象的"内容"没有稳定定义，
      // 硬编码成字符串反而会把不同的值判成同一个键，按不可用处理更安全。
      const prototype = Object.getPrototypeOf(input)
      if (prototype !== Object.prototype && prototype !== null) return undefined
      const parts: string[] = []
      const record = input as Record<string, unknown>
      for (const key of Object.keys(record).sort()) {
        const encoded = encode(record[key])
        if (encoded === undefined) return undefined
        parts.push(`${JSON.stringify(key)}:${encoded}`)
      }
      return `object:{${parts.join(',')}}`
    } catch {
      // getter 抛错、代理异常等：按"键不可用"处理，闸门不能因此崩掉。
      return undefined
    } finally {
      path.delete(input)
    }
  }

  return encode(value)
}

/**
 * 最终闸门的增量求值器。
 *
 * 输出 JSONL 可能很大，最终闸门必须边读边算，不能把整个文件读进内存；
 * 因此这里做成"逐条喂入、最后结算"的形式。
 */
export class FinalQualityEvaluator {
  private readonly expect: CollectFinalExpect
  private readonly missingPaths: Array<{ field: string; segments: readonly string[] }>
  private readonly uniqueBySegments: readonly string[] | undefined
  private readonly missingCounts: Record<string, number>
  /** uniqueBy 的键指纹集合：存指纹而不是原值，内存占用与键长度无关。 */
  private readonly seenKeys = new Set<string>()
  /** 重复键的样本行号。 */
  private readonly duplicateSamples: number[] = []
  private totalCount = 0
  private missingKeyCount = 0
  private duplicateCount = 0
  /** 键存在但无法稳定序列化（循环引用、函数等）的条目数。 */
  private unusableKeyCount = 0

  constructor(expect: CollectFinalExpect) {
    this.expect = expect
    this.missingPaths = Object.keys(expect.maxMissingRatio ?? {}).map((field) => ({
      field,
      segments: compileQualitySegments(field),
    }))
    this.uniqueBySegments =
      expect.uniqueBy === undefined ? undefined : compileQualitySegments(expect.uniqueBy)
    this.missingCounts = {}
    for (const { field } of this.missingPaths) this.missingCounts[field] = 0
  }

  add(item: unknown): void {
    const index = this.totalCount
    this.totalCount += 1
    for (const { field, segments } of this.missingPaths) {
      if (isQualityMissing(readQualityPath(item, segments))) {
        this.missingCounts[field] = (this.missingCounts[field] ?? 0) + 1
      }
    }
    if (this.uniqueBySegments === undefined) return

    const value = readQualityPath(item, this.uniqueBySegments)
    if (isQualityMissing(value)) {
      this.missingKeyCount += 1
      return
    }
    const canonical = canonicalizeUniqueKey(value)
    if (canonical === undefined) {
      // 键没法稳定比较：算作不可用，而不是当成空串和别的条目撞成"重复"。
      this.unusableKeyCount += 1
      return
    }
    const fingerprint = createHash('sha256').update(canonical).digest('hex')
    if (this.seenKeys.has(fingerprint)) {
      this.duplicateCount += 1
      if (this.duplicateSamples.length < QUALITY_MAX_SAMPLES) {
        this.duplicateSamples.push(index)
      }
      return
    }
    this.seenKeys.add(fingerprint)
  }

  finish(): FinalQualityEvaluation {
    const failures: QualityFailure[] = []

    if (this.expect.totalMinItems !== undefined && this.totalCount < this.expect.totalMinItems) {
      failures.push({
        rule: 'TOTAL_MIN_ITEMS',
        message: `expected at least ${this.expect.totalMinItems} item(s) in the output but got ${this.totalCount}`,
        count: this.expect.totalMinItems - this.totalCount,
        samples: [],
        expected: this.expect.totalMinItems,
        actual: this.totalCount,
      })
    }

    if (
      this.expect.uniqueBy !== undefined &&
      (this.missingKeyCount > 0 || this.duplicateCount > 0 || this.unusableKeyCount > 0)
    ) {
      failures.push({
        rule: 'UNIQUE_BY',
        field: this.expect.uniqueBy,
        message: `${this.missingKeyCount} item(s) miss the unique key "${this.expect.uniqueBy}", ${this.duplicateCount} item(s) repeat it and ${this.unusableKeyCount} item(s) have a key value that cannot be serialized`,
        count: this.missingKeyCount + this.duplicateCount + this.unusableKeyCount,
        samples: [...this.duplicateSamples],
      })
    }

    for (const [field, allowed] of Object.entries(this.expect.maxMissingRatio ?? {})) {
      const missing = this.missingCounts[field] ?? 0
      const ratio = this.totalCount === 0 ? 0 : missing / this.totalCount
      if (ratio <= allowed + RATIO_EPSILON) continue
      failures.push({
        rule: 'MISSING_RATIO',
        field,
        message: `${missing} of ${this.totalCount} item(s) miss "${field}" (ratio ${ratio} exceeds the allowed ${allowed})`,
        count: missing,
        samples: [],
        expected: allowed,
        actual: ratio,
      })
    }

    const bounded = boundFailures(failures)
    return {
      ok: failures.length === 0,
      totalCount: this.totalCount,
      failures: bounded.failures,
      failureCount: bounded.failureCount,
      failuresTruncated: bounded.failuresTruncated,
      missingCounts: { ...this.missingCounts },
      duplicateCount: this.duplicateCount,
      unusableKeyCount: this.unusableKeyCount,
    }
  }
}

/** 一次性对一批条目求最终质量（测试与小数据量场景用；大文件走增量求值器）。 */
export function evaluateFinalQuality(
  items: Iterable<unknown>,
  expect: CollectFinalExpect,
): FinalQualityEvaluation {
  const evaluator = new FinalQualityEvaluator(expect)
  for (const item of items) evaluator.add(item)
  return evaluator.finish()
}

/** 条目级闸门的 actual 载荷：统计 + 有界失败列表。 */
export function describeItemQualityActual(evaluation: QualityEvaluation): Record<string, unknown> {
  return {
    itemCount: evaluation.stats.itemCount,
    invalidCount: evaluation.stats.invalidCount,
    invalidRatio: evaluation.stats.invalidRatio,
    failureCount: evaluation.failureCount,
    failuresTruncated: evaluation.failuresTruncated,
    failures: evaluation.failures,
  }
}

/** 最终闸门的 actual 载荷：统计 + 有界失败列表。 */
export function describeFinalQualityActual(
  evaluation: FinalQualityEvaluation,
): Record<string, unknown> {
  return {
    totalCount: evaluation.totalCount,
    missingCounts: evaluation.missingCounts,
    duplicateCount: evaluation.duplicateCount,
    unusableKeyCount: evaluation.unusableKeyCount,
    failureCount: evaluation.failureCount,
    failuresTruncated: evaluation.failuresTruncated,
    failures: evaluation.failures,
  }
}

/** 把失败列表拼成一句可读的摘要，用于错误消息。 */
export function describeQualityFailures(failures: QualityFailure[]): string {
  if (failures.length === 0) return 'no failure detail'
  return failures.map((failure) => failure.message).join('; ')
}
