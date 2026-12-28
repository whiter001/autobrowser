import { describe, expect, test } from 'bun:test'
import { PDF_FORMATS, buildPrintToPDFParams, normalizePdfFormat } from '../src/core/pdf-options.js'

describe('normalizePdfFormat', () => {
  test('大小写不敏感并去除首尾空白', () => {
    expect(normalizePdfFormat(' A4 ')).toBe('a4')
    expect(normalizePdfFormat('Letter')).toBe('letter')
    expect(normalizePdfFormat('LEDGER')).toBe('ledger')
    expect(normalizePdfFormat('a0')).toBe('a0')
  })

  test('白名单之外的格式返回 undefined', () => {
    expect(normalizePdfFormat('')).toBeUndefined()
    expect(normalizePdfFormat('   ')).toBeUndefined()
    expect(normalizePdfFormat('a7')).toBeUndefined()
    expect(normalizePdfFormat('b5')).toBeUndefined()
    expect(normalizePdfFormat('a4-extra')).toBeUndefined()
    expect(PDF_FORMATS).toContain('a6')
  })
})

describe('buildPrintToPDFParams', () => {
  test('默认参数精确保持 printBackground=true 与 8.5x11in', () => {
    expect(buildPrintToPDFParams({})).toEqual({
      printBackground: true,
      paperWidth: 8.5,
      paperHeight: 11,
    })
  })

  test('指定 format 时换算为对应纸张英寸宽高且不向 CDP 传 format 字段', () => {
    const params = buildPrintToPDFParams({ format: 'A4' })

    expect(params).toEqual({ printBackground: true, paperWidth: 8.27, paperHeight: 11.7 })
    expect(params).not.toHaveProperty('format')
  })

  test('仅指定单边纸张尺寸时另一边保持默认值', () => {
    expect(buildPrintToPDFParams({ paperWidth: 10 })).toEqual({
      printBackground: true,
      paperWidth: 10,
      paperHeight: 11,
    })
    expect(buildPrintToPDFParams({ paperHeight: 14 })).toEqual({
      printBackground: true,
      paperWidth: 8.5,
      paperHeight: 14,
    })
  })

  test('可选打印参数在 != undefined 时透传，显式 false 生效', () => {
    expect(
      buildPrintToPDFParams({
        format: 'letter',
        landscape: true,
        scale: 0.75,
        marginTop: 1,
        marginBottom: 1.5,
        marginLeft: 2,
        marginRight: 2.5,
        pageRanges: '1-3,5',
        printBackground: false,
        preferCSSPageSize: true,
        displayHeaderFooter: true,
        headerTemplate: '<header>H</header>',
        footerTemplate: '<footer>F</footer>',
      }),
    ).toEqual({
      printBackground: false,
      paperWidth: 8.5,
      paperHeight: 11,
      landscape: true,
      scale: 0.75,
      marginTop: 1,
      marginBottom: 1.5,
      marginLeft: 2,
      marginRight: 2.5,
      pageRanges: '1-3,5',
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<header>H</header>',
      footerTemplate: '<footer>F</footer>',
    })
  })

  test('自定义纸张尺寸与可选参数组合时同样透传', () => {
    expect(
      buildPrintToPDFParams({
        paperWidth: 10,
        paperHeight: 14,
        landscape: true,
        printBackground: false,
      }),
    ).toEqual({
      printBackground: false,
      paperWidth: 10,
      paperHeight: 14,
      landscape: true,
    })
  })
})
