import { describe, expect, test } from 'bun:test'
import vm from 'node:vm'
import { createOperationContext } from '../extension/background/operation-context.js'
import { createPageObserveDomain } from '../extension/background/page-observe.js'
import type { PageObserveDependencies } from '../extension/background/page-observe-context.js'
import type {
  EvaluateInTabContext,
  EvaluateInTabContextOptions,
  ExtensionState,
  TabInput,
} from '../extension/background/types.js'
import { stub, stubDebuggerCommand, stubTab } from './test-doubles.js'

async function waitFor(condition: () => boolean, message = 'page condition'): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (condition()) return
    await Bun.sleep(1)
  }
  throw new Error(`timed out waiting for ${message}`)
}

class WaitElement {
  innerText: string
  textContent: string
  hidden = false
  style: { display?: string; visibility?: string; opacity?: string } = {}
  childNodes: unknown[] = []
  children: WaitElement[] = []
  shadowRoot = null
  href = ''
  ownerDocument: WaitDocument | null = null
  readonly selector: string

  constructor(selector: string, text = '') {
    this.selector = selector
    this.innerText = text
    this.textContent = text
  }

  matches(selector: string): boolean {
    return selector === '*' || selector === this.selector
  }

  getAttribute(name: string): string | null {
    return name === 'href' ? this.href : null
  }

  getBoundingClientRect() {
    return { top: 10, left: 20, width: 100, height: 40 }
  }
}

class WaitDocument {
  hidden = false
  body = { innerText: '' }
  childNodes: unknown[] = []
  nodes: WaitElement[]
  onFirstQuery: (() => void) | null = null
  private readonly visibilityListeners = new Set<() => void>()
  readonly defaultView = {
    getComputedStyle: (node: WaitElement) => ({
      display: node.style.display ?? 'block',
      visibility: node.style.visibility ?? 'visible',
      opacity: node.style.opacity ?? '1',
    }),
  }

  constructor(nodes: WaitElement[] = []) {
    this.nodes = nodes
    this.attach()
  }

  attach(): void {
    for (const node of this.nodes) node.ownerDocument = this
  }

  querySelectorAll(selector: string): WaitElement[] {
    this.attach()
    const matched = this.nodes.filter((node) => node.matches(selector))
    this.onFirstQuery?.()
    this.onFirstQuery = null
    return matched
  }

  querySelector(selector: string): WaitElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  addEventListener(type: string, listener: () => void): void {
    if (type === 'visibilitychange') this.visibilityListeners.add(listener)
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === 'visibilitychange') this.visibilityListeners.delete(listener)
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden
    for (const listener of this.visibilityListeners) listener()
  }

  get visibilityListenerCount(): number {
    return this.visibilityListeners.size
  }
}

interface FakeObserver {
  callback: () => void
  active: boolean
  disconnects: number
  observe: (target: unknown, options: Record<string, boolean>) => void
  disconnect: () => void
}

interface WaitRealm {
  context: vm.Context
  document: WaitDocument
  window: {
    location: { href: string }
    history: WaitHistory
    fnStarts: number
    ready: boolean
    fail: boolean
    fnActive: number
    maxFnActive: number
    fnResolvers: Array<(value: boolean) => void>
    addEventListener: (type: string, listener: (event: FakeEvent) => void) => void
    removeEventListener: (type: string, listener: (event: FakeEvent) => void) => void
    dispatchEvent: (event: FakeEvent) => boolean
  }
  history: WaitHistory
  observers: FakeObserver[]
  timers: Map<object, number>
  /** 本 realm 创建过的全部 setTimeout 延迟（timer 触发/清理后仍保留），用于观察调度预算。 */
  scheduledDelays: number[]
  /** 每次 setTimeout 的延迟与调度时刻（Date.now），用于反推 timer 对应的绝对截止时间。 */
  scheduledTimerRecords: Array<{ ms: number; at: number }>
  events: EventHub
  mutate: (action: () => void) => void
  suspendTimers: () => void
  dispatchEvent: (type: string) => void
  setLocation: (href: string) => void
  destroy: () => void
}

interface WaitHistory {
  pushState: (...args: unknown[]) => unknown
  replaceState: (...args: unknown[]) => unknown
  calls: Array<{ method: 'pushState' | 'replaceState'; thisValue: unknown; args: unknown[] }>
}

interface FakeEvent {
  type: string
}

interface EventHub {
  addEventListener: (type: string, listener: (event: FakeEvent) => void) => void
  removeEventListener: (type: string, listener: (event: FakeEvent) => void) => void
  dispatchEvent: (event: FakeEvent) => boolean
  listenerCount: (type?: string) => number
}

function createEventHub(): EventHub {
  const listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  return {
    addEventListener: (type, listener) => {
      let bucket = listeners.get(type)
      if (!bucket) {
        bucket = new Set()
        listeners.set(type, bucket)
      }
      bucket.add(listener)
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent: (event) => {
      for (const listener of Array.from(listeners.get(event.type) ?? [])) listener(event)
      return true
    },
    listenerCount: (type) =>
      type === undefined
        ? Array.from(listeners.values()).reduce((total, bucket) => total + bucket.size, 0)
        : (listeners.get(type)?.size ?? 0),
  }
}

function createRealm(document: WaitDocument, url: string): WaitRealm {
  const observers: FakeObserver[] = []
  const timers = new Map<object, number>()
  const scheduledDelays: number[] = []
  const scheduledTimerRecords: Array<{ ms: number; at: number }> = []
  let timersSuspended = false
  const events = createEventHub()
  const notifyActiveObservers = (): void => {
    for (const observer of observers) {
      if (observer.active) observer.callback()
    }
  }
  class FakeEventClass implements FakeEvent {
    type: string
    constructor(type: string) {
      this.type = type
    }
  }
  const location = { href: url }
  const updateLocationFromHistory = (nextUrl: unknown): void => {
    if (typeof nextUrl !== 'string') return
    try {
      location.href = new URL(nextUrl, location.href).href
    } catch {
      location.href = nextUrl
    }
  }
  const history: WaitHistory = {
    calls: [],
    pushState(...args: unknown[]) {
      history.calls.push({ method: 'pushState', thisValue: this, args })
      updateLocationFromHistory(args[2])
      return undefined
    },
    replaceState(...args: unknown[]) {
      history.calls.push({ method: 'replaceState', thisValue: this, args })
      updateLocationFromHistory(args[2])
      return undefined
    },
  }
  const window = {
    location,
    history,
    fnStarts: 0,
    ready: false,
    fail: true,
    fnActive: 0,
    maxFnActive: 0,
    fnResolvers: [] as Array<(value: boolean) => void>,
    addEventListener: (type: string, listener: (event: FakeEvent) => void) =>
      events.addEventListener(type, listener),
    removeEventListener: (type: string, listener: (event: FakeEvent) => void) =>
      events.removeEventListener(type, listener),
    dispatchEvent: (event: FakeEvent) => events.dispatchEvent(event),
  }
  class FakeMutationObserver {
    callback: () => void
    active = false
    disconnects = 0

    constructor(callback: () => void) {
      this.callback = callback
      observers.push(this)
    }

    observe(_target: unknown, _options: Record<string, boolean>): void {
      this.active = true
    }

    disconnect(): void {
      this.active = false
      this.disconnects += 1
    }
  }
  const trackedSetTimeout = (callback: () => void, ms = 0): object => {
    const holder = { native: undefined as ReturnType<typeof setTimeout> | undefined }
    if (!timersSuspended) {
      holder.native = setTimeout(() => {
        timers.delete(holder)
        callback()
      }, ms)
    }
    timers.set(holder, ms)
    scheduledDelays.push(ms)
    scheduledTimerRecords.push({ ms, at: Date.now() })
    return holder
  }
  const trackedClearTimeout = (holder: object): void => {
    const native = (holder as { native: ReturnType<typeof setTimeout> | undefined }).native
    if (native) clearTimeout(native)
    timers.delete(holder)
  }
  const context = vm.createContext({
    document,
    window,
    location: window.location,
    history,
    Event: FakeEventClass,
    HTMLElement: WaitElement,
    MutationObserver: FakeMutationObserver,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    __notifyDomMutation: notifyActiveObservers,
  })
  return {
    context,
    document,
    window,
    history,
    observers,
    timers,
    scheduledDelays,
    scheduledTimerRecords,
    events,
    mutate: (action) => {
      action()
      notifyActiveObservers()
    },
    suspendTimers: () => {
      timersSuspended = true
      for (const holder of timers.keys()) {
        const timedHolder = holder as { native: ReturnType<typeof setTimeout> | undefined }
        if (timedHolder.native) clearTimeout(timedHolder.native)
        timedHolder.native = undefined
      }
    },
    dispatchEvent: (type) => {
      events.dispatchEvent({ type })
    },
    setLocation: (href) => {
      location.href = href
    },
    destroy: () => {
      for (const holder of timers.keys()) trackedClearTimeout(holder)
      for (const observer of observers) {
        if (observer.active) observer.disconnect()
      }
    },
  }
}

function createWaitHarness(
  initialDocument = new WaitDocument(),
  initialUrl = 'https://old.test/',
  harnessOptions: { startupGate?: Promise<void> } = {},
) {
  let realm = createRealm(initialDocument, initialUrl)
  let navigationReject: ((error: Error) => void) | null = null
  let navigationPromise: Promise<never> | null = null
  let conditionAttempts = 0
  const expressions: string[] = []
  const evaluateCalls: Array<EvaluateInTabContextOptions | undefined> = []
  const evaluateInTabContext = stub<EvaluateInTabContext>(
    async (_tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
      evaluateCalls.push(options)
      const isCondition =
        expression.includes('check: async () =>') || expression.includes('__autobrowserWaitCheck')
      options?.commandContext?.throwIfCancelled()
      if (isCondition && options?.commandContext && harnessOptions.startupGate) {
        await harnessOptions.startupGate
      }
      options?.commandContext?.throwIfCancelled()
      if (isCondition) {
        conditionAttempts += 1
        expressions.push(expression)
      }
      const evaluation = vm.runInContext(expression, realm.context) as Promise<unknown>
      const value =
        isCondition && conditionAttempts === 1 && navigationPromise
          ? await Promise.race([evaluation, navigationPromise])
          : await evaluation
      return { tab: stubTab(1), response: { result: {} }, value }
    },
  )
  const state = stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({ selectedFrames: new Map() }),
  })
  const domain = createPageObserveDomain(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: async (_tabId: unknown, selector: string) => ({
        tab: stubTab(1),
        pageEpoch: 1,
        resolvedSelector: selector,
      }),
      evaluateInTabContext,
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
  return {
    domain,
    expressions,
    evaluateCalls,
    get realm() {
      return realm
    },
    get conditionAttempts() {
      return conditionAttempts
    },
    prepareNavigation() {
      navigationPromise = new Promise<never>((_resolve, reject) => {
        navigationReject = reject
      })
    },
    navigate(document: WaitDocument, url: string) {
      realm.destroy()
      realm = createRealm(document, url)
      const error = new Error('execution context was destroyed') as Error & { code: string }
      error.code = 'EVAL_CONTEXT_DESTROYED'
      navigationReject?.(error)
      navigationPromise = null
      navigationReject = null
    },
  }
}

function registryType(realm: WaitRealm): string {
  return vm.runInContext(
    'typeof globalThis.__autobrowserPageCancellationRegistry',
    realm.context,
  ) as string
}

function urlBridgeType(realm: WaitRealm): string {
  return vm.runInContext(
    'typeof globalThis.__autobrowserPageWaitUrlBridge',
    realm.context,
  ) as string
}

function expectNoWaitResources(realm: WaitRealm): void {
  expect(urlBridgeType(realm)).toBe('undefined')
  expect(realm.events.listenerCount()).toBe(0)
  expect(realm.timers.size).toBe(0)
  expect(registryType(realm)).toBe('undefined')
}

async function waitForWaitResourcesClean(realm: WaitRealm): Promise<void> {
  await waitFor(
    () =>
      realm.timers.size === 0 &&
      realm.events.listenerCount() === 0 &&
      registryType(realm) === 'undefined',
    'wait resources cleanup',
  )
}

describe('单文档 wait 条件状态机', () => {
  test('selector observer 先于首次检查安装，事件唤醒且只发一次 evaluate 并清理', async () => {
    const document = new WaitDocument()
    const h = createWaitHarness(document)
    document.onFirstQuery = () => {
      document.nodes.push(new WaitElement('#done'))
      h.realm.mutate(() => {})
    }
    const startedAt = Date.now()

    const result = await h.domain.waitForSelectorState(1, '#done', 'visible', 500, null)

    expect(result).toEqual({
      waited: true,
      condition: 'selector',
      selector: '#done',
      state: 'visible',
    })
    expect(Date.now() - startedAt).toBeLessThan(300)
    expect(h.conditionAttempts).toBe(1)
    expect(h.realm.observers).toHaveLength(1)
    expect(h.realm.observers[0]?.active).toBe(false)
    expect(h.realm.observers[0]?.disconnects).toBe(1)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
  })

  test('text 未满足超过 100ms 仍只有一次 evaluate，MutationObserver 触发后成功', async () => {
    const h = createWaitHarness()
    const pending = h.domain.waitForText(1, 'Ready', 500, null)
    await Bun.sleep(130)
    expect(h.conditionAttempts).toBe(1)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    h.realm.mutate(() => h.realm.document.nodes.push(new WaitElement('div', 'Ready')))

    await expect(pending).resolves.toEqual({ waited: true, condition: 'text', text: 'Ready' })
    expect(settled).toBe(true)
    expect(h.conditionAttempts).toBe(1)
    expect(h.realm.observers[0]?.active).toBe(false)
    expect(h.realm.timers.size).toBe(0)
  })

  test('URL 事件驱动与 fn 页内兜底成功，fn 异常按 false 且异步检查不重入', async () => {
    const h = createWaitHarness()
    const urlWait = h.domain.waitForUrl(1, '**/ready?*', 500, null)
    await Bun.sleep(20)
    h.realm.setLocation('https://new.test/ready?x=1')
    h.realm.dispatchEvent('popstate')
    await expect(urlWait).resolves.toEqual({
      waited: true,
      condition: 'url',
      url: 'https://new.test/ready?x=1',
      pattern: '**/ready?*',
    })
    expect(h.conditionAttempts).toBe(1)

    const fnWait = h.domain.waitForExpression(
      1,
      '(async () => { window.fnStarts++; await new Promise((resolve) => setTimeout(resolve, 150)); return window.fail ? (() => { throw new Error("boom") })() : window.ready; })()',
      500,
      null,
    )
    await Bun.sleep(60)
    h.realm.window.fail = false
    h.realm.window.ready = true
    await Bun.sleep(110)
    expect(h.realm.window.fnStarts).toBe(1)
    await expect(fnWait).resolves.toMatchObject({ waited: true, condition: 'fn' })
    expect(h.realm.window.fnStarts).toBe(1)
    expect(h.conditionAttempts).toBe(2)
  })

  test('hidden 等待在途 fn 落定：true 直接成功，false 接管也不并发重入', async () => {
    const deferredFn = `(async () => {
      window.fnStarts++;
      window.fnActive++;
      window.maxFnActive = Math.max(window.maxFnActive, window.fnActive);
      return await new Promise((resolve) => {
        window.fnResolvers.push((value) => {
          window.fnActive--;
          resolve(value);
        });
      });
    })()`
    const successful = createWaitHarness()
    const matched = successful.domain.waitForExpression(1, deferredFn, 500, null)
    await waitFor(() => successful.realm.window.fnResolvers.length === 1)
    successful.realm.document.setHidden(true)
    await Bun.sleep(120)
    expect(successful.realm.window.fnStarts).toBe(1)
    expect(successful.realm.window.fnActive).toBe(1)
    successful.realm.window.fnResolvers[0]!(true)
    await expect(matched).resolves.toMatchObject({ condition: 'fn' })
    expect(successful.realm.window.fnStarts).toBe(1)
    expect(successful.conditionAttempts).toBe(1)
    expect(successful.realm.document.visibilityListenerCount).toBe(0)
    expect(registryType(successful.realm)).toBe('undefined')

    const operation = createOperationContext('hidden-fn-no-reentry', null)
    const fallback = createWaitHarness()
    const pending = fallback.domain.waitForExpression(1, deferredFn, 500, null, operation.context)
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => fallback.realm.window.fnResolvers.length === 1)
    fallback.realm.document.setHidden(true)
    await Bun.sleep(120)
    expect(fallback.realm.window.fnStarts).toBe(1)
    expect(fallback.realm.window.fnResolvers).toHaveLength(1)
    fallback.realm.window.fnResolvers[0]!(false)

    // 接管后的下一轮允许再次检查，但必须发生在旧 fn 已落定之后，不能并发重入。
    await waitFor(() => fallback.realm.window.fnResolvers.length === 2)
    expect(fallback.realm.window.fnStarts).toBe(2)
    expect(fallback.realm.window.fnActive).toBe(1)
    expect(fallback.realm.window.maxFnActive).toBe(1)
    operation.cancel('stop after hidden handoff')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    fallback.realm.window.fnResolvers[1]!(false)
    await waitFor(() => registryType(fallback.realm) === 'undefined')
    expect(fallback.realm.window.fnActive).toBe(0)
    expect(fallback.realm.window.maxFnActive).toBe(1)
    expect(fallback.realm.document.visibilityListenerCount).toBe(0)
    expect(fallback.realm.timers.size).toBe(0)
    operation.dispose()
  })

  test('首次已满足与隐藏标签页保持契约，最终超时仍是 WAIT_NOT_CONFIRMED', async () => {
    const document = new WaitDocument([new WaitElement('#done')])
    document.hidden = true
    const h = createWaitHarness(document)
    await expect(
      h.domain.waitForSelectorState(1, '#done', 'visible', 500, null),
    ).resolves.toMatchObject({ waited: true, condition: 'selector' })
    expect(h.conditionAttempts).toBe(2)

    await expect(h.domain.waitForText(1, 'missing', 40, null)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
      message: 'wait text timeout: missing',
      details: { timeoutMs: 40 },
    })
    expect(h.conditionAttempts).toBe(5)
    expect(h.realm.observers).toHaveLength(0)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
  })

  test('隐藏页 URL 事件驱动、fn 由扩展侧短 evaluate 接管，不受页内 timer 停摆影响', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()

    const urlWait = h.domain.waitForUrl(1, '**/ready', 250, null)
    await waitFor(() => h.conditionAttempts === 1 && h.realm.events.listenerCount('popstate') > 0)
    h.realm.setLocation('https://new.test/ready')
    h.realm.dispatchEvent('hashchange')
    await expect(urlWait).resolves.toMatchObject({
      condition: 'url',
      url: 'https://new.test/ready',
    })
    expect(h.conditionAttempts).toBe(1)

    const fnWait = h.domain.waitForExpression(1, 'window.ready', 250, null)
    await waitFor(() => h.conditionAttempts >= 3)
    h.realm.window.ready = true
    await expect(fnWait).resolves.toMatchObject({ condition: 'fn' })
    expect(h.conditionAttempts).toBeGreaterThan(2)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
  })

  test('隐藏 stable/new 保留稳定窗口和基线，等待中切 hidden 接管且不重置预算', async () => {
    const document = new WaitDocument([new WaitElement('article', 'same')])
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()
    await expect(
      h.domain.waitForSelectorState(1, 'article', 'stable', 250, null),
    ).resolves.toMatchObject({ condition: 'selector-stable' })

    const newWait = h.domain.waitForSelectorState(1, 'article', 'new', 250, null)
    await Bun.sleep(20)
    h.realm.document.nodes[0]!.innerText = 'changed'
    await expect(newWait).resolves.toMatchObject({ condition: 'selector-new' })
    expect(h.conditionAttempts).toBe(6)

    const transitioning = createWaitHarness()
    const startedAt = Date.now()
    const pending = transitioning.domain.waitForExpression(1, 'window.ready', 150, null)
    await Bun.sleep(60)
    transitioning.realm.window.ready = true
    transitioning.realm.document.setHidden(true)
    await expect(pending).resolves.toMatchObject({ condition: 'fn' })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(transitioning.realm.document.visibilityListenerCount).toBe(0)
    expect(registryType(transitioning.realm)).toBe('undefined')

    const timeoutHarness = createWaitHarness()
    const timeoutStartedAt = Date.now()
    const timeoutWait = timeoutHarness.domain.waitForExpression(1, 'window.ready', 120, null)
    await Bun.sleep(60)
    timeoutHarness.realm.document.setHidden(true)
    await expect(timeoutWait).rejects.toMatchObject({ code: 'WAIT_NOT_CONFIRMED' })
    expect(Date.now() - timeoutStartedAt).toBeLessThan(1_000)
    expect(timeoutHarness.realm.document.visibilityListenerCount).toBe(0)
  })

  test('页内 timer 停摆时总预算仍给 WAIT_NOT_CONFIRMED 并主动清理', async () => {
    const h = createWaitHarness()
    const pending = h.domain.waitForText(1, 'never', 40, null)
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    h.realm.suspendTimers()

    await expect(pending).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
      message: 'wait text timeout: never',
    })
    await waitFor(() => h.realm.timers.size === 0 && !h.realm.observers[0]?.active)
    expect(h.evaluateCalls).toHaveLength(2)
    expect(h.realm.observers[0]?.disconnects).toBe(1)
    expect(registryType(h.realm)).toBe('undefined')
  })

  test('隐藏短 evaluate 的挂起 fn 超时也立即清理 registry', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    const pending = h.domain.waitForExpression(
      1,
      '(async () => { await new Promise(() => {}); return true; })()',
      40,
      null,
    )
    const outcome = pending.catch((error: unknown) => error)

    await expect(outcome).resolves.toMatchObject({ code: 'WAIT_NOT_CONFIRMED' })
    await waitFor(() => registryType(h.realm) === 'undefined')
    expect(h.realm.observers).toHaveLength(0)
    expect(h.realm.timers.size).toBe(0)
  })

  test('启动超过总预算时阻止迟到 install，用户取消仍优先返回 COMMAND_CANCELLED', async () => {
    let releaseStartup!: () => void
    const startupGate = new Promise<void>((resolve) => {
      releaseStartup = resolve
    })
    const h = createWaitHarness(new WaitDocument(), 'https://old.test/', { startupGate })
    const pending = h.domain.waitForExpression(1, 'window.ready', 40, null)
    await expect(pending).rejects.toMatchObject({ code: 'WAIT_NOT_CONFIRMED' })
    releaseStartup()
    await Bun.sleep(20)
    expect(h.conditionAttempts).toBe(0)
    expect(h.realm.observers).toHaveLength(0)
    expect(registryType(h.realm)).toBe('undefined')

    let releaseUserStartup!: () => void
    const userStartupGate = new Promise<void>((resolve) => {
      releaseUserStartup = resolve
    })
    const userHarness = createWaitHarness(new WaitDocument(), 'https://old.test/', {
      startupGate: userStartupGate,
    })
    const operation = createOperationContext('wait-startup-user-cancel', null)
    const userPending = userHarness.domain.waitForExpression(
      1,
      'window.ready',
      5_000,
      null,
      operation.context,
    )
    const outcome = userPending.catch((error: unknown) => error)
    await waitFor(() => userHarness.evaluateCalls.length > 0)
    operation.cancel('user cancellation wins')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    releaseUserStartup()
    await Bun.sleep(20)
    expect(userHarness.conditionAttempts).toBe(0)
    expect(userHarness.realm.observers).toHaveLength(0)
    expect(registryType(userHarness.realm)).toBe('undefined')
    operation.dispose()
  })

  test('导航销毁时剩余预算耗尽统一返回 WAIT_NOT_CONFIRMED', async () => {
    const h = createWaitHarness()
    h.prepareNavigation()
    const pending = h.domain.waitForText(1, 'never', 40, null)
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    await Bun.sleep(60)
    h.navigate(new WaitDocument(), 'https://new.test/')
    await expect(outcome).resolves.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
      message: 'wait text timeout: never',
    })
    expect(h.conditionAttempts).toBe(1)
  })

  test('导航后重新安装且不直接比较 new 的跨文档签名', async () => {
    const h = createWaitHarness(new WaitDocument([new WaitElement('article', 'old')]))
    h.prepareNavigation()
    const pending = h.domain.waitForSelectorState(1, 'article', 'new', 500, null)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    h.navigate(new WaitDocument([new WaitElement('article', 'new-doc')]), 'https://new.test/')
    await waitFor(() => h.conditionAttempts === 2)
    await Bun.sleep(20)
    expect(settled).toBe(false)

    h.realm.mutate(() => {
      h.realm.document.nodes[0]!.innerText = 'changed-in-new-doc'
    })
    await expect(pending).resolves.toMatchObject({ condition: 'selector-new', state: 'new' })
    expect(h.conditionAttempts).toBe(2)
  })

  test('stable 在签名变化后仍需下一轮稳定确认，不被 observer 重复唤醒提前完成', async () => {
    const h = createWaitHarness(new WaitDocument([new WaitElement('article', 'before')]))
    const pending = h.domain.waitForSelectorState(1, 'article', 'stable', 500, null)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    await Bun.sleep(20)
    const changedAt = Date.now()
    h.realm.mutate(() => {
      h.realm.document.nodes[0]!.innerText = 'after'
    })
    await Bun.sleep(20)
    expect(settled).toBe(false)
    await expect(pending).resolves.toMatchObject({ condition: 'selector-stable' })
    expect(Date.now() - changedAt).toBeGreaterThanOrEqual(90)
    expect(h.conditionAttempts).toBe(1)
    expect(h.realm.timers.size).toBe(0)
  })

  test('stable 无关 DOM mutation 不缩短 100ms 稳定窗口', async () => {
    const h = createWaitHarness(new WaitDocument([new WaitElement('article', 'same')]))
    const startedAt = Date.now()
    const pending = h.domain.waitForSelectorState(1, 'article', 'stable', 500, null)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    for (let index = 0; index < 3; index += 1) {
      await Bun.sleep(20)
      h.realm.mutate(() =>
        h.realm.document.nodes.push(new WaitElement('div', `unrelated-${index}`)),
      )
    }
    expect(settled).toBe(false)
    await expect(pending).resolves.toMatchObject({ condition: 'selector-stable' })
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90)
    expect(h.conditionAttempts).toBe(1)
  })

  test('stable 跨导航重新累计两轮，最终超时不重置总预算', async () => {
    const h = createWaitHarness(new WaitDocument([new WaitElement('article', 'old')]))
    h.prepareNavigation()
    const pending = h.domain.waitForSelectorState(1, 'article', 'stable', 500, null)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)
    h.navigate(new WaitDocument([new WaitElement('article', 'new-doc')]), 'https://new.test/')
    await waitFor(() => h.conditionAttempts === 2)
    await Bun.sleep(20)
    expect(settled).toBe(false)
    await expect(pending).resolves.toMatchObject({ condition: 'selector-stable' })

    const timeoutHarness = createWaitHarness()
    timeoutHarness.prepareNavigation()
    const operation = createOperationContext('page-wait-cross-nav-budget', null)
    // 用 10s 宽预算避免重负载下预算在导航后的第二次检查前就耗尽（曾导致 attempts=1 假失败）；
    // 断言完用 operation.cancel 立即收尾，不必等满超时。
    const timeoutWait = timeoutHarness.domain.waitForText(
      1,
      'never',
      10_000,
      null,
      false,
      operation.context,
    )
    void timeoutWait.catch(() => {})
    try {
      await waitFor(
        () => timeoutHarness.conditionAttempts === 1 && timeoutHarness.realm.observers.length > 0,
      )
      const oldFirstTimer = timeoutHarness.realm.scheduledTimerRecords[0]
      expect(oldFirstTimer).toBeDefined()
      // 导航前固定消耗 150ms：若导航把总预算重置为完整 10s，新 deadlineTimer 的绝对截止点会向后移至少约 150ms。
      await Bun.sleep(150)
      timeoutHarness.navigate(new WaitDocument(), 'https://new.test/')
      await waitFor(
        () =>
          timeoutHarness.conditionAttempts === 2 &&
          timeoutHarness.realm.scheduledTimerRecords.length > 0,
      )
      const newFirstTimer = timeoutHarness.realm.scheduledTimerRecords[0]!
      // 新旧文档首个 timer 都是页内 deadlineTimer，at+ms 指向同一个域内绝对截止时间；
      // 不取全部 timer 的 max（retryTimer/finalCheckTimer 并非总预算 timer），也不比墙钟经过时长。
      const originalDeadlineUpperMs = oldFirstTimer!.at + oldFirstTimer!.ms + 10
      expect(newFirstTimer.at + newFirstTimer.ms).toBeLessThanOrEqual(originalDeadlineUpperMs)
      expect(newFirstTimer.ms).toBeLessThan(10_000 - 100)
      expect(timeoutHarness.conditionAttempts).toBe(2)
    } finally {
      operation.cancel('cross navigation budget assertions finished')
    }
    await expect(timeoutWait).rejects.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await waitFor(
      () =>
        timeoutHarness.realm.timers.size === 0 &&
        timeoutHarness.realm.observers.every((observer) => !observer.active),
    )
  })

  test('取消立即唤醒并清理 observer/timer/registry，同 tab 新 wait 可运行', async () => {
    const h = createWaitHarness()
    const operation = createOperationContext('page-wait-cancel', null)
    const pending = h.domain.waitForSelectorState(
      1,
      '#done',
      'visible',
      5_000,
      null,
      operation.context,
    )
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => h.conditionAttempts === 1 && h.realm.observers.length > 0)

    operation.cancel('stop wait')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await waitFor(() => h.realm.timers.size === 0 && !h.realm.observers[0]?.active)
    expect(h.realm.observers[0]?.disconnects).toBe(1)
    expect(registryType(h.realm)).toBe('undefined')
    const observer = h.realm.observers[0]!
    h.realm.mutate(() => h.realm.document.nodes.push(new WaitElement('#done')))
    expect(observer.disconnects).toBe(1)
    expect(h.evaluateCalls).toHaveLength(2)
    expect(h.evaluateCalls[0]?.commandContext).not.toBe(operation.context)
    expect(h.evaluateCalls[0]?.commandContext?.cancelled).toBe(true)
    expect(h.evaluateCalls[1]?.commandContext).toBeUndefined()
    operation.dispose()

    const nextOperation = createOperationContext('page-wait-next', null)
    await expect(
      h.domain.waitForSelectorState(1, '#done', 'visible', 200, null, nextOperation.context),
    ).resolves.toMatchObject({ waited: true, condition: 'selector' })
    expect(h.conditionAttempts).toBe(2)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
    nextOperation.dispose()
  })

  test('隐藏页 URL 等待单次 evaluate 事件驱动，无轮询无页内 timer，事件后立即成功', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()
    const originalPush = h.realm.history.pushState
    const originalReplace = h.realm.history.replaceState
    const wait = h.domain.waitForUrl(1, '**/ready?*', 500, null)
    await waitFor(
      () =>
        h.conditionAttempts === 1 &&
        h.realm.events.listenerCount('popstate') === 1 &&
        h.realm.history.pushState !== originalPush,
    )
    // 等待期间不得有短轮询 evaluate 或页内定时器/消息循环。
    await Bun.sleep(160)
    expect(h.conditionAttempts).toBe(1)
    expect(h.evaluateCalls).toHaveLength(1)
    expect(h.realm.timers.size).toBe(0)
    expect(h.expressions.some((expression) => expression.includes('MessageChannel'))).toBe(false)
    expect(vm.runInContext('typeof MessageChannel', h.realm.context)).toBe('undefined')

    const invokedAt = Date.now()
    h.realm.window.history.pushState({ spa: true }, 'title', '/ready?x=1')
    await expect(wait).resolves.toMatchObject({
      condition: 'url',
      url: 'https://old.test/ready?x=1',
      pattern: '**/ready?*',
    })
    expect(Date.now() - invokedAt).toBeLessThan(300)
    expect(h.conditionAttempts).toBe(1)
    const lastCall = h.realm.history.calls[h.realm.history.calls.length - 1]
    expect(lastCall?.method).toBe('pushState')
    expect(lastCall?.thisValue).toBe(h.realm.history)
    expect(lastCall?.args).toEqual([{ spa: true }, 'title', '/ready?x=1'])
    expect(h.realm.history.pushState).toBe(originalPush)
    expect(h.realm.history.replaceState).toBe(originalReplace)
    await waitForWaitResourcesClean(h.realm)
    expectNoWaitResources(h.realm)
  })

  test('隐藏页 URL 等待超时由扩展预算结束并映射 WAIT_NOT_CONFIRMED，清理全部资源', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()
    const originalPush = h.realm.history.pushState
    const originalReplace = h.realm.history.replaceState
    const startedAt = Date.now()
    await expect(h.domain.waitForUrl(1, '**/never', 30, null)).rejects.toMatchObject({
      code: 'WAIT_NOT_CONFIRMED',
    })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(h.conditionAttempts).toBe(1)
    expect(h.expressions).toHaveLength(1)
    await waitFor(() => h.realm.history.pushState === originalPush)
    expect(h.realm.history.replaceState).toBe(originalReplace)
    await waitForWaitResourcesClean(h.realm)
    expectNoWaitResources(h.realm)
  })

  test('SPA pushState/replaceState 与 popstate/hashchange 立即唤醒隐藏页 URL 等待', async () => {
    for (const kind of ['pushState', 'replaceState', 'popstate', 'hashchange'] as const) {
      const document = new WaitDocument()
      document.hidden = true
      const h = createWaitHarness(document)
      h.realm.suspendTimers()
      const originalPush = h.realm.history.pushState
      const originalReplace = h.realm.history.replaceState
      const targetUrl = 'https://old.test/ready?x=1'
      const wait = h.domain.waitForUrl(1, '**/ready?*', 500, null)
      await waitFor(() => h.conditionAttempts === 1 && h.realm.events.listenerCount('popstate') > 0)
      const invokedAt = Date.now()
      if (kind === 'pushState' || kind === 'replaceState') {
        const args: unknown[] = [{ kind }, 'spa', '/ready?x=1']
        h.realm.window.history[kind](...args)
        await expect(wait).resolves.toMatchObject({
          condition: 'url',
          url: targetUrl,
          pattern: '**/ready?*',
        })
        const lastCall = h.realm.history.calls[h.realm.history.calls.length - 1]
        expect(lastCall?.method).toBe(kind)
        expect(lastCall?.thisValue).toBe(h.realm.history)
        expect(lastCall?.args).toEqual(args)
      } else {
        h.realm.setLocation(targetUrl)
        h.realm.dispatchEvent(kind)
        await expect(wait).resolves.toMatchObject({
          condition: 'url',
          url: targetUrl,
          pattern: '**/ready?*',
        })
      }
      expect(Date.now() - invokedAt).toBeLessThan(300)
      expect(h.conditionAttempts).toBe(1)
      expect(h.realm.history.pushState).toBe(originalPush)
      expect(h.realm.history.replaceState).toBe(originalReplace)
      await waitForWaitResourcesClean(h.realm)
      expectNoWaitResources(h.realm)
    }
  })

  test('history patch 保留 this/参数/返回值/异常，取消时恢复且并发等待不叠加 patch', async () => {
    const h = createWaitHarness()
    const basePush = h.realm.history.pushState
    const customError = new Error('push failed')
    const sentinel = { ok: true }
    const seen: { thisValue?: unknown; args?: unknown[] } = {}
    const customPush = function (this: unknown, ...args: unknown[]): unknown {
      seen.thisValue = this
      seen.args = args
      if (args[0] === 'boom') throw customError
      return sentinel
    }
    h.realm.history.pushState = customPush
    const firstOperation = createOperationContext('url-patch-first', null)
    const first = h.domain.waitForUrl(1, '**/never', 5_000, null, firstOperation.context)
    const firstOutcome = first.catch((error: unknown) => error)
    await waitFor(
      () =>
        h.conditionAttempts === 1 &&
        h.realm.events.listenerCount('popstate') === 1 &&
        h.realm.history.pushState !== customPush,
    )
    const patchedPush = h.realm.history.pushState
    expect(patchedPush).not.toBe(customPush)

    const result = h.realm.window.history.pushState('state', 'title', '/next')
    expect(result).toBe(sentinel)
    expect(seen.thisValue).toBe(h.realm.history)
    expect(seen.args).toEqual(['state', 'title', '/next'])
    let thrown: unknown
    try {
      h.realm.history.pushState('boom', '', '/boom')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(customError)

    const secondOperation = createOperationContext('url-patch-second', null)
    const second = h.domain.waitForUrl(1, '**/other', 5_000, null, secondOperation.context)
    const secondOutcome = second.catch((error: unknown) => error)
    await waitFor(
      () =>
        h.conditionAttempts === 2 &&
        h.realm.events.listenerCount('popstate') === 1 &&
        h.realm.events.listenerCount('hashchange') === 1,
    )
    // 同一文档共享一份 history patch，不因并发等待再次包装。
    expect(h.realm.history.pushState).toBe(patchedPush)

    firstOperation.cancel('stop first wait')
    await expect(firstOutcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    expect(h.realm.history.pushState).toBe(patchedPush)
    expect(h.realm.events.listenerCount('popstate')).toBe(1)
    expect(h.realm.events.listenerCount('hashchange')).toBe(1)

    secondOperation.cancel('stop second wait')
    await expect(secondOutcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await waitFor(() => h.realm.history.pushState === customPush)
    await waitForWaitResourcesClean(h.realm)
    expectNoWaitResources(h.realm)
    h.realm.history.pushState = basePush
    firstOperation.dispose()
    secondOperation.dispose()
  })

  test('等待期间页面替换 pushState wrapper：清理不覆盖且同页再次等待仍能收到 URL 事件', async () => {
    const h = createWaitHarness()
    const originalPush = h.realm.history.pushState
    const originalReplace = h.realm.history.replaceState
    const first = h.domain.waitForUrl(1, '**/ready', 500, null)
    await waitFor(
      () =>
        h.conditionAttempts === 1 &&
        h.realm.events.listenerCount('popstate') === 1 &&
        h.realm.history.pushState !== originalPush,
    )
    const patchedPush = h.realm.history.pushState
    let pageWrapperCalled = 0
    const pageWrapper = function (this: unknown, ...args: unknown[]): unknown {
      pageWrapperCalled += 1
      return patchedPush.apply(this, args)
    }
    h.realm.history.pushState = pageWrapper

    h.realm.window.history.pushState({ page: true }, 'title', '/ready')
    await expect(first).resolves.toMatchObject({
      condition: 'url',
      url: 'https://old.test/ready',
      pattern: '**/ready',
    })
    await waitForWaitResourcesClean(h.realm)
    // 清理只恢复仍等于本扩展 wrapper 的 replaceState；页面的 pushState wrapper 不得被覆盖。
    expect(h.realm.history.pushState).toBe(pageWrapper)
    expect(h.realm.history.replaceState).toBe(originalReplace)
    expect(pageWrapperCalled).toBe(1)
    expectNoWaitResources(h.realm)

    // 清理后页面 wrapper 仍然存活并继续生效。
    h.realm.window.history.pushState({ page: true }, 'title', '/after')
    expect(pageWrapperCalled).toBe(2)

    // 同页再次等待，页面 wrapper 链上的旧 wrapper 不再依赖，新 bridge 仍能收到 URL 事件。
    const second = h.domain.waitForUrl(1, '**/second', 500, null)
    await waitFor(
      () =>
        h.conditionAttempts === 2 &&
        h.realm.events.listenerCount('popstate') === 1 &&
        h.realm.history.pushState !== pageWrapper,
    )
    const invokedAt = Date.now()
    h.realm.window.history.pushState({ page: true }, 'title', '/second')
    await expect(second).resolves.toMatchObject({
      condition: 'url',
      url: 'https://old.test/second',
      pattern: '**/second',
    })
    expect(Date.now() - invokedAt).toBeLessThan(300)
    expect(pageWrapperCalled).toBe(3)
    await waitFor(() => h.realm.history.pushState === pageWrapper)
    expect(h.realm.history.pushState).toBe(pageWrapper)
    expect(h.realm.history.replaceState).toBe(originalReplace)
    expect(pageWrapperCalled).toBe(3)
    await waitForWaitResourcesClean(h.realm)
    expectNoWaitResources(h.realm)
  })

  test('隐藏页 fn 走扩展侧 100ms 短 evaluate 多次检测，预算与清理不变', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()
    const wait = h.domain.waitForExpression(1, 'window.ready', 400, null)
    await waitFor(() => h.conditionAttempts >= 3)
    expect(h.realm.window.ready).toBe(false)
    expect(h.expressions.some((expression) => expression.includes('MessageChannel'))).toBe(false)
    expect(vm.runInContext('typeof MessageChannel', h.realm.context)).toBe('undefined')
    h.realm.window.ready = true
    const readyAt = Date.now()
    await expect(wait).resolves.toMatchObject({ waited: true, condition: 'fn' })
    expect(Date.now() - readyAt).toBeLessThan(1_000)
    expect(h.conditionAttempts).toBeGreaterThan(2)
    expect(h.evaluateCalls.length).toBeGreaterThan(2)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
  })

  test('隐藏页异步 fn 不重入且取消立即返回 COMMAND_CANCELLED', async () => {
    const document = new WaitDocument()
    document.hidden = true
    const h = createWaitHarness(document)
    h.realm.suspendTimers()
    const deferredFn = `(async () => {
      window.fnStarts++;
      window.fnActive++;
      window.maxFnActive = Math.max(window.maxFnActive, window.fnActive);
      return await new Promise((resolve) => {
        window.fnResolvers.push((value) => {
          window.fnActive--;
          resolve(value);
        });
      });
    })()`
    const operation = createOperationContext('hidden-fn-async', null)
    const pending = h.domain.waitForExpression(1, deferredFn, 5_000, null, operation.context)
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => h.realm.window.fnResolvers.length === 1)
    await Bun.sleep(150)
    expect(h.realm.window.fnStarts).toBe(1)
    expect(h.realm.window.fnActive).toBe(1)
    expect(h.realm.window.maxFnActive).toBe(1)
    expect(h.realm.window.fnResolvers).toHaveLength(1)
    expect(h.conditionAttempts).toBe(2)

    operation.cancel('stop hidden async fn')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await waitFor(() => registryType(h.realm) === 'undefined' && h.realm.timers.size === 0)
    h.realm.window.fnResolvers[0]!(false)
    await Bun.sleep(10)
    expect(h.realm.window.maxFnActive).toBe(1)
    expect(h.realm.window.fnActive).toBe(0)
    expectNoWaitResources(h.realm)
    operation.dispose()
  })

  test('可见页 fn 保持单次长 evaluate，回到 100ms 节拍且不被 DOM 变化提前唤醒', async () => {
    const h = createWaitHarness()
    const wait = h.domain.waitForExpression(
      1,
      '(window.fnStarts = (window.fnStarts || 0) + 1, window.ready)',
      500,
      null,
    )
    await waitFor(() => h.realm.window.fnStarts === 1)
    expect(h.conditionAttempts).toBe(1)
    expect(h.realm.observers).toHaveLength(0)
    const beforeMutation = h.realm.window.fnStarts
    h.realm.mutate(() => h.realm.document.nodes.push(new WaitElement('div')))
    await Bun.sleep(20)
    // DOM 变化不再立即唤醒 fn；首个 100ms 节拍尚未到达。
    expect(h.realm.window.fnStarts).toBe(beforeMutation)
    h.realm.window.ready = true
    await expect(wait).resolves.toMatchObject({ waited: true, condition: 'fn' })
    expect(h.conditionAttempts).toBe(1)
    expect(h.evaluateCalls).toHaveLength(1)
    expect(h.realm.window.fnStarts).toBe(2)
    expect(h.realm.observers).toHaveLength(0)
    await waitFor(() => h.realm.timers.size === 0)
    expectNoWaitResources(h.realm)
  })

  test('可见页 fn 自身持续修改 DOM 时按 100ms 节拍执行，固定预算内次数有明确上限', async () => {
    const h = createWaitHarness()
    const startedAt = Date.now()
    await expect(
      h.domain.waitForExpression(
        1,
        '(() => { window.fnStarts += 1; document.body.innerText = "mutated-" + window.fnStarts; __notifyDomMutation(); return false; })()',
        150,
        null,
      ),
    ).rejects.toMatchObject({ code: 'WAIT_NOT_CONFIRMED' })
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(1_000)
    // 100ms 节拍 + 边界最终检查；固定预算内执行次数必须是可数的个位数。
    expect(h.realm.window.fnStarts).toBeGreaterThanOrEqual(2)
    expect(h.realm.window.fnStarts).toBeLessThanOrEqual(5)
    expect(h.realm.observers).toHaveLength(0)
    expect(h.realm.timers.size).toBe(0)
    expect(registryType(h.realm)).toBe('undefined')
  })
})
