// 序列化进页面执行的 fill 核心，按元素类型分派：
// - SELECT：按 option 文本（trim 后）或 option.value 匹配；未命中时列出前 10 个
//   可选项文本，让 AI 能根据真实选项自我纠正；
// - checkbox/radio：只接受 true/false（大小写不敏感），其它值直接报错；
// - contenteditable：按纯文本写入；其余元素仅当拥有 value 属性时赋值。
// 返回 { found, ... }；found:false + reason 由调用方转成带 selector 的 throw。
// 用 tagName/type 而非 instanceof，避免跨 iframe realm 的实例判断失效。

/** 页面内 fill 目标所需的最小 DOM 结构；只在编译期使用，不参与序列化。 */
export interface FillValueTarget {
  tagName?: string
  type?: string
  value?: string
  checked?: boolean
  isContentEditable?: boolean
  textContent?: string | null
  options?: ArrayLike<{ text: string; value: string }>
  ownerDocument?: {
    defaultView?: {
      HTMLTextAreaElement?: { prototype: object }
      HTMLSelectElement?: { prototype: object }
      HTMLInputElement?: { prototype: object }
    } | null
  } | null
  focus(): void
  dispatchEvent(event: Event): boolean
}

/**
 * 按元素类型选择写入方式（select / checkbox / radio / contenteditable / 普通输入），
 * 返回是否真正写入以及失败原因。
 */
export function applyFillValue(
  node: FillValueTarget,
  value: string,
): { found: boolean; reason?: string; checked?: boolean } {
  const tagName = typeof node?.tagName === 'string' ? node.tagName.toUpperCase() : ''
  const inputType = typeof node?.type === 'string' ? node.type.toLowerCase() : ''
  const setValue = (nextValue: string) => {
    // React 会在元素自身包装 value setter 并追踪旧值；直接赋值会让随后的 input 事件被当成无变化。
    const view = node.ownerDocument?.defaultView
    const constructor =
      tagName === 'TEXTAREA'
        ? view?.HTMLTextAreaElement
        : tagName === 'SELECT'
          ? view?.HTMLSelectElement
          : view?.HTMLInputElement
    const setter = constructor?.prototype
      ? // oxlint-disable-next-line typescript/unbound-method -- 取出后立刻用 .call(node, ...) 绑定元素，this 不会丢
        Object.getOwnPropertyDescriptor(constructor.prototype, 'value')?.set
      : undefined
    if (setter) setter.call(node, nextValue)
    else node.value = nextValue
  }

  if (tagName === 'SELECT') {
    const options = Array.from((node.options as Array<{ text: string; value: string }>) || [])
    const trimmedValue = String(value).trim()
    const matched =
      options.find((option) => String(option.text).trim() === trimmedValue) ||
      options.find((option) => String(option.value) === String(value))
    if (!matched) {
      const available = options
        .slice(0, 10)
        .map((option) => String(option.text).trim())
        .join(', ')
      return {
        found: false,
        reason: `no option matches "${value}". available options: ${available || '(none)'}`,
      }
    }
    node.focus()
    setValue(matched.value)
    // shadow root 内的事件必须带 composed 才能越过 shadow 边界到达 document/body 上的委托监听
    // （React 16 与 qiankun 微应用的受控表单常挂在 Shadow DOM 内，缺 composed 时 state 不更新）
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { found: true }
  }

  if (tagName === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio')) {
    const normalized = String(value).trim().toLowerCase()
    if (normalized !== 'true' && normalized !== 'false') {
      return {
        found: false,
        reason: `checkbox/radio value must be "true" or "false" (got "${value}")`,
      }
    }
    node.focus()
    node.checked = normalized === 'true'
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { found: true, checked: node.checked }
  }

  if (node.isContentEditable && tagName !== 'INPUT' && tagName !== 'TEXTAREA') {
    node.focus()
    node.textContent = value
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { found: true }
  }

  if (!('value' in node)) {
    return { found: false, reason: 'element does not accept value' }
  }

  node.focus()
  setValue(value)
  node.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  node.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
  return { found: true }
}
