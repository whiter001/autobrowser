import { describe, expect, test } from 'bun:test'
import { createNetworkCommandHandler } from '../extension/background/command-router-network.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { createNetworkDomain } from '../extension/background/network.js'
import { upsertNetworkRequest } from '../extension/background/network-records.js'
import { createExtensionState } from '../extension/background/state.js'
import {
  bumpNetworkEpoch,
  getPageEpoch,
  invalidatePageRefs,
} from '../extension/background/targeting.js'
import type { ExtensionState } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

function createHarness() {
  const state = createExtensionState(57978)
  const send = async <TResult = unknown>(): Promise<TResult> => ({}) as TResult
  const network = createNetworkDomain({
    state,
    getTargetTab: async () => stubTab(1),
    sendRawDebuggerCommand: send,
    sendDebuggerCommand: send,
  })
  return { state, network }
}

describe('network request empty diagnostics', () => {
  test('distinguishes an unattached tab from an attached tab with no data', () => {
    const { state, network } = createHarness()

    expect(network.listRequests({ tabId: 1, pageEpoch: 1 })).toMatchObject({
      emptyReason: 'NOT_ATTACHED',
      suggestedAction: expect.stringContaining('cannot be recovered'),
    })
    expect(
      (network.listRequests({ tabId: 1, pageEpoch: 1 }) as { suggestedAction?: string })
        .suggestedAction,
    ).toContain('does not start debugger Network capture')

    state.targeting.attachedTabs.add(1)
    expect(network.listRequests({ tabId: 1, pageEpoch: 1 })).toMatchObject({
      emptyReason: 'NO_DATA',
    })
  })

  test('NOT_ATTACHED explains that a workspace-bound tab still needs debugger capture started', () => {
    const { state, network } = createHarness()
    const stamp = new Date().toISOString()
    state.workspaces.attachments.set(1, {
      tabId: 1,
      workspaceId: 'ws-a',
      mode: 'owned',
      origin: 'created',
      attachedAt: stamp,
      lastActiveAt: stamp,
      leaseExpiresAt: stamp,
    })

    const result = network.listRequests({ tabId: 1, pageEpoch: 1 }) as {
      emptyReason?: string
      suggestedAction?: string
    }
    expect(result.emptyReason).toBe('NOT_ATTACHED')
    expect(result.suggestedAction).toContain('attached to the current workspace')
    expect(result.suggestedAction).toContain('debugger Network capture has not started yet')
    expect(result.suggestedAction).toContain('network har start --tab')
    expect(result.suggestedAction).toContain("performance.getEntriesByType('resource')")
    expect(result.suggestedAction).toContain('cannot be recovered')
  })

  test('prefers --all-epochs over --all-tabs when the current tab has epoch-hidden matches', () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:old-policy',
      requestId: 'old-policy',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/policy',
    })
    upsertNetworkRequest(state, {
      id: '2:other-policy',
      requestId: 'other-policy',
      tabId: 2,
      pageEpoch: 2,
      url: 'https://example.com/policy',
    })
    upsertNetworkRequest(state, {
      id: '2:other-only',
      requestId: 'other-only',
      tabId: 2,
      pageEpoch: 2,
      url: 'https://example.com/other-only',
    })

    const currentTabHidden = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'policy',
    }) as {
      emptyReason?: string
      hiddenByEpochCount?: number
      suggestedAction?: string
    }
    expect(currentTabHidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(currentTabHidden.hiddenByEpochCount).toBe(1)
    expect(currentTabHidden.suggestedAction).toContain(
      'Start with network requests --all-epochs (keeps the current tab and filters)',
    )
    // --all-epochs 必须先于任何 --all-tabs 提及出现，避免误导去拉出其它 tab 的请求
    const action = currentTabHidden.suggestedAction ?? ''
    expect(action.indexOf('--all-epochs')).toBeGreaterThanOrEqual(0)
    expect(action.indexOf('--all-epochs')).toBeLessThan(action.indexOf('--all-tabs'))

    const crossTabOnly = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'other-only',
    }) as {
      emptyReason?: string
      hiddenByEpochCount?: number
      suggestedAction?: string
    }
    expect(crossTabOnly.emptyReason).toBe('EPOCH_FILTERED')
    expect(crossTabOnly.hiddenByEpochCount).toBe(0)
    expect(crossTabOnly.suggestedAction).toContain('outside the current tab scope')
    expect(crossTabOnly.suggestedAction).toContain('--all-tabs --all-epochs')

    expect(network.listRequests({ tabId: 1 })).not.toHaveProperty('hiddenByEpochCount')
  })

  test('resolves rN refs globally regardless of the current target tab', async () => {
    const { state, network } = createHarness()
    const tab1 = upsertNetworkRequest(state, {
      id: '1:one',
      requestId: 'one',
      tabId: 1,
      url: 'https://example.com/one',
    })
    const tab2 = upsertNetworkRequest(state, {
      id: '2:two',
      requestId: 'two',
      tabId: 2,
      url: 'https://example.com/two',
    })
    expect(tab1.ref).toBe('r1')
    expect(tab2.ref).toBe('r2')

    // 当前目标 tab 是 1，但 r2 属于 tab 2；全局引用解析不受 tabId 限制
    await expect(network.getRequestDetail('r2', 1)).resolves.toMatchObject({
      request: { id: '2:two', ref: 'r2' },
    })
    await expect(network.getRequestDetail('R2', null)).resolves.toMatchObject({
      request: { id: '2:two', ref: 'r2' },
    })
    await expect(network.getRequestDetail('r99', 1)).rejects.toMatchObject({
      code: 'STALE_REQUEST_REF',
      message: expect.stringContaining('10000-request global buffer cap'),
      suggestedAction: expect.stringContaining('not removed by page epoch changes'),
      details: {
        requestId: 'r99',
        reason: 'ref_not_in_network_buffer',
        globalRequestBufferLimit: 10_000,
        bufferedRequestCount: 2,
      },
    })
  })

  test('identifies records hidden only by the current page epoch', () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:request-one',
      requestId: 'request-one',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/api',
    })

    expect(network.listRequests({ tabId: 1, pageEpoch: 2 })).toMatchObject({
      emptyReason: 'EPOCH_FILTERED',
      suggestedAction: expect.stringContaining('--all-epochs'),
    })
    expect(network.listRequests({ tabId: 1, pageEpoch: 1 })).toMatchObject({
      empty: false,
      total: 1,
    })
  })

  test('FILTERED_OUT echoes applied filters and explains literal substring matching', () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:request-one',
      requestId: 'request-one',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/api',
    })

    const result = network.listRequests({ filter: 'queryUnit' }) as {
      total: number
      emptyReason?: string
      appliedFilters?: Record<string, string>
      suggestedAction?: string
    }
    expect(result.total).toBe(0)
    expect(result.emptyReason).toBe('FILTERED_OUT')
    expect(result.appliedFilters).toEqual({ filter: 'queryUnit' })
    expect(result.suggestedAction).toContain('literal substring')
    expect(result.suggestedAction).toContain('/pattern/flags')
    expect(result.suggestedAction).toContain('--all-epochs --all-tabs')
    expect(result.suggestedAction).toContain("performance.getEntriesByType('resource')")
  })
})

type RoutedRequestList = {
  total: number
  empty: boolean
  emptyReason?: string
  hiddenByEpochCount?: number
  suggestedAction?: string
  requests: Array<{ url?: string; pageEpoch?: number | null; networkEpoch?: number | null }>
}

async function listRequestsViaRouter(
  state: ExtensionState,
  network: ReturnType<typeof createNetworkDomain>,
  args: Record<string, unknown> = {},
): Promise<RoutedRequestList> {
  const { handleNetworkCommand } = createNetworkCommandHandler({ state, network })
  return (await handleNetworkCommand(
    stub<CommandRunScope>({
      command: 'network',
      action: 'requests',
      subaction: '',
      args: { action: 'requests', ...args },
      tabId: 1,
      queryTargetTabId: 1,
    }),
  )) as RoutedRequestList
}

describe('network requests cross-document epoch', () => {
  test('SPA route change advances pageEpoch only and default list keeps earlier requests visible', async () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:before-route',
      requestId: 'before-route',
      tabId: 1,
      pageEpoch: getPageEpoch(state, 1),
      url: 'https://example.com/api/before-route',
    })
    // 模拟 Page.navigatedWithinDocument：元素引用代次推进，networkEpoch 保持不变
    invalidatePageRefs(state, 1)
    upsertNetworkRequest(state, {
      id: '1:after-route',
      requestId: 'after-route',
      tabId: 1,
      pageEpoch: getPageEpoch(state, 1),
      url: 'https://example.com/api/after-route',
    })

    const result = await listRequestsViaRouter(state, network)
    expect(result.empty).toBe(false)
    expect(result.total).toBe(2)
    const [first, second] = result.requests
    expect(first).toMatchObject({
      url: 'https://example.com/api/before-route',
      pageEpoch: 1,
      networkEpoch: 1,
    })
    expect(second).toMatchObject({
      url: 'https://example.com/api/after-route',
      pageEpoch: 2,
      networkEpoch: 1,
    })
    // 两条记录 pageEpoch 不同但 networkEpoch 相同
    expect(first?.pageEpoch).not.toBe(second?.pageEpoch)
    expect(first?.networkEpoch).toBe(second?.networkEpoch)
  })

  test('cross-document navigation hides previous document requests until --all-epochs', async () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    upsertNetworkRequest(state, {
      id: '1:old-doc',
      requestId: 'old-doc',
      tabId: 1,
      pageEpoch: getPageEpoch(state, 1),
      url: 'https://example.com/api/old-doc',
    })

    bumpNetworkEpoch(state, 1)
    invalidatePageRefs(state, 1)

    const hidden = await listRequestsViaRouter(state, network)
    expect(hidden).toMatchObject({
      total: 0,
      empty: true,
      emptyReason: 'EPOCH_FILTERED',
      hiddenByEpochCount: 1,
    })
    expect(hidden.suggestedAction).toContain('--all-epochs')

    upsertNetworkRequest(state, {
      id: '1:new-doc',
      requestId: 'new-doc',
      tabId: 1,
      pageEpoch: getPageEpoch(state, 1),
      url: 'https://example.com/api/new-doc',
    })

    const current = await listRequestsViaRouter(state, network)
    expect(current.requests.map((item) => item.url)).toEqual(['https://example.com/api/new-doc'])
    expect(current.hiddenByEpochCount).toBe(1)

    const all = await listRequestsViaRouter(state, network, { allEpochs: true })
    expect(all.requests.map((item) => item.url)).toEqual([
      'https://example.com/api/old-doc',
      'https://example.com/api/new-doc',
    ])
    expect(all).not.toHaveProperty('hiddenByEpochCount')
  })

  test('merging later events keeps the first networkEpoch and explicit epoch filters still apply', async () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    const first = upsertNetworkRequest(state, {
      id: '1:long-request',
      requestId: 'long-request',
      tabId: 1,
      pageEpoch: 1,
      url: 'https://example.com/api/long',
    })
    expect(first.networkEpoch).toBe(1)

    // 跨文档切换后长请求收尾事件才到：合并不得把 networkEpoch 改成新代次
    bumpNetworkEpoch(state, 1)
    const merged = upsertNetworkRequest(state, {
      id: '1:long-request',
      requestId: 'long-request',
      tabId: 1,
      pageEpoch: 2,
      networkEpoch: 2,
      status: 200,
      url: 'https://example.com/api/long',
    })
    expect(merged.networkEpoch).toBe(1)
    expect(merged.ref).toBe(first.ref)
    expect(merged.status).toBe(200)

    // 显式 pageEpoch 经 router 传入时不再注入默认 networkEpoch，按 pageEpoch 命中/隐藏
    expect(await listRequestsViaRouter(state, network, { pageEpoch: 2 })).toMatchObject({
      total: 1,
    })
    expect(await listRequestsViaRouter(state, network, { pageEpoch: 1 })).toMatchObject({
      total: 0,
      empty: true,
      emptyReason: 'EPOCH_FILTERED',
      hiddenByEpochCount: 1,
    })
    // 显式 networkEpoch 同样生效
    expect(await listRequestsViaRouter(state, network, { networkEpoch: 1 })).toMatchObject({
      total: 1,
    })
    expect(await listRequestsViaRouter(state, network, { networkEpoch: 2 })).toMatchObject({
      total: 0,
      empty: true,
      emptyReason: 'EPOCH_FILTERED',
      hiddenByEpochCount: 1,
    })
  })

  test('allTabs default query filters each tab by its own networkEpoch', async () => {
    const { state, network } = createHarness()
    state.targeting.attachedTabs.add(1)
    state.targeting.attachedTabs.add(2)
    upsertNetworkRequest(state, {
      id: '1:tab1',
      requestId: 'tab1',
      tabId: 1,
      url: 'https://example.com/api/tab1',
    })
    upsertNetworkRequest(state, {
      id: '2:tab2-old',
      requestId: 'tab2-old',
      tabId: 2,
      url: 'https://example.com/api/tab2-old',
    })
    bumpNetworkEpoch(state, 2)
    upsertNetworkRequest(state, {
      id: '2:tab2-new',
      requestId: 'tab2-new',
      tabId: 2,
      url: 'https://example.com/api/tab2-new',
    })

    const result = await listRequestsViaRouter(state, network, { allTabs: true })
    expect(result.requests.map((item) => item.url)).toEqual([
      'https://example.com/api/tab1',
      'https://example.com/api/tab2-new',
    ])
    expect(result.hiddenByEpochCount).toBe(1)
  })
})
