import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
  SendDebuggerCommand,
} from '../extension/background/types.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'
import {
  createPageInput,
  expectElementNotFound,
  executePageExpression,
} from './fixtures/page-input-helpers.js'

describe('page input element not found handling', () => {
  test('fill throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.fillSelector(1, '#missing', 'v', null), '#missing')
  })

  test('fill reports elements that do not accept value', async () => {
    const pageInput = createPageInput({ found: false, reason: 'element does not accept value' })

    await expect(pageInput.fillSelector(1, '#div', 'v', null)).rejects.toThrow(
      'cannot fill #div: element does not accept value',
    )
  })

  test('scroll throws a guided error when the target element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.scrollElement(1, '#missing', 0, 100, null), '#missing')
  })

  test('scroll without a selector keeps scrolling the page', async () => {
    const pageInput = createPageInput({ found: true, scrolled: true })

    await expect(pageInput.scrollElement(1, null, 0, 100, null)).resolves.toMatchObject({
      found: true,
      scrolled: true,
    })
  })

  test('scrollIntoView throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false, reason: 'element not found' })

    await expectElementNotFound(pageInput.scrollIntoViewSelector(1, '#missing', null), '#missing')
  })

  test('getAttribute throws a guided error when the element is missing', async () => {
    const pageInput = createPageInput({ found: false })

    await expectElementNotFound(pageInput.getAttribute(1, '#missing', 'text', null), '#missing')
  })

  test('getAttribute returns the value when the element exists', async () => {
    const pageInput = createPageInput({ found: true, value: 'hello' })

    await expect(pageInput.getAttribute(1, '#input', 'text', null)).resolves.toEqual({
      found: true,
      value: 'hello',
    })
  })
})

describe('is checked state', () => {
  function createStatePageInput(node: unknown) {
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: executePageExpression(expression, {
              querySelectorAll: () => [node],
            }),
          }),
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
  }

  test('reads aria-checked for elements without a checked property', async () => {
    const pageInput = createStatePageInput({
      tagName: 'BUTTON',
      matches: (selector: string) => selector === '#switch',
      getAttribute: (name: string) => (name === 'aria-checked' ? 'true' : null),
    })

    await expect(pageInput.checkIsState(1, '#switch', 'checked', null)).resolves.toEqual({
      found: true,
      state: 'checked',
      value: true,
    })
  })

  test('keeps native checked semantics when the element has a checked property', async () => {
    const pageInput = createStatePageInput({
      tagName: 'INPUT',
      type: 'checkbox',
      checked: false,
      matches: (selector: string) => selector === '#native',
      getAttribute: (name: string) => (name === 'aria-checked' ? 'true' : null),
    })

    await expect(pageInput.checkIsState(1, '#native', 'checked', null)).resolves.toEqual({
      found: true,
      state: 'checked',
      value: false,
    })
  })

  test('returns false when the element is missing', async () => {
    const pageInput = createStatePageInput(null)

    await expect(pageInput.checkIsState(1, '#missing', 'checked', null)).resolves.toEqual({
      found: true,
      state: 'checked',
      value: false,
    })
  })
})

describe('get url/title via tab metadata', () => {
  function createMetadataPageInput() {
    const evaluateCalls: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () =>
          stubTab(1, {
            url: 'http://localhost:5173/#/trade/shenneng/sn-result',
            title: '成交分析',
          }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            evaluateCalls.push(expression)
            return { tab: { id: 1 }, response: { result: 'from-page' }, value: 'from-page' }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput, evaluateCalls }
  }

  test('get url reads the tab URL from the tabs API without evaluating the page', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'url', null)).resolves.toEqual({
      found: true,
      value: 'http://localhost:5173/#/trade/shenneng/sn-result',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('get title reads the tab title from the tabs API without evaluating the page', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'title', null)).resolves.toEqual({
      found: true,
      value: '成交分析',
    })
    expect(evaluateCalls).toHaveLength(0)
  })

  test('get url with a frame selector still evaluates inside that frame', async () => {
    const { pageInput, evaluateCalls } = createMetadataPageInput()

    await expect(pageInput.getAttribute(1, '', 'url', '#child')).resolves.toEqual({
      found: true,
      value: 'from-page',
    })
    expect(evaluateCalls).toHaveLength(1)
    expect(evaluateCalls[0]).toContain('window.location.href')
  })
})

describe('page input type with submit', () => {
  function createTypePageInput(
    debuggerCalls: Array<{
      method: string
      params?: Record<string, unknown> | undefined
    }>,
    locations: string[] = [],
  ) {
    let locationIndex = 0
    // location.href 用于提交后的导航观察；给定序列用尽后保持最后一个值
    const nextLocation = (): string => {
      const value =
        locations[Math.min(locationIndex, locations.length - 1)] ?? 'https://example.test/'
      locationIndex += 1
      return value
    }
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: expression.includes('location.href')
              ? nextLocation()
              : { found: true, focused: true },
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
            debuggerCalls.push({ method, params })
            return undefined
          },
        ),
      }),
    )
  }

  test('presses Enter after typing when submit is set', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, [
      'https://example.test/',
      'https://example.test/next',
    ])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ found: true, typed: true, submitted: true })
    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    // 分块发送：短文本一次 Insert.insertText 调用（50 字符一块）
    expect(insertTexts).toEqual(['hi'])
    const keyEvents = debuggerCalls
      .filter((call) => call.method === 'Input.dispatchKeyEvent')
      .map((call) => [call.params?.type, call.params?.key])
    expect(keyEvents).toEqual([
      ['keyDown', 'Enter'],
      ['keyUp', 'Enter'],
    ])
  })

  test('reports navigationDetected when the page navigates after Enter', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, [
      'https://example.test/',
      'https://example.test/next',
    ])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ submitted: true, navigationDetected: true })
    expect(result).not.toHaveProperty('suggestedAction')
  })

  test('reports navigationDetected false and advises when the page stays put', async () => {
    // 组件化表单常常不响应 Enter：这里如实回报"没有观察到导航"，
    // 而不是让 submitted:true 把调用方引向错误结论。
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls, ['https://example.test/'])

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null, true)

    expect(result).toMatchObject({ submitted: true, navigationDetected: false })
    expect(String((result as { suggestedAction?: string }).suggestedAction)).toContain('提交按钮')
    // 真实计时器要等满 1.5s 提交导航观察窗：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('does not press Enter without submit', async () => {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createTypePageInput(debuggerCalls)

    const result = await pageInput.typeIntoSelector(1, '#q', 'hi', null)

    expect(result).toMatchObject({ found: true, typed: true })
    expect(result).not.toHaveProperty('submitted')
    expect(debuggerCalls.some((call) => call.method === 'Input.dispatchKeyEvent')).toBe(false)
  })
})

describe('optional input read-back', () => {
  function controlledInput(mode: 'fill' | 'fill-fallback' | 'type') {
    const node = {
      tagName: 'INPUT',
      type: 'text',
      value: 'old',
      focus: () => undefined,
      matches: (selector: string) => selector === '#field',
      dispatchEvent: () => {
        if (mode === 'fill' || mode === 'fill-fallback')
          setTimeout(() => {
            node.value = 'old'
          }, 0)
        return true
      },
    }
    let reads = 0
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          tab: { id: 1 },
          resolvedSelector: '#field',
        })),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            if (expression.includes('observedValue')) reads += 1
            const result = executePageExpression(expression, { querySelectorAll: () => [node] })
            return { tab: { id: 1 }, value: await result }
          },
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(async (_tabId: unknown, method: string) => {
          if (mode === 'type' && method === 'Input.insertText') {
            node.value = 'oldnew'
            setTimeout(() => {
              node.value = 'old'
            }, 0)
          }
          if (mode === 'fill-fallback' && method === 'Input.insertText') {
            node.value = 'new'
          }
          return undefined
        }),
      }),
    )
    return { pageInput, getReads: () => reads }
  }

  test('fill retries once with keyboard replacement after a read-back mismatch', async () => {
    const { pageInput, getReads } = controlledInput('fill-fallback')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      found: true,
      readBack: { expectedValue: 'new', observedValue: 'new', matched: true },
    })
    expect(getReads()).toBeGreaterThan(1)
  })

  test('fill reports a controlled input rollback when keyboard fallback also fails', async () => {
    const { pageInput, getReads } = controlledInput('fill')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      found: true,
      readBack: { expectedValue: 'new', observedValue: 'old', matched: false },
    })
    expect(getReads()).toBeGreaterThan(1)
    // 读回超时按真实 500ms 计时器等待并叠加键盘回退重试：环境/负载依赖型慢用例，显式给 30s 预算。
  }, 30_000)

  test('fill confirms a stable controlled input value', async () => {
    const { pageInput } = controlledInput('type')
    const result = await pageInput.fillSelector(1, '#field', 'new', null, undefined, 'new')
    expect(result).toMatchObject({
      readBack: { expectedValue: 'new', observedValue: 'new', matched: true },
    })
  })

  test('type reports a controlled input rollback against the full expected value', async () => {
    const { pageInput, getReads } = controlledInput('type')
    const result = await pageInput.typeIntoSelector(
      1,
      '#field',
      'new',
      null,
      false,
      undefined,
      'oldnew',
    )
    expect(result).toMatchObject({
      typed: true,
      readBack: { expectedValue: 'oldnew', observedValue: 'old', matched: false },
    })
    expect(getReads()).toBeGreaterThan(0)
  })

  test('omitting read-back preserves the original response and skips observation', async () => {
    const { pageInput, getReads } = controlledInput('fill')
    const result = await pageInput.fillSelector(1, '#field', 'new', null)
    expect(result).not.toHaveProperty('readBack')
    expect(getReads()).toBe(0)
  })
})

describe('Monaco page input', () => {
  function monacoInput({ focused = true, supportsCopy = true, isMac = false } = {}) {
    let model = 'old\nquery'
    let selected = false
    const keys: string[] = []
    const inserts: string[] = []
    const doc = {
      hasFocus: () => focused,
      defaultView: { navigator: { platform: isMac ? 'MacIntel' : 'Win32' } },
      activeElement: null as unknown,
      querySelectorAll: () => [editor, input],
    }
    const editor = {
      matches: (selector: string) => selector === '.monaco-editor',
      closest: () => editor,
      querySelector: () => input,
    }
    const input = {
      matches: (selector: string) => selector === 'textarea.inputarea',
      closest: () => editor,
      ownerDocument: doc,
      value: 'proxy value',
      focus: () => {
        doc.activeElement = input
      },
      getAttribute: () => null,
      dispatchEvent: ({ clipboardData }: { clipboardData: Data }) => {
        if (!supportsCopy) return
        clipboardData.setData(
          'text/plain',
          selected && model ? model.replaceAll('\n', '\r\n') : 'current line\n',
        )
        clipboardData.setData(
          'vscode-editor-data',
          JSON.stringify({ isFromEmptySelection: !selected || !model }),
        )
      },
    }
    class Data extends Map<string, string> {
      get types() {
        return [...this.keys()]
      }
      getData(type: string) {
        return this.get(type) ?? ''
      }
      setData(type: string, value: string) {
        this.set(type, value)
      }
    }
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tab: unknown, selector: string) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tab: unknown, expression: string) => ({
            value: new Function(
              'document',
              'DataTransfer',
              'ClipboardEvent',
              'expression',
              'return eval(expression)',
            )(
              doc,
              Data,
              class {
                constructor(_type: string, options: object) {
                  Object.assign(this, options)
                }
              },
              expression,
            ),
          }),
        ),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tab: unknown, method: string, params: Record<string, unknown>) => {
            if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') {
              keys.push(`${params.modifiers}:${params.key}`)
              if (params.key === 'a' && params.modifiers === (isMac ? 4 : 2)) selected = true
              if (params.key === 'Backspace' && selected) model = ''
              if (params.key === 'ArrowRight') selected = false
            }
            if (method === 'Input.insertText' && doc.activeElement === input) {
              inserts.push(String(params.text))
              model = (selected ? '' : model) + String(params.text)
              selected = false
            }
          },
        ),
      }),
    )
    return { pageInput, keys, inserts, input, getModel: () => model }
  }

  test('fill replaces the model once, with model read-back instead of the textarea value', async () => {
    const { pageInput, keys, inserts, input, getModel } = monacoInput({ isMac: true })
    const text = 'new\n查询'
    expect(
      await pageInput.fillSelector(1, 'textarea.inputarea', text, null, undefined, text),
    ).toMatchObject({
      readBack: { source: 'monaco', observedValue: 'new\r\n查询', matched: true },
    })
    expect(getModel()).toBe(text)
    expect(input.value).toBe('proxy value')
    expect(keys).toEqual(['4:a', '4:a', '0:ArrowRight'])
    expect(inserts).toEqual([text])
  })

  test('type focuses the editor proxy and two checked calls do not overwrite prior text', async () => {
    const { pageInput, getModel } = monacoInput()
    const first = await pageInput.typeIntoSelector(
      1,
      '.monaco-editor',
      'A',
      null,
      false,
      undefined,
      'old\nqueryA',
    )
    const second = await pageInput.typeIntoSelector(
      1,
      '.monaco-editor',
      'B',
      null,
      false,
      undefined,
      'old\nqueryAB',
    )
    expect(first).toMatchObject({ readBack: { matched: true } })
    expect(second).toMatchObject({ readBack: { matched: true } })
    expect(getModel()).toBe('old\nqueryAB')
  })

  test('reports unavailable model read-back without retrying or trusting the textarea', async () => {
    const { pageInput, inserts, getModel } = monacoInput({ supportsCopy: false })
    expect(
      await pageInput.fillSelector(
        1,
        'textarea.inputarea',
        'proxy value',
        null,
        undefined,
        'proxy value',
      ),
    ).toMatchObject({
      readBack: {
        source: 'monaco',
        observedValue: null,
        matched: false,
        reason: 'monaco-model-unavailable',
      },
    })
    expect(inserts).toEqual(['proxy value'])
    await pageInput.typeIntoSelector(1, '.monaco-editor', ' + suffix', null)
    expect(getModel()).toBe('proxy value + suffix')
  })

  test('does not send keyboard events when the editor lacks document focus', async () => {
    const { pageInput, keys, inserts } = monacoInput({ focused: false })
    await expect(pageInput.fillSelector(1, '.monaco-editor', 'new', null)).rejects.toThrow(
      'focus its tab',
    )
    await expect(pageInput.typeIntoSelector(1, '.monaco-editor', 'new', null)).rejects.toThrow(
      'focus its tab',
    )
    expect(keys).toEqual([])
    expect(inserts).toEqual([])
  })

  test('clears the editor with Backspace rather than inserting empty text', async () => {
    const { pageInput, keys, inserts, getModel } = monacoInput()
    await pageInput.fillSelector(1, '.monaco-editor', '', null)
    expect(getModel()).toBe('')
    expect(keys).toEqual(['2:a', '0:Backspace'])
    expect(inserts).toEqual([])
  })
})

describe('page input insertText chunking', () => {
  function createDebuggerInput() {
    const debuggerCalls: Array<{ method: string; params?: Record<string, unknown> | undefined }> =
      []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
          tab: { id: 1 },
          response: { result: undefined },
          value: { found: true, focused: true },
        })),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
            debuggerCalls.push({ method, params })
            return undefined
          },
        ),
      }),
    )
    return { pageInput, debuggerCalls }
  }

  test('sends long text in 50-character insertText chunks', async () => {
    const { pageInput, debuggerCalls } = createDebuggerInput()
    const longText = 'a'.repeat(120)

    await pageInput.insertTextSequentially(1, longText)

    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    expect(insertTexts).toEqual(['a'.repeat(50), 'a'.repeat(50), 'a'.repeat(20)])
    expect(insertTexts.join('')).toBe(longText)
  })

  test('sends a single chunk for short text', async () => {
    const { pageInput, debuggerCalls } = createDebuggerInput()

    await pageInput.insertTextSequentially(1, 'hi')

    const insertTexts = debuggerCalls
      .filter((call) => call.method === 'Input.insertText')
      .map((call) => call.params?.text)
    expect(insertTexts).toEqual(['hi'])
  })
})

describe('page input fill by element type', () => {
  interface FakeFillElement {
    tagName: string
    isContentEditable?: boolean
    type?: string
    value?: string
    checked?: boolean
    options?: Array<{ text: string; value: string }>
    ownerDocument?: { defaultView: unknown }
    focus: () => void
    dispatchEvent: (event: { type: string }) => boolean
  }

  function createFakeFillElement(overrides: Partial<FakeFillElement> = {}) {
    const events: string[] = []
    return {
      node: {
        tagName: 'INPUT',
        type: 'text',
        value: 'old',
        checked: false,
        options: [],
        focus: () => undefined,
        dispatchEvent: (event: { type: string }) => {
          events.push(event.type)
          return true
        },
        ...overrides,
      },
      events,
    }
  }

  // 捕获 fill 的页面表达式，用测试桩 deepQuerySelector 在 Node 里真实执行，
  // 验证序列化后的 applyFillValue 分派逻辑（select 匹配 / checkbox 校验 / 普通赋值）
  async function evaluateFillForElement(
    element: FakeFillElement,
    fillValue: string,
  ): Promise<{ found?: boolean; reason?: string; checked?: boolean }> {
    let capturedExpression = ''
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tabId: unknown, expression: string) => {
            capturedExpression = expression
            return { tab: { id: 1 }, response: { result: undefined }, value: null }
          },
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )

    await pageInput.fillSelector(1, '#f', fillValue, null).catch(() => undefined)
    expect(capturedExpression).toContain('applyFillValue')

    Object.assign(element, { matches: (selector: string) => selector === '#f' })
    const raw = executePageExpression(capturedExpression, {
      querySelectorAll: () => [element],
    }) as {
      found?: boolean
      reason?: string
      checked?: boolean
      selector?: string
    }
    // selector 是固定回显字段，剥离后断言专注三分支的业务结果
    delete raw.selector
    return raw
  }

  test('fill select matches an option by its trimmed text', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'Option A')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('a')
    expect(events).toEqual(['input', 'change'])
  })

  test('fill select falls back to matching an option by its value', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'b')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('b')
  })

  test('fill select lists the available options when nothing matches', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: [
        { text: 'Option A', value: 'a' },
        { text: 'Option B', value: 'b' },
      ],
    })

    const result = await evaluateFillForElement(node, 'nope')

    expect(result).toEqual({
      found: false,
      reason: 'no option matches "nope". available options: Option A, Option B',
    })
  })

  test('fill select caps the listed options at 10', async () => {
    const { node } = createFakeFillElement({
      tagName: 'SELECT',
      options: Array.from({ length: 12 }, (_, index) => ({
        text: `Option ${index}`,
        value: String(index),
      })),
    })

    const result = await evaluateFillForElement(node, 'missing')

    expect(result.found).toBe(false)
    expect(result.reason).toContain(
      'available options: Option 0, Option 1, Option 2, Option 3, Option 4, Option 5, Option 6, Option 7, Option 8, Option 9',
    )
    expect(result.reason).not.toContain('Option 10')
  })

  test('fill checkbox accepts true/false case-insensitively', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'INPUT',
      type: 'checkbox',
      checked: false,
    })

    const checked = await evaluateFillForElement(node, 'TRUE')
    expect(checked).toEqual({ found: true, checked: true })
    expect(node.checked).toBe(true)
    expect(events).toEqual(['input', 'change'])

    const unchecked = await evaluateFillForElement(node, 'false')
    expect(unchecked).toEqual({ found: true, checked: false })
  })

  test('fill checkbox rejects non-boolean values with a guidance reason', async () => {
    const { node } = createFakeFillElement({ tagName: 'INPUT', type: 'checkbox' })

    const result = await evaluateFillForElement(node, 'yes')

    expect(result).toEqual({
      found: false,
      reason: 'checkbox/radio value must be "true" or "false" (got "yes")',
    })
  })

  test('fill radio accepts true/false', async () => {
    const { node } = createFakeFillElement({ tagName: 'INPUT', type: 'radio', checked: false })

    const result = await evaluateFillForElement(node, 'true')

    expect(result).toEqual({ found: true, checked: true })
  })

  test('fill keeps value assignment for inputs even inside editable content', async () => {
    const { node, events } = createFakeFillElement({
      tagName: 'INPUT',
      isContentEditable: true,
      type: 'text',
      value: 'old',
    })

    const result = await evaluateFillForElement(node, 'new value')

    expect(result).toEqual({ found: true })
    expect(node.value).toBe('new value')
    expect(events).toEqual(['input', 'change'])
  })

  test('fill uses the native value setter so a controlled input observes the change', async () => {
    let domValue = 'old'
    let trackedValue = 'old'
    let controlledValue = 'old'
    const prototype = {}
    Object.defineProperty(prototype, 'value', {
      configurable: true,
      get: () => domValue,
      set: (next: string) => {
        domValue = next
      },
    })
    const { node } = createFakeFillElement()
    Object.defineProperty(node, 'value', {
      configurable: true,
      get: () => domValue,
      set: (next: string) => {
        domValue = next
        trackedValue = next
      },
    })
    node.ownerDocument = { defaultView: { HTMLInputElement: { prototype } } }
    node.dispatchEvent = (event) => {
      if (event.type === 'input' && trackedValue !== domValue) {
        trackedValue = domValue
        controlledValue = domValue
      }
      return true
    }

    const result = await evaluateFillForElement(node, 'new value')

    expect(result).toEqual({ found: true })
    expect(controlledValue).toBe('new value')
  })

  test('fill still rejects elements without a value property', async () => {
    const { node } = createFakeFillElement({ tagName: 'DIV' })
    delete (node as { value?: string }).value

    const result = await evaluateFillForElement(node, 'x')

    expect(result).toEqual({ found: false, reason: 'element does not accept value' })
  })
})

describe('page input fillFields batch', () => {
  function createSequencePageInput(values: unknown[]) {
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
          async (_tabId: unknown, selector: unknown) => ({
            tab: { id: 1 },
            resolvedSelector: selector,
          }),
        ),
        resolveFrameTarget: stubResolveFrameTarget({}),
        getFrameExecutionContext: stubGetFrameExecutionContext({}),
        evaluateInTabContext: stub<EvaluateInTabContext>(async () => {
          return { tab: { id: 1 }, response: { result: undefined }, value: values.shift() }
        }),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput }
  }

  test('continues on individual field failures and reports statistics', async () => {
    const { pageInput } = createSequencePageInput([
      { found: true },
      { found: false, reason: 'element does not accept value' },
    ])

    const result = await pageInput.fillFields(
      1,
      [
        { selector: '#a', value: '1' },
        { selector: '#div', value: '2' },
      ],
      null,
    )

    expect(result).toEqual({
      results: [
        { selector: '#a', ok: true },
        { selector: '#div', ok: false, error: 'cannot fill #div: element does not accept value' },
      ],
      succeeded: 1,
      failed: 1,
    })
  })

  test('reports not-found fields as failures without throwing', async () => {
    const { pageInput } = createSequencePageInput([{ found: false }])

    const result = await pageInput.fillFields(1, [{ selector: '#missing', value: 'x' }], null)

    expect(result).toEqual({
      results: [{ selector: '#missing', ok: false, error: 'element not found: #missing' }],
      succeeded: 0,
      failed: 1,
    })
  })

  test('succeeds all fields when every fill works', async () => {
    const { pageInput } = createSequencePageInput([{ found: true }, { found: true }])

    const result = await pageInput.fillFields(
      1,
      [
        { selector: '#a', value: '1' },
        { selector: '#b', value: '2' },
      ],
      null,
    )

    expect(result).toEqual({
      results: [
        { selector: '#a', ok: true },
        { selector: '#b', ok: true },
      ],
      succeeded: 2,
      failed: 0,
    })
  })
})

describe('coordinate mouse and data drop', () => {
  test('remembers mouse position for buttons and wheel events', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1),
        sendDebuggerCommand: stub<SendDebuggerCommand>(
          async (_tab: number, method: string, params: Record<string, unknown>) => {
            calls.push({ method, params })
          },
        ),
      }),
    )
    await pageInput.mouseMove(1, 15, 25)
    await pageInput.mouseButton(1, true, 'right')
    await pageInput.mouseWheel(1, 0, 100)
    await pageInput.mouseButton(1, false, 'right')
    expect(calls.map((call) => call.params)).toEqual([
      { type: 'mouseMoved', x: 15, y: 25 },
      { type: 'mousePressed', x: 15, y: 25, button: 'right', clickCount: 1 },
      { type: 'mouseWheel', x: 15, y: 25, deltaX: 0, deltaY: 100 },
      { type: 'mouseReleased', x: 15, y: 25, button: 'right', clickCount: 1 },
    ])
  })

  test('builds text and file DataTransfer events in the target frame', async () => {
    let expression = ''
    let frame: unknown
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '#drop',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(
          async (_tab: unknown, source: string, options: unknown) => {
            expression = source
            frame = options
            return { value: { found: true, dropped: true } }
          },
        ),
      }),
    )
    const result = await pageInput.dropData(
      1,
      '#drop',
      { 'text/plain': 'hello' },
      [{ name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' }],
      '#frame',
    )
    expect(expression).toContain('new DataTransfer()')
    expect(expression).toContain('"text/plain":"hello"')
    expect(expression).toContain('YQ==')
    expect(expression).toContain("['dragenter', 'dragover', 'drop']")
    expect(frame).toMatchObject({ frameSelector: '#frame' })
    expect(result).toMatchObject({ dropped: true, textItems: 1, fileCount: 1 })
  })

  test('keeps element-not-found guidance for a missing drop target', async () => {
    const pageInput = createPageInput({ found: false })
    await expectElementNotFound(
      pageInput.dropData(1, '#missing', { 'text/plain': 'x' }, [], null),
      '#missing',
    )
  })
})

describe('element eval, locator and highlight tools', () => {
  function createElementToolInput(value: unknown, expressions: string[]) {
    return createPageInputDomain(
      stub<PageInputDependencies>({
        state: createExtensionState(1),
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '[data-autobrowser-ref="e1"]',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tab: unknown, source: string) => {
          expressions.push(source)
          return { value }
        }),
      }),
    )
  }

  test('passes a resolved element to function scripts', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput('element text', expressions)
    await expect(
      pageInput.evaluateScript(1, 'el => el.textContent', '#frame', undefined, '@e1'),
    ).resolves.toBe('element text')
    // 元素脚本同样包进隔离的 direct eval，声明不会落到页面全局
    expect(expressions[0]).toContain('(() => { const args = {};')
    expect(expressions[0]).toContain('return eval("(() => {')
    expect(expressions[0]).toContain('data-autobrowser-ref')
    expect(expressions[0]).toContain('__autobrowserElementNotFound')
    expect(expressions[0]).toContain('return (el => el.textContent)(el, args)')
  })

  test('keeps stale guidance when element eval cannot find its target', async () => {
    const pageInput = createElementToolInput({ __autobrowserElementNotFound: true }, [])
    await expectElementNotFound(
      pageInput.evaluateScript(1, 'el => el.textContent', null, undefined, '@e1'),
      '@e1',
    )
  })

  test('element scripts keep the not-found marker through the isolation wrapper', async () => {
    const expressions: string[] = []
    const pageInput = createPageInputDomain(
      stub<PageInputDependencies>({
        getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
        resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(async () => ({
          resolvedSelector: '#missing',
        })),
        evaluateInTabContext: stub<EvaluateInTabContext>(async (_tab: unknown, source: string) => {
          expressions.push(source)
          // 真实执行包好的表达式：deepQuerySelector 落空时必须把 marker 原样带回来
          const value = executePageExpression(source, {})
          return { value }
        }),
      }),
    )

    await expectElementNotFound(
      pageInput.evaluateScript(1, 'el => el.textContent', null, undefined, '@e1'),
      '@e1',
    )
    expect(expressions).toHaveLength(1)
    expect(expressions[0]).toContain('return eval("(() => {')
  })

  test('generates locators with test-id, id and CSS path fallbacks', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput(
      { found: true, selector: '#submit', strategy: 'id', unique: true },
      expressions,
    )
    await expect(pageInput.generateLocator(1, '@e1', null)).resolves.toMatchObject({
      selector: '#submit',
      unique: true,
    })
    expect(expressions[0]).toContain('data-testid')
    expect(expressions[0]).toContain('CSS.escape(node.id)')
    expect(expressions[0]).toContain('nth-of-type')
  })

  test('stores and restores outlines per document and element', async () => {
    const expressions: string[] = []
    const pageInput = createElementToolInput(
      { found: true, highlighted: true, count: 1 },
      expressions,
    )
    await pageInput.highlightElement(1, '@e1', '3px dashed red', false, null)
    await pageInput.highlightElement(1, undefined, undefined, true, null)
    expect(expressions[0]).toContain('__autobrowserHighlights')
    expect(expressions[0]).toContain('3px dashed red')
    expect(expressions[0]).toContain('previous.outline')
    expect(expressions[1]).toContain('for (const node of [...highlights.keys()]) restore(node)')
  })
})
