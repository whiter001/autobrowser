import { collapseWhitespace, splitWhitespaceTokens } from './page-context-helpers.js'

/**
 * snapshot 与 find 共享的"角色 / 可访问名称"推导 helper。
 *
 * 两边原先各自维护一份 isPassword/readValue/readText/关联 label/可访问名称/角色推断，
 * 逻辑重复且已经漂移（例如显式 role 在 snapshot 原样返回、在 find 转小写）。
 * 这里只保留一份推导逻辑；两边在文档侧仍有差异的部分（名称索引、属性归一化、
 * 文本截断、是否合并原生 node.labels）通过 options 显式传入，避免顺带改变既有输出。
 *
 * 本模块是纯 helper：只依赖其它纯 helper，不导入 chrome API、扩展状态、生成文件或 Node/Bun；
 * 构建期由 Bun.build 编译成自包含 IIFE 注入页面脚本。
 */

export interface PageRoleNameNode {
  tagName?: string | undefined
  id?: string | undefined
  /** 真实 DOM 的 className 是字符串；部分测试替身只设置 className 属性或 class 特性，读取时两者兼容 */
  className?: string | undefined
  value?: unknown
  innerText?: string | undefined
  textContent?: string | undefined
  labels?: Iterable<unknown> | null | undefined
  getAttribute: (name: string) => string | null
  matches: (selector: string) => boolean
}

export interface PageRoleNameIndex {
  lookupId: (node: PageRoleNameNode, id: string) => PageRoleNameNode | null
  lookupLabel: (node: PageRoleNameNode, id: string) => PageRoleNameNode | null
}

export interface PageRoleNameOptions {
  nameIndex: PageRoleNameIndex
  /** Ant TreeSelect 节点的兜底角色选择器；由模板注入，保持单一真源。 */
  antTreeNodeSelector: string
  /**
   * 原始属性文本归一化：find 用 collapseWhitespace，snapshot 只 trim，
   * 以保持两边既有的可访问名称输出（本波只统一显式 role 的归一化）。
   */
  normalizeAttribute: (value: string | null) => string
  /**
   * 节点文本在折叠空白前的字节截断：snapshot 传入 bounded 以保留 fieldsTruncated 语义，
   * find 不传（直接折叠空白）。
   */
  limitText?: ((text: string) => string) | undefined
  /**
   * 是否合并原生 node.labels：find 合并；snapshot 只走名称索引，保持既有名称输出不变。
   */
  includeNativeLabels: boolean
}

export interface PageRoleNameResolver {
  isPassword: (node: unknown) => boolean
  readValue: (node: PageRoleNameNode) => string | null
  readText: (node: PageRoleNameNode | null | undefined) => string
  getAssociatedLabelText: (node: PageRoleNameNode) => string
  getAriaLabelledByText: (node: PageRoleNameNode) => string
  getAccessibleName: (node: PageRoleNameNode) => string
  inferRole: (node: PageRoleNameNode) => string | null
}

/** 密码输入框的值不参与名称、文本与签名，也不读取 value getter。 */
export function isPassword(node: unknown): boolean {
  return node instanceof HTMLInputElement && node.type.toLowerCase() === 'password'
}

/**
 * 读取 value 原文：密码与非字符串 value 一律返回 null。
 * find 侧通过 normalizeAttribute 归一化，snapshot 侧直接 trim 并回传原始字符串。
 */
export function readValue(node: PageRoleNameNode): string | null {
  return !isPassword(node) && typeof node.value === 'string' ? node.value : null
}

/** 读取节点可见文本；密码返回空串，文本按 options 决定是否先截断再折叠空白。 */
export function readText(
  node: PageRoleNameNode | null | undefined,
  options: PageRoleNameOptions,
): string {
  if (!node || isPassword(node)) {
    return ''
  }
  const raw = node.innerText || node.textContent || ''
  return collapseWhitespace(options.limitText ? options.limitText(raw) : raw)
}

/**
 * 关联 label 文本：按节点身份合并原生 labels 与名称索引（显式 for）。
 * includeNativeLabels=false 时只走名称索引，供 snapshot 保持既有输出。
 */
export function getAssociatedLabelText(
  node: PageRoleNameNode,
  options: PageRoleNameOptions,
): string {
  const labels = new Set<unknown>()
  if (options.includeNativeLabels && node.labels) {
    for (const label of node.labels) labels.add(label)
  }
  if (node.id) {
    const externalLabel = options.nameIndex.lookupLabel(node, node.id)
    if (externalLabel) labels.add(externalLabel)
  }
  return collapseWhitespace(
    Array.from(labels, (label) => readText(label as PageRoleNameNode, options))
      .filter(Boolean)
      .join(' '),
  )
}

/** aria-labelledby 引用的文本：按空白切 token，逐个在名称索引里解析并拼接。 */
export function getAriaLabelledByText(
  node: PageRoleNameNode,
  options: PageRoleNameOptions,
): string {
  const tokens = splitWhitespaceTokens(node.getAttribute('aria-labelledby'))
  if (tokens.length === 0) {
    return ''
  }
  return collapseWhitespace(
    tokens
      .map((id) => options.nameIndex.lookupId(node, id))
      .filter((element): element is PageRoleNameNode => Boolean(element))
      .map((element) => readText(element, options))
      .filter(Boolean)
      .join(' '),
  )
}

/**
 * 可访问名称推导：aria-label → aria-labelledby → 关联 label → alt → 可见文本 →
 * title → placeholder → 非密码 value。密码不参与 value/文本兜底。
 * name-from-content 元素（button/link 等）按 HTML-AAM 让内容文本优先于 title。
 */
export function getAccessibleName(node: PageRoleNameNode, options: PageRoleNameOptions): string {
  const ariaLabel = options.normalizeAttribute(node.getAttribute('aria-label'))
  if (ariaLabel) return ariaLabel
  const labelledBy = getAriaLabelledByText(node, options)
  if (labelledBy) return labelledBy
  const associatedLabel = getAssociatedLabelText(node, options)
  if (associatedLabel) return associatedLabel
  const alt = options.normalizeAttribute(node.getAttribute('alt'))
  if (alt) return alt
  const text = readText(node, options)
  if (text) return text
  const title = options.normalizeAttribute(node.getAttribute('title'))
  if (title) return title
  const placeholder = options.normalizeAttribute(node.getAttribute('placeholder'))
  if (placeholder) return placeholder
  const value = readValue(node)
  if (value !== null) {
    const valueText = options.normalizeAttribute(value)
    if (valueText) return valueText
  }
  return ''
}

/**
 * 常见 UI 组件库下拉/选择选项没有显式 role，但语义上就是 option。
 * 只按明确的组件选项类名匹配，避免把裸 li 误判为 option 制造噪音。
 * 快照模板里的候选选择器必须与这里保持同一组类名（模板用标签限定，防止残缺 DOM 桩把裸类选择器当成全匹配）。
 */
const SELECT_OPTION_CLASS_TOKENS = ['el-select-dropdown__item', 'ant-select-item-option'] as const

/** 读取节点 class token：真实 DOM 与测试替身可能只设置 className 属性或只设置 class 特性。 */
function readClassTokens(node: PageRoleNameNode): string[] {
  const raw = typeof node.className === 'string' ? node.className : node.getAttribute('class') || ''
  return raw.split(/\s+/).filter(Boolean)
}

function hasSelectOptionClass(node: PageRoleNameNode): boolean {
  const tokens = readClassTokens(node)
  return SELECT_OPTION_CLASS_TOKENS.some((token) => tokens.includes(token))
}

/**
 * 角色推断：显式 role 统一按 find 现状归一化（折叠空白并转小写），
 * 然后按 Ant TreeSelect 语义、组件下拉选项语义、标签名与 input type 兜底。
 */
export function inferRole(node: PageRoleNameNode, options: PageRoleNameOptions): string | null {
  const explicitRole = collapseWhitespace(node.getAttribute('role'))
  if (explicitRole) {
    return explicitRole.toLowerCase()
  }

  if (node.matches(options.antTreeNodeSelector)) return 'treeitem'

  // Element UI / Element Plus / Ant Design Vue 的下拉选项通常没有显式 role，
  // 按 option 语义兜底后 --role option 与 role 定位才能发现它们；显式 role 仍然优先。
  if (hasSelectOptionClass(node)) return 'option'

  const tagName = String(node.tagName || '').toLowerCase()
  if (tagName === 'a' && node.getAttribute('href')) return 'link'
  if (tagName === 'button') return 'button'
  if (tagName === 'select') return 'combobox'
  if (tagName === 'textarea') return 'textbox'
  if (tagName === 'summary') return 'button'
  if (tagName === 'input') {
    const inputType = collapseWhitespace(node.getAttribute('type') || 'text').toLowerCase()
    if (['button', 'submit', 'reset'].includes(inputType)) return 'button'
    if (inputType === 'checkbox') return 'checkbox'
    if (inputType === 'radio') return 'radio'
    return 'textbox'
  }

  return null
}

/**
 * 生成一次页面脚本执行内的绑定函数：缓存可访问名称，并把 options 闭合到各推导函数里。
 * 模板只拿一个 resolver 就能获得与 find/snapshot 完全一致的 role/name 推导。
 */
export function createRoleNameResolver(options: PageRoleNameOptions): PageRoleNameResolver {
  const names = new Map<PageRoleNameNode, string>()
  const getAccessibleNameCached = (node: PageRoleNameNode): string => {
    const cached = names.get(node)
    if (cached !== undefined) {
      return cached
    }
    const name = getAccessibleName(node, options)
    names.set(node, name)
    return name
  }
  return {
    isPassword,
    readValue,
    readText: (node) => readText(node, options),
    getAssociatedLabelText: (node) => getAssociatedLabelText(node, options),
    getAriaLabelledByText: (node) => getAriaLabelledByText(node, options),
    getAccessibleName: getAccessibleNameCached,
    inferRole: (node) => inferRole(node, options),
  }
}
