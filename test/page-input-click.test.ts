import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  NetworkRequestRecord,
  ResolveElementSelectorForTab,
  ResolveFrameTarget,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'
import { executePageExpression } from './fixtures/page-input-helpers.js'

describe('page input click CDP-first priority', () => {
  interface ClickHarnessOptions {
    evaluateValues: unknown[]
    /** 点击是否触发导航：CDP 路径在 Input.dispatchMouseEvent 时、JS 路径在 node.click() 时递增 pageEpoch */
    navigates?: boolean
    /** getTargetTab 返回的当前 URL（导航后回显用），缺省与 tab 初始 URL 相同 */
    currentTabUrl?: string
    fileResponse?: boolean
    delayedFileResponse?: boolean
    browserDownload?: boolean
    /** 每次 CDP 点击（mousePressed）后追加的网络请求记录，用于内联 PDF 等文件响应判定 */
    clickRequests?: NetworkRequestRecord[]
    /** 每次 CDP 点击（mousePressed）后新增的下载记录；索引按点击次数递增 */
    downloadsByClick?: Array<Array<{ id: number; url: string; filename?: string; state?: string }>>
    observedEvents?: string[]
    cdpError?: Error
    /** 目标输入位于 .ant-select：DOM 回退脚本会识别它并回传展开态 */
    antSelect?: boolean
    /** DOM 回退脚本读到的展开态（默认关闭） */
    antSelectOpenInitially?: boolean
    /** 等一拍后重查到的展开态：默认仍关闭，触发键盘恢复 */
    antSelectOpenAfterSettle?: boolean
    /** 发送 ArrowDown 后读回的展开态（默认已展开） */
    antSelectOpenAfterArrowDown?: boolean
    /** 让 ArrowDown 的 keyDown 失败，验证 keyUp 仍然补发 */
    arrowDownKeyDownError?: Error
  }

  function createClickHarness(options: ClickHarnessOptions) {
    const state = createExtensionState(9222)
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const evaluateCalls: string[] = []
    // 页面求值与 CDP 输入按发生顺序记录，用来断言"先聚焦、后按键"
    const trace: string[] = []
    let arrowDowns = 0
    let clickCount = 0
    const initialUrl = 'https://example.com'
    const currentUrl = options.currentTabUrl ?? initialUrl
    const remainingValues = [...options.evaluateValues]

    const pageInput = createPageInputDomain({
      state,
      getTargetTab: async () => stubTab(1, { url: currentUrl }),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
        tab: { id: 1, url: initialUrl },
        resolvedSelector: '#btn',
      })),
      resolveFrameTarget: stub<ResolveFrameTarget>(async () => {
        throw new Error('unused in click tests')
      }),
      getFrameExecutionContext: async () => {
        throw new Error('unused in click tests')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string) => {
          evaluateCalls.push(expression)
          // 模拟页面内 node.click() 触发的导航 commit（connection.ts 的 frameNavigated 递增 epoch）
          const observedDomClick =
            expression.includes('observation.events') && options.observedEvents?.length === 0
          const ordinaryDomClick =
            expression.includes('node.click()') && !expression.includes('observation.events')
          if (options.navigates && (observedDomClick || ordinaryDomClick)) {
            state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
          }
          let value: unknown
          if (expression.includes("Symbol.for('autobrowser.click.observation')")) {
            const domClicked =
              expression.includes('observation.events') && options.observedEvents?.length === 0
            value = expression.includes('observation.events')
              ? {
                  found: true,
                  events: options.observedEvents ?? ['mousedown', 'mouseup', 'click'],
                  domClicked,
                  ...(options.antSelect && domClicked
                    ? { antSelect: true, selectOpen: options.antSelectOpenInitially === true }
                    : {}),
                }
              : { found: true }
          } else if (options.antSelect && expression.includes('findAntSelectRoot')) {
            // 重查展开态：按键前后的结果由不同选项控制，覆盖"其实已经展开"的分支
            value = {
              found: true,
              open:
                arrowDowns > 0
                  ? options.antSelectOpenAfterArrowDown !== false
                  : options.antSelectOpenAfterSettle === true,
            }
          } else if (options.antSelect && expression.includes('input.focus()')) {
            trace.push('focus')
            value = { found: true, focused: true }
          } else if (expression.includes('__autobrowserDomQuietObserver')) {
            value = { available: true, count: 0 }
          } else {
            value = remainingValues.shift()
          }
          return { tab: stubTab(1), response: { result: undefined }, value }
        },
      ),
      sendDebuggerCommand: stub<SendDebuggerCommand>(
        async (_tabId: number, method: string, params?: Record<string, unknown>) => {
          debuggerCalls.push({ method, params })
          if (method === 'Input.dispatchKeyEvent') {
            trace.push(String(params?.type))
            if (params?.type === 'keyDown') {
              if (options.arrowDownKeyDownError) throw options.arrowDownKeyDownError
              arrowDowns += 1
            }
          }
          if (options.cdpError && params?.type === 'mousePressed') throw options.cdpError
          if (
            options.clickRequests &&
            method === 'Input.dispatchMouseEvent' &&
            params?.type === 'mousePressed'
          ) {
            for (const request of options.clickRequests) state.network.requests.push(request)
          }
          if (
            options.downloadsByClick &&
            method === 'Input.dispatchMouseEvent' &&
            params?.type === 'mousePressed'
          ) {
            for (const download of options.downloadsByClick[clickCount] ?? []) {
              state.session.downloads.push({
                id: download.id,
                url: download.url,
                filename: download.filename ?? `/tmp/${download.id}.bin`,
                state: download.state ?? 'complete',
                paused: false,
                bytesReceived: 100,
                totalBytes: 100,
                danger: '',
                startTime: new Date().toISOString(),
              })
            }
            clickCount += 1
          }
          if (options.fileResponse && method === 'Input.dispatchMouseEvent') {
            state.network.requests.push({
              tabId: 1,
              resourceType: 'Document',
              responseMimeType: 'application/epub+zip',
              status: 200,
              errorText: 'net::ERR_ABORTED',
              url: 'https://example.com/book.epub',
            })
          }
          if (options.delayedFileResponse && method === 'Input.dispatchMouseEvent') {
            state.network.requests.push({
              tabId: 1,
              resourceType: 'Document',
              url: 'https://example.com/dl/book',
            })
            setTimeout(() => {
              state.network.requests.push({
                tabId: 1,
                resourceType: 'Document',
                responseMimeType: 'application/epub+zip',
                status: 200,
                errorText: 'net::ERR_ABORTED',
                url: 'https://example.com/book.epub',
              })
            }, 100)
          }
          if (options.browserDownload && method === 'Input.dispatchMouseEvent') {
            state.session.downloads.push({
              id: 9,
              url: 'https://example.com/book.epub',
              filename: '/tmp/book.epub',
              state: 'complete',
              paused: false,
              bytesReceived: 100,
              totalBytes: 100,
              danger: '',
              startTime: new Date().toISOString(),
            })
          }
          // CDP 坐标点击后触发导航时同样递增 epoch，验证 CDP 路径的导航等待不缺失
          if (options.navigates && method === 'Input.dispatchMouseEvent') {
            state.targeting.pageEpochs.set(1, (state.targeting.pageEpochs.get(1) || 0) + 1)
          }
          return undefined
        },
      ),
    })

    return { pageInput, state, debuggerCalls, evaluateCalls, trace }
  }

  test('prefers a trusted CDP mouse click when the element box is available', async () => {
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn' })
    // 坐标查询外，还在点击前后观测目标事件；正常 CDP 点击不走 node.click() 回退
    expect(evaluateCalls).toHaveLength(3)
    expect(evaluateCalls[1]).toContain('addEventListener')
    expect(() => new Function(evaluateCalls[0]!)).not.toThrow()
    const mouseEvents = debuggerCalls.filter((call) => call.method === 'Input.dispatchMouseEvent')
    // evaluate 返回的 box 已含中心点坐标；先建立指针位置，再带按键状态按下/释放
    expect(mouseEvents).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          x: 10,
          y: 20,
          button: 'none',
          buttons: 0,
          clickCount: 0,
          pointerType: 'mouse',
        },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mousePressed',
          x: 10,
          y: 20,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          pointerType: 'mouse',
        },
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseReleased',
          x: 10,
          y: 20,
          button: 'left',
          buttons: 0,
          clickCount: 1,
          pointerType: 'mouse',
        },
      },
    ])
  })

  test('uses DOM fallback only when CDP times out without delivering mouse events', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(evaluateCalls[2]).toContain('node.click()')
  })

  test('does not replay through DOM when a timed out CDP click already delivered an event', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: ['mousedown'],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).rejects.toBe(cdpError)
  })

  test('sends one trusted ArrowDown after an Ant Select DOM fallback and re-reads the open state', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, trace } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectFallback: 'ArrowDown',
      selectOpen: true,
    })
    // 键盘补救必须在聚焦输入之后，且只发一次 down/up，绝不发 Enter
    expect(trace).toEqual(['focus', 'keyDown', 'keyUp'])
    const keyEvents = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => call.params)
    expect(keyEvents).toEqual([
      {
        type: 'keyDown',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
        nativeVirtualKeyCode: 40,
      },
      {
        type: 'keyUp',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
        nativeVirtualKeyCode: 40,
      },
    ])
  })

  test('does not send ArrowDown when the Ant Select dropdown is already open', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const initiallyOpen = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      antSelectOpenInitially: true,
    })

    await expect(initiallyOpen.pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: true,
    })
    expect(initiallyOpen.trace).toEqual([])
    expect(
      initiallyOpen.debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent'),
    ).toBe(false)

    // click 之后框架异步展开：等一拍的重查已经看到 open，同样不补键
    const openedLate = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      antSelectOpenAfterSettle: true,
    })
    await expect(openedLate.pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: true,
    })
    expect(openedLate.trace).toEqual([])
    // 两次 click 各自等满真实 500ms 点击后导航观察窗：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('keeps the plain DOM fallback result for non-Ant-Select targets', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
    })
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
    // 普通元素既不会聚焦输入，也不会触发 Ant Select 的重查脚本
    expect(evaluateCalls.some((source) => source.includes('node.focus()'))).toBe(false)
    expect(evaluateCalls.some((source) => source.includes('open: isAntSelectOpen'))).toBe(false)
  })

  test('sends no keyboard recovery when the timed out CDP click already delivered mouse events', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: ['mousedown'],
      antSelect: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).rejects.toBe(cdpError)
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
    // 已送达鼠标事件时既不重放 DOM click，也不做 Ant Select 的聚焦/重查（评估次数保持 3 次）
    expect(evaluateCalls).toHaveLength(3)
    expect(evaluateCalls.some((source) => source.includes('open: isAntSelectOpen'))).toBe(false)
  })

  test('still releases ArrowDown when keyDown fails during the Ant Select recovery', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, debuggerCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
      arrowDownKeyDownError: new Error('key dispatch failed'),
    })

    // 补救失败不能把已完成的 DOM click 变成错误，也不能伪报键盘回退生效
    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toEqual({
      found: true,
      selector: '#btn',
      domFallback: true,
      selectOpen: false,
    })
    const keyTypes = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => call.params?.type)
    expect(keyTypes).toEqual(['keyDown', 'keyUp'])
  })

  test('focuses the inner input when the Ant Select click target is not an input', async () => {
    const cdpError = new Error('input timed out') as Error & { code: string }
    cdpError.code = 'CDP_DEADLINE_EXCEEDED'
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      cdpError,
      observedEvents: [],
      antSelect: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      selectFallback: 'ArrowDown',
      selectOpen: true,
    })

    const focusSource = evaluateCalls.find((source) => source.includes("node.tagName === 'INPUT'"))
    expect(focusSource).toBeDefined()

    // 真实执行聚焦表达式：deepQuerySelector 在注入的 helper 里按 document 查询，
    // 所以用一个只包含目标节点的假 document 走同一条查找路径。
    const focused: string[] = []
    const inner = { tagName: 'INPUT', focus: () => focused.push('inner') }
    const root = { querySelector: (selector: string) => (selector === 'input' ? inner : null) }
    const placeholder = {
      tagName: 'SPAN',
      matches: (selector: string) => selector === '#btn',
      closest: (selector: string) => (selector === '.ant-select' ? root : null),
      focus: () => focused.push('placeholder'),
    }
    const runFocus = (node: unknown) =>
      new Function('document', 'source', 'return eval(source)')(
        { querySelectorAll: () => [node] },
        focusSource,
      )

    expect(runFocus(placeholder)).toEqual({ found: true, focused: true })
    expect(focused).toEqual(['inner'])

    // 原节点本身就是 input 时直接聚焦它，不去根节点下另找
    focused.length = 0
    const directInput = {
      tagName: 'INPUT',
      matches: (selector: string) => selector === '#btn',
      closest: () => root,
      focus: () => focused.push('input'),
    }
    expect(runFocus(directInput)).toEqual({ found: true, focused: true })
    expect(focused).toEqual(['input'])

    // 没有内部输入可聚焦时如实返回 focused:false，让恢复路径放弃
    focused.length = 0
    const emptyRoot = { querySelector: () => null }
    expect(
      runFocus({
        tagName: 'DIV',
        matches: (selector: string) => selector === '#btn',
        closest: () => emptyRoot,
      }),
    ).toEqual({ found: true, focused: false })
    expect(focused).toEqual([])
  })

  test('falls back to node.click() when the box cannot be measured', async () => {
    const { pageInput, debuggerCalls, evaluateCalls } = createClickHarness({
      // 第一次坐标查询返回 null（display:none 等不可见元素），第二次 JS click 成功
      evaluateValues: [null, { found: true, selector: '#btn' }],
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn', domFallback: true })
    expect(evaluateCalls).toHaveLength(2)
    expect(evaluateCalls[1]).toContain('node.click()')
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false)
  })

  test('throws ELEMENT_NOT_FOUND when both the box and the JS click fail', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [null, { found: false }],
    })

    await expect(pageInput.clickSelector(1, '#missing', null, 1000)).rejects.toMatchObject({
      message: 'element not found: #missing',
      code: 'ELEMENT_NOT_FOUND',
      suggestedAction: expect.stringContaining('selected frame'),
    })
  })

  test('reports an expected download link even without a browser download event', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [
        {
          x: 10,
          y: 20,
          width: 100,
          height: 50,
          downloadHint: true,
          downloadUrl: 'https://example.com/dl/book',
        },
      ],
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(result).toMatchObject({
      downloadExpected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/dl/book',
      suggestedAction: expect.stringContaining('does not prove'),
    })
    expect(result.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
      ),
    )
    expect(result.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
      ),
    )
    // 真实计时器要等满 2.5s 下载观察窗：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('reports a detected file response without claiming it was saved', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      fileResponse: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      found: true,
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/book.epub',
      suggestedAction: expect.stringContaining('does not prove'),
    })
  })

  test('waits for a file response after a delayed download redirect', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      delayedFileResponse: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/book.epub',
    })
  })

  test('returns a real browser download state when Chrome records one', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      browserDownload: true,
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'complete',
      browserDownloadId: 9,
      downloadPath: '/tmp/book.epub',
    })
  })

  test('does not treat an inline PDF Document preview as a download', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      clickRequests: [
        {
          tabId: 1,
          resourceType: 'Document',
          responseMimeType: 'application/pdf',
          status: 200,
          responseHeaders: { 'Content-Disposition': 'inline; filename="preview.pdf"' },
          url: 'https://example.com/previewFileById?fileId=1',
        },
      ],
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(result).toEqual({ found: true, selector: '#btn' })
    expect(result).not.toHaveProperty('downloadDetected')
    // 无下载证据但出现新的 Document 请求会等满 2.5s 观察窗，显式给 30s 预算。
  }, 30_000)

  test('reports a PDF Document response with attachment disposition as a file response', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      clickRequests: [
        {
          tabId: 1,
          resourceType: 'Document',
          responseMimeType: 'application/pdf',
          status: 200,
          responseHeaders: { 'Content-Disposition': 'attachment; filename="report.pdf"' },
          url: 'https://example.com/report.pdf',
        },
      ],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/report.pdf',
    })
  })

  test('reports an aborted PDF Document response as a file response', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      clickRequests: [
        {
          tabId: 1,
          resourceType: 'Document',
          responseMimeType: 'application/pdf',
          status: 200,
          errorText: 'net::ERR_ABORTED',
          url: 'https://example.com/report.pdf',
        },
      ],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/report.pdf',
    })
  })

  test('keeps an application/octet-stream Document 200 without attachment as a file response', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      clickRequests: [
        {
          tabId: 1,
          resourceType: 'Document',
          responseMimeType: 'application/octet-stream',
          status: 200,
          url: 'https://example.com/download.bin',
        },
      ],
    })

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).resolves.toMatchObject({
      downloadDetected: true,
      downloadState: 'unknown',
      downloadUrl: 'https://example.com/download.bin',
    })
  })

  test('flags a click with no new download after rapid Blob exports as possibly blocked', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [
        { x: 10, y: 20, width: 100, height: 50 },
        { x: 10, y: 20, width: 100, height: 50 },
        { x: 10, y: 20, width: 100, height: 50 },
      ],
      downloadsByClick: [
        [{ id: 11, url: 'blob:https://example.com/export-1' }],
        [{ id: 12, url: 'blob:https://example.com/export-2' }],
        [],
      ],
    })

    const first = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(first).toMatchObject({ downloadDetected: true, browserDownloadId: 11 })
    expect(first).not.toHaveProperty('downloadBlockedPossible')

    const second = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(second).toMatchObject({ downloadDetected: true, browserDownloadId: 12 })
    expect(second).not.toHaveProperty('downloadBlockedPossible')

    const third = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(third).toMatchObject({
      found: true,
      selector: '#btn',
      downloadBlockedPossible: true,
    })
    expect(third).not.toHaveProperty('downloadDetected')
    expect(third.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
      ),
    )
    expect(third.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
      ),
    )
  }, 30_000)

  test('flags a no-download click after a single earlier Blob export as possibly blocked', async () => {
    const { pageInput } = createClickHarness({
      evaluateValues: [
        { x: 10, y: 20, width: 100, height: 50 },
        { x: 10, y: 20, width: 100, height: 50 },
      ],
      downloadsByClick: [[{ id: 21, url: 'blob:https://example.com/export-1' }], []],
    })

    const first = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(first).toMatchObject({ downloadDetected: true, browserDownloadId: 21 })

    const second = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>
    expect(second).toMatchObject({
      found: true,
      selector: '#btn',
      downloadBlockedPossible: true,
    })
    expect(second).not.toHaveProperty('downloadDetected')
    expect(second.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --grant --origin 'https://example.com'",
      ),
    )
    expect(second.suggestedAction).toEqual(
      expect.stringContaining(
        "autobrowser set permission automaticDownloads --reset --origin 'https://example.com'",
      ),
    )
  }, 30_000)

  test('runs the navigation wait after a CDP mouse click', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }, 'complete', { settled: true }],
      navigates: true,
      currentTabUrl: 'https://new.example.com',
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>

    expect(result).toMatchObject({
      found: true,
      selector: '#btn',
      navigatedToUrl: 'https://new.example.com',
      settled: true,
    })
    // 坐标查询 + waitForPageSettled 的 readyState/mutation 判定，证明 CDP 路径也做了导航等待
    expect(evaluateCalls.length).toBeGreaterThan(1)
  })

  test('runs the navigation wait after the node.click() fallback', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [null, { found: true, selector: '#btn' }, 'complete', { settled: true }],
      navigates: true,
      currentTabUrl: 'https://new.example.com',
    })

    const result = (await pageInput.clickSelector(1, '#btn', null, 1000)) as Record<string, unknown>

    expect(result).toMatchObject({
      found: true,
      selector: '#btn',
      navigatedToUrl: 'https://new.example.com',
      settled: true,
    })
    expect(evaluateCalls.length).toBeGreaterThan(2)
  })

  test('does not settle-wait when no navigation happens', async () => {
    const { pageInput, evaluateCalls } = createClickHarness({
      evaluateValues: [{ x: 10, y: 20, width: 100, height: 50 }],
      currentTabUrl: 'https://example.com',
    })

    const result = await pageInput.clickSelector(1, '#btn', null, 1000)

    expect(result).toEqual({ found: true, selector: '#btn' })
    // 无导航时不进 waitForPageSettled；三次 evaluate 分别是坐标、安装观测、读取并清理观测
    expect(evaluateCalls).toHaveLength(3)
  })
})

describe('Monaco focus on DOM click fallback', () => {
  const MONACO_SELECTOR = '.monaco-editor textarea.inputarea'

  interface FakeNode {
    matches: (selector: string) => boolean
    closest: (selector: string) => FakeNode | null
    querySelector?: (selector: string) => FakeNode | null
    ownerDocument?: FakeDocument
    readOnly?: boolean
    getAttribute?: (name: string) => string | null
    hasAttribute?: (name: string) => boolean
    addEventListener?: (type: string, listener: () => void, capture?: boolean) => void
    removeEventListener?: (type: string, listener: () => void, capture?: boolean) => void
    getBoundingClientRect?: () => { x: number; y: number; width: number; height: number }
    scrollIntoView?: () => void
    click?: () => void
    focus?: () => void
  }

  interface FakeDocument {
    activeElement: FakeNode | null
    hasFocus: () => boolean
    defaultView: { navigator: { platform: string } }
    querySelectorAll: (selector: string) => FakeNode[]
  }

  // 真实执行页面表达式：deepQuerySelector 等 helper 由 page-input-context 前置注入，
  // 这里只提供 DOM 形状，避免用返回桩掩盖"click() 是否聚焦"的行为差异。
  function createDomClickPageInput(
    selector: string,
    document: FakeDocument,
    sendDebuggerCommand: (
      _tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>,
  ) {
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(9222),
        getTargetTab: async () => stubTab(1, { url: 'https://example.test/editor' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          tab: { id: 1, url: 'https://example.test/editor' },
          resolvedSelector: selector,
        })),
        resolveFrameTarget: stub<ResolveFrameTarget>(async () => {
          throw new Error('unused in DOM click fallback tests')
        }),
        getFrameExecutionContext: async () => {
          throw new Error('unused in DOM click fallback tests')
        },
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: executePageExpression(expression, document),
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(sendDebuggerCommand),
      }),
    )
  }

  function createMonacoHarness({
    boxAvailable,
    boxMeasuredLater = false,
  }: {
    boxAvailable: boolean
    /** 首次测量返回 0 尺寸（boxResult 为空），后续可点性检查时已可见，用于覆盖 boxResult 为空回退分支 */
    boxMeasuredLater?: boolean
  }) {
    const clicks: string[] = []
    const debuggerCalls: string[] = []
    const rect = boxAvailable
      ? { x: 10, y: 20, width: 100, height: 50 }
      : { x: 0, y: 0, width: 0, height: 0 }
    let rectCalls = 0
    const document: FakeDocument = {
      activeElement: { matches: () => false, closest: () => null },
      hasFocus: () => true,
      defaultView: { navigator: { platform: 'Win32' } },
      querySelectorAll: (selector: string) => (selector === '*' ? [editor, input] : []),
    }
    const editor: FakeNode = {
      matches: (selector) => selector === '.monaco-editor',
      closest: () => editor,
      querySelector: () => input,
    }
    const input: FakeNode = {
      matches: (selector) => selector === MONACO_SELECTOR,
      closest: (selector) => (selector === '.monaco-editor' ? editor : null),
      ownerDocument: document,
      readOnly: false,
      getAttribute: () => null,
      hasAttribute: () => false,
      addEventListener: () => {},
      removeEventListener: () => {},
      getBoundingClientRect: () => {
        rectCalls += 1
        if (boxMeasuredLater && rectCalls === 1) return { x: 0, y: 0, width: 0, height: 0 }
        return rect
      },
      scrollIntoView: () => {},
      // 浏览器里 HTMLElement.click() 不移动焦点，只有 focus() 会
      click: () => clicks.push('click'),
      focus: () => {
        document.activeElement = input
      },
    }
    const pageInput = createDomClickPageInput(
      MONACO_SELECTOR,
      document,
      async (_tabId, method, params) => {
        debuggerCalls.push(`${method}:${String(params?.type ?? '')}`)
        if (params?.type === 'mousePressed') {
          throw Object.assign(new Error('input acknowledgement timed out'), {
            code: 'CDP_DEADLINE_EXCEEDED',
          })
        }
        return undefined
      },
    )
    return { pageInput, document, input, clicks, debuggerCalls }
  }

  test('focuses the Monaco proxy input before the observed-click DOM fallback', async () => {
    const h = createMonacoHarness({ boxAvailable: true })

    await expect(h.pageInput.clickSelector(1, MONACO_SELECTOR, null, 1000)).resolves.toEqual({
      found: true,
      selector: MONACO_SELECTOR,
      domFallback: true,
    })
    expect(h.document.activeElement).toBe(h.input)
    expect(h.clicks).toEqual(['click'])
  })

  test('focuses the Monaco proxy input before the unmeasurable-box DOM fallback once the target is clickable', async () => {
    const h = createMonacoHarness({ boxAvailable: true, boxMeasuredLater: true })

    await expect(h.pageInput.clickSelector(1, MONACO_SELECTOR, null, 1000)).resolves.toEqual({
      found: true,
      selector: MONACO_SELECTOR,
      domFallback: true,
    })
    expect(h.document.activeElement).toBe(h.input)
    expect(h.clicks).toEqual(['click'])
  })

  test('blocks the unmeasurable-box DOM fallback when the target has no clickable box', async () => {
    const h = createMonacoHarness({ boxAvailable: false })

    await expect(h.pageInput.clickSelector(1, MONACO_SELECTOR, null, 1000)).rejects.toMatchObject({
      code: 'CLICK_NOT_READY',
      details: { delivery: { status: 'not_ready', reason: 'not_visible', events: [] } },
      suggestedAction: expect.stringContaining('DOM node.click() fallback was skipped'),
    })
    expect(h.document.activeElement).not.toBe(h.input)
    expect(h.clicks).toEqual([])
  })

  test('blocks a zero-size non-Monaco target instead of DOM clicking it', async () => {
    const clicks: string[] = []
    const focusCalls: string[] = []
    const button: FakeNode = {
      matches: (selector) => selector === '#btn',
      closest: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0 }),
      scrollIntoView: () => {},
      click: () => clicks.push('click'),
      focus: () => focusCalls.push('focus'),
    }
    const document: FakeDocument = {
      activeElement: null,
      hasFocus: () => true,
      defaultView: { navigator: { platform: 'Win32' } },
      querySelectorAll: (selector: string) => (selector === '*' ? [button] : []),
    }
    const pageInput = createDomClickPageInput('#btn', document, async () => undefined)

    await expect(pageInput.clickSelector(1, '#btn', null, 1000)).rejects.toMatchObject({
      code: 'CLICK_NOT_READY',
      details: { delivery: { reason: 'not_visible', events: [] } },
    })
    expect(focusCalls).toEqual([])
    expect(clicks).toEqual([])
  })
})
