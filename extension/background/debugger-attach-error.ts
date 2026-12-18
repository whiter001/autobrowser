import { createCodedError } from './errors.js'

/**
 * Chromium 在标签页文档里嵌入了其他扩展的 frame 时拒绝 chrome.debugger.attach，
 * 原始报错只有这一句，调用方看不出该换哪条恢复路径（reload / 关闭该扩展）。
 * 识别与归一化放这里，导航兜底与 attach 入口共用同一判断。
 */
const FOREIGN_EXTENSION_FRAME_PATTERN =
  /cannot access a chrome-extension:\/\/ URL of different extension/i

export const DEBUGGER_ATTACH_BLOCKED_CODE = 'DEBUGGER_ATTACH_BLOCKED'

export function isForeignExtensionFrameError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (code === DEBUGGER_ATTACH_BLOCKED_CODE) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return FOREIGN_EXTENSION_FRAME_PATTERN.test(message)
}

/** 归一化为带码错误：relay 会按错误码表补 suggestedAction，agent 才能选对恢复路径。 */
export function toForeignExtensionFrameError(error: unknown): unknown {
  if (!isForeignExtensionFrameError(error)) return error
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === DEBUGGER_ATTACH_BLOCKED_CODE
  ) {
    return error
  }
  const chromeError = error instanceof Error ? error.message : String(error)
  return createCodedError(
    'Chromium refused to attach the debugger: the page embeds a frame from another extension',
    DEBUGGER_ATTACH_BLOCKED_CODE,
    {
      retryable: true,
      details: { chromeError },
    },
  )
}
