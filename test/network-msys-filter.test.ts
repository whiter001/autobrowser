import { describe, expect, test } from 'bun:test'
import { createNetworkDomain } from '../extension/background/network.js'
import {
  matchesNetworkRequestFilters,
  recoverMsysPathConvertedFilter,
  upsertNetworkRequest,
} from '../extension/background/network-records.js'
import { createExtensionState } from '../extension/background/state.js'
import type { NetworkRequestRecord } from '../extension/background/types.js'
import { stubDebuggerCommand, stubTab } from './test-doubles.js'

function createHarness() {
  const state = createExtensionState(57978)
  state.targeting.attachedTabs.add(1)
  const network = createNetworkDomain({
    state,
    getTargetTab: async () => stubTab(1),
    sendRawDebuggerCommand: stubDebuggerCommand({}),
    sendDebuggerCommand: stubDebuggerCommand({}),
  })
  return { state, network }
}

function seed(
  state: ReturnType<typeof createExtensionState>,
  records: NetworkRequestRecord[],
): void {
  for (const record of records) upsertNetworkRequest(state, record)
}

describe('recoverMsysPathConvertedFilter', () => {
  test('restores Git Bash/MSYS path-converted leading-slash filters', () => {
    expect(recoverMsysPathConvertedFilter('C:/Program Files/Git/listing/test')).toEqual({
      value: '/listing/test',
      recoveredFrom: 'C:/Program Files/Git/listing/test',
    })
    expect(recoverMsysPathConvertedFilter('C:/Program Files (x86)/Git/api/items')).toEqual({
      value: '/api/items',
      recoveredFrom: 'C:/Program Files (x86)/Git/api/items',
    })
    // 反斜杠分隔的 Windows 路径同样识别，并把尾部反斜杠归一为 /
    expect(recoverMsysPathConvertedFilter('C:\\Program Files\\Git\\listing\\test')).toEqual({
      value: '/listing/test',
      recoveredFrom: 'C:\\Program Files\\Git\\listing\\test',
    })
    expect(recoverMsysPathConvertedFilter('C:/msys64/api/policy')).toEqual({
      value: '/api/policy',
      recoveredFrom: 'C:/msys64/api/policy',
    })
    expect(recoverMsysPathConvertedFilter('C:/mingw64/api/policy')).toEqual({
      value: '/api/policy',
      recoveredFrom: 'C:/mingw64/api/policy',
    })
    expect(recoverMsysPathConvertedFilter('C:/cygwin64/api/policy')).toEqual({
      value: '/api/policy',
      recoveredFrom: 'C:/cygwin64/api/policy',
    })
    // 只有根前缀时还原为 /
    expect(recoverMsysPathConvertedFilter('C:/Program Files/Git/')).toEqual({
      value: '/',
      recoveredFrom: 'C:/Program Files/Git/',
    })
    // 原本写 /pattern/i 正则也会被 MSYS 改写，还原后仍保留正则形态
    expect(recoverMsysPathConvertedFilter('C:/Program Files/Git/common-trade/i')).toEqual({
      value: '/common-trade/i',
      recoveredFrom: 'C:/Program Files/Git/common-trade/i',
    })
    // 正斜杠根时保留尾部原样，避免破坏 /policy\/list/ 这类正则转义
    expect(recoverMsysPathConvertedFilter('C:/Program Files/Git/policy\\/list/')).toEqual({
      value: '/policy\\/list/',
      recoveredFrom: 'C:/Program Files/Git/policy\\/list/',
    })
  })

  test('leaves normal filters, URLs and empty values untouched', () => {
    for (const value of [
      '/listing/test',
      '/common-trade/i',
      'api/items',
      'https://example.com/listing/test',
      'C:/Users/me/file.txt',
      '',
      '   ',
    ]) {
      expect(recoverMsysPathConvertedFilter(value)).toEqual({ value, recoveredFrom: null })
    }
    expect(recoverMsysPathConvertedFilter(undefined)).toEqual({ value: '', recoveredFrom: null })
    expect(recoverMsysPathConvertedFilter(null)).toEqual({ value: '', recoveredFrom: null })
  })
})

describe('network requests MSYS filter auto-recovery', () => {
  test('filters with the restored value and echoes filterRecovery/warnings/appliedFilters', () => {
    const { state, network } = createHarness()
    seed(state, [
      {
        id: '1:listing',
        requestId: 'listing',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/listing/test?page=1',
        method: 'GET',
        resourceType: 'xhr',
        status: 200,
      },
      {
        id: '1:other',
        requestId: 'other',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/other/path',
        method: 'GET',
        resourceType: 'xhr',
        status: 200,
      },
    ])

    const result = network.listRequests({
      filter: 'C:/Program Files/Git/listing/test',
    }) as {
      total: number
      appliedFilters?: Record<string, string>
      filterRecovery?: { from: string; to: string; reason: string }
      warnings?: string[]
    }
    expect(result.total).toBe(1)
    expect(result.appliedFilters).toEqual({ filter: '/listing/test' })
    expect(result.filterRecovery).toEqual({
      from: 'C:/Program Files/Git/listing/test',
      to: '/listing/test',
      reason: 'msys-path-conversion',
    })
    expect(result.warnings?.[0]).toContain('MSYS_NO_PATHCONV=1')
    expect(result.warnings?.[0]).toContain('/listing/test')

    // 没有发生改写时不输出 filterRecovery/warnings
    const plain = network.listRequests({ filter: '/listing/test' }) as Record<string, unknown>
    expect(plain.total).toBe(1)
    expect(plain).not.toHaveProperty('filterRecovery')
    expect(plain).not.toHaveProperty('warnings')
  })

  test('restores regex-style filters rewritten by MSYS', () => {
    const { state, network } = createHarness()
    seed(state, [
      {
        id: '1:upper',
        requestId: 'upper',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/Common-Trade/list',
        resourceType: 'xhr',
      },
      {
        id: '1:lower',
        requestId: 'lower',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://shop.example.com/common-trade/list',
        resourceType: 'xhr',
      },
    ])

    const result = network.listRequests({
      filter: 'C:/Program Files/Git/common-trade/i',
    }) as { total: number; appliedFilters?: Record<string, string> }
    expect(result.total).toBe(2)
    expect(result.appliedFilters).toEqual({ filter: '/common-trade/i' })
  })

  test('FILTERED_OUT explains the auto-restore and still suggests MSYS_NO_PATHCONV for next time', () => {
    const { state, network } = createHarness()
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

    const result = network.listRequests({
      filter: 'C:/Program Files/Git/listing/missing',
    }) as {
      emptyReason?: string
      suggestedAction?: string
      filterRecovery?: { from: string; to: string; reason: string }
    }
    expect(result.emptyReason).toBe('FILTERED_OUT')
    expect(result.filterRecovery).toEqual({
      from: 'C:/Program Files/Git/listing/missing',
      to: '/listing/missing',
      reason: 'msys-path-conversion',
    })
    expect(result.suggestedAction).toContain('automatically restored')
    expect(result.suggestedAction).toContain('/listing/missing')
    expect(result.suggestedAction).toContain('MSYS_NO_PATHCONV=1')
  })

  test('predicate direct calls also recover the MSYS-converted filter', () => {
    const record: NetworkRequestRecord = {
      id: '1:listing',
      url: 'https://example.com/listing/test',
      resourceType: 'xhr',
    }
    expect(
      matchesNetworkRequestFilters(record, {
        filter: 'C:/Program Files/Git/listing/test',
      }),
    ).toBe(true)
    expect(matchesNetworkRequestFilters(record, { filter: 'C:/Program Files/Git/other' })).toBe(
      false,
    )
  })

  test('cursor queryKey stays consistent between MSYS-mangled and restored filters', () => {
    const { state, network } = createHarness()
    seed(state, [
      {
        id: '1:l1',
        requestId: 'l1',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/listing/1',
        resourceType: 'xhr',
      },
      {
        id: '1:l2',
        requestId: 'l2',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/listing/2',
        resourceType: 'xhr',
      },
      {
        id: '1:l3',
        requestId: 'l3',
        tabId: 1,
        pageEpoch: 1,
        url: 'https://example.com/listing/3',
        resourceType: 'xhr',
      },
    ])

    const first = network.listRequests({
      filter: 'C:/Program Files/Git/listing/',
      limit: 1,
    }) as {
      requests: Array<{ requestId?: string }>
      pagination: { nextCursor?: string }
    }
    expect(first.requests.map((item) => item.requestId)).toEqual(['l1'])
    expect(first.pagination.nextCursor).toBeString()

    // 续页时 filter 指纹基于还原后的 /listing/，与第一页一致：无论再次传改写值还是还原值都能续页
    const secondWithMangled = network.listRequests({
      filter: 'C:/Program Files/Git/listing/',
      limit: 1,
      cursor: first.pagination.nextCursor,
    }) as { requests: Array<{ requestId?: string }>; filterRecovery?: unknown }
    expect(secondWithMangled.requests.map((item) => item.requestId)).toEqual(['l2'])
    expect(secondWithMangled.filterRecovery).toEqual({
      from: 'C:/Program Files/Git/listing/',
      to: '/listing/',
      reason: 'msys-path-conversion',
    })

    const secondWithRestored = network.listRequests({
      filter: '/listing/',
      limit: 1,
      cursor: first.pagination.nextCursor,
    }) as { requests: Array<{ requestId?: string }> }
    expect(secondWithRestored.requests.map((item) => item.requestId)).toEqual(['l2'])
  })
})
