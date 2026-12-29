import { describe, expect, test } from 'bun:test'
import { createNetworkCommandHandler } from '../extension/background/command-router-network.js'
import { createCommandMetaBuilder } from '../extension/background/command-meta.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import { stub } from './test-doubles.js'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { parseNetworkFilterSpec } from '../src/core/network-filter.js'
import { createNetworkDomain } from '../extension/background/network.js'
import {
  matchesNetworkRequestFilters,
  upsertNetworkRequest,
} from '../extension/background/network-records.js'
import { createExtensionState } from '../extension/background/state.js'
import type { ExtensionState, NetworkRequestRecord } from '../extension/background/types.js'
import { stubDebuggerCommand, stubTab } from './test-doubles.js'

function createListHarness() {
  const state = createExtensionState(57978)
  state.targeting.attachedTabs.add(1)
  state.targeting.attachedTabs.add(2)
  const network = createNetworkDomain({
    state,
    getTargetTab: async () => stubTab(1),
    sendRawDebuggerCommand: stubDebuggerCommand({}),
    sendDebuggerCommand: stubDebuggerCommand({}),
  })
  return { state, network }
}

function seed(state: ExtensionState, records: NetworkRequestRecord[]): void {
  for (const record of records) upsertNetworkRequest(state, record)
}

describe('network request filter parsing', () => {
  test('plain text stays a case-insensitive literal substring match', () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:query-unit',
        requestId: 'query-unit',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/common-trade/api/queryUnit?x=1',
        method: 'GET',
        resourceType: 'xhr',
        status: 200,
      },
      {
        id: '1:policy',
        requestId: 'policy',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/market/policy/list.json',
        method: 'GET',
        resourceType: 'fetch',
        status: 200,
      },
      {
        id: '1:script',
        requestId: 'script',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/static/app.js',
        method: 'GET',
        resourceType: 'script',
        status: 200,
      },
    ])

    expect(network.listRequests({ filter: 'QUERYUNIT' })).toMatchObject({ total: 1 })
    expect(network.listRequests({ filter: 'queryUnit?x=1' })).toMatchObject({ total: 1 })
    // 标点按字面量匹配，不能把 ? 当正则量词
    expect(network.listRequests({ filter: 'queryUnit?x=' })).toMatchObject({ total: 1 })
    expect(network.listRequests({ filter: 'queryUnit.x' })).toMatchObject({ total: 0 })

    // 不传 filter 时行为不变
    const unfiltered = network.listRequests({}) as { total: number; requests: unknown[] }
    expect(unfiltered.total).toBe(3)
    expect(unfiltered.requests).toHaveLength(3)
    expect(unfiltered).not.toHaveProperty('appliedFilters')
  })

  test('treats URL paths with non-flag trailing segments like /api/items as literal text', () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:items',
        requestId: 'items',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/api/items?page=1',
        method: 'GET',
        resourceType: 'xhr',
        status: 200,
      },
    ])

    expect(parseNetworkFilterSpec('/api/items')?.literal).toBe(true)
    expect(network.listRequests({ filter: '/api/items' })).toMatchObject({ total: 1 })
    expect(() =>
      validateCommandArgs('network', { action: 'requests', filter: '/api/items' }),
    ).not.toThrow()
  })

  test('supports /pattern/flags regex with search-compatible case handling', () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:upper',
        requestId: 'upper',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/Common-Trade/queryUnit',
        method: 'GET',
        resourceType: 'xhr',
      },
      {
        id: '1:lower',
        requestId: 'lower',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/common-trade/policy',
        method: 'GET',
        resourceType: 'xhr',
      },
      {
        id: '1:policy',
        requestId: 'policy',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/market/policy/list.json',
        method: 'GET',
        resourceType: 'xhr',
      },
    ])

    // 与 search 一致：正则未写 i 时区分大小写
    expect(network.listRequests({ filter: '/common-trade/' })).toMatchObject({ total: 1 })
    expect(network.listRequests({ filter: '/common-trade/i' })).toMatchObject({ total: 2 })
    expect(network.listRequests({ filter: '/policy\\/list\\.json/' })).toMatchObject({ total: 1 })
    // g 被剥离，重复查询结果稳定
    expect(network.listRequests({ filter: '/common-trade/g' })).toMatchObject({ total: 1 })
    expect(network.listRequests({ filter: '/common-trade/g' })).toMatchObject({ total: 1 })

    const regexSpec = parseNetworkFilterSpec('/common-trade/gi')
    expect(regexSpec).toMatchObject({ literal: false, pattern: 'common-trade', flags: 'i' })
    const literalSpec = parseNetworkFilterSpec('policy')
    expect(literalSpec?.literal).toBe(true)
    expect(literalSpec?.regex.test('POLICY')).toBe(true)
    expect(parseNetworkFilterSpec('   ')).toBeNull()
  })

  test('invalid regex is rejected with INVALID_COMMAND_ARGS and predicate direct calls stay safe', () => {
    let validationError: (Error & { code?: string }) | null = null
    try {
      validateCommandArgs('network', { action: 'requests', filter: '/[/' })
    } catch (error) {
      validationError = error as Error & { code?: string }
    }
    expect(validationError?.code).toBe('INVALID_COMMAND_ARGS')
    expect(validationError?.message).toContain('filter must be a valid /pattern/flags regex')
    expect(validationError?.message).toContain('invalid network filter regex')

    const record: NetworkRequestRecord = {
      id: '1:a',
      url: 'https://example.com/api',
      resourceType: 'xhr',
    }
    expect(matchesNetworkRequestFilters(record, { filter: '/[/' })).toBe(false)

    const { network } = createListHarness()
    let listError: (Error & { code?: string }) | null = null
    try {
      network.listRequests({ filter: '/[/' })
    } catch (error) {
      listError = error as Error & { code?: string }
    }
    expect(listError?.code).toBe('INVALID_COMMAND_ARGS')
    expect(listError?.message).toContain('invalid network filter regex')
  })

  test('compiles the filter regex once per list query instead of once per record', () => {
    const { state, network } = createListHarness()
    for (let index = 0; index < 400; index += 1) {
      state.network.requests.push({
        id: `1:r${index}`,
        requestId: `r${index}`,
        tabId: 1,
        pageEpoch: 1,
        url: `https://shop.example.com/common-trade/item/${index}`,
        method: 'GET',
        resourceType: 'xhr',
      })
    }

    const OriginalRegExp = globalThis.RegExp
    let constructed = 0
    const CountingRegExp = new Proxy(OriginalRegExp, {
      construct(target, args, newTarget) {
        constructed += 1
        return Reflect.construct(target, args, newTarget)
      },
    })
    globalThis.RegExp = CountingRegExp
    try {
      const result = network.listRequests({
        filter: '/common-trade/i',
        pageSize: 100,
      }) as { total: number }
      expect(result.total).toBe(400)
    } finally {
      globalThis.RegExp = OriginalRegExp
    }
    expect(constructed).toBe(1)
  })
})

describe('network request resourceType filter', () => {
  test('resourceType filters like type and merges with type as a union', () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:xhr',
        requestId: 'xhr',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/xhr',
        method: 'GET',
        resourceType: 'xhr',
      },
      {
        id: '1:fetch',
        requestId: 'fetch',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/fetch',
        method: 'GET',
        resourceType: 'fetch',
      },
      {
        id: '1:script',
        requestId: 'script',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/app.js',
        method: 'GET',
        resourceType: 'script',
      },
    ])

    const byResourceType = network.listRequests({ resourceType: 'XHR' }) as {
      total: number
      appliedFilters?: Record<string, string>
      requests: Array<{ resourceType?: string }>
    }
    expect(byResourceType.total).toBe(1)
    expect(byResourceType.requests[0]?.resourceType).toBe('xhr')
    expect(byResourceType.appliedFilters).toEqual({ resourceType: 'XHR' })

    const union = network.listRequests({ type: 'xhr', resourceType: 'fetch' }) as {
      total: number
      appliedFilters?: Record<string, string>
    }
    expect(union.total).toBe(2)
    expect(union.appliedFilters).toEqual({ type: 'xhr', resourceType: 'fetch' })

    const commaSeparated = network.listRequests({ resourceType: 'xhr, fetch' }) as { total: number }
    expect(commaSeparated.total).toBe(2)
  })
})

describe('network request empty diagnostics and fallback hints', () => {
  test('distinguishes filter misses from records hidden by tab/epoch scope', () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:old',
        requestId: 'old',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/policy',
        resourceType: 'xhr',
      },
      {
        id: '1:current',
        requestId: 'current',
        tabId: 1,
        pageEpoch: 2,
        url: 'https://example.com/api/other',
        resourceType: 'xhr',
      },
      {
        id: '2:policy',
        requestId: 'policy',
        tabId: 2,
        pageEpoch: 2,
        url: 'https://example.com/api/crossonly',
        resourceType: 'xhr',
      },
    ])

    const epochHidden = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'policy',
    }) as { emptyReason?: string; suggestedAction?: string }
    expect(epochHidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(epochHidden.suggestedAction).toContain('--all-epochs')

    const crossTabHidden = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'crossonly',
    }) as { emptyReason?: string; suggestedAction?: string }
    expect(crossTabHidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(crossTabHidden.suggestedAction).toContain('outside the current tab scope')
    expect(crossTabHidden.suggestedAction).toContain('--all-tabs --all-epochs')

    // 当前 tab 有旧 epoch 匹配项；再补一条其它 tab 同 filter 匹配项后同时提示两个扩范围维度
    seed(state, [
      {
        id: '2:policy',
        requestId: '2:policy',
        tabId: 2,
        pageEpoch: 2,
        url: 'https://example.com/api/policy',
        resourceType: 'xhr',
      },
    ])
    const epochAndTabHidden = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'policy',
    }) as { emptyReason?: string; suggestedAction?: string }
    expect(epochAndTabHidden.emptyReason).toBe('EPOCH_FILTERED')
    expect(epochAndTabHidden.suggestedAction).toContain('another page epoch and in other tabs')
    expect(epochAndTabHidden.suggestedAction).toContain('--all-tabs --all-epochs')

    const filteredOut = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'no-such-text',
    }) as { emptyReason?: string; suggestedAction?: string }
    expect(filteredOut.emptyReason).toBe('FILTERED_OUT')
    expect(filteredOut.suggestedAction).not.toContain('Matching requests exist')

    const msysMangled = network.listRequests({
      tabId: 1,
      pageEpoch: 2,
      filter: 'C:/Program Files/Git/api/policy',
    }) as {
      emptyReason?: string
      suggestedAction?: string
      appliedFilters?: Record<string, string>
      filterRecovery?: { from: string; to: string; reason: string }
      warnings?: string[]
    }
    // MSYS 改写的 filter 会被自动还原为 /api/policy 后参与过滤，不再因改写本身漏查；
    // 这里旧 epoch 的匹配项仍被当前 epoch 隐藏，所以空态原因变为 EPOCH_FILTERED。
    expect(msysMangled.appliedFilters).toEqual({ filter: '/api/policy' })
    expect(msysMangled.filterRecovery).toEqual({
      from: 'C:/Program Files/Git/api/policy',
      to: '/api/policy',
      reason: 'msys-path-conversion',
    })
    expect(msysMangled.warnings?.[0]).toContain('MSYS_NO_PATHCONV=1')
    expect(msysMangled.emptyReason).toBe('EPOCH_FILTERED')
    expect(msysMangled.suggestedAction).toContain('--all-epochs')
  })

  test('includes performance.getEntriesByType fallback guidance for NO_DATA and FILTERED_OUT', () => {
    const { state, network } = createListHarness()
    const noData = network.listRequests({ tabId: 1, pageEpoch: 2 }) as {
      emptyReason?: string
      suggestedAction?: string
    }
    expect(noData.emptyReason).toBe('NO_DATA')
    expect(noData.suggestedAction).toContain("performance.getEntriesByType('resource')")
    expect(noData.suggestedAction).toContain('.map(e=>e.name)')
    expect(noData.suggestedAction).toContain('no headers or response bodies')
    expect(noData.suggestedAction).toContain('current document')

    seed(state, [
      {
        id: '1:a',
        requestId: 'a',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/user',
        resourceType: 'xhr',
      },
    ])
    const filtered = network.listRequests({ filter: 'queryUnit' }) as {
      emptyReason?: string
      suggestedAction?: string
    }
    expect(filtered.emptyReason).toBe('FILTERED_OUT')
    expect(filtered.suggestedAction).toContain('literal substring')
    expect(filtered.suggestedAction).toContain('/pattern/flags')
    expect(filtered.suggestedAction).toContain('--all-epochs --all-tabs')
    expect(filtered.suggestedAction).toContain("performance.getEntriesByType('resource')")

    const emptyState = createExtensionState(57978)
    const emptyNetwork = createNetworkDomain({
      state: emptyState,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })
    const allTabsNoData = emptyNetwork.listRequests({ allTabs: true }) as {
      suggestedAction?: string
      meta?: unknown
    }
    expect(allTabsNoData).not.toHaveProperty('meta')
    expect(allTabsNoData.suggestedAction).toContain("performance.getEntriesByType('resource')")
  })
})

describe('network request detail pending body', () => {
  test('exposes responseBodyError on both request and summary while the request is unfinished', async () => {
    const state = createExtensionState(57978)
    const network = createNetworkDomain({
      state,
      getTargetTab: async () => stubTab(1),
      sendRawDebuggerCommand: stubDebuggerCommand({}),
      sendDebuggerCommand: stubDebuggerCommand({}),
    })
    await network.handleEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
      requestId: 'pending-1',
      request: { url: 'https://example.com/pending', method: 'GET', headers: {} },
      type: 'XHR',
      timestamp: 100,
      wallTime: 100,
    })

    const detail = (await network.getRequestDetail('1:pending-1')) as {
      request: { responseBody?: string; responseBodyError?: string }
      summary: { responseBodyError?: string }
    }
    expect(detail.request.responseBody).toBeUndefined()
    expect(detail.request.responseBodyError).toContain('not finished')
    expect(detail.summary.responseBodyError).toContain('not finished')
  })
})

describe('network requests routed result meta integration', () => {
  test('suggestedAction survives command meta attachment on the router path', async () => {
    const { state, network } = createListHarness()
    seed(state, [
      {
        id: '1:policy',
        requestId: 'policy',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/api/policy',
        resourceType: 'xhr',
      },
    ])
    const { handleNetworkCommand } = createNetworkCommandHandler({ state, network })
    const routed = await handleNetworkCommand(
      stub<CommandRunScope>({
        command: 'network',
        action: 'requests',
        subaction: '',
        args: { action: 'requests', filter: 'C:/Program Files/Git/api/nope' },
        tabId: 1,
        queryTargetTabId: 1,
      }),
    )
    const metaBuilder = createCommandMetaBuilder({
      state,
      getTargetTab: async () => stubTab(1),
    })
    const finalResult = metaBuilder.attachCommandMeta(
      routed,
      metaBuilder.emptyCommandMeta(),
    ) as Record<string, unknown>
    expect(typeof finalResult.suggestedAction).toBe('string')
    expect(finalResult.suggestedAction as string).toContain('MSYS_NO_PATHCONV=1')
    // 空态下也回显自动还原结果，便于确认本次实际按 /api/nope 过滤
    expect(finalResult.filterRecovery).toEqual({
      from: 'C:/Program Files/Git/api/nope',
      to: '/api/nope',
      reason: 'msys-path-conversion',
    })
    expect(finalResult.appliedFilters).toEqual({ filter: '/api/nope' })
    expect(finalResult.meta).not.toHaveProperty('suggestedAction')
    expect(finalResult).toHaveProperty('meta')
  })
})
