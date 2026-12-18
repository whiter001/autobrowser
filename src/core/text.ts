/**
 * 文本输入的公共清理。
 */

/**
 * 去掉文本开头的 UTF-8 BOM（U+FEFF）。
 *
 * Windows PowerShell 5 的 `>` 重定向、Set-Content、Out-File 默认写 UTF-8 with BOM，
 * 而 JSON.parse 不接受 U+FEFF，会报 Unrecognized token——报错信息里这个字符本身不可见，
 * 用户很难判断是编码问题还是自己的 JSON 写错了。
 * 命令体、脚本源码、配置文件都可能经过这条路径，所以在读取入口统一剥一次。
 */
export function stripBom(text: string): string {
  // 用转义写法而不是字面 BOM 字符：字面量在源码里是不可见空白，容易被 lint 误判
  return text.replace(/^\uFEFF+/, '')
}

/** 把字符串里所有正则元字符转义，供拼进 RegExp 源码使用。 */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const utf8Encoder = new TextEncoder()

/** UTF-8 字节数；浏览器与 Node 都有 TextEncoder。 */
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length
}

/**
 * 外部来源（CLI 参数、页面载荷、storage、debugger 回调）的值类型未知，
 * 只有字符串/数字/布尔能安全转成文本；对象和数组按空值处理，
 * 避免 String(value) 产出 "[object Object]" 这种没有信息量的文本。
 */
export function toTextValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}
