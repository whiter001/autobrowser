import { describe, expect, test } from 'bun:test'
import { readScreenshotOptions } from '../extension/background/handlers/args.js'
import { createScreenshotFeature } from '../extension/background/page-observe-screenshot.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type { CommandExecutionContext } from '../extension/background/operation-types.js'
import type {
  PdfBrowserApi,
  PdfFrameInfo,
  PdfInjectionResult,
  PdfScriptInjection,
} from '../extension/background/page-observe-pdf.js'
import {
  compositePdfOverlay,
  normalizePdfPageNumber,
  renderPdfPageToDataUrl,
  type PdfRenderFunctionResult,
} from '../extension/background/page-observe-pdf-screenshot.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  ExtensionState,
  NetworkRequestRecord,
  SendDebuggerCommand,
  TabInput,
} from '../extension/background/types.js'
import { validateCommandArgs } from '../src/core/command-spec/index.js'
import { stub, stubTab } from './test-doubles.js'

async function withGlobals<T>(
  overrides: Record<string, unknown>,
  run: () => Promise<T>,
): Promise<T> {
  const scope = globalThis as typeof globalThis & Record<string, unknown>
  const keys = Object.keys(overrides)
  const previous = keys.map((key) => ({
    had: Object.prototype.hasOwnProperty.call(scope, key),
    value: scope[key],
  }))
  for (const key of keys) Reflect.set(globalThis, key, overrides[key])
  try {
    return await run()
  } finally {
    keys.forEach((key, index) => {
      const entry = previous[index]!
      if (entry.had) Reflect.set(globalThis, key, entry.value)
      else delete scope[key]
    })
  }
}

function pdfBytes(text = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'): Uint8Array {
  return new TextEncoder().encode(text)
}

function chunkedResponse(
  chunks: Uint8Array[],
  options: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(body, {
    status: options.status ?? 200,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  })
}

function createRenderFakePdfLib(
  options: {
    numPages?: number
    pageWidth?: number
    pageHeight?: number
    rejectWith?: Error
    renderError?: Error
  } = {},
) {
  const documents: Array<Record<string, unknown>> = []
  const renderCalls: Array<{ pageNumber: number; background?: unknown }> = []
  const workerOptions = { workerSrc: '' }
  let destroyed = 0
  const lib = {
    GlobalWorkerOptions: workerOptions,
    getDocument: (params: Record<string, unknown>) => {
      documents.push(params)
      return {
        promise: options.rejectWith
          ? Promise.reject(options.rejectWith)
          : Promise.resolve({
              numPages: options.numPages ?? 3,
              getPage: async (pageNumber: number) => ({
                getViewport: ({ scale }: { scale: number }) => ({
                  width: (options.pageWidth ?? 600) * scale,
                  height: (options.pageHeight ?? 800) * scale,
                }),
                render: (renderParams: Record<string, unknown>) => {
                  renderCalls.push({
                    pageNumber,
                    ...(typeof renderParams.background === 'string'
                      ? { background: renderParams.background }
                      : {}),
                  })
                  return {
                    promise: options.renderError
                      ? Promise.reject(options.renderError)
                      : Promise.resolve(),
                  }
                },
                cleanup: () => {},
              }),
              destroy: async () => {
                destroyed += 1
              },
            }),
        destroy: async () => {
          destroyed += 1
        },
      }
    },
  }
  return { lib, workerOptions, documents, renderCalls, destroyed: () => destroyed }
}

function createRenderFakeDocument() {
  const canvases: Array<{ width: number; height: number }> = []
  const toDataURLArgs: Array<{ mimeType: string; quality: number | undefined }> = []
  const fillRectCalls: unknown[][] = []
  const document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element: ${tag}`)
      const canvas = {
        width: 0,
        height: 0,
        getContext: (kind: string) => {
          if (kind !== '2d') return null
          return { fillStyle: '', fillRect: (...args: unknown[]) => fillRectCalls.push(args) }
        },
        toDataURL: (mimeType: string, quality?: number) => {
          toDataURLArgs.push({ mimeType, quality })
          return `data:${mimeType};base64,UERG`
        },
      }
      canvases.push(canvas)
      return canvas
    },
  }
  return { document, canvases, toDataURLArgs, fillRectCalls }
}

const baseRenderOptions = {
  url: 'https://example.com/doc.pdf',
  workerUrl: 'chrome-extension://testid/vendor/pdfjs/pdf.worker.min.js',
  pageNumber: 2,
  maxBytes: 20 * 1024 * 1024,
  timeoutMs: 5000,
  outputMimeType: 'image/png' as const,
  targetWidthPx: 1200,
}

describe('PDF 页渲染自包含函数', () => {
  test('按目标宽度渲染指定页并返回图片 dataUrl/base64', async () => {
    const fake = createRenderFakePdfLib({ numPages: 4, pageWidth: 600, pageHeight: 800 })
    const doc = createRenderFakeDocument()
    const fetches: Array<{ url: string; init?: RequestInit | undefined }> = []

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: async (url: string, init?: RequestInit) => {
          fetches.push({ url, init })
          return chunkedResponse([pdfBytes()])
        },
      },
      () => renderPdfPageToDataUrl(baseRenderOptions),
    )

    expect(result.status).toBe('ok')
    expect(result.pages).toBe(4)
    expect(result.page).toBe(2)
    expect(result.requestedPage).toBe(2)
    expect(result.pageClamped).toBe(false)
    expect(result.dataUrl).toBe('data:image/png;base64,UERG')
    expect(result.base64).toBe('UERG')
    expect(result.mimeType).toBe('image/png')
    expect(result.width).toBe(1200)
    expect(result.height).toBe(1600)
    expect(fake.workerOptions.workerSrc).toBe(baseRenderOptions.workerUrl)
    expect(fake.documents[0]?.isEvalSupported).toBe(false)
    expect(fake.documents[0]?.disableFontFace).toBe(false)
    expect(fake.renderCalls[0]?.pageNumber).toBe(2)
    expect(fake.renderCalls[0]?.background).toBe('#ffffff')
    expect(fetches[0]?.url).toBe(baseRenderOptions.url)
    expect(fetches[0]?.init?.credentials).toBe('include')
    expect(doc.toDataURLArgs).toEqual([{ mimeType: 'image/png', quality: undefined }])
    expect(doc.fillRectCalls).toHaveLength(1)
    expect(fake.destroyed()).toBeGreaterThan(0)
  })

  test('jpeg 输出带 quality，页码超出总页数时夹到最后一页', async () => {
    const fake = createRenderFakePdfLib({ numPages: 3 })
    const doc = createRenderFakeDocument()

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: async () => chunkedResponse([pdfBytes()]),
      },
      () =>
        renderPdfPageToDataUrl({
          ...baseRenderOptions,
          pageNumber: 99,
          outputMimeType: 'image/jpeg',
          outputQuality: 0.85,
          targetWidthPx: 600,
        }),
    )

    expect(result.status).toBe('ok')
    expect(result.page).toBe(3)
    expect(result.requestedPage).toBe(99)
    expect(result.pageClamped).toBe(true)
    expect(result.mimeType).toBe('image/jpeg')
    expect(result.dataUrl).toBe('data:image/jpeg;base64,UERG')
    expect(fake.renderCalls[0]?.pageNumber).toBe(3)
    expect(doc.toDataURLArgs).toEqual([{ mimeType: 'image/jpeg', quality: 0.85 }])
  })

  test('响应不是 PDF 时返回 unavailable 且不打开 pdf.js', async () => {
    const fake = createRenderFakePdfLib()
    const doc = createRenderFakeDocument()

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: async () =>
          chunkedResponse([new TextEncoder().encode('<html>login required</html>')]),
      },
      () => renderPdfPageToDataUrl(baseRenderOptions),
    )

    expect(result.status).toBe('unavailable')
    expect(result.reason).toContain('%PDF-')
    expect(fake.documents).toHaveLength(0)
  })

  test('密码保护的 PDF 返回 unavailable 并说明原因', async () => {
    const failure = new Error('No password given')
    failure.name = 'PasswordException'
    const fake = createRenderFakePdfLib({ rejectWith: failure })
    const doc = createRenderFakeDocument()

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: async () => chunkedResponse([pdfBytes()]),
      },
      () => renderPdfPageToDataUrl(baseRenderOptions),
    )

    expect(result.status).toBe('unavailable')
    expect(result.reason).toContain('password')
  })

  test('下载超过 deadline 时中止并标记 timedOut', async () => {
    const fake = createRenderFakePdfLib()
    const doc = createRenderFakeDocument()

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            })
          }),
      },
      () => renderPdfPageToDataUrl({ ...baseRenderOptions, timeoutMs: 20 }),
    )

    expect(result.status).toBe('unavailable')
    expect(result.timedOut).toBe(true)
  })

  test('函数序列化后仍自包含（模拟 executeScript 注入）', async () => {
    const source = renderPdfPageToDataUrl.toString()
    const reloaded = new Function(`return (${source})`)() as typeof renderPdfPageToDataUrl
    const fake = createRenderFakePdfLib({ numPages: 1 })
    const doc = createRenderFakeDocument()

    const result = await withGlobals(
      {
        pdfjsLib: fake.lib,
        document: doc.document,
        fetch: async () => chunkedResponse([pdfBytes()]),
      },
      () => reloaded({ ...baseRenderOptions, pageNumber: 1, targetWidthPx: 600 }),
    )

    expect(result.status).toBe('ok')
    expect(result.page).toBe(1)
  })
})

function renderOk(overrides: Partial<PdfRenderFunctionResult> = {}): PdfRenderFunctionResult {
  return {
    status: 'ok',
    dataUrl: 'data:image/png;base64,UERG',
    base64: 'UERG',
    mimeType: 'image/png',
    width: 400,
    height: 300,
    pages: 3,
    page: 1,
    requestedPage: 1,
    pageClamped: false,
    ...overrides,
  }
}

function createScreenshotHarness(options: {
  tabUrl?: string
  probe?: unknown
  elementRect?: unknown
  mainScroll?: { x: number; y: number }
  frames?: PdfFrameInfo[]
  networkRequests?: NetworkRequestRecord[]
  captureData?: string
  renderResult?: PdfRenderFunctionResult
  renderError?: Error
}) {
  const debuggerCalls: Array<{
    method: string
    params?: Record<string, unknown> | undefined
    timeoutOverrideMs?: number | undefined
  }> = []
  const expressions: Array<{ expression: string; options?: Record<string, unknown> | undefined }> =
    []
  const fileInjections: Array<{ target: Record<string, unknown>; files: string[] }> = []
  const renderInjections: Array<{ target: Record<string, unknown>; args: unknown[] }> = []
  const evaluateValue =
    options.elementRect !== undefined ? options.elementRect : (options.probe ?? null)

  const browser: PdfBrowserApi = {
    executeScript: async <TArgs extends unknown[], TResult>(
      injection: PdfScriptInjection<TArgs, TResult>,
    ): Promise<PdfInjectionResult<TResult>[]> => {
      renderInjections.push({
        target: injection.target as unknown as Record<string, unknown>,
        args: [...injection.args],
      })
      if (options.renderError) throw options.renderError
      const result = options.renderResult ?? renderOk()
      return [{ frameId: 0, result: result as TResult }]
    },
    executeScriptFiles: async (injection) => {
      fileInjections.push({
        target: injection.target as unknown as Record<string, unknown>,
        files: injection.files,
      })
    },
    getAllFrames: async () => options.frames ?? [],
    getExtensionUrl: (relativePath) => `chrome-extension://testid/${relativePath}`,
  }

  const state = stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({
      selectedFrames: new Map(),
      pageEpochs: new Map(),
    }),
    session: stub<ExtensionState['session']>({ dialogs: new Map() }),
    network: stub<ExtensionState['network']>({ requests: options.networkRequests ?? [] }),
  })

  const sendDebuggerCommand: SendDebuggerCommand = async <TResult = unknown>(
    _tabId: number,
    method: string,
    params?: Record<string, unknown>,
    _context?: CommandExecutionContext,
    timeoutOverrideMs?: number,
  ) => {
    debuggerCalls.push({ method, params, timeoutOverrideMs })
    if (method === 'Page.enable') return {} as TResult
    if (method === 'Page.captureScreenshot') {
      return { data: options.captureData ?? 'U0NSRUVOU0hPVA==' } as TResult
    }
    return {} as TResult
  }

  const evaluateInTabContext: EvaluateInTabContext = async <TValue = unknown>(
    _tabId: TabInput,
    expression: string,
    evalOptions?: EvaluateInTabContextOptions,
  ) => {
    expressions.push({ expression, options: evalOptions })
    const value = (
      expression.includes('document.contentType')
        ? evaluateValue
        : expression.includes('window.scrollX')
          ? (options.mainScroll ?? { x: 0, y: 0 })
          : evaluateValue
    ) as TValue | null
    return { tab: stubTab(1), response: { result: {} }, value }
  }

  const feature = createScreenshotFeature(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async () =>
        stubTab(1, {
          url: options.tabUrl ?? 'https://example.com/app',
          title: 'app',
          active: true,
        }),
      resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
        tab: stubTab(1),
        pageEpoch: 1,
        resolvedSelector: selector,
      }),
      resolveFrameTarget: async () => {
        throw new Error('unused in pdf screenshot tests')
      },
      evaluateInTabContext,
      sendDebuggerCommand,
      pdfBrowser: browser,
    }),
  )

  return { feature, debuggerCalls, expressions, fileInjections, renderInjections }
}

describe('screenshot 的 PDF 直出与 overlay 合成', () => {
  test('顶层 PDF 页面直接渲染指定页，不再返回灰块截图', async () => {
    const h = createScreenshotHarness({
      tabUrl: 'https://example.com/doc.pdf',
      probe: {
        contentType: 'application/pdf',
        hasPdfEmbed: false,
        url: 'https://example.com/doc.pdf',
        viewportWidth: 1000,
        viewportHeight: 800,
        devicePixelRatio: 2,
        iframes: [],
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/doc.pdf',
          documentId: 'doc-top',
        },
      ],
      renderResult: renderOk({ pages: 3, page: 2, requestedPage: 2 }),
    })

    const result = (await h.feature.captureScreenshot(1, { pdfPage: 2 }, null)) as Record<
      string,
      unknown
    >

    expect(result.pdfRendered).toBe(true)
    expect(result.pdfRenderMode).toBe('direct')
    expect(result.pdfPages).toBe(3)
    expect(result.pdfPage).toBe(2)
    expect(result.pdfUrl).toBe('https://example.com/doc.pdf')
    expect(result.data).toBe('UERG')
    expect(result.dataUrl).toBe('data:image/png;base64,UERG')
    expect(result.mimeType).toBe('image/png')
    expect(result.tabId).toBe(1)
    expect(h.debuggerCalls.map((call) => call.method)).not.toContain('Page.captureScreenshot')
    expect(h.fileInjections).toHaveLength(1)
    expect(h.fileInjections[0]?.target).toEqual({ tabId: 1, frameIds: [0] })
    expect(h.fileInjections[0]?.files).toEqual([
      'chrome-extension://testid/vendor/pdfjs/pdf.min.js',
      'chrome-extension://testid/vendor/pdfjs/pdf.worker.min.js',
    ])
    expect(h.renderInjections).toHaveLength(1)
    const renderOptions = h.renderInjections[0]?.args[0] as Record<string, unknown>
    expect(renderOptions.url).toBe('https://example.com/doc.pdf')
    expect(renderOptions.pageNumber).toBe(2)
    expect(renderOptions.outputMimeType).toBe('image/png')
    // 视口 1000 CSS px × dpr 2 = 2000px 目标宽度，未超过 1200 CSS 上限
    expect(renderOptions.targetWidthPx).toBe(2000)
    expect(renderOptions.workerUrl).toBe('chrome-extension://testid/vendor/pdfjs/pdf.worker.min.js')
  })

  test('探测失败时仍通过顶层 PDF 视图器 frame 与网络 mime 识别并渲染', async () => {
    const h = createScreenshotHarness({
      tabUrl: 'https://example.com/previewFileById?id=9',
      probe: null,
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?file=https%3A%2F%2Fexample.com%2FpreviewFileById%3Fid%3D9',
          documentId: 'doc-viewer',
        },
      ],
      networkRequests: [
        {
          tabId: 1,
          url: 'https://example.com/previewFileById?id=9',
          responseMimeType: 'application/pdf',
        },
      ],
      renderResult: renderOk({ pages: 1, page: 1 }),
    })

    const result = (await h.feature.captureScreenshot(1, {}, null)) as Record<string, unknown>

    expect(result.pdfRendered).toBe(true)
    expect(result.pdfRenderMode).toBe('direct')
    expect(result.pdfUrl).toBe('https://example.com/previewFileById?id=9')
    expect(h.fileInjections[0]?.target).toEqual({ tabId: 1, documentIds: ['doc-viewer'] })
    expect(h.debuggerCalls.map((call) => call.method)).not.toContain('Page.captureScreenshot')
  })

  test('选中的 frame 指向 PDF iframe 时直接渲染该 PDF', async () => {
    const h = createScreenshotHarness({
      probe: {
        contentType: 'application/pdf',
        hasPdfEmbed: false,
        url: 'https://example.com/previewFileById?id=2',
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        iframes: [],
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/app',
          documentId: 'doc-top',
        },
        {
          frameId: 7,
          parentFrameId: 0,
          url: 'https://example.com/previewFileById?id=2',
          documentId: 'doc-frame',
        },
      ],
      renderResult: renderOk({ pages: 2, page: 1 }),
    })

    const result = (await h.feature.captureScreenshot(1, {}, '#pdf-frame')) as Record<
      string,
      unknown
    >

    expect(result.pdfRendered).toBe(true)
    expect(result.pdfRenderMode).toBe('direct')
    expect(result.pdfUrl).toBe('https://example.com/previewFileById?id=2')
    expect(h.fileInjections[0]?.target).toEqual({ tabId: 1, documentIds: ['doc-frame'] })
    expect(h.debuggerCalls.map((call) => call.method)).not.toContain('Page.captureScreenshot')
  })

  test('--element 指向 PDF iframe 时直接渲染该 PDF', async () => {
    const h = createScreenshotHarness({
      elementRect: {
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        viewportWidth: 1000,
        viewportHeight: 800,
        devicePixelRatio: 1,
        tagName: 'IFRAME',
        iframeSrc: 'https://example.com/previewFileById?id=1',
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/app',
          documentId: 'doc-top',
        },
        {
          frameId: 7,
          parentFrameId: 0,
          url: 'https://example.com/previewFileById?id=1',
          documentId: 'doc-frame',
        },
      ],
      renderResult: renderOk({ pages: 1, page: 1 }),
    })

    const result = (await h.feature.captureScreenshot(1, { element: '#pdf' }, null)) as Record<
      string,
      unknown
    >

    expect(result.pdfRendered).toBe(true)
    expect(result.pdfRenderMode).toBe('direct')
    expect(result.element).toBe('#pdf')
    expect(result.pdfUrl).toBe('https://example.com/previewFileById?id=1')
    expect(result.pdfPages).toBe(1)
    expect(h.debuggerCalls.map((call) => call.method)).not.toContain('Page.captureScreenshot')
    expect(h.fileInjections[0]?.target).toEqual({ tabId: 1, documentIds: ['doc-frame'] })
    const renderOptions = h.renderInjections[0]?.args[0] as Record<string, unknown>
    expect(renderOptions.url).toBe('https://example.com/previewFileById?id=1')
    expect(renderOptions.targetWidthPx).toBe(1000)
  })

  test('普通视口截图把可见 PDF iframe 渲染后合成覆盖灰块', async () => {
    const drawImageCalls: unknown[][] = []
    const fillRectCalls: unknown[][] = []
    class FakeOffscreenCanvas {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }
      getContext(kind: string) {
        expect(kind).toBe('2d')
        return {
          fillStyle: '',
          fillRect: (...args: unknown[]) => fillRectCalls.push(args),
          drawImage: (...args: unknown[]) => drawImageCalls.push(args),
        }
      }
      async convertToBlob(opts: { type: string }) {
        return new Blob([new Uint8Array([1, 2, 3])], { type: opts.type })
      }
    }
    const fakeCreateImageBitmap = async (blob: Blob) => {
      const isPdf = blob.type === 'image/jpeg'
      return {
        width: isPdf ? 400 : 800,
        height: isPdf ? 300 : 600,
        close: () => {},
      }
    }

    const h = createScreenshotHarness({
      tabUrl: 'https://example.com/app',
      probe: {
        contentType: 'text/html',
        hasPdfEmbed: false,
        url: 'https://example.com/app',
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        iframes: [
          {
            src: 'https://example.com/doc.pdf',
            x: 100,
            y: 50,
            width: 400,
            height: 300,
            documentX: 100,
            documentY: 50,
          },
          {
            src: 'https://example.com/other.html',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            documentX: 0,
            documentY: 0,
          },
        ],
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/app',
          documentId: 'doc-top',
        },
        {
          frameId: 7,
          parentFrameId: 0,
          url: 'https://example.com/doc.pdf',
          documentId: 'doc-frame',
        },
      ],
      networkRequests: [
        {
          tabId: 1,
          url: 'https://example.com/doc.pdf',
          responseMimeType: 'application/pdf',
        },
        {
          tabId: 1,
          url: 'https://example.com/other.html',
          responseMimeType: 'text/html',
        },
      ],
      captureData: 'U0NSRUVOU0hPVA==',
      renderResult: renderOk({
        dataUrl: 'data:image/jpeg;base64,UERG',
        base64: 'UERG',
        mimeType: 'image/jpeg',
        pages: 5,
        page: 1,
        requestedPage: 1,
        width: 400,
        height: 300,
      }),
    })

    const result = (await withGlobals(
      {
        OffscreenCanvas: FakeOffscreenCanvas,
        createImageBitmap: fakeCreateImageBitmap,
      },
      () => h.feature.captureScreenshot(1, {}, null),
    )) as Record<string, unknown>

    expect(result.pdfRendered).toBe(true)
    expect(result.pdfRenderMode).toBe('overlay')
    expect(result.pdfPages).toBe(5)
    expect(result.pdfPage).toBe(1)
    expect(result.pdfUrl).toBe('https://example.com/doc.pdf')
    expect(result.data).toBe('AQID')
    expect(result.dataUrl).toBe('data:image/png;base64,AQID')
    expect(result.mimeType).toBe('image/png')
    expect(result.pdfOverlays).toHaveLength(1)
    expect(h.renderInjections).toHaveLength(1)
    const renderOptions = h.renderInjections[0]?.args[0] as Record<string, unknown>
    expect(renderOptions.url).toBe('https://example.com/doc.pdf')
    expect(renderOptions.outputMimeType).toBe('image/jpeg')
    expect(renderOptions.outputQuality).toBe(0.85)
    expect(renderOptions.targetWidthPx).toBe(400)
    expect(h.fileInjections[0]?.target).toEqual({ tabId: 1, documentIds: ['doc-frame'] })
    expect(drawImageCalls).toHaveLength(2)
    expect(drawImageCalls[1]?.slice(1)).toEqual([100, 50, 400, 300])
    expect(fillRectCalls).toEqual([[100, 50, 400, 300]])
  })

  test('overlay 渲染失败时回退原截图并附 warnings/suggestedAction', async () => {
    const h = createScreenshotHarness({
      tabUrl: 'https://example.com/app',
      probe: {
        contentType: 'text/html',
        hasPdfEmbed: false,
        url: 'https://example.com/app',
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        iframes: [
          {
            src: 'https://example.com/doc.pdf',
            x: 100,
            y: 50,
            width: 400,
            height: 300,
            documentX: 100,
            documentY: 50,
          },
        ],
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/app',
          documentId: 'doc-top',
        },
        {
          frameId: 7,
          parentFrameId: 0,
          url: 'https://example.com/doc.pdf',
          documentId: 'doc-frame',
        },
      ],
      networkRequests: [
        {
          tabId: 1,
          url: 'https://example.com/doc.pdf',
          responseMimeType: 'application/pdf',
        },
      ],
      captureData: 'U0NSRUVOU0hPVA==',
      renderResult: { status: 'unavailable', reason: 'boom' },
    })

    const result = (await h.feature.captureScreenshot(1, {}, null)) as Record<string, unknown>

    expect(result.data).toBe('U0NSRUVOU0hPVA==')
    expect(result.pdfRendered).toBe(false)
    expect(result.pdfRenderMode).toBe('overlay')
    expect(result.pdfUrl).toBe('https://example.com/doc.pdf')
    expect(result.warnings).toEqual([expect.stringContaining('boom')])
    expect(result.suggestedAction).toEqual(expect.stringContaining('PDF'))
    expect(h.debuggerCalls.map((call) => call.method)).toContain('Page.captureScreenshot')
  })

  test('顶层 PDF 渲染抛错时回退普通截图并附 warnings/suggestedAction', async () => {
    const h = createScreenshotHarness({
      tabUrl: 'https://example.com/doc.pdf',
      probe: {
        contentType: 'application/pdf',
        hasPdfEmbed: false,
        url: 'https://example.com/doc.pdf',
        viewportWidth: 1000,
        viewportHeight: 800,
        devicePixelRatio: 1,
        iframes: [],
      },
      frames: [
        {
          frameId: 0,
          parentFrameId: -1,
          url: 'https://example.com/doc.pdf',
          documentId: 'doc-top',
        },
      ],
      captureData: 'U0NSRUVOU0hPVA==',
      renderError: new Error('bridge broke'),
    })

    const result = (await h.feature.captureScreenshot(1, { pdfPage: 2 }, null)) as Record<
      string,
      unknown
    >

    expect(result.data).toBe('U0NSRUVOU0hPVA==')
    expect(result.pdfRendered).toBe(false)
    expect(result.pdfRenderMode).toBe('direct')
    expect(result.pdfUrl).toBe('https://example.com/doc.pdf')
    expect(result.pdfPage).toBe(2)
    expect(result.warnings).toEqual([expect.stringContaining('bridge broke')])
    expect(result.suggestedAction).toEqual(expect.stringContaining('PDF'))
    expect(h.debuggerCalls.map((call) => call.method)).toContain('Page.captureScreenshot')
  })
})

describe('overlay 合成与 pdfPage 参数', () => {
  test('缺少 OffscreenCanvas/createImageBitmap 时跳过合成并报告原因', async () => {
    const result = await withGlobals(
      { OffscreenCanvas: undefined, createImageBitmap: undefined },
      () =>
        compositePdfOverlay({
          screenshotBase64: 'U0NSRUVOU0hPVA==',
          screenshotMimeType: 'image/png',
          clipCssWidth: 800,
          clipCssHeight: 600,
          overlays: [
            {
              base64: 'UERG',
              mimeType: 'image/jpeg',
              rect: { x: 0, y: 0, width: 100, height: 100 },
            },
          ],
          outputMimeType: 'image/png',
        }),
    )

    expect(result).toEqual({
      ok: false,
      reason: 'overlay compositing is not available in this environment',
    })
  })

  test('pdfPage 只接受正整数，非 PDF 截图忽略该参数', () => {
    expect(() => validateCommandArgs('screenshot', { pdfPage: 2 })).not.toThrow()
    expect(() => validateCommandArgs('screenshot', { full: true, pdfPage: 1 })).not.toThrow()
    expect(() => validateCommandArgs('screenshot', { pdfPage: 1, element: '#card' })).not.toThrow()

    for (const pdfPage of [0, -1, 1.5]) {
      let error: unknown
      try {
        validateCommandArgs('screenshot', { pdfPage })
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({
        code: 'INVALID_COMMAND_ARGS',
        details: { field: 'pdfPage', value: pdfPage },
      })
    }

    expect(readScreenshotOptions({ pdfPage: 3 })).toMatchObject({ pdfPage: 3 })
    expect(readScreenshotOptions({ pdfPage: 0 })).not.toHaveProperty('pdfPage')
    expect(readScreenshotOptions({ pdfPage: 1.5 })).not.toHaveProperty('pdfPage')
    expect(normalizePdfPageNumber(undefined)).toBe(1)
    expect(normalizePdfPageNumber(0)).toBe(1)
    expect(normalizePdfPageNumber(2.9)).toBe(2)
  })
})
