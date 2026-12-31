/**
 * 观察类命令：is/find/get、截图、快照、搜索与 read_page。
 */

import {
  createCommandArgsValidationError,
  readStringField,
  readNumberField,
  readOptionalNonNegativeIntegerField,
  readOptionalNonNegativeNumberField,
  readOptionalPositiveIntegerField,
  readBooleanField,
  readStringArrayField,
  readWithinField,
} from './helpers.js'

import { parseSearchQueryRegex } from '../search.js'
import { AGENT_SNAPSHOT_MAX_ELEMENTS } from '../snapshot.js'
import {
  READ_PAGE_MAX_CHARS_LIMIT,
  READ_PAGE_MAX_SCREENS_LIMIT,
  READ_PAGE_MAX_TIMEOUT_MS,
  READ_PAGE_MIN_CHARS,
  READ_PAGE_MIN_SCREENS,
  READ_PAGE_MIN_TIMEOUT_MS,
} from '../read-page.js'
import { FIND_STRATEGIES } from '../commands/schema.js'
import { FIND_MAX_TIMEOUT_MS } from '../timeouts.js'

const OBSERVE_COMMANDS: ReadonlySet<string> = new Set([
  'is',
  'find',
  'get',
  'screenshot',
  'snapshot',
  'search',
  'read_page',
])

export function validateObserveArgs(
  command: string,
  normalizedArgs: Record<string, unknown>,
): boolean | void {
  if (!OBSERVE_COMMANDS.has(command)) return false
  switch (command) {
    case 'is':
      readStringField(normalizedArgs, 'selector', command)
      readStringField(normalizedArgs, 'state', command)
      return
    case 'find': {
      const strategy = readStringField(normalizedArgs, 'strategy', command)
      if (!strategy || !(FIND_STRATEGIES as readonly string[]).includes(strategy)) {
        throw createCommandArgsValidationError(
          command,
          'strategy must be role, text, label, placeholder, alt, title, test-id, or exact-name',
          {
            field: 'strategy',
            value: strategy,
          },
        )
      }

      if (strategy === 'role') {
        readStringField(normalizedArgs, 'role', command)
      } else {
        readStringField(normalizedArgs, 'query', command)
      }

      readStringField(normalizedArgs, 'name', command, { required: false })
      readBooleanField(normalizedArgs, 'exact', command)

      const position = readStringField(normalizedArgs, 'position', command, { required: false })
      if (
        position !== undefined &&
        !['first', 'last'].includes(position) &&
        !/^nth=[1-9]\d*$/.test(position)
      ) {
        throw createCommandArgsValidationError(command, 'position must be first, last, or nth=N', {
          field: 'position',
          value: position,
        })
      }

      const candidates = readOptionalNonNegativeIntegerField(normalizedArgs, 'candidates', command)
      if (candidates !== undefined && candidates < 1) {
        throw createCommandArgsValidationError(command, 'candidates must be a positive integer', {
          field: 'candidates',
          value: candidates,
        })
      }

      // 协议共享字段 limit 对 find 是 candidates 的别名（CLI --limit 已映射成 candidates）；
      // 类型/非负整数已由公共字段校验处理，这里补正数、互斥与 locate 专用约束。
      const limit = readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      if (limit !== undefined && limit < 1) {
        throw createCommandArgsValidationError(command, 'limit must be a positive integer', {
          field: 'limit',
          value: limit,
        })
      }

      if (candidates !== undefined && limit !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'candidates cannot be combined with limit',
          {
            field: 'limit',
            value: limit,
          },
        )
      }

      // 统一成实际生效的 Top-N 描述，后面的 position 互斥与 locate 专用校验共用同一套错误文案
      const topN =
        candidates !== undefined
          ? { field: 'candidates', value: candidates }
          : limit !== undefined
            ? { field: 'limit', value: limit }
            : null

      if (topN && position !== undefined) {
        throw createCommandArgsValidationError(
          command,
          `${topN.field} cannot be combined with position`,
          {
            field: topN.field,
            value: topN.value,
          },
        )
      }

      // within 与 position/candidates 可共存：前者收窄搜索根，后者决定层内选哪个目标
      readWithinField(normalizedArgs, command)

      const timeoutMs = readOptionalNonNegativeIntegerField(normalizedArgs, 'timeoutMs', command)
      if (timeoutMs !== undefined && timeoutMs > FIND_MAX_TIMEOUT_MS) {
        throw createCommandArgsValidationError(
          command,
          'timeoutMs must be at most ' + FIND_MAX_TIMEOUT_MS,
          { field: 'timeoutMs', value: timeoutMs, maxTimeoutMs: FIND_MAX_TIMEOUT_MS },
        )
      }

      const action = readStringField(normalizedArgs, 'action', command, { required: false })
      if (action === undefined) {
        return
      }

      // action 枚举已由前置 validateProtocolActionArgs 按 FIND_ACTIONS 校验；此处保留字段级规则

      if (topN && action !== 'locate') {
        throw createCommandArgsValidationError(
          command,
          `${topN.field} only supports the locate action`,
          {
            field: 'action',
            value: action,
          },
        )
      }

      if (action === 'fill' || action === 'type') {
        // 与单字段 fill/type 一致：清空目标的空值合法
        readStringField(normalizedArgs, 'value', command, { required: true, allowEmpty: true })
      }

      return
    }
    case 'get':
      {
        const attr = readStringField(normalizedArgs, 'attr', command, { required: false }) || 'text'
        if (!['title', 'url', 'cdp-url'].includes(attr)) {
          readStringField(normalizedArgs, 'selector', command)
        } else {
          readStringField(normalizedArgs, 'selector', command, { required: false })
        }
      }
      return
    case 'screenshot': {
      const full = readBooleanField(normalizedArgs, 'full', command)
      readBooleanField(normalizedArgs, 'annotate', command)
      const format = readStringField(normalizedArgs, 'format', command, { required: false })
      if (format !== undefined && format !== 'png' && format !== 'jpeg') {
        throw createCommandArgsValidationError(command, 'format must be png or jpeg', {
          field: 'format',
          value: format,
          allowedValues: ['png', 'jpeg'],
        })
      }
      const quality = readNumberField(normalizedArgs, 'quality', command, { required: false })
      if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
        throw createCommandArgsValidationError(
          command,
          'quality must be an integer between 0 and 100',
          {
            field: 'quality',
            value: quality,
          },
        )
      }
      const element = readStringField(normalizedArgs, 'element', command, { required: false })
      if (element !== undefined && full === true) {
        throw createCommandArgsValidationError(command, 'element cannot be combined with full', {
          field: 'element',
          value: element,
        })
      }
      // PDF 渲染页码可选；非 PDF 截图或 --full 下只忽略不报错
      readOptionalPositiveIntegerField(normalizedArgs, 'pdfPage', command)
      return
    }
    case 'snapshot': {
      readStringField(normalizedArgs, 'selector', command, { required: false })
      readStringArrayField(normalizedArgs, 'roles', command, { required: false })
      readBooleanField(normalizedArgs, 'changed', command)
      readBooleanField(normalizedArgs, 'includeText', command)
      readBooleanField(normalizedArgs, 'includeAllFields', command)
      const limit = readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      if (limit !== undefined && (limit < 1 || limit > AGENT_SNAPSHOT_MAX_ELEMENTS)) {
        throw createCommandArgsValidationError(
          command,
          `limit must be between 1 and ${AGENT_SNAPSHOT_MAX_ELEMENTS}`,
          {
            field: 'limit',
            value: limit,
          },
        )
      }
      return
    }
    case 'search': {
      const query = readStringField(normalizedArgs, 'query', command)
      const context = readOptionalNonNegativeIntegerField(normalizedArgs, 'context', command)
      if (context !== undefined && context > 50) {
        throw createCommandArgsValidationError(command, 'context must not exceed 50')
      }
      const startLine = readOptionalNonNegativeIntegerField(normalizedArgs, 'startLine', command)
      if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) {
        throw createCommandArgsValidationError(command, 'startLine must be a positive safe integer')
      }
      readOptionalNonNegativeIntegerField(normalizedArgs, 'limit', command)
      try {
        // readStringField 保证 query 非空字符串，这里仅做正则语法校验
        parseSearchQueryRegex(query as string)
      } catch (error) {
        throw createCommandArgsValidationError(
          command,
          error instanceof Error ? error.message : 'invalid search regex',
          { field: 'query', value: query },
        )
      }
      return
    }
    case 'read_page': {
      const cursor = readStringField(normalizedArgs, 'cursor', command, { required: false })
      const maxChars = readOptionalNonNegativeIntegerField(normalizedArgs, 'maxChars', command)
      if (
        maxChars !== undefined &&
        (maxChars < READ_PAGE_MIN_CHARS || maxChars > READ_PAGE_MAX_CHARS_LIMIT)
      ) {
        throw createCommandArgsValidationError(
          command,
          `maxChars must be between ${READ_PAGE_MIN_CHARS} and ${READ_PAGE_MAX_CHARS_LIMIT}`,
          { field: 'maxChars', value: maxChars },
        )
      }
      const maxScreens = readOptionalNonNegativeIntegerField(normalizedArgs, 'maxScreens', command)
      if (
        maxScreens !== undefined &&
        (maxScreens < READ_PAGE_MIN_SCREENS || maxScreens > READ_PAGE_MAX_SCREENS_LIMIT)
      ) {
        throw createCommandArgsValidationError(
          command,
          `maxScreens must be between ${READ_PAGE_MIN_SCREENS} and ${READ_PAGE_MAX_SCREENS_LIMIT}`,
          { field: 'maxScreens', value: maxScreens },
        )
      }
      const timeoutMs = readOptionalNonNegativeNumberField(normalizedArgs, 'timeoutMs', command)
      if (
        timeoutMs !== undefined &&
        (timeoutMs < READ_PAGE_MIN_TIMEOUT_MS || timeoutMs > READ_PAGE_MAX_TIMEOUT_MS)
      ) {
        throw createCommandArgsValidationError(
          command,
          `timeoutMs must be between ${READ_PAGE_MIN_TIMEOUT_MS} and ${READ_PAGE_MAX_TIMEOUT_MS}`,
          { field: 'timeoutMs', value: timeoutMs },
        )
      }
      readBooleanField(normalizedArgs, 'includeCapturedText', command)
      // 续读只回放已捕获的缓存，不会重新滚动；让用户以为 maxScreens/timeoutMs 会重新生效
      // 会导致误判，所以直接拒绝这两个组合。
      if (cursor !== undefined && maxScreens !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'cursor cannot be combined with maxScreens',
          {
            field: 'maxScreens',
            value: maxScreens,
          },
        )
      }
      if (cursor !== undefined && timeoutMs !== undefined) {
        throw createCommandArgsValidationError(
          command,
          'cursor cannot be combined with timeoutMs',
          {
            field: 'timeoutMs',
            value: timeoutMs,
          },
        )
      }
      return
    }
  }
  return true
}
