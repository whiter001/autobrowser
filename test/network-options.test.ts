import { describe, expect, test } from 'bun:test'
import {
  NETWORK_CONNECTION_TYPES,
  NETWORK_RESOURCE_TYPES,
  matchNetworkConnectionType,
  matchNetworkResourceType,
} from '../src/core/network-options.js'

describe('network options constants', () => {
  test('connectionType 常量是 9 个 CDP 合法小写枚举值', () => {
    expect(NETWORK_CONNECTION_TYPES).toEqual([
      'none',
      'cellular2g',
      'cellular3g',
      'cellular4g',
      'bluetooth',
      'ethernet',
      'wifi',
      'wimax',
      'other',
    ])
    expect(NETWORK_CONNECTION_TYPES).toHaveLength(9)
  })

  test('resourceTypes 常量覆盖常用 CDP payload.resourceType', () => {
    const requiredTypes = [
      'Document',
      'Stylesheet',
      'Image',
      'Media',
      'Font',
      'Script',
      'XHR',
      'Fetch',
    ] as const
    for (const type of requiredTypes) {
      expect(NETWORK_RESOURCE_TYPES).toContain(type)
    }
  })
})

describe('matchNetworkConnectionType', () => {
  test('大小写与首尾空白归一化为小写枚举', () => {
    expect(matchNetworkConnectionType('wifi')).toBe('wifi')
    expect(matchNetworkConnectionType(' WIFI ')).toBe('wifi')
    expect(matchNetworkConnectionType('Cellular4G')).toBe('cellular4g')
    expect(matchNetworkConnectionType('\tEthernet\n')).toBe('ethernet')
  })

  test('非法值返回 undefined', () => {
    expect(matchNetworkConnectionType('')).toBeUndefined()
    expect(matchNetworkConnectionType('5g')).toBeUndefined()
    expect(matchNetworkConnectionType('wifi ')).toBe('wifi')
    expect(matchNetworkConnectionType('wi fi')).toBeUndefined()
    expect(matchNetworkConnectionType('cellular')).toBeUndefined()
  })
})

describe('matchNetworkResourceType', () => {
  test('大小写与首尾空白归一化为 canonical 大小写', () => {
    expect(matchNetworkResourceType('image')).toBe('Image')
    expect(matchNetworkResourceType('  Font ')).toBe('Font')
    expect(matchNetworkResourceType('xhr')).toBe('XHR')
    expect(matchNetworkResourceType('fetch')).toBe('Fetch')
    expect(matchNetworkResourceType('cspviolationreport')).toBe('CSPViolationReport')
    expect(matchNetworkResourceType('PREFLIGHT')).toBe('Preflight')
  })

  test('非法值返回 undefined', () => {
    expect(matchNetworkResourceType('')).toBeUndefined()
    expect(matchNetworkResourceType('   ')).toBeUndefined()
    expect(matchNetworkResourceType('Img')).toBeUndefined()
    expect(matchNetworkResourceType('image/png')).toBeUndefined()
    expect(matchNetworkResourceType('stylesheet2')).toBeUndefined()
  })
})
