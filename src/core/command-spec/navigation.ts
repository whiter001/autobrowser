/**
 * 导航与标签页级控制命令：goto/open/tab.new、window、close、pdf、back/forward 与 reload。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
  readOptionalPositiveIntegerField,
  readBooleanField,
  rejectActionScopedField,
} from './helpers.js'

/** goto/reload 的导航作用于整个标签页，frame 只影响事后等待，不接受显式 frame 造成在 iframe 内导航的错觉。 */
function rejectNavigationFrameField(
  normalizedArgs: Record<string, unknown>,
  command: string,
): void {
  const frame = readStringField(normalizedArgs, 'frame', command, { required: false })
  if (frame !== undefined && frame.trim() !== '') {
    throw createCommandArgsValidationError(
      command,
      `${command} does not support frame: navigation acts on the whole tab; run it first, then use wait or find with frame to wait inside a sub-frame`,
      { field: 'frame' },
    )
  }
}

const NAVIGATION_COMMANDS: ReadonlySet<string> = new Set([
  'goto',
  'open',
  'tab.new',
  'window',
  'close',
  'pdf',
  'back',
  'forward',
  'reload',
])

export function validateNavigationArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!NAVIGATION_COMMANDS.has(command)) return false
  switch (command) {
    case 'goto':
    case 'open':
    case 'tab.new':
      readStringField(normalizedArgs, 'url', command, { required: command !== 'tab.new' })
      if (command === 'goto') {
        rejectNavigationFrameField(normalizedArgs, command)
      }
      if (command !== 'tab.new') {
        readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
        readBooleanField(normalizedArgs, 'wait', command)
        readStringField(normalizedArgs, 'waitUntil', command, { required: false })
        readOptionalNonNegativeIntegerField(normalizedArgs, 'settleTimeoutMs', command)
        readOptionalNonNegativeIntegerField(normalizedArgs, 'domQuietMs', command)
        const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
        const waitUrl = readStringField(normalizedArgs, 'waitUrl', command, { required: false })
        const waitSelector = readStringField(normalizedArgs, 'selector', command, {
          required: false,
        })
        const waitText = readStringField(normalizedArgs, 'text', command, { required: false })
        if (
          waitFor !== undefined &&
          waitFor !== 'url' &&
          waitFor !== 'selector' &&
          waitFor !== 'text'
        ) {
          throw createCommandArgsValidationError(command, 'waitFor must be url, selector or text')
        }
        if (waitFor === 'url' && !waitUrl) {
          throw createCommandArgsValidationError(
            command,
            'waitUrl must be a non-empty string when waitFor is url',
            { field: 'waitUrl' },
          )
        }
        if (waitFor === 'selector' && !waitSelector) {
          throw createCommandArgsValidationError(
            command,
            'selector must be a non-empty string when waitFor is selector',
            { field: 'selector' },
          )
        }
        if (waitFor === 'text' && !waitText) {
          throw createCommandArgsValidationError(
            command,
            'text must be a non-empty string when waitFor is text',
            { field: 'text' },
          )
        }
      }
      return
    case 'window': {
      // action 枚举已由前置 PROTOCOL_ACTION_RULES 校验
      const action = readStringField(normalizedArgs, 'action', command) ?? ''
      const windowIdActions = ['focus', 'close']
      if (windowIdActions.includes(action)) {
        const windowId = readOptionalPositiveIntegerField(normalizedArgs, 'windowId', command)
        if (windowId === undefined) {
          throw createCommandArgsValidationError(
            command,
            'windowId is required for window focus/close',
            { field: 'windowId' },
          )
        }
      } else {
        // new/list 不读 windowId，否则 Proxy 会把已读键视为已消费而漏掉多余字段
        rejectActionScopedField(normalizedArgs, command, action, 'windowId', windowIdActions)
      }
      return
    }
    case 'close':
      readBooleanField(normalizedArgs, 'all', command)
      return
    case 'pdf':
      // PDF 导出只消费通用控制字段；不接收 reload 的导航/等待参数
      return
    case 'back':
    case 'forward':
      // 历史后退/前进只消费通用控制字段，不读取 timeoutMs/waitFor
      return
    case 'reload': {
      rejectNavigationFrameField(normalizedArgs, command)
      readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      readStringField(normalizedArgs, 'waitUntil', command, { required: false })
      const waitFor = readStringField(normalizedArgs, 'waitFor', command, { required: false })
      readStringField(normalizedArgs, 'url', command, { required: false })
      readStringField(normalizedArgs, 'selector', command, { required: false })
      if (waitFor !== undefined && waitFor !== 'url' && waitFor !== 'selector') {
        throw createCommandArgsValidationError(command, 'waitFor must be url or selector', {
          field: 'waitFor',
          value: waitFor,
        })
      }
      if (waitFor === 'url' && normalizedArgs.url === undefined) {
        throw createCommandArgsValidationError(command, 'waitFor url requires url', {
          field: 'url',
        })
      }
      if (waitFor === 'selector' && normalizedArgs.selector === undefined) {
        throw createCommandArgsValidationError(command, 'waitFor selector requires selector', {
          field: 'selector',
        })
      }
      return
    }
  }
  return true
}
