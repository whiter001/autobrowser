import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ACTION_INVOCATION_STORAGE_KEY } from '../extension/background/action-invocation.js'
import { PERSISTENCE_KEYS } from '../extension/background/state-persistence.js'

/**
 * 扩展 manifest 契约：I-08c（tabCapture activeTab 前置条件）整套方案依赖下面三个不变量。
 * 它们一旦被改坏不会让本地类型检查/单测报错，而是安装到真实浏览器后才静默失效，所以在这里正面锁住。
 * 产物级（chrome/*.js 经典脚本、无帮助文案）断言在 test/extension-bundle.test.ts，本文件只读源码 manifest。
 */
const MANIFEST_PATH = path.resolve(import.meta.dir, '../extension/manifest.json')

interface ExtensionManifest {
  permissions?: unknown
  action?: unknown
  minimum_chrome_version?: unknown
}

const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as ExtensionManifest
const permissions: string[] = Array.isArray(manifest.permissions)
  ? manifest.permissions.filter(
      (permission): permission is string => typeof permission === 'string',
    )
  : []
const action: Record<string, unknown> =
  manifest.action && typeof manifest.action === 'object'
    ? (manifest.action as Record<string, unknown>)
    : {}

describe('extension manifest 契约（activeTab / action.onClicked / 会话调用记录）', () => {
  test('permissions 声明 activeTab：缺少它用户点图标也不授予，tabCapture 前置条件静默失效', () => {
    expect(permissions).toContain('activeTab')
  })

  test('action 没有 default_popup：onClicked 与 popup 互斥，有 popup 时记录调用的处理器永不触发', () => {
    // action 必须存在（toolbar 图标 + onClicked 的载体）
    expect(manifest.action).toBeDefined()
    expect(action).not.toHaveProperty('default_popup')
  })

  test('调用记录键只属于 storage.session，不在 8 个持久化键集合里', () => {
    // 键名是文档/取证脚本引用的稳定契约；它在 chrome.storage.session（不落盘、不进恢复流程）。
    expect(ACTION_INVOCATION_STORAGE_KEY).toBe('autobrowser.actionInvocation.v1')
    const persistedKeys = Object.values(PERSISTENCE_KEYS).map((spec) => spec.key)
    expect(persistedKeys).not.toContain(ACTION_INVOCATION_STORAGE_KEY)
    expect(persistedKeys.length).toBe(8)
  })

  test('minimum_chrome_version >= 116：低于 116 时 getMediaStreamId({ targetTabId }) 取流 API 不存在，扩展装了也录不了像', () => {
    // 116 是 targetTabId 的真实能力下限；仓库实际声明 120 作为安装下限（与既有的 Chrome 120 对齐）。
    const raw = manifest.minimum_chrome_version
    expect(typeof raw).toBe('string')
    const parsed = Number(raw)
    expect(Number.isFinite(parsed)).toBe(true)
    // Chrome < 116 没有 getMediaStreamId({ targetTabId })，tabCapture 取流失败。
    expect(parsed).toBeGreaterThanOrEqual(116)
  })
})
