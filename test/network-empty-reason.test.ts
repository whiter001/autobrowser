import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import { upsertNetworkRequest } from '../extension/background/network-records.js'
import { createExtensionState } from '../extension/background/state.js'
import { stubTab } from './test-doubles.js'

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
