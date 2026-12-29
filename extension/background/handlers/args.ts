import { isRecord } from '../../../src/core/record.js'
import {
  readBooleanArg,
  readOptionalNumberArg,
  readOptionalStringArg,
} from '../command-router-context.js'
import type { CommandArgs, ScreenshotCaptureOptions } from '../types.js'

/** fillform 的字段参数：只保留同时带 selector 与 value 的合法项，非法项由校验层先拦截 */
export function readFillFormFields(args: CommandArgs): Array<{ selector: string; value: string }> {
  return Array.isArray(args.fields)
    ? args.fields.filter(
        (field): field is { selector: string; value: string } =>
          isRecord(field) && typeof field.selector === 'string' && typeof field.value === 'string',
      )
    : []
}

/** screenshot 的选项参数；quality=0 是合法取值，不能用真值判断丢掉 */
export function readScreenshotOptions(args: CommandArgs): ScreenshotCaptureOptions {
  const element = readOptionalStringArg(args, 'element')
  const format = readOptionalStringArg(args, 'format')
  const quality = readOptionalNumberArg(args, 'quality')
  const pdfPage = readOptionalNumberArg(args, 'pdfPage')
  // pdfPage 只接受正整数；非法值由 command-spec 先拦截，这里再做一次防御性收窄
  const normalizedPdfPage =
    pdfPage !== undefined && Number.isInteger(pdfPage) && pdfPage > 0 ? pdfPage : undefined
  return {
    full: readBooleanArg(args, 'full', false),
    annotate: readBooleanArg(args, 'annotate', false),
    ...(element ? { element } : {}),
    ...(format !== undefined ? { format } : {}),
    // quality=0 是合法取值，不能用真值判断丢掉
    ...(quality !== undefined ? { quality } : {}),
    ...(normalizedPdfPage !== undefined ? { pdfPage: normalizedPdfPage } : {}),
  }
}
