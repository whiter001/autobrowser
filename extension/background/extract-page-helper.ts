/**
 * 页面内 extract 的核心逻辑；由 scripts/page-script-entries/extract-page-helper.ts
 * 经 build:page-scripts 编译成自包含片段，src/node/extract.ts 再把片段拼进
 * EXTRACT_PAGE_SCRIPT。用户选择器只通过 eval 的 args 注入，不拼接进源码。
 */

import { EXTRACT_MAX_ERRORS } from '../../src/core/extract.js'
import type {
  ExtractFieldError,
  ExtractFieldType,
  ExtractPageInput,
  ExtractPageResult,
} from '../../src/core/extract.js'

/** 在页面文档上按 spec 抽取字段并统计质量；返回结构与 ExtractPageResult 一致。 */
export function extractPageItems(spec: ExtractPageInput): ExtractPageResult {
  const fieldNames = Object.keys(spec.fields)
  const maxErrors = EXTRACT_MAX_ERRORS
  const missingFields: Record<string, number> = {}
  const errors: ExtractFieldError[] = []
  let totalErrorCount = 0
  const recordError = (
    rowIndex: number,
    field: string,
    code: ExtractFieldError['code'],
    message: string,
  ): void => {
    totalErrorCount += 1
    if (errors.length < maxErrors) errors.push({ rowIndex, field, code, message })
  }
  const assertSelector = (selector: string, label: string): void => {
    try {
      document.querySelector(selector)
    } catch {
      throw new Error(label + ' is not a valid CSS selector: ' + selector)
    }
  }
  assertSelector(spec.itemSelector, 'itemSelector')
  for (const name of fieldNames) {
    missingFields[name] = 0
    const fieldSelector = spec.fields[name]!.selector
    if (fieldSelector) assertSelector(fieldSelector, 'fields.' + name + '.selector')
  }
  const nodes = document.querySelectorAll(spec.itemSelector)
  const matchedCount = nodes.length
  const scannedCount = Math.min(matchedCount, spec.limit)
  const items: Record<string, unknown>[] = []
  let invalidCount = 0
  type Converted = { ok: true; value: unknown } | { ok: false; message: string }
  const convert = (value: string, type: ExtractFieldType): Converted => {
    if (type === 'number') {
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) return { ok: false, message: 'expected a number' }
      return { ok: true, value: parsed }
    }
    if (type === 'boolean') {
      const lower = value.toLowerCase()
      if (lower === 'true' || lower === '1') return { ok: true, value: true }
      if (lower === 'false' || lower === '0') return { ok: true, value: false }
      return { ok: false, message: 'expected true, false, 1 or 0' }
    }
    if (type === 'url') {
      try {
        return { ok: true, value: new URL(value, document.baseURI).href }
      } catch {
        return { ok: false, message: 'expected an absolute or relative URL' }
      }
    }
    return { ok: true, value }
  }
  for (let rowIndex = 0; rowIndex < scannedCount; rowIndex += 1) {
    const root = nodes[rowIndex]!
    const row: Record<string, unknown> = {}
    let invalid = false
    for (const name of fieldNames) {
      const field = spec.fields[name]!
      const node = (
        field.selector ? root.querySelector(field.selector) : root
      ) as HTMLElement | null
      let raw: string | null = null
      if (node) {
        if (field.attr) {
          const attributeValue = node.getAttribute(field.attr)
          raw = typeof attributeValue === 'string' ? attributeValue.trim() : null
        } else if (field.type === 'html') {
          raw = typeof node.outerHTML === 'string' ? node.outerHTML : null
        } else {
          const inner = typeof node.innerText === 'string' ? node.innerText : ''
          const fallback = typeof node.textContent === 'string' ? node.textContent : ''
          raw = (inner.trim() || fallback).trim()
        }
      }
      if (raw === null || raw === '') {
        missingFields[name] = (missingFields[name] ?? 0) + 1
        row[name] = null
        if (field.required) {
          invalid = true
          recordError(
            rowIndex,
            name,
            'FIELD_REQUIRED_MISSING',
            'required field is missing or empty',
          )
        }
        continue
      }
      // html 且无 attr 时 raw 已是 outerHTML 原文，不能再走 convert（否则被转义成普通文本）
      if (field.type === 'html' && !field.attr) {
        row[name] = raw
        continue
      }
      const converted = convert(raw, field.type)
      if (!converted.ok) {
        row[name] = null
        recordError(rowIndex, name, 'FIELD_TYPE_INVALID', converted.message)
        if (field.required) invalid = true
        continue
      }
      row[name] = converted.value
    }
    if (invalid) invalidCount += 1
    else items.push(row)
  }
  return {
    matchedCount,
    scannedCount,
    invalidCount,
    items,
    missingFields,
    errors,
    totalErrorCount,
  }
}
