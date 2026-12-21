import { createCodedError } from './errors.js'
import { PERSISTENCE_KEYS, getPersistenceTracker } from './state-persistence.js'
import type { ExtensionState, InitScriptRecord } from './types.js'

type SendDebuggerCommand = <TResult = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
) => Promise<TResult>

/** 只依赖读/写两个动作：生产接 chrome.storage.local，测试塞内存实现 */
export interface InitScriptStorage {
  get: <T extends Record<string, unknown> = Record<string, unknown>>(
    keys: string | string[] | null,
  ) => Promise<T>
  set: (items: Record<string, unknown>) => Promise<void>
}

interface InitScriptDomainDependencies {
  state: ExtensionState
  sendRawDebuggerCommand: SendDebuggerCommand
  // 缺省时退化为纯内存（旧行为），便于单测和不注入 storage 的环境
  storage?: InitScriptStorage
}

/** list/add 返回值里的源码预览：压平空白并截断，避免把整段脚本塞进每个响应 */
const SOURCE_PREVIEW_MAX_LENGTH = 120

// 键名与版本从持久化协议清单读取
export const INIT_SCRIPTS_STORAGE_KEY = PERSISTENCE_KEYS.initScripts.key
const STORAGE_VERSION = PERSISTENCE_KEYS.initScripts.version

interface PersistedInitScript {
  id: string
  source: string
  createdAt: string
  /**
   * 缺省表示引入 tab 作用域之前的旧记录，按 global 兼容（当时只会向所有 tab 注册）。
   * 显式 scope 一律严格校验：tab 缺 targetTabId 或值非法时整条丢弃，绝不回退成 global，
   * 否则损坏/被改写的记录会变成跨 tab、跨 workspace 的注入。
   */
  scope?: 'global' | 'tab'
  targetTabId?: number | null | undefined
}

function createInitScriptId(): string {
  return `script_${crypto.randomUUID().replaceAll('-', '')}`
}

function previewInitScriptSource(source: string): string {
  const flattened = source.replace(/\s+/g, ' ').trim()
  return flattened.length > SOURCE_PREVIEW_MAX_LENGTH
    ? `${flattened.slice(0, SOURCE_PREVIEW_MAX_LENGTH)}…`
    : flattened
}

/** 没有 targetTabId 即 global：注册到全部已附着 tab，并在未来 attach 时重放 */
function isGlobalInitScript(record: InitScriptRecord): boolean {
  return typeof record.targetTabId !== 'number'
}

/** 持久化的 tabId 必须是正安全整数：0/负数/NaN 都无法定位 tab，恢复后只会误注入 */
function isValidPersistedTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function summarizeInitScript(record: InitScriptRecord): Record<string, unknown> {
  return {
    id: record.id,
    preview: previewInitScriptSource(record.source),
    sourceLength: record.source.length,
    createdAt: record.createdAt,
    // 作用域必须明示：registeredTabs 为空时，global 与"目标 tab 尚未附加"的语义完全不同
    scope: isGlobalInitScript(record) ? 'global' : 'tab',
    targetTabId: isGlobalInitScript(record) ? null : record.targetTabId,
    registeredTabs: Array.from(record.identifiersByTab.keys()),
  }
}

/** 落盘数据一律重新校验：storage 里的内容可能来自旧版本或被外部改写 */
function parsePersistedScripts(raw: unknown): PersistedInitScript[] {
  if (!raw || typeof raw !== 'object') {
    return []
  }
  const record = raw as { version?: unknown; scripts?: unknown }
  if (record.version !== STORAGE_VERSION || !Array.isArray(record.scripts)) {
    return []
  }
  return record.scripts.flatMap((item): PersistedInitScript[] => {
    if (!item || typeof item !== 'object') {
      return []
    }
    const candidate = item as Record<string, unknown>
    const { id, source, createdAt, scope, targetTabId } = candidate
    if (typeof id !== 'string' || !id || typeof source !== 'string' || !source) {
      return []
    }
    const createdAtValue = typeof createdAt === 'string' ? createdAt : ''
    if (scope === undefined || scope === 'global') {
      // 没有 scope 的是引入 tab 作用域之前的旧记录，当时的语义就是"对所有 tab 生效"
      return [{ id, source, createdAt: createdAtValue, scope: 'global' }]
    }
    if (scope === 'tab') {
      // fail closed：tab 记录必须带合法 tabId，否则丢弃整条而不是退回 global
      if (!isValidPersistedTabId(targetTabId)) {
        return []
      }
      return [{ id, source, createdAt: createdAtValue, scope: 'tab', targetTabId }]
    }
    // 未知 scope 说明记录来自不兼容的版本或被改写，既不认 global 也不猜 tab
    return []
  })
}

/**
 * 创建注入脚本域：注册/移除在页面加载前执行的初始化脚本。
 */
export function createInitScriptDomain({
  state,
  sendRawDebuggerCommand,
  storage,
}: InitScriptDomainDependencies) {
  const persistenceTracker = getPersistenceTracker(state)
  let hydratePromise: Promise<void> | null = null

  /**
   * 从 storage.local 还原脚本清单。MV3 service worker 被回收、扩展被重载后内存态全丢，
   * 没有这一步 replayForTab 就再也不会注册任何脚本，表现为"重连后 script list 为空"。
   * identifier 属于旧 CDP 会话，恢复时一律丢弃，交给重新 attach 的 replay 重建。
   */
  function ensureHydrated(): Promise<void> {
    if (!storage) {
      return Promise.resolve()
    }
    hydratePromise ??= (async () => {
      try {
        const stored = await storage.get<Record<string, unknown>>([INIT_SCRIPTS_STORAGE_KEY])
        const restored = parsePersistedScripts(stored[INIT_SCRIPTS_STORAGE_KEY])
        const existingIds = new Set(state.initScripts.map((script) => script.id))
        for (const script of restored) {
          if (existingIds.has(script.id)) {
            continue
          }
          state.initScripts.push({
            id: script.id,
            source: script.source,
            createdAt: script.createdAt,
            identifiersByTab: new Map(),
            ...(typeof script.targetTabId === 'number' ? { targetTabId: script.targetTabId } : {}),
          })
        }
        persistenceTracker.recordRestoreSuccess(INIT_SCRIPTS_STORAGE_KEY)
      } catch (error) {
        // 还原失败不该让命令直接失败：最坏退化成本次会话不记得旧脚本，但失败必须进入共享诊断
        persistenceTracker.recordRestoreFailure(INIT_SCRIPTS_STORAGE_KEY, error)
        console.warn('failed to restore init scripts from storage', error)
      }
    })()
    return hydratePromise
  }

  async function persist(): Promise<void> {
    if (!storage) {
      return
    }
    const scripts: PersistedInitScript[] = state.initScripts.map((record) => ({
      id: record.id,
      source: record.source,
      createdAt: record.createdAt,
      ...(isGlobalInitScript(record)
        ? { scope: 'global' as const }
        : { scope: 'tab' as const, targetTabId: record.targetTabId }),
    }))
    try {
      await storage.set({ [INIT_SCRIPTS_STORAGE_KEY]: { version: STORAGE_VERSION, scripts } })
      persistenceTracker.recordWriteSuccess(INIT_SCRIPTS_STORAGE_KEY)
    } catch (error) {
      // 持久化失败时本次注册仍然有效，只是跨重启/重载不再恢复；失败必须进入共享诊断
      persistenceTracker.recordWriteFailure(INIT_SCRIPTS_STORAGE_KEY, error)
      console.warn('failed to persist init scripts to storage', error)
    }
  }

  async function registerOnTab(tabId: number, record: InitScriptRecord): Promise<void> {
    const result = await sendRawDebuggerCommand<{ identifier?: string }>(
      tabId,
      'Page.addScriptToEvaluateOnNewDocument',
      { source: record.source },
    )
    if (typeof result?.identifier === 'string' && result.identifier) {
      record.identifiersByTab.set(tabId, result.identifier)
    }
  }

  interface AddInitScriptOptions {
    /** 注册到全部已附着 tab 和之后 attach 的 tab；缺省只绑定 targetTabId */
    global?: boolean
    targetTabId?: number
  }

  async function addScript(
    source: string,
    options: AddInitScriptOptions,
  ): Promise<Record<string, unknown>> {
    await ensureHydrated()
    const global = options.global === true
    // 默认作用域必须有明确目标 tab：静默退化成 global 会把脚本注入到别的 workspace
    if (!global && typeof options.targetTabId !== 'number') {
      throw new Error(
        'init script add requires a target tab, or --global to register on every attached tab',
      )
    }
    const record: InitScriptRecord = {
      id: createInitScriptId(),
      source,
      createdAt: new Date().toISOString(),
      identifiersByTab: new Map(),
      ...(global ? {} : { targetTabId: options.targetTabId }),
    }
    state.initScripts.push(record)
    // 先落盘再注册：注册可能失败，配置本身必须留下来
    await persist()
    // global 对全部已 attach 的 tab 立即注册；tab 作用域只碰它绑定的那个 tab。
    // 之后新 attach 的 tab 由 replayForTab 补齐。
    const attachedTabs = Array.from(state.targeting.attachedTabs)
    const targetTabs = global
      ? attachedTabs
      : attachedTabs.filter((tabId) => tabId === record.targetTabId)
    const results = await Promise.allSettled(
      targetTabs.map((tabId) => registerOnTab(tabId, record)),
    )
    // allSettled 会吞掉失败，旧实现于是出现"ok: true + registeredTabs: []"这种看不出
    // 到底有没有生效的响应。注册失败明细与"只保存了配置"的语义都必须显式交出来。
    const failures = results.flatMap((result, index) =>
      result.status === 'rejected'
        ? [
            {
              tabId: targetTabs[index],
              message:
                result.reason instanceof Error ? result.reason.message : String(result.reason),
            },
          ]
        : [],
    )
    const warnings: string[] = []
    if (!global && targetTabs.length === 0) {
      warnings.push(
        `target tab ${record.targetTabId} is not attached to the extension: the script is stored as configuration only and is registered on no tab; ` +
          'it will be registered when that tab attaches, and it only runs on the next document load',
      )
    }
    if (global && attachedTabs.length === 0) {
      warnings.push(
        'no tab is attached to the extension: the script is stored as configuration only and is registered on no tab; ' +
          'it will be registered when a tab attaches, and it only runs on the next document load',
      )
    }
    if (failures.length > 0) {
      warnings.push(
        String(failures.length) +
          ' attached tab(s) failed to register: the script will not run there until the tab is re-attached',
      )
    }
    return {
      script: summarizeInitScript(record),
      scripts: state.initScripts.map(summarizeInitScript),
      registration: {
        // addScriptToEvaluateOnNewDocument 只影响之后加载的文档，当前页面不会立刻注入
        appliesTo: 'next-document-load',
        scope: global ? 'global' : 'tab',
        targetTabId: global ? null : record.targetTabId,
        attachedTabs: targetTabs,
        failures,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    }
  }

  async function listScripts(): Promise<Record<string, unknown>> {
    await ensureHydrated()
    return { scripts: state.initScripts.map(summarizeInitScript) }
  }

  async function removeScripts(record: InitScriptRecord): Promise<void> {
    await Promise.allSettled(
      Array.from(record.identifiersByTab.entries()).map(async ([tabId, identifier]) => {
        // tab 已 detach 时旧会话的 identifier 随之失效，无需也无法再移除
        if (!state.targeting.attachedTabs.has(tabId)) {
          return
        }
        await sendRawDebuggerCommand(tabId, 'Page.removeScriptToEvaluateOnNewDocument', {
          identifier,
        })
      }),
    )
    record.identifiersByTab.clear()
  }

  async function removeScript(id: string): Promise<Record<string, unknown>> {
    await ensureHydrated()
    const record = state.initScripts.find((script) => script.id === id)
    if (!record) {
      throw new Error(`init script not found: ${id}`)
    }

    await removeScripts(record)
    state.initScripts = state.initScripts.filter((script) => script.id !== id)
    await persist()
    return {
      removed: id,
      scripts: state.initScripts.map(summarizeInitScript),
    }
  }

  async function removeAllScripts(): Promise<Record<string, unknown>> {
    await ensureHydrated()
    const removed = state.initScripts.map((script) => script.id)
    await Promise.all(state.initScripts.map((record) => removeScripts(record)))
    state.initScripts = []
    await persist()
    return { removed, scripts: [] }
  }

  /** debugger attach（含重连）后把已注册脚本在新 CDP 会话上重新注册一遍，否则导航后不再注入 */
  async function replayForTab(tabId: number): Promise<void> {
    // attach 通常发生在 SW 刚被唤醒时，先把持久化的脚本捞回来再重放
    await ensureHydrated()
    // 只重放 global 和绑定到本 tab 的记录：tab 作用域脚本不能串到别的 tab/workspace
    const records = state.initScripts.filter(
      (record) => isGlobalInitScript(record) || record.targetTabId === tabId,
    )
    if (records.length === 0) {
      return
    }

    // 每条各自 settle 后再汇总失败：不能在第一条失败时提前抛错，让其余注册请求继续在 detach 途中飞行
    const results = await Promise.all(
      records.map(async (record) => {
        try {
          await registerOnTab(tabId, record)
          return null
        } catch (error) {
          return {
            id: record.id,
            message: error instanceof Error ? error.message : String(error),
          }
        }
      }),
    )
    const failures = results.filter(
      (entry): entry is { id: string; message: string } => entry !== null,
    )
    if (failures.length === 0) return
    const failedScriptIds = failures.map((entry) => entry.id)
    throw createCodedError(
      `failed to replay ${failures.length} init script(s) on tab ${tabId}: ${failures
        .map((entry) => `${entry.id} (${entry.message})`)
        .join('; ')}`,
      'INIT_SCRIPT_REPLAY_FAILED',
      {
        retryable: true,
        suggestedAction:
          "Retry the command once so the extension replays scripts on a fresh attach; if it keeps failing, inspect the scripts with 'script list' and remove any broken source with 'script remove <id>'.",
        details: { tabId, failedScriptIds, failureCount: failures.length },
      },
    )
  }

  /**
   * 浏览器启动时清掉 tab 作用域的脚本。
   *
   * tabId 只在单次浏览器会话内有效，重启后可能被复用：留着旧记录会把脚本注入到
   * 完全无关的页面。global 记录不依赖 tabId，保持不变。
   */
  async function clearTabScopedScripts(): Promise<Record<string, unknown>> {
    await ensureHydrated()
    const tabScoped = state.initScripts.filter((record) => !isGlobalInitScript(record))
    if (tabScoped.length === 0) {
      return { removed: [] }
    }
    await Promise.all(tabScoped.map((record) => removeScripts(record)))
    const removed = new Set(tabScoped.map((record) => record.id))
    state.initScripts = state.initScripts.filter((record) => !removed.has(record.id))
    await persist()
    return { removed: [...removed] }
  }

  return {
    addScript,
    listScripts,
    removeScript,
    removeAllScripts,
    replayForTab,
    clearTabScopedScripts,
  }
}
