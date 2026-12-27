/**
 * tab-group 协议命令参数校验：5 个独立 wire 命令各自按允许字段读取，
 * 未在 Proxy 上读取的键会由 command-spec/index.ts 判为 unexpected argument。
 */

import { TAB_GROUP_COLORS, normalizeGroupColor } from '../tab-group.js'
import {
  createCommandArgsValidationError,
  readBooleanField,
  readOptionalPositiveIntegerField,
  readStringField,
} from './helpers.js'

const GROUP_COMMANDS: ReadonlySet<string> = new Set([
  'tab-group.list',
  'tab-group.create',
  'tab-group.update',
  'tab-group.add',
  'tab-group.ungroup',
])

function isValidHandle(item: unknown): boolean {
  return (
    (typeof item === 'string' && item.trim() !== '') ||
    (typeof item === 'number' && Number.isInteger(item) && item > 0)
  )
}

/** 显式读取 handles 键以触发 Proxy get；非空且每项为合法 handle/正整数 tabId。 */
function validateHandlesField(normalizedArgs: Record<string, unknown>, command: string): void {
  const handles = normalizedArgs['handles']
  if (!Array.isArray(handles) || handles.length === 0 || !handles.every(isValidHandle)) {
    throw createCommandArgsValidationError(
      command,
      'handles must be a non-empty array of tab handles (tN) or positive tab ids',
      { field: 'handles' },
    )
  }
}

function validateTitleField(
  normalizedArgs: Record<string, unknown>,
  command: string,
): string | undefined {
  return readStringField(normalizedArgs, 'title', command, { required: false, allowEmpty: true })
}

function validateColorField(
  normalizedArgs: Record<string, unknown>,
  command: string,
): string | undefined {
  const color = readStringField(normalizedArgs, 'color', command, { required: false })
  if (color !== undefined && normalizeGroupColor(color) === null) {
    throw createCommandArgsValidationError(
      command,
      `color must be one of: ${TAB_GROUP_COLORS.join(', ')}`,
      { field: 'color', allowed: [...TAB_GROUP_COLORS] },
    )
  }
  return color
}

function readRequiredGroupId(normalizedArgs: Record<string, unknown>, command: string): number {
  const groupId = readOptionalPositiveIntegerField(normalizedArgs, 'groupId', command)
  if (groupId === undefined) {
    throw createCommandArgsValidationError(command, 'groupId must be a positive integer', {
      field: 'groupId',
    })
  }
  return groupId
}

export function validateTabGroupArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!GROUP_COMMANDS.has(command)) return false
  switch (command) {
    case 'tab-group.list':
      // 只读列表不接受任何业务字段：不读取业务键，多传字段由 Proxy 判为 unexpected argument。
      return
    case 'tab-group.create':
      validateHandlesField(normalizedArgs, command)
      validateTitleField(normalizedArgs, command)
      validateColorField(normalizedArgs, command)
      readBooleanField(normalizedArgs, 'collapsed', command)
      return
    case 'tab-group.update': {
      readRequiredGroupId(normalizedArgs, command)
      const title = validateTitleField(normalizedArgs, command)
      const color = validateColorField(normalizedArgs, command)
      const collapsed = readBooleanField(normalizedArgs, 'collapsed', command)
      if (title === undefined && color === undefined && collapsed === undefined) {
        throw createCommandArgsValidationError(
          command,
          'at least one of title, color or collapsed must be provided',
          { field: 'title', allowed: ['title', 'color', 'collapsed'] },
        )
      }
      return
    }
    case 'tab-group.add':
      readRequiredGroupId(normalizedArgs, command)
      validateHandlesField(normalizedArgs, command)
      return
    case 'tab-group.ungroup':
      validateHandlesField(normalizedArgs, command)
      return
  }
  return true
}
