import { describe, expect, test } from 'bun:test'
import { createManagedTabFactory } from '../extension/background/managed-tab.js'

function createHarness(
  options: {
    failAttach?: boolean
    failEnable?: boolean
    failActivate?: boolean
    created?: chrome.tabs.Tab | undefined
  } = {},
) {
  const events: string[] = []
  const createProps: chrome.tabs.CreateProperties[] = []
  const updateProps: chrome.tabs.UpdateProperties[] = []
  const removed: number[][] = []
  const created =
    'created' in options
      ? options.created
      : ({ id: 7, url: 'about:blank', active: false } as chrome.tabs.Tab)

  const createManagedTab = createManagedTabFactory({
    createTab: async (props) => {
      createProps.push(props)
      events.push(`create:${props.url}:active=${props.active ?? 'default'}`)
      return created
    },
    attach: async (tabId) => {
      events.push(`attach:${tabId}`)
      if (options.failAttach) throw new Error('attach failed')
    },
    enableNetwork: async (tabId) => {
      events.push(`network:${tabId}`)
      if (options.failEnable) throw new Error('network failed')
    },
    updateTab: async (tabId, props) => {
      updateProps.push(props)
      events.push(`update:${tabId}:${JSON.stringify(props)}`)
      if (options.failActivate) throw new Error('activate failed')
      return { ...created, id: tabId, active: true, url: 'https://example.com/' } as chrome.tabs.Tab
    },
    removeTab: async (tabIds) => {
      removed.push(tabIds)
      events.push(`remove:${tabIds.join(',')}`)
    },
  })

  return { createManagedTab, events, createProps, updateProps, removed }
}

describe('managed tab creation', () => {
  test('creates a real URL in the background, attaches, then activates without a blank tab', async () => {
    const h = createHarness()

    const tab = await h.createManagedTab('https://example.com')

    expect(h.createProps).toEqual([{ url: 'https://example.com', active: false }])
    expect(h.updateProps).toEqual([{ active: true }])
    expect(h.events).toEqual([
      'create:https://example.com:active=false',
      'attach:7',
      'network:7',
      'update:7:{"active":true}',
    ])
    expect(h.removed).toEqual([])
    expect(tab?.id).toBe(7)
  })

  test('keeps explicit blank creation behavior without activating or navigating', async () => {
    for (const url of ['', 'about:blank']) {
      const h = createHarness()

      const tab = await h.createManagedTab(url)

      expect(h.createProps).toEqual([{ url: 'about:blank' }])
      expect(h.updateProps).toEqual([])
      expect(h.events).toEqual(['create:about:blank:active=default', 'attach:7', 'network:7'])
      expect(h.removed).toEqual([])
      expect(tab?.id).toBe(7)
    }
  })

  test('closes the created tab when attach or network setup fails', async () => {
    for (const options of [{ failAttach: true }, { failEnable: true }]) {
      const h = createHarness(options)

      await expect(h.createManagedTab('https://example.com')).rejects.toThrow(/failed/)

      expect(h.removed).toEqual([[7]])
      expect(h.events.at(-1)).toBe('remove:7')
    }
  })

  test('closes the created tab when activation fails', async () => {
    const h = createHarness({ failActivate: true })

    await expect(h.createManagedTab('https://example.com')).rejects.toThrow('activate failed')

    expect(h.removed).toEqual([[7]])
  })

  test('returns the create result unchanged when no tab id was produced', async () => {
    const h = createHarness({ created: undefined })

    expect(await h.createManagedTab('https://example.com')).toBeUndefined()
    expect(h.createProps).toHaveLength(1)
    expect(h.events).toEqual(['create:https://example.com:active=false'])
  })

  test('treats whitespace-only URLs as blank creation', async () => {
    const h = createHarness()

    await h.createManagedTab('   ')

    expect(h.createProps).toEqual([{ url: 'about:blank' }])
    expect(h.updateProps).toEqual([])
  })
})
