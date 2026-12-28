/**
 * PDF 导出参数：CLI、协议校验与扩展共享的格式化与 Page.printToPDF 参数构造。
 * 默认值与旧版保持一致（printBackground=true、Letter 8.5x11in）。
 */

export const PDF_FORMATS = [
  'letter',
  'legal',
  'tabloid',
  'ledger',
  'a0',
  'a1',
  'a2',
  'a3',
  'a4',
  'a5',
  'a6',
] as const

/** 纸张格式的英寸宽高（与 Playwright crPdf 的 PagePaperFormats 保持一致）。 */
export const PDF_PAPER_SIZES: Record<
  (typeof PDF_FORMATS)[number],
  { width: number; height: number }
> = {
  letter: { width: 8.5, height: 11 },
  legal: { width: 8.5, height: 14 },
  tabloid: { width: 11, height: 17 },
  ledger: { width: 17, height: 11 },
  a0: { width: 33.1, height: 46.8 },
  a1: { width: 23.4, height: 33.1 },
  a2: { width: 16.54, height: 23.4 },
  a3: { width: 11.7, height: 16.54 },
  a4: { width: 8.27, height: 11.7 },
  a5: { width: 5.83, height: 8.27 },
  a6: { width: 4.13, height: 5.83 },
}

export interface PdfPrintOptions {
  format?: string
  landscape?: boolean
  paperWidth?: number
  paperHeight?: number
  scale?: number
  marginTop?: number
  marginBottom?: number
  marginLeft?: number
  marginRight?: number
  pageRanges?: string
  printBackground?: boolean
  preferCSSPageSize?: boolean
  displayHeaderFooter?: boolean
  headerTemplate?: string
  footerTemplate?: string
}

/** 规范化并校验纸张格式名（大小写不敏感）；非法返回 undefined。 */
export function normalizePdfFormat(value: string): string | undefined {
  const normalized = value.trim().toLowerCase()
  return (PDF_FORMATS as readonly string[]).includes(normalized) ? normalized : undefined
}

/**
 * 按参数构造 Page.printToPDF 的 CDP 参数。
 * CDP 本身不接收 format 字段（透传会被静默忽略回落默认纸张），这里与 Puppeteer/Playwright 一样
 * 在本地把 format 换算成 paperWidth/paperHeight 英寸值；format 与自定义尺寸的互斥由上层校验拦截。
 */
export function buildPrintToPDFParams(options: PdfPrintOptions): Record<string, unknown> {
  let paperWidth = options.paperWidth ?? 8.5
  let paperHeight = options.paperHeight ?? 11
  if (options.format !== undefined) {
    // 防御性归一化：协议校验不修改原 args，域层仍可能拿到未归一化的大小写
    const normalized = normalizePdfFormat(options.format)
    if (normalized) {
      const size = PDF_PAPER_SIZES[normalized as (typeof PDF_FORMATS)[number]]
      paperWidth = size.width
      paperHeight = size.height
    }
  }

  const params: Record<string, unknown> = {
    printBackground: options.printBackground ?? true,
    paperWidth,
    paperHeight,
  }

  if (options.landscape !== undefined) params.landscape = options.landscape
  if (options.scale !== undefined) params.scale = options.scale
  if (options.marginTop !== undefined) params.marginTop = options.marginTop
  if (options.marginBottom !== undefined) params.marginBottom = options.marginBottom
  if (options.marginLeft !== undefined) params.marginLeft = options.marginLeft
  if (options.marginRight !== undefined) params.marginRight = options.marginRight
  if (options.pageRanges !== undefined) params.pageRanges = options.pageRanges
  if (options.preferCSSPageSize !== undefined) {
    params.preferCSSPageSize = options.preferCSSPageSize
  }
  if (options.displayHeaderFooter !== undefined) {
    params.displayHeaderFooter = options.displayHeaderFooter
  }
  if (options.headerTemplate !== undefined) params.headerTemplate = options.headerTemplate
  if (options.footerTemplate !== undefined) params.footerTemplate = options.footerTemplate

  return params
}
