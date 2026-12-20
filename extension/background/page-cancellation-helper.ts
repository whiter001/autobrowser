interface PageCancellationState {
  cancelled: boolean
  sleepers: Set<() => void>
}

type PageCancellationRegistry = Map<string, PageCancellationState>

interface PageCancellationGlobal {
  __autobrowserPageCancellationRegistry?: PageCancellationRegistry
}

const PAGE_CANCELLATION_REGISTRY_KEY = '__autobrowserPageCancellationRegistry'

function getPageCancellationRegistry(create: boolean): PageCancellationRegistry | null {
  const target = globalThis as PageCancellationGlobal
  const existing = target[PAGE_CANCELLATION_REGISTRY_KEY]
  if (existing) return existing
  if (!create) return null
  const registry: PageCancellationRegistry = new Map()
  target[PAGE_CANCELLATION_REGISTRY_KEY] = registry
  return registry
}

function createPageCancellationError(operationId: string): Error & { code: string } {
  const error = new Error(`page operation ${operationId} cancelled`) as Error & { code: string }
  error.code = 'COMMAND_CANCELLED'
  return error
}

function removePageCancellationStateIfEmpty(registry: PageCancellationRegistry): void {
  if (registry.size > 0) return
  delete (globalThis as PageCancellationGlobal)[PAGE_CANCELLATION_REGISTRY_KEY]
}

/** 为一次长页内操作登记独立状态；调用方必须在 finally 中 cleanup。 */
export function installPageCancellation(operationId: string): void {
  const registry = getPageCancellationRegistry(true)!
  const existing = registry.get(operationId)
  if (existing) {
    existing.cancelled = true
    for (const wake of existing.sleepers) wake()
  }
  registry.set(operationId, { cancelled: false, sleepers: new Set() })
}

export function throwIfPageCancelled(operationId: string): void {
  const state = getPageCancellationRegistry(false)?.get(operationId)
  if (state?.cancelled) throw createPageCancellationError(operationId)
}

/** 睡眠登记到对应 operation；cancel 只清该操作的 timer 并立即 reject。 */
export async function sleepWithPageCancellation(operationId: string, ms: number): Promise<void> {
  throwIfPageCancelled(operationId)
  await new Promise<void>((resolve, reject) => {
    const registry = getPageCancellationRegistry(false)
    const state = registry?.get(operationId)
    if (!state || state.cancelled) {
      reject(createPageCancellationError(operationId))
      return
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    const wake = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      state.sleepers.delete(wake)
      reject(createPageCancellationError(operationId))
    }
    state.sleepers.add(wake)
    timer = setTimeout(() => {
      timer = null
      state.sleepers.delete(wake)
      resolve()
    }, ms)

    // 同一 JavaScript 线程里 cancel 通常无法插在上述语句之间；保留检查以覆盖测试宿主的重入。
    if (state.cancelled) wake()
  })
}

export interface PageCancellationWaiter {
  promise: Promise<void>
  dispose: () => void
}

/** 非 timer 等待（如 MutationObserver）也复用同一套 cancel 唤醒与登记清理。 */
export function createPageCancellationWaiter(operationId: string): PageCancellationWaiter {
  throwIfPageCancelled(operationId)
  const state = getPageCancellationRegistry(false)?.get(operationId)
  if (!state) {
    return {
      promise: Promise.reject(createPageCancellationError(operationId)),
      dispose: () => {},
    }
  }

  let wake = () => {}
  const promise = new Promise<void>((_resolve, reject) => {
    wake = () => {
      state.sleepers.delete(wake)
      reject(createPageCancellationError(operationId))
    }
  })
  state.sleepers.add(wake)
  if (state.cancelled) wake()
  return {
    promise,
    dispose: () => state.sleepers.delete(wake),
  }
}

/** 未知 ID 不创建 tombstone，避免取消探针比 install 先到时在页面留下全局垃圾。 */
export function cancelPageCancellation(operationId: string): void {
  const registry = getPageCancellationRegistry(false)
  const state = registry?.get(operationId)
  if (!registry || !state) return
  state.cancelled = true
  for (const wake of state.sleepers) wake()
}

export function cleanupPageCancellation(operationId: string): void {
  const registry = getPageCancellationRegistry(false)
  const state = registry?.get(operationId)
  if (!registry || !state) return
  state.cancelled = true
  for (const wake of state.sleepers) wake()
  registry.delete(operationId)
  removePageCancellationStateIfEmpty(registry)
}
