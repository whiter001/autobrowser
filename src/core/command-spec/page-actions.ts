/**
 * 页面交互命令：点击/悬停/滚动/表单填写/键盘/鼠标/拖拽/上传/定位与高亮。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readNumberField,
  readOptionalNonNegativeNumberField,
  readBooleanField,
  readStringArrayField,
  validateFillFormFields,
} from './helpers.js'

import { isRecord } from '../record.js'

export const DROP_MAX_FILE_BYTES = 32 * 1024 * 1024
export const DROP_MAX_TOTAL_BYTES = 64 * 1024 * 1024

const PAGE_ACTIONS_COMMANDS: ReadonlySet<string> = new Set([
  'click',
  'dblclick',
  'hover',
  'focus',
  'scrollintoview',
  'frame',
  'check',
  'uncheck',
  'scroll',
  'fill',
  'type',
  'select',
  'fillform',
  'upload',
  'press',
  'keyboard',
  'drag',
  'mousemove',
  'mousedown',
  'mouseup',
  'mousewheel',
  'drop',
  'locator',
  'highlight',
])

export function validatePageActionArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!PAGE_ACTIONS_COMMANDS.has(command)) return false
  switch (command) {
    case 'click':
    case 'dblclick':
    case 'hover':
    case 'focus':
    case 'scrollintoview':
    case 'frame':
    case 'check':
    case 'uncheck':
      readStringField(normalizedArgs, 'selector', command)
      if (command === 'click') {
        readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
        // 显式跟随新标签的意图标记：扩展侧只负责识别并报告新标签，
        // 真正接管由 CLI 的 --follow-new-tab 完成（复用 tab attach）。
        readBooleanField(normalizedArgs, 'followNewTab', command)
        // 送达验证：扩展侧会先等 ready、再装 trusted 事件探针，默认关闭
        readBooleanField(normalizedArgs, 'verifyDelivery', command)
      }
      return
    case 'scroll':
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readNumberField(normalizedArgs, 'deltaX', command, { required: false })
      readNumberField(normalizedArgs, 'deltaY', command, { required: false })
      return
    case 'fill':
    case 'type':
    case 'select':
      readStringField(normalizedArgs, 'selector', command)
      // 清空字段是 fill/select 的合法语义，value 必须存在但允许空串与纯空白
      readStringField(normalizedArgs, 'value', command, { required: true, allowEmpty: true })
      if (command === 'type') {
        readBooleanField(normalizedArgs, 'submit', command)
      }
      if (command === 'fill' || command === 'type') {
        readStringField(normalizedArgs, 'expectedValue', command, {
          required: false,
          allowEmpty: true,
        })
      }
      return
    case 'fillform':
      validateFillFormFields(normalizedArgs, command)
      return
    case 'upload':
      readStringField(normalizedArgs, 'selector', command)
      readStringArrayField(normalizedArgs, 'files', command)
      return
    case 'press':
      readStringField(normalizedArgs, 'key', command)
      return
    case 'keyboard': {
      const action = readStringField(normalizedArgs, 'action', command)
      readStringField(normalizedArgs, 'text', command, {
        required: true,
        allowEmpty: action === 'type' || action === 'inserttext',
      })
      return
    }

    case 'drag':
      readStringField(normalizedArgs, 'start', command)
      readStringField(normalizedArgs, 'end', command)
      return
    case 'mousemove':
      readNumberField(normalizedArgs, 'x', command)
      readNumberField(normalizedArgs, 'y', command)
      return
    case 'mousedown':
    case 'mouseup': {
      const button =
        readStringField(normalizedArgs, 'button', command, { required: false }) || 'left'
      if (!['left', 'right', 'middle', 'back', 'forward'].includes(button))
        throw createCommandArgsValidationError(command, 'unsupported mouse button', { button })
      return
    }
    case 'mousewheel':
      readNumberField(normalizedArgs, 'deltaX', command)
      readNumberField(normalizedArgs, 'deltaY', command)
      return
    case 'drop': {
      readStringField(normalizedArgs, 'selector', command)
      const data = normalizedArgs.data
      if (data !== undefined && !isRecord(data))
        throw createCommandArgsValidationError(command, 'data must be an object')
      if (isRecord(data) && Object.values(data).some((value) => typeof value !== 'string'))
        throw createCommandArgsValidationError(command, 'data values must be strings')
      const files = normalizedArgs.files
      if (files !== undefined && !Array.isArray(files))
        throw createCommandArgsValidationError(command, 'files must be an array')
      let totalBytes = 0
      for (const [index, file] of (Array.isArray(files) ? files : []).entries()) {
        if (!isRecord(file) || typeof file.name !== 'string' || !file.name.trim())
          throw createCommandArgsValidationError(command, `files[${index}].name must be non-empty`)
        if (typeof file.mimeType !== 'string' || !file.mimeType.trim())
          throw createCommandArgsValidationError(
            command,
            `files[${index}].mimeType must be non-empty`,
          )
        if (
          typeof file.dataBase64 !== 'string' ||
          file.dataBase64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(file.dataBase64)
        )
          throw createCommandArgsValidationError(command, `files[${index}].dataBase64 is invalid`)
        const bytes = Math.floor((file.dataBase64.length * 3) / 4)
        if (bytes > DROP_MAX_FILE_BYTES)
          throw createCommandArgsValidationError(command, `files[${index}] exceeds 32MiB`)
        totalBytes += bytes
      }
      if (totalBytes > DROP_MAX_TOTAL_BYTES)
        throw createCommandArgsValidationError(command, 'drop files exceed 64MiB')
      if (
        (!isRecord(data) || Object.keys(data).length === 0) &&
        (!Array.isArray(files) || !files.length)
      )
        throw createCommandArgsValidationError(command, 'drop requires data or files')
      return
    }
    case 'locator':
      readStringField(normalizedArgs, 'selector', command)
      return
    case 'highlight': {
      const selector = readStringField(normalizedArgs, 'selector', command, { required: false })
      const hide = readBooleanField(normalizedArgs, 'hide', command)
      const style = readStringField(normalizedArgs, 'style', command, { required: false })
      if (!selector && !hide)
        throw createCommandArgsValidationError(command, 'selector is required unless hide is set')
      if (hide && style)
        throw createCommandArgsValidationError(command, 'style cannot be combined with hide')
      return
    }
  }
  return true
}
