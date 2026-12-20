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

const FEED_OPTIONS = {
  selector: 'article',
  limit: 30,
  dedupe: 'url' as const,
  maxScrolls: 20,
  pauseMs: 60_000,
  stallRounds: 99,
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await Bun.sleep(1)
  }
  throw new Error('timed out waiting for page harness')
}

function createDomain(evaluateInTabContext: EvaluateInTabContext, url = 'https://example.com/') {
  const state = stub<ExtensionState>({
    targeting: stub<ExtensionState['targeting']>({
      selectedFrames: new Map<number, string>(),
      pageEpochs: new Map<number, number>(),
    }),
    session: stub<ExtensionState['session']>({ dialogs: new Map() }),
  })
  return createPageObserveDomain(
    stub<PageObserveDependencies>({
      state,
      getTargetTab: async (tabId: TabInput) =>
        stubTab(typeof tabId === 'number' ? tabId : 7, { url }),
      evaluateInTabContext,
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
}

describe('feed/read_page 真实页内表达式协作取消', () => {
  test('feed 在长 pauseMs 中立即停止，不继续滚动；同 tab 后续采集不受影响', async () => {
    let scrollY = 0
    let scrollCalls = 0
    class FakeHTMLElement {}
    const document = { querySelectorAll: () => [] }
    const window = {
      innerHeight: 800,
      get scrollY() {
        return scrollY
      },
      scrollBy: (_x: number, y: number) => {
        scrollCalls += 1
        scrollY += y
      },
    }
    const context = vm.createContext({
      document,
      window,
      HTMLElement: FakeHTMLElement,
      setTimeout,
      clearTimeout,
    })
    let resolveOriginalSettled!: () => void
    const originalSettled = new Promise<void>((resolve) => {
      resolveOriginalSettled = resolve
    })
    let originalStarted = false
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (_tabId: TabInput, expression: string, options?: EvaluateInTabContextOptions) => {
        const isOriginal = options?.commandContext !== undefined
        if (isOriginal && !originalStarted) {
          originalStarted = true
          try {
            const value = await vm.runInContext(expression, context)
            return { tab: stubTab(7), response: { result: {} }, value }
          } finally {
            resolveOriginalSettled()
          }
        }
        const value = await vm.runInContext(expression, context)
        return { tab: stubTab(7), response: { result: {} }, value }
      },
    )
    const domain = createDomain(evaluateInTabContext)
    const operation = createOperationContext('feed-real-cancel', null)
    const pending = domain.collectFeed(7, FEED_OPTIONS, null, operation.context)
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => scrollCalls === 1)

    operation.cancel('cancel during pause')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await originalSettled
    const scrollCallsAtCancel = scrollCalls
    const scrollYAtCancel = scrollY
    await Bun.sleep(20)
    expect(scrollCalls).toBe(scrollCallsAtCancel)
    expect(scrollY).toBe(scrollYAtCancel)
    expect(
      vm.runInContext('typeof globalThis.__autobrowserPageCancellationRegistry', context),
    ).toBe('undefined')
    operation.dispose()

    const nextOperation = createOperationContext('feed-after-cancel', null)
    const next = await domain.collectFeed(
      7,
      { ...FEED_OPTIONS, maxScrolls: 1, pauseMs: 1, stallRounds: 3 },
      null,
      nextOperation.context,
    )
    expect(next).toMatchObject({ count: 0, items: [], scrolls: 1, stopReason: 'maxScrolls' })
    expect(scrollCalls).toBe(scrollCallsAtCancel + 1)
    expect(
      vm.runInContext('typeof globalThis.__autobrowserPageCancellationRegistry', context),
    ).toBe('undefined')
    nextOperation.dispose()
  })

  test('read_page 扫描等待被唤醒，finally 恢复滚动且不再读取下一屏', async () => {
    let scrollY = 250
    let scrollCalls = 0
    let screenReads = 0
    const waits: number[] = []
    const scrollingElement = {
      scrollHeight: 1_000,
      clientHeight: 100,
      get scrollTop() {
        return scrollY
      },
      set scrollTop(value: number) {
        scrollY = value
      },
    }
    const body = {
      get innerText() {
        screenReads += 1
        return `screen at ${scrollY}`
      },
    }
    const document = {
      contentType: 'text/html',
      hidden: false,
      visibilityState: 'visible',
      body,
      documentElement: { scrollHeight: 1_000, clientHeight: 100, innerText: '' },
      scrollingElement,
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    const window = {
      innerHeight: 100,
      get scrollY() {
        return scrollY
      },
      get pageYOffset() {
        return scrollY
      },
      scrollTo: (_x: number, y: number) => {
        scrollCalls += 1
        scrollY = y
      },
      getComputedStyle: () => ({ overflowY: 'visible' }),
    }
    const context = vm.createContext({
      document,
      window,
      location: { href: 'https://example.com/article' },
      setTimeout: (callback: () => void, ms?: number) => {
        waits.push(ms ?? 0)
        return setTimeout(callback, ms)
      },
      clearTimeout,
    })
    let resolveScanSettled!: () => void
    const scanSettled = new Promise<void>((resolve) => {
      resolveScanSettled = resolve
    })
    const evaluateInTabContext = stub<EvaluateInTabContext>(
      async (_tabId: TabInput, expression: string, _options?: EvaluateInTabContextOptions) => {
        const isScan = expression.includes('scanPageText(env')
        try {
          const value = await vm.runInContext(expression, context)
          return { tab: stubTab(7), response: { result: {} }, value }
        } finally {
          if (isScan) resolveScanSettled()
        }
      },
    )
    const domain = createDomain(evaluateInTabContext, 'https://example.com/article')
    const operation = createOperationContext('read-page-real-cancel', null)
    const pending = domain.readPage(
      7,
      { timeoutMs: 60_000, maxScreens: 20 },
      null,
      operation.context,
    )
    const outcome = pending.catch((error: unknown) => error)
    await waitFor(() => waits.length === 1)

    operation.cancel('cancel during scan settle')
    await expect(outcome).resolves.toMatchObject({ code: 'COMMAND_CANCELLED' })
    await scanSettled
    expect(waits).toEqual([120])
    expect(screenReads).toBe(0)
    expect(scrollCalls).toBe(2)
    expect(scrollY).toBe(250)
    const callsAtCancel = scrollCalls
    await Bun.sleep(20)
    expect(scrollCalls).toBe(callsAtCancel)
    expect(screenReads).toBe(0)
    expect(
      vm.runInContext('typeof globalThis.__autobrowserPageCancellationRegistry', context),
    ).toBe('undefined')
    operation.dispose()
  })
})
