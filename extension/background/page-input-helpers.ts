import { isAgentElementRef } from '../../src/core/agent-selectors.js'
import { createCodedError } from './errors.js'

export { applyFillValue } from './page-fill-helper.js'
export type { FillValueTarget } from './page-fill-helper.js'

/** 裸选择器未匹配与快照引用失效是不同故障，修复动作必须分别给出。 */
export function createElementNotFoundError(selector: string): Error {
  const isRef = isAgentElementRef(selector)
  return createCodedError(
    `element not found: ${selector}`,
    isRef ? 'STALE_REFERENCE' : 'ELEMENT_NOT_FOUND',
    {
      suggestedAction: isRef
        ? `The snapshot reference ${selector} no longer resolves. Run 'snapshot' to get fresh element references.`
        : `No element matched selector ${selector}. Check the selector, confirm the element is in the selected frame, or use 'wait ${selector} --timeout-ms <ms>' if it has not rendered yet.`,
    },
  )
}

/**
 * 目标标签停在 chrome-error:// 说明上一次导航失败。错误页文档本身可执行，
 * 但里面没有真实页面内容，继续跑脚本只会把导航失败伪装成空结果。
 */
export function createNavigationFailedError(url: string): Error {
  const error = createCodedError(
    `target tab is showing a browser error page (${url}); navigation did not complete`,
    'NAVIGATION_FAILED',
    {
      details: { url },
      suggestedAction: `Re-navigate to the intended URL (for example 'goto <url>' or 'reload'), confirm the result with 'get url', then run eval again.`,
    },
  )
  return error
}

/** 判断当前 tab URL 是否停在浏览器错误页。 */
export function isBrowserErrorPageUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith('chrome-error://')
}

const evalResultEncoder = new TextEncoder()

/**
 * eval 返回值的安全序列化边界。
 *
 * 页面返回值（例如 Vue 的 elemStore）可能是极深/极大或带循环引用的对象图；直接同步
 * JSON.stringify 会把扩展 service worker 的事件循环占满，deadline 计时器与 cancel 消息
 * 都没机会运行，队列项只能永远停在 running 并堵死同 tab 的 FIFO。这里改成带预算的
 * 手动遍历：命中循环引用/BigInt、超过字节预算或结构过于复杂时立即抛具名错误，让队列项
 * 在任务内失败。
 *
 * 遍历预算的口径（后来人别把口径改回「只数容器」或把上限调回 100_000 这种量级）：
 * - 计数单位是「访问过的值」：每访问一个值（标量、容器、数组空位、对象里被省略的
 *   undefined/function/symbol 属性）记 1，每枚举一个对象键也记 1。这是遍历本身的工作量；
 *   只数容器会让 `[0, 0, 0, ...]` 这种单容器百万元素数组在预算里只算 1 个节点，事件循环
 *   照样被同步遍历堵死。
 * - 访问预算由字节预算推导：每个真正输出到 JSON 的值至少占 1 字节、每个键至少占 4 字节，
 *   所以 B 字节的结果最多访问约 B 个值；再给不产出字节的省略项一份固定余量；最后叠加
 *   绝对上限 EVAL_RESULT_MAX_VISITS 把最坏同步耗时钉住。预算是**计数**而不是**计时**：
 *   计时预算会让同一份数据在快机器上通过、慢机器上被拒，抓取结果不该依赖机器速度。
 *   实测最坏形状（200 万键对象、400 万个需转义字符串）的同步耗时：扩展实际使用的
 *   Chrome V8 约 2~4 秒，Bun/JSC 约 0.2~0.4 秒 —— 有界（队列项最终结算为 failed），
 *   但病态输入下会阻塞扩展事件循环数秒，同步期间 deadline 计时器与 cancel 仍无法运行。
 * - 字节预算：concise 模式显式传 32768；detailed 模式（未传 --max-result-bytes）用
 *   EVAL_RESULT_HARD_MAX_BYTES；显式 --max-result-bytes 直接替换它。
 */
// 嵌套深度上限：根对象记为第 0 层，根之下超过 128 层即判为结构过于复杂
const EVAL_RESULT_MAX_DEPTH = 128
// 单次预检的绝对访问上限（值 + 键）：病态图在这里快速失败，而不是把事件循环重新堵死
const EVAL_RESULT_MAX_VISITS = 4_000_000
// 省略项（对象里值为 undefined/function/symbol 的属性）不产出任何字节，单独给一份不依赖字节预算的余量
const EVAL_RESULT_OMITTED_VALUE_ALLOWANCE = 65_536
// detailed 模式（未传 --max-result-bytes）的字节硬预算：挡住病态大结果，常见 MB 级抓取结果不受影响
const EVAL_RESULT_HARD_MAX_BYTES = 32 * 1024 * 1024

type EvalResultUnserializableReason = 'circular' | 'bigint'
type EvalResultTooComplexReason = 'depth' | 'visits'

const EVAL_RESULT_UNSERIALIZABLE_DESCRIPTIONS: Record<EvalResultUnserializableReason, string> = {
  circular: 'it contains a circular reference',
  bigint: 'BigInt values have no JSON representation',
}

const EVAL_RESULT_TOO_COMPLEX_DESCRIPTIONS: Record<EvalResultTooComplexReason, string> = {
  depth: `nesting exceeds ${EVAL_RESULT_MAX_DEPTH} levels`,
  visits: `it visits more than ${EVAL_RESULT_MAX_VISITS} values`,
}

interface EvalResultMeasureState {
  bytes: number
  /** 已访问的值与对象键数量，口径见上方注释 */
  visits: number
  byteBudget: number
  visitBudget: number
  /** 字节预算已超：停止后续遍历，只保留已累计的下界 */
  exceeded: boolean
  /** 提前停止导致 bytes 只是下界（还有未遍历的同级内容） */
  truncated: boolean
  /** 当前递归路径上的容器：只有祖先重复才是循环引用，兄弟间共享引用仍可正常序列化 */
  ancestors: Set<object>
}

function createEvalResultUnserializableError(
  reason: EvalResultUnserializableReason,
  details: Record<string, unknown>,
) {
  return createCodedError(
    `eval result cannot be serialized safely: ${EVAL_RESULT_UNSERIALIZABLE_DESCRIPTIONS[reason]}`,
    'EVAL_RESULT_UNSERIALIZABLE',
    { details: { reason, ...details } },
  )
}

function createEvalResultTooComplexError(
  reason: EvalResultTooComplexReason,
  details: Record<string, unknown>,
) {
  return createCodedError(
    `eval result is too complex to precheck safely: ${EVAL_RESULT_TOO_COMPLEX_DESCRIPTIONS[reason]}`,
    'EVAL_RESULT_TOO_COMPLEX',
    { details: { reason, ...details } },
  )
}

// 只含可打印 ASCII 且无需 JSON 转义的字符串编码后就是 length + 2 字节，避免每个字符串都做一次
// JSON.stringify + TextEncoder 分配；其余情况仍按 relay 实际发送的 JSON 文本（UTF-8）精确计算
function jsonStringBytes(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) {
      return evalResultEncoder.encode(JSON.stringify(value)).byteLength
    }
  }
  return value.length + 2
}

// 数字/布尔/null 的 JSON 文本长度：有限数字与 String(value) 一致（NaN/Infinity 在 JSON 里写成 null）
function jsonScalarBytes(value: number | boolean | null): number {
  if (value === null) return 4
  if (typeof value === 'boolean') return value ? 4 : 5
  return Number.isFinite(value) ? String(value).length : 4
}

function addBytes(state: EvalResultMeasureState, count: number): void {
  state.bytes += count
  if (state.bytes > state.byteBudget) state.exceeded = true
}

function reserveVisit(state: EvalResultMeasureState): void {
  state.visits += 1
  if (state.visits > state.visitBudget) {
    throw createEvalResultTooComplexError('visits', {
      maxVisits: state.visitBudget,
      visited: state.visits,
    })
  }
}

function measureEvalResultString(state: EvalResultMeasureState, value: string): void {
  const remaining = state.byteBudget - state.bytes
  // 每个 UTF-16 码元编码后至少 1 字节，外加两个引号：下界已超预算就不必再精确编码
  const lowerBound = value.length + 2
  if (lowerBound > remaining) {
    addBytes(state, lowerBound)
    state.truncated = true
    return
  }
  // 上界不超预算时长度已受预算约束，直接精确编码；否则也仍受剩余预算约束（最多 3 倍）
  addBytes(state, jsonStringBytes(value))
}

function measureEvalResultArray(
  state: EvalResultMeasureState,
  value: unknown[],
  depth: number,
): void {
  if (depth > EVAL_RESULT_MAX_DEPTH) {
    throw createEvalResultTooComplexError('depth', { maxDepth: EVAL_RESULT_MAX_DEPTH })
  }
  if (state.ancestors.has(value)) {
    throw createEvalResultUnserializableError('circular', {})
  }
  state.ancestors.add(value)
  addBytes(state, 2) // [ ]
  for (let index = 0; index < value.length; index += 1) {
    if (state.exceeded) {
      state.truncated = true
      break
    }
    if (index > 0) addBytes(state, 1) // ,
    const child = value[index]
    // JSON.stringify 把数组里的 undefined / function / symbol 写成 null
    if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
      reserveVisit(state)
      addBytes(state, 4)
      continue
    }
    measureEvalResultValue(state, child, depth + 1)
  }
  state.ancestors.delete(value)
}

function measureEvalResultObject(
  state: EvalResultMeasureState,
  value: object,
  depth: number,
): void {
  if (depth > EVAL_RESULT_MAX_DEPTH) {
    throw createEvalResultTooComplexError('depth', { maxDepth: EVAL_RESULT_MAX_DEPTH })
  }
  if (state.ancestors.has(value)) {
    throw createEvalResultUnserializableError('circular', {})
  }
  state.ancestors.add(value)
  addBytes(state, 2) // { }
  let emitted = 0
  // 用 for...in 而不是 Object.keys：后者会先把全部键物化成数组，键数失控的对象会在预算生效前就分配完
  for (const key in value) {
    if (state.exceeded) {
      state.truncated = true
      break
    }
    reserveVisit(state)
    if (!Object.hasOwn(value, key)) continue
    const child = (value as Record<string, unknown>)[key]
    // JSON.stringify 会省略值为 undefined / function / symbol 的对象属性
    if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
      continue
    }
    if (emitted > 0) addBytes(state, 1) // ,
    emitted += 1
    addBytes(state, jsonStringBytes(key) + 1) // "key":
    measureEvalResultValue(state, child, depth + 1)
  }
  state.ancestors.delete(value)
}

function measureEvalResultValue(
  state: EvalResultMeasureState,
  value: unknown,
  depth: number,
): void {
  if (state.exceeded) {
    // 字节预算已超而提前收手：这个值没有计入，bytes 只是下界，报错文案要据此说「at least」
    state.truncated = true
    return
  }
  reserveVisit(state)
  if (value === null) {
    addBytes(state, 4)
    return
  }
  if (typeof value === 'string') {
    measureEvalResultString(state, value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    addBytes(state, jsonScalarBytes(value))
    return
  }
  if (typeof value === 'bigint') {
    throw createEvalResultUnserializableError('bigint', {})
  }
  if (typeof value !== 'object') {
    // undefined / function / symbol 在顶层经 JSON.stringify 没有输出；容器内的位置由容器分支处理
    return
  }
  if (Array.isArray(value)) {
    measureEvalResultArray(state, value, depth)
    return
  }
  measureEvalResultObject(state, value, depth)
}

function measureEvalResultBytes(value: unknown, byteBudget: number): EvalResultMeasureState {
  const state: EvalResultMeasureState = {
    bytes: 0,
    visits: 0,
    byteBudget,
    // 每个真正输出到 JSON 的值至少占 1 字节，字节预算本身就是访问次数的宽松上界；
    // 省略项不产出字节，另给固定余量；最后受绝对上限约束以钉住最坏同步耗时
    visitBudget: Math.min(byteBudget + EVAL_RESULT_OMITTED_VALUE_ALLOWANCE, EVAL_RESULT_MAX_VISITS),
    exceeded: false,
    truncated: false,
    ancestors: new Set<object>(),
  }
  measureEvalResultValue(state, value, 0)
  return state
}

/**
 * eval 返回值的安全预检：无论是否传 --max-result-bytes（detailed 模式）都要跑有界遍历。
 *
 * 三类失败分开报，别让用户以为返回值坏了：
 * - 循环引用 / BigInt → EVAL_RESULT_UNSERIALIZABLE（值本身无法 JSON 化）
 * - 超过字节预算（显式 --max-result-bytes 或 detailed 模式硬预算）→ EVAL_RESULT_TOO_LARGE
 * - 嵌套过深 / 访问预算超限（值可序列化，只是结构过于复杂）→ EVAL_RESULT_TOO_COMPLEX
 *
 * 只报错不截断，保持 eval 返回原样。
 */
export function assertEvalResultWithinLimit(value: unknown, maxResultBytes?: number): void {
  const state = measureEvalResultBytes(value, maxResultBytes ?? EVAL_RESULT_HARD_MAX_BYTES)
  if (!state.exceeded) return

  // 提前收手时 bytes 只是下界（还有未遍历的同级内容），文案与 details 要一起区分
  const size = state.truncated ? `at least ${state.bytes} bytes` : `${state.bytes} bytes`
  if (maxResultBytes !== undefined) {
    throw createCodedError(
      `eval result is ${size}, exceeding the ${maxResultBytes}-byte limit`,
      'EVAL_RESULT_TOO_LARGE',
      {
        details: { bytes: state.bytes, maxResultBytes },
        suggestedAction:
          'Reduce the returned value (return only the fields you need, aggregate in the page, or paginate the data) or raise --max-result-bytes. Results above 256KiB are sent through the shared response upload deadline, so oversized payloads risk a transfer timeout.',
      },
    )
  }
  throw createCodedError(
    `eval result is ${size}, exceeding the ${EVAL_RESULT_HARD_MAX_BYTES}-byte detailed-mode result budget`,
    'EVAL_RESULT_TOO_LARGE',
    {
      details: { bytes: state.bytes, maxResultBytes: EVAL_RESULT_HARD_MAX_BYTES },
      suggestedAction:
        'Reduce the returned value (return only the fields you need, aggregate in the page, or paginate the data) or pass --max-result-bytes to raise the detailed-mode budget explicitly. Results above 256KiB are sent through the shared response upload deadline, so oversized payloads risk a transfer timeout.',
    },
  )
}

const SPECIAL_KEY_DEFINITIONS: Record<string, { key?: string; code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  NumpadEnter: { code: 'NumpadEnter', keyCode: 13 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Insert: { code: 'Insert', keyCode: 45 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Shift: { code: 'ShiftLeft', keyCode: 16 },
  Control: { code: 'ControlLeft', keyCode: 17 },
  Alt: { code: 'AltLeft', keyCode: 18 },
  Meta: { code: 'MetaLeft', keyCode: 91 },
  CapsLock: { code: 'CapsLock', keyCode: 20 },
  NumLock: { code: 'NumLock', keyCode: 144 },
  ScrollLock: { code: 'ScrollLock', keyCode: 145 },
  Pause: { code: 'Pause', keyCode: 19 },
  PrintScreen: { code: 'PrintScreen', keyCode: 44 },
  ContextMenu: { code: 'ContextMenu', keyCode: 93 },
  Space: { key: ' ', code: 'Space', keyCode: 32 },
  ' ': { code: 'Space', keyCode: 32 },
  ';': { code: 'Semicolon', keyCode: 186 },
  '=': { code: 'Equal', keyCode: 187 },
  ',': { code: 'Comma', keyCode: 188 },
  '-': { code: 'Minus', keyCode: 189 },
  '.': { code: 'Period', keyCode: 190 },
  '/': { code: 'Slash', keyCode: 191 },
  '`': { code: 'Backquote', keyCode: 192 },
  '[': { code: 'BracketLeft', keyCode: 219 },
  '\\': { code: 'Backslash', keyCode: 220 },
  ']': { code: 'BracketRight', keyCode: 221 },
  "'": { code: 'Quote', keyCode: 222 },
}

/**
 * 把按键名解析成 CDP 需要的 key/code/keyCode：单字符走 KeyX 规则，其余查特殊键表。
 */
const SPECIAL_KEY_BY_LOWER = new Map(
  Object.entries(SPECIAL_KEY_DEFINITIONS).map(([name, value]) => [
    name.toLowerCase(),
    { name, value },
  ]),
)

export function getKeyboardKeyDescriptor(keyName: string) {
  const specialEntry = Object.prototype.hasOwnProperty.call(SPECIAL_KEY_DEFINITIONS, keyName)
    ? { name: keyName, value: SPECIAL_KEY_DEFINITIONS[keyName]! }
    : SPECIAL_KEY_BY_LOWER.get(keyName.toLowerCase())
  if (specialEntry) {
    return { ...specialEntry.value, key: specialEntry.value.key || specialEntry.name }
  }

  if (/^[a-z]$/i.test(keyName)) {
    const upper = keyName.toUpperCase()
    return { key: keyName, code: `Key${upper}`, keyCode: upper.charCodeAt(0) }
  }
  if (/^[0-9]$/.test(keyName)) {
    return { key: keyName, code: `Digit${keyName}`, keyCode: keyName.charCodeAt(0) }
  }
  const functionKey = /^F([1-9]|1[0-9]|2[0-4])$/i.exec(keyName)
  if (functionKey) {
    const fnName = `F${functionKey[1]}`
    return { key: fnName, code: fnName, keyCode: 111 + Number(functionKey[1]) }
  }
  return { key: keyName, code: keyName, keyCode: 0 }
}

const KEY_MODIFIER_PREFIX = /^(ctrl|control|shift|alt|option|meta|cmd|command)\+/i

/**
 * 解析 `Control+Shift+K` 这类组合键，输出基础键名与修饰位掩码。
 * CDP modifiers 位定义：Alt=1, Ctrl=2, Meta(Command)=4, Shift=8。
 * 修饰前缀大小写不敏感，并兼容 cmd/command/ctrl/option 别名与任意修饰顺序（如 cmd+shift+z）。
 */
export function parseKeyboardKey(key: string): { key: string; modifiers: number } {
  let mask = 0
  let remaining = key
  let prefix = KEY_MODIFIER_PREFIX.exec(remaining)
  while (prefix) {
    const token = prefix[1]!.toLowerCase()
    if (token === 'ctrl' || token === 'control') mask |= 2
    else if (token === 'shift') mask |= 8
    else if (token === 'alt' || token === 'option') mask |= 1
    else mask |= 4
    remaining = remaining.slice(prefix[0].length)
    prefix = KEY_MODIFIER_PREFIX.exec(remaining)
  }

  return { key: remaining, modifiers: mask }
}
