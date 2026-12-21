import { expect } from 'bun:test'
import { createPageObserveDomain } from '../../extension/background/page-observe.js'
import type { PageObserveDependencies } from '../../extension/background/page-observe-context.js'
import type {
  DialogState,
  EvaluateInTabContext,
  ExtensionState,
  ResolvedFrameTarget,
  ResolvedSelectorTarget,
} from '../../extension/background/types.js'
import { asDebuggerCommand, stub, stubDebuggerCommand, stubTab } from '../test-doubles.js'

export function createObserveState(): ExtensionState {
  return stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({
      selectedFrames: new Map<number, string>(),
      pageEpochs: new Map<number, number>(),
    }),
    session: stub<ExtensionState['session']>({
      dialogs: new Map<number, DialogState>(),
      lastDialog: null as ExtensionState['session']['lastDialog'],
    }),
  })
}
export function createObserveForScreenshot(
  evaluateValue: unknown,
  debuggerCalls: Array<{
    method: string
    params?: Record<string, unknown> | undefined
  }>,
  expressions: string[] = [],
  options: {
    rejectScreenshot?: boolean
    mainScroll?: { x: number; y: number }
    frameTarget?: { left: number; top: number; width: number; height: number }
    evaluateOptions?: Array<Record<string, unknown> | undefined>
  } = {},
) {
  return createPageObserveDomain(
    stub<PageObserveDependencies>({
      state: createObserveState(),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
        tab: stubTab(1),
        pageEpoch: 1,
        resolvedSelector: selector,
      }),
      resolveFrameTarget: async () => {
        if (!options.frameTarget) throw new Error('not used')
        return stub<ResolvedFrameTarget>({ tab: stubTab(1), ...options.frameTarget })
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_tabId: unknown, expression: string, evaluateOptions?: Record<string, unknown>) => {
          expressions.push(expression)
          options.evaluateOptions?.push(evaluateOptions)
          // 元素 rect 与主页面滚动是两次独立求值；分开返回才能验证非零滚动确实被叠加。
          const value = expression.includes('window.scrollX')
            ? (options.mainScroll ?? { x: 0, y: 0 })
            : evaluateValue
          return {
            tab: { id: 1 },
            response: { result: {} },
            value,
          }
        },
      ),
      sendDebuggerCommand: asDebuggerCommand(
        async (_tabId: unknown, method: string, params?: Record<string, unknown>) => {
          debuggerCalls.push({ method, params })
          if (options.rejectScreenshot && method === 'Page.captureScreenshot') {
            throw new Error('CDP_DEADLINE_EXCEEDED')
          }
          return { data: 'aGk=' }
        },
      ),
    }),
  )
}

export class ObserveNode {
  attributes = new Map<string, string>()
  children: ObserveNode[] = []
  childNodes: Array<{ nodeType?: number; textContent?: string | null }> = []
  shadowRoot: ObserveDocument | null = null
  innerText = ''
  hidden = false
  style: { display?: string; visibility?: string; opacity?: string | number } = {}
  id = ''
  className = ''
  name = ''
  title = ''
  src = ''
  href = ''
  type = 'text'
  value = ''
  checked = false
  disabled = false
  ownerDocument!: ObserveDocument
  /** 显式 tree scope；缺省按 ownerDocument 判定，影子树节点天然落在各自 shadow root */
  treeScope: ObserveDocument | null = null
  reads = new Map<string, number>()
  tagName: string
  constructor(tagName = 'BUTTON') {
    this.tagName = tagName
  }
  checkVisibility() {
    if (this.hidden) return false
    return !(
      this.style.display === 'none' ||
      this.style.visibility === 'hidden' ||
      this.style.opacity === 0 ||
      this.style.opacity === '0'
    )
  }
  getRootNode() {
    return this.treeScope ?? this.ownerDocument ?? null
  }
  getAttribute(key: string) {
    this.reads.set(key, (this.reads.get(key) || 0) + 1)
    return this.attributes.get(key) ?? null
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value)
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 20, height: 10 }
  }
  matches(selector: string): boolean {
    return selector.split(',').some((raw) => {
      let part = raw.trim()
      if (part === '*') return true
      // 简单类选择器：用于 Ant 组件语义节点（如 .ant-select-tree-node-content-wrapper[title]）
      const classMatch = /\.([\w-]+)/.exec(part)
      if (classMatch) {
        if (!this.className.split(/\s+/).includes(classMatch[1]!)) return false
        part = part.replace(/\.[\w-]+/, '')
        if (!part) return true
      }
      if (part.startsWith('#')) return this.id === part.slice(1)
      const attr = /\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]/.exec(part)
      const tag = /^[a-z0-9]+/i.exec(part)?.[0]
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false
      if (part.includes(':not'))
        return this.tagName === 'INPUT' ? this.type !== 'hidden' : this.attributes.has('tabindex')
      if (part === 'label[for]') return this.tagName === 'LABEL' && this.attributes.has('for')
      return (
        !attr ||
        (this.attributes.has(attr[1]!) && (!attr[2] || this.attributes.get(attr[1]!) === attr[2]))
      )
    })
  }
  closest(selector: string) {
    return this.matches(selector) ? this : null
  }
  querySelectorAll(selector: string) {
    this.ownerDocument.queries++
    return this.children.filter((node) => node.matches(selector))
  }
}
export class ObserveInput extends ObserveNode {
  constructor() {
    super('INPUT')
  }
}
export class ObserveAnchor extends ObserveNode {
  constructor() {
    super('A')
    this.setAttribute('href', '/a')
    this.href = '/a'
  }
}
export class ObserveFrame extends ObserveNode {
  constructor() {
    super('IFRAME')
  }
}
export class ObserveDocument {
  title = ''
  readyState = 'complete'
  body = { innerText: '' }
  childNodes: Array<{ nodeType?: number; textContent?: string | null }> = []
  queries = 0
  /** 测试用：注入脚本在每个 yield 之后调用，用于模拟遍历期间的 DOM 变化 */
  __autobrowserTestHook__?: (yieldIndex: number) => void
  defaultView = {
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  }
  nodes: ObserveNode[]
  constructor(nodes: ObserveNode[] = []) {
    this.nodes = nodes
    this.attach()
  }
  attach() {
    const visit = (nodes: ObserveNode[]) => {
      for (const node of nodes) {
        node.ownerDocument = this
        if (node.children.length) visit(node.children)
      }
    }
    visit(this.nodes)
  }
  querySelectorAll(selector: string) {
    this.queries++
    return this.matching(selector)
  }
  // 单独计数：名称索引若退化为逐 id 选择器查询，这里能直接观测到
  querySelector(selector: string) {
    this.queries++
    return this.matching(selector)[0] ?? null
  }
  private matching(selector: string) {
    this.attach()
    return this.nodes.filter((node) => node.matches(selector))
  }
  getElementById(id: string) {
    this.attach()
    return this.nodes.find((node) => node.id === id) ?? null
  }
}
export function expressionHarness(
  document: ObserveDocument,
  options: { transformExpression?: (expression: string) => string } = {},
) {
  const state = createObserveState()
  const documents = new Map<string, ObserveDocument>([['top', document]])
  const payloads: unknown[] = []
  const domain = createPageObserveDomain(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: async (_: unknown, selector: string) =>
        stub<ResolvedSelectorTarget>({ tab: stubTab(1), resolvedSelector: selector }),
      resolveFrameTarget: async () => {
        throw new Error('unused')
      },
      evaluateInTabContext: stub<EvaluateInTabContext>(
        async (_: unknown, expression: string, callOptions?: { frameSelector?: string }) => {
          const frame = callOptions?.frameSelector || state.targeting.selectedFrames.get(1) || 'top'
          const doc = documents.get(frame)!
          const source = options.transformExpression
            ? options.transformExpression(expression)
            : expression
          const value = await new Function(
            'document',
            'location',
            'window',
            'HTMLElement',
            'HTMLInputElement',
            'HTMLAnchorElement',
            'HTMLIFrameElement',
            'getComputedStyle',
            `return ${source}`,
          )(
            doc,
            { href: doc.title },
            { scrollX: 0, scrollY: 0 },
            ObserveNode,
            ObserveInput,
            ObserveAnchor,
            ObserveFrame,
            doc.defaultView.getComputedStyle,
          )
          payloads.push(value)
          return { tab: { id: 1 }, response: { result: {} }, value }
        },
      ),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
  return { domain, state, documents, payloads }
}

/**
 * 仅测试用：把注入脚本里的节点上限改成 0，强制走"首次收集已饱和"的回退分支。
 * 生产代码的 50k 上限不变，这里也不改动任何真实 DOM 规模。
 */
export function forceNodeLimitSaturation(expression: string): string {
  const saturated = expression.replace(
    'const nodeLimit = normalizeMaxNodes();',
    'const nodeLimit = 0;',
  )
  expect(saturated).not.toBe(expression)
  return saturated
}

/**
 * 仅测试用：在每个 await yieldToBrowser() 之后调用 fixture 上的 hook，
 * 模拟页面在遍历期间新增/删除/重排节点。hook 挂在 document 实例上，不污染全局。
 */
export function injectYieldHook(expression: string): string {
  let index = 0
  return expression.replace(/await yieldToBrowser\(\);/g, () => {
    index += 1
    return (
      'await yieldToBrowser(); ' +
      `if (document.__autobrowserTestHook__) document.__autobrowserTestHook__(${index});`
    )
  })
}

/** 组合多个表达式变换：饱和回退与 yield hook 可同时启用。 */
export function combineTransforms(...transforms: Array<(expression: string) => string>) {
  return (expression: string) =>
    transforms.reduce((source, transform) => transform(source), expression)
}

export type ObservedSnapshot = {
  elements: Array<Record<string, unknown>>
  frames: Array<{ ref: string }>
  full: boolean
  removedRefs: string[]
  truncated?: boolean
}

export type ObservedSnapshotDetail = ObservedSnapshot & {
  headings: Array<{ text: string; tag: string }>
  buttons: Array<{ text: string; tag: string }>
}

/** 一次快照遍历的固定样本：可点击元素、链接、标题与内嵌 frame 各一。 */
export function createSnapshotFixture(): ObserveDocument {
  const button = new ObserveNode('BUTTON')
  button.innerText = 'Save'
  const link = new ObserveAnchor()
  link.innerText = 'Docs'
  const heading = new ObserveNode('H2')
  heading.innerText = 'Section'
  const frame = new ObserveFrame()
  frame.name = 'preview'
  return new ObserveDocument([button, link, heading, frame])
}
