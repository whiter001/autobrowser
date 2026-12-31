import { describe, expect, test } from 'bun:test'
import { collectOpenShadowText } from '../extension/background/shadow-text.js'
import type { ShadowTextNode, ShadowTextRoot } from '../extension/background/shadow-text.js'
import { scanPageText } from '../extension/background/page-read-scan-helper.js'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../extension/background/types.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'

const textNode = (text: string): ShadowTextNode => ({ nodeType: 3, textContent: text })

function shadowRootOf(nodes: ShadowTextNode[], directText: ShadowTextNode[] = []): ShadowTextRoot {
  return {
    childNodes: directText,
    querySelectorAll: (selector: string) => (selector === '*' ? nodes : []),
  }
}

describe('collectOpenShadowText', () => {
  test('collects visible text nodes inside open shadow roots', () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('  记住语言  ')],
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: shadowRootOf([button]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('记住语言')
  })

  test('skips script/style and hidden subtrees inside shadow roots', () => {
    const visibleButton: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('可见文本')],
    }
    const hiddenButton: ShadowTextNode = {
      tagName: 'BUTTON',
      style: { display: 'none' },
      childNodes: [textNode('隐藏文本')],
    }
    const hiddenParent: ShadowTextNode = {
      tagName: 'DIV',
      hidden: true,
      querySelectorAll: () => [
        { tagName: 'SPAN', childNodes: [textNode('隐藏子文本')] } as ShadowTextNode,
      ],
    }
    const script: ShadowTextNode = {
      tagName: 'SCRIPT',
      childNodes: [textNode('脚本文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([visibleButton, hiddenButton, hiddenParent, script]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('可见文本')
  })

  test('recurses into nested open shadow roots and respects maxDepth', () => {
    const leaf: ShadowTextNode = {
      tagName: 'SPAN',
      childNodes: [textNode('嵌套文本')],
    }
    const nestedHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([leaf]),
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: shadowRootOf([nestedHost]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('嵌套文本')
    expect(collectOpenShadowText(documentRoot, 1)).toBe('')
  })

  test('skips closed shadow roots, hidden hosts and does not duplicate light DOM text', () => {
    const closedHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: null,
      childNodes: [textNode('closed 不可见')],
    }
    const hiddenHost: ShadowTextNode = {
      tagName: 'DIV',
      hidden: true,
      shadowRoot: shadowRootOf([{ tagName: 'SPAN', childNodes: [textNode('宿主隐藏')] }]),
    }
    const shadowChild: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('按钮文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      childNodes: [textNode('宿主 light DOM 副本')],
      shadowRoot: shadowRootOf([shadowChild]),
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) =>
        selector === '*' ? [closedHost, hiddenHost, host] : [],
    }

    expect(collectOpenShadowText(documentRoot)).toBe('按钮文本')
  })

  test('returns an empty string when the root has no querySelectorAll', () => {
    expect(collectOpenShadowText({} as ShadowTextRoot)).toBe('')
    expect(collectOpenShadowText(null)).toBe('')
  })

  test('keeps adjacent inline text on one line so phrases remain searchable', () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [
        { tagName: 'SPAN', childNodes: [textNode('记住')] },
        { tagName: 'SPAN', childNodes: [textNode('语言')] },
      ],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [button] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('记住语言')

    const sentence: ShadowTextNode = {
      tagName: 'DIV',
      childNodes: [
        textNode('Hello '),
        { tagName: 'SPAN', childNodes: [textNode('world')] },
        textNode('!'),
      ],
    }
    const sentenceHost: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [sentence] },
    }
    const sentenceRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [sentenceHost] : []),
    }
    expect(collectOpenShadowText(sentenceRoot)).toBe('Hello world!')
  })

  test('keeps separate block elements on separate lines', () => {
    const first: ShadowTextNode = { tagName: 'DIV', childNodes: [textNode('第一行')] }
    const second: ShadowTextNode = { tagName: 'DIV', childNodes: [textNode('第二行')] }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [first, second] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('第一行\n第二行')
  })

  test('skips slot fallback and assigned light DOM text when slot has assigned nodes', () => {
    const slot: ShadowTextNode = {
      tagName: 'SLOT',
      assignedNodes: () => [{ nodeType: 3, textContent: '已分配文本' }],
      childNodes: [textNode('fallback 文本')],
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('其它文本'), slot] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }
    expect(collectOpenShadowText(documentRoot)).toBe('其它文本')
  })

  test('reads slot fallback text when no nodes are assigned', () => {
    const emptyAssignedSlot: ShadowTextNode = {
      tagName: 'SLOT',
      assignedNodes: () => [],
      childNodes: [textNode('fallback 文本')],
    }
    const hostWithEmptyAssigned: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [emptyAssignedSlot] },
    }
    const emptyAssignedRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostWithEmptyAssigned] : []),
    }
    expect(collectOpenShadowText(emptyAssignedRoot)).toBe('fallback 文本')

    const slotWithoutApi: ShadowTextNode = {
      tagName: 'SLOT',
      childNodes: [textNode('第二个 fallback')],
    }
    const hostWithoutApi: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [slotWithoutApi] },
    }
    const withoutApiRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostWithoutApi] : []),
    }
    expect(collectOpenShadowText(withoutApiRoot)).toBe('第二个 fallback')
  })

  test('light DOM elements do not consume the maxNodes budget before shadow roots', () => {
    // 真实页面 light DOM 可能有几万个普通元素；maxNodes 配额必须留给 shadow 树内节点，
    // 否则排在后面的 shadow root 文本会被配额提前截断。
    const lightChildren: ShadowTextNode[] = []
    for (let index = 0; index < 200; index += 1) {
      lightChildren.push({
        tagName: 'DIV',
        childNodes: [textNode(`light ${index}`)],
      })
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        childNodes: [{ tagName: 'SPAN', childNodes: [textNode('shadow 尾段文本')] }],
      },
    }
    lightChildren.push(host)
    const documentRoot: ShadowTextRoot = {
      childNodes: lightChildren,
      querySelectorAll: (selector: string) => (selector === '*' ? lightChildren : []),
    }

    expect(collectOpenShadowText(documentRoot, 25, 20)).toBe('shadow 尾段文本')
  })

  test('separates sibling top-level shadow hosts onto separate lines', () => {
    const hostA: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('甲')] },
    }
    const hostB: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: { childNodes: [textNode('乙')] },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [hostA, hostB] : []),
    }

    expect(collectOpenShadowText(documentRoot)).toBe('甲\n乙')
  })

  test('does not duplicate elements listed by minimal querySelectorAll mocks at multiple levels', () => {
    const child: ShadowTextNode = { tagName: 'SPAN', textContent: '子文本' }
    const parent: ShadowTextNode = {
      tagName: 'DIV',
      textContent: '父文本',
      querySelectorAll: (selector: string) => (selector === '*' ? [child] : []),
    }
    const host: ShadowTextNode = {
      tagName: 'DIV',
      shadowRoot: {
        querySelectorAll: (selector: string) => (selector === '*' ? [parent, child] : []),
      },
    }
    const documentRoot: ShadowTextRoot = {
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
    }

    const result = collectOpenShadowText(documentRoot)
    expect(result.match(/子文本/g)?.length ?? 0).toBe(1)
    expect(result).not.toContain('子文本子文本')
  })
})

describe('read_page screen text shadow coverage', () => {
  test('appends open shadow root text to the scanned screen text', async () => {
    const button: ShadowTextNode = {
      tagName: 'BUTTON',
      childNodes: [textNode('影子内容')],
    }
    const host: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: shadowRootOf([button]),
    }
    const documentEnv = {
      hidden: false,
      visibilityState: 'visible',
      body: { innerText: '正文' },
      documentElement: { innerText: '正文', scrollHeight: 100, clientHeight: 100 },
      scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
      querySelectorAll: (selector: string) => (selector === '*' ? [host] : []),
      querySelector: () => null,
    }
    const result = await scanPageText(
      {
        document: documentEnv,
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文\n影子内容')
    expect(result.complete).toBe(true)
  })

  test('returns the original text unchanged when there is no open shadow content', async () => {
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '只有正文' },
          documentElement: { innerText: '只有正文', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: () => [],
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('只有正文')
  })

  test('appends shadow text once after multi-screen capture without duplicating it', async () => {
    let scrollTop = 0
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('影子')] }] },
    }
    const screenText = (): string => (scrollTop === 0 ? '正文' : '正文\n新增')
    const documentEnv = {
      hidden: false,
      visibilityState: 'visible',
      body: {
        get innerText() {
          return screenText()
        },
      },
      documentElement: {
        get innerText() {
          return screenText()
        },
        get scrollHeight() {
          return 200
        },
        get clientHeight() {
          return 100
        },
      },
      scrollingElement: {
        get scrollHeight() {
          return 200
        },
        get clientHeight() {
          return 100
        },
        get scrollTop() {
          return scrollTop
        },
        set scrollTop(value: number) {
          scrollTop = value
        },
      },
      querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
      querySelector: () => null,
    }
    const result = await scanPageText(
      {
        document: documentEnv,
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文\n新增\n影子')
    expect(result.complete).toBe(true)
  })

  test('returns shadow text when the light DOM has no text', async () => {
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('只有影子')] }] },
    }
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '' },
          documentElement: { innerText: '', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('只有影子')
  })

  test('captures dynamic shadow text changes across screens without duplication', async () => {
    let scrollTop = 0
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        get childNodes() {
          return [
            {
              tagName: 'SPAN',
              childNodes: [
                {
                  nodeType: 3,
                  get textContent() {
                    return scrollTop === 0 ? '第一屏影子' : '第二屏影子'
                  },
                },
              ],
            },
          ]
        },
      },
    }
    const screenText = (): string => (scrollTop === 0 ? '正文A' : '正文B')
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: {
            get innerText() {
              return screenText()
            },
          },
          documentElement: {
            get innerText() {
              return screenText()
            },
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
          },
          scrollingElement: {
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
            get scrollTop() {
              return scrollTop
            },
            set scrollTop(value: number) {
              scrollTop = value
            },
          },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('正文A\n正文B\n第一屏影子\n第二屏影子')
    expect(result.text.split('第一屏影子').length - 1).toBe(1)
    expect(result.text.split('第二屏影子').length - 1).toBe(1)
    expect(result.complete).toBe(true)
  })

  test('discards shadow capture when the document navigates mid-scan', async () => {
    let scrollTop = 0
    let navigated = false
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: {
        get childNodes() {
          return [
            {
              tagName: 'SPAN',
              childNodes: [
                {
                  nodeType: 3,
                  get textContent() {
                    return navigated ? '新页影子文本' : '旧页影子'
                  },
                },
              ],
            },
          ]
        },
      },
    }
    const screenText = (): string =>
      navigated ? 'NEW PAGE CONTENT' : scrollTop === 0 ? '旧页正文' : '旧页正文\n旧页追加'
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: {
            get innerText() {
              return screenText()
            },
          },
          documentElement: {
            get innerText() {
              return screenText()
            },
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
          },
          scrollingElement: {
            get scrollHeight() {
              return 200
            },
            get clientHeight() {
              return 100
            },
            get scrollTop() {
              return scrollTop
            },
            set scrollTop(value: number) {
              scrollTop = value
            },
          },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          get scrollY() {
            return scrollTop
          },
          scrollTo: (_x: number, y: number) => {
            scrollTop = Math.min(Math.max(0, y), 100)
          },
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          }),
        },
        location: {
          get href() {
            return navigated ? 'https://example.test/next' : 'https://example.test/article'
          },
        },
        now: () => 0,
        sleep: async (ms: number) => {
          if (ms >= 200) {
            navigated = true
            scrollTop = 1234
          }
        },
      },
      { maxScreens: 5, timeoutMs: 5000, captureLimit: 10000, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.stopReason).toBe('documentChanged')
    expect(result.complete).toBe(false)
    expect(result.text).not.toContain('新页影子文本')
    expect(result.text).not.toContain('NEW PAGE CONTENT')
    expect(result.text).not.toContain('旧页影子')
  })

  test('keeps captureLimit reason when truncation leaves empty text', async () => {
    const shadowHost: ShadowTextNode = {
      tagName: 'MDN-COLOR-THEME',
      shadowRoot: { childNodes: [{ tagName: 'SPAN', childNodes: [textNode('😀')] }] },
    }
    const result = await scanPageText(
      {
        document: {
          hidden: false,
          visibilityState: 'visible',
          body: { innerText: '' },
          documentElement: { innerText: '', scrollHeight: 100, clientHeight: 100 },
          scrollingElement: { scrollHeight: 100, clientHeight: 100, scrollTop: 0 },
          querySelectorAll: (selector: string) => (selector === '*' ? [shadowHost] : []),
          querySelector: () => null,
        },
        window: {
          innerHeight: 100,
          scrollY: 0,
          scrollTo: () => undefined,
          getComputedStyle: () => ({
            overflowY: 'visible',
            display: 'block',
            visibility: 'visible',
          }),
        },
        location: { href: 'https://example.test/article' },
        now: () => 0,
        sleep: async () => undefined,
      },
      { maxScreens: 3, timeoutMs: 5000, captureLimit: 1, stepRatio: 0.85, settleMs: 0 },
    )

    expect(result.text).toBe('')
    expect(result.stopReason).toBe('captureLimit')
    expect(result.complete).toBe(false)
  })
})

describe('scroll element behavior instant fallback', () => {
  function createScrollPageInput() {
    const scrollCalls: unknown[][] = []
    const scrollIntoViewCalls: unknown[] = []
    const node = {
      matches: (selector: string) => selector === '#target',
      scrollIntoView: (options: unknown) => {
        scrollIntoViewCalls.push(options)
        if (options && typeof options === 'object' && 'behavior' in options) {
          throw new Error('unsupported behavior option')
        }
      },
    }
    const window = {
      scrollBy: (...args: unknown[]) => {
        scrollCalls.push(args)
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          throw new Error('unsupported scroll options')
        }
      },
    }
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
          async (_tabId: unknown, expression: string) => ({
            tab: { id: 1 },
            response: { result: undefined },
            value: new Function('document', 'window', 'expression', 'return eval(expression)')(
              { querySelectorAll: () => [node] },
              window,
              expression,
            ),
          }),
        ),
        sendDebuggerCommand: stubDebuggerCommand(undefined),
      }),
    )
    return { pageInput, scrollCalls, scrollIntoViewCalls }
  }

  test('prefers instant scroll and falls back to legacy signatures', async () => {
    const { pageInput, scrollCalls, scrollIntoViewCalls } = createScrollPageInput()

    const result = await pageInput.scrollElement(1, '#target', 0, 200, null)

    expect(result).toMatchObject({ found: true, scrolled: true })
    expect(scrollIntoViewCalls).toEqual([
      { block: 'center', inline: 'center', behavior: 'instant' },
      { block: 'center', inline: 'center' },
    ])
    expect(scrollCalls).toEqual([[{ left: 0, top: 200, behavior: 'instant' }], [0, 200]])
  })

  test('scrollIntoViewSelector falls back when instant behavior is unsupported', async () => {
    const { pageInput, scrollIntoViewCalls } = createScrollPageInput()

    const result = await pageInput.scrollIntoViewSelector(1, '#target', null)

    expect(result).toMatchObject({ found: true, selector: '#target' })
    expect(scrollIntoViewCalls).toEqual([
      { block: 'center', inline: 'center', behavior: 'instant' },
      { block: 'center', inline: 'center' },
    ])
  })
})
