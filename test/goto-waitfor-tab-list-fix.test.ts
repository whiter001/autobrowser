import { describe, expect, test } from 'bun:test'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { createToolError } from '../src/core/tool-error.js'
import { presentCommandResult } from '../src/cli/response-presenters.js'
import { createNavigationCommandHandlers } from '../extension/background/handlers/navigation.js'
import { createWaitHandler } from '../extension/background/handlers/wait.js'
import type { CommandRunScope } from '../extension/background/command-router-context.js'
import type { PageInputDomain, PageObserveDomain } from '../extension/background/command-domains.js'
import { createMinimalRouter } from './fixtures/minimal-router.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'

interface CapturedArgsError {
  code?: string
  message: string
  details?: Record<string, unknown>
}

function captureValidationError(command: string, args: unknown): CapturedArgsError {
  try {
    validateCommandArgs(command, args)
  } catch (error) {
    return error as CapturedArgsError
  }
  throw new Error(`expected validateCommandArgs(${command}) to throw`)
}

interface NavigationErrorShape {
  code?: string
  message: string
  details?: Record<string, unknown>
  suggestedAction?: string
}

async function catchNavigationError(promise: Promise<unknown>): Promise<NavigationErrorShape> {
  try {
    await promise
  } catch (error) {
    return error as NavigationErrorShape
  }
  throw new Error('expected the navigation to fail')
}

type NavigationResult = Record<string, unknown>

const completedNavigation: NavigationResult = {
  tabId: 1,
  url: 'https://example.com/search',
  requestedUrl: 'https://example.com/search',
  outcome: 'completed',
  phase: 'settle',
  committed: true,
  settled: true,
  observedUrl: 'https://example.com/search',
  observedTitle: 'Example Domain - Search',
}

function createNavigationHarness(
  options: {
    navigationResult?: NavigationResult
    waitOutcome?: 'success' | 'timeout' | 'other-error'
  } = {},
) {
  const waitCalls: Array<Record<string, unknown>> = []
  const waitTextCalls: Array<{ text: string; timeout: number }> = []
  const navigationResult = options.navigationResult ?? completedNavigation
  const pageObserve = stub<PageObserveDomain>({
    waitForText: async (_tabId: unknown, text: string, timeout = 0) => {
      waitTextCalls.push({ text, timeout })
      if (options.waitOutcome === 'timeout') {
        throw createToolError('WAIT_NOT_CONFIRMED', `wait text timeout: ${text}`, {
          details: { timeoutMs: timeout },
        })
      }
      if (options.waitOutcome === 'other-error') {
        throw createToolError('INVALID_COMMAND_ARGS', 'wait text requires --text <text>')
      }
      return { waited: true, condition: 'text', text }
    },
  })
  const pageInput = stub<PageInputDomain>({
    navigateTo: async () => navigationResult,
  })
  const realWait = createWaitHandler({ pageObserve })
  const wait: typeof realWait = async (...params) => {
    waitCalls.push(params[1])
    return await realWait(...params)
  }
  const { handleNavigate } = createNavigationCommandHandlers({ pageInput, pageObserve, wait })
  return { handleNavigate, waitCalls, waitTextCalls, navigationResult }
}

function gotoScope(args: Record<string, unknown>): CommandRunScope {
  return stub<CommandRunScope>({
    command: 'goto',
    args,
    url: 'https://example.com/search',
    tabId: 1,
    frameSelector: 'top',
  })
}

describe('goto/open --wait-for text protocol validation', () => {
  test('accepts text for goto/open and requires a non-empty text when waitFor is text', () => {
    for (const command of ['goto', 'open']) {
      expect(() =>
        validateCommandArgs(command, {
          url: 'https://example.com',
          waitFor: 'text',
          text: 'Search results',
        }),
      ).not.toThrow()

      const missing = captureValidationError(command, {
        url: 'https://example.com',
        waitFor: 'text',
      })
      expect(missing.message).toContain('text must be a non-empty string when waitFor is text')
      expect(missing.details).toMatchObject({ field: 'text' })

      const invalidType = captureValidationError(command, {
        url: 'https://example.com',
        waitFor: 'load',
      })
      expect(invalidType.message).toContain('waitFor must be url, selector or text')
    }
  })
})

describe('goto/open --wait-for text CLI', () => {
  test('sends waitFor text with the text field and verifies the wait proof', async () => {
    const payload = {
      ok: true,
      result: { wait: { type: 'text', value: 'Search results', completed: true } },
    }
    const gotoResult = await runCli(
      ['goto', 'https://example.com/search', '--wait-for', 'text', 'Search results'],
      payload,
    )
    expect(gotoResult.exitCode).toBe(0)
    expect(gotoResult.fetchCalls.map((call) => call.body)).toEqual([
      {
        command: 'goto',
        args: { url: 'https://example.com/search', waitFor: 'text', text: 'Search results' },
      },
    ])

    const openResult = await runCli(
      ['open', 'https://example.com/search', '--wait-for', 'text', 'Search results'],
      payload,
    )
    expect(openResult.exitCode).toBe(0)
    expect(openResult.fetchCalls[0]!.body).toEqual({
      command: 'goto',
      args: { url: 'https://example.com/search', waitFor: 'text', text: 'Search results' },
    })
  })

  test('rejects an unconfirmed text wait proof with a non-reload hint', async () => {
    const result = await runCli(
      ['goto', 'https://example.com/search', '--wait-for', 'text', 'Search results'],
      { ok: true, result: { wait: { type: 'text', value: 'something else', completed: true } } },
    )

    expect(result.exitCode).toBe(1)
    const error = cliErrorPayload(result.stdout).error
    expect(error.code).toBe('WAIT_NOT_CONFIRMED')
    expect(error.message).toContain('may already have completed')
    expect(error.message).toContain('before re-sending goto')
  })

  test('rejects an unsupported wait-for type and a missing text value', async () => {
    const invalidType = await runCli([
      'goto',
      'https://example.com',
      '--wait-for',
      'role',
      'button',
    ])
    expect(invalidType.exitCode).toBe(1)
    expect(invalidType.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(invalidType.stdout).error.message).toContain(
      '--wait-for must be url, selector or text',
    )

    const missing = await runCli(['goto', 'https://example.com', '--wait-for', 'text'])
    expect(missing.exitCode).toBe(1)
    expect(missing.fetchCalls).toHaveLength(0)
    expect(cliErrorPayload(missing.stdout).error.message).toContain('missing --wait-for text value')
  })
})

describe('goto --wait-for text extension handler', () => {
  test('waits for text with {type:text,text,timeout} and returns the wait proof', async () => {
    const harness = createNavigationHarness()

    const result = await harness.handleNavigate(
      gotoScope({
        url: 'https://example.com/search',
        waitFor: 'text',
        text: 'Search results',
        timeoutMs: 4321,
      }),
    )

    expect(harness.waitCalls).toEqual([{ type: 'text', text: 'Search results', timeout: 4321 }])
    expect(harness.waitTextCalls).toEqual([{ text: 'Search results', timeout: 4321 }])
    expect(result).toMatchObject({
      outcome: 'completed',
      wait: {
        type: 'text',
        value: 'Search results',
        completed: true,
        condition: 'text',
        text: 'Search results',
      },
    })
  })

  test('explains a committed navigation when the wait condition times out', async () => {
    const harness = createNavigationHarness({ waitOutcome: 'timeout' })

    const error = await catchNavigationError(
      harness.handleNavigate(
        gotoScope({
          url: 'https://example.com/search',
          waitFor: 'text',
          text: 'Search results',
          timeoutMs: 5000,
        }),
      ),
    )

    expect(error.code).toBe('WAIT_NOT_CONFIRMED')
    expect(error.message).toContain('the navigation committed and the page returned')
    expect(error.message).toContain(
      '--wait-for text "Search results" was not satisfied within 5000ms',
    )
    expect(error.message).toContain('wait text timeout: Search results')
    expect(error.message).toContain('do not re-run goto/reload blindly')
    expect(error.details).toMatchObject({
      navigationCommitted: true,
      navigationOutcome: 'completed',
      navigationCompleted: true,
      observedUrl: 'https://example.com/search',
      observedTitle: 'Example Domain - Search',
      waitType: 'text',
      waitValue: 'Search results',
      timeoutMs: 5000,
    })
    const details = error.details as {
      result: { navigationResult: unknown; wait: unknown }
    }
    expect(details.result.navigationResult).toEqual(harness.navigationResult)
    expect(details.result.wait).toEqual({
      type: 'text',
      value: 'Search results',
      completed: false,
    })
    expect(error.suggestedAction).toContain('observedUrl')
    expect(error.suggestedAction).toContain('wait for a different condition')
  })

  test('does not claim a commit when the navigation result is only partial', async () => {
    const harness = createNavigationHarness({
      navigationResult: {
        tabId: 1,
        url: 'https://example.com/search',
        requestedUrl: 'https://example.com/search',
        outcome: 'partial',
        phase: 'commit',
        committed: false,
        settled: false,
        observedUrl: 'https://old.example/',
        observedTitle: 'Old page',
        settleReason: 'navigation never committed',
      },
      waitOutcome: 'timeout',
    })

    const error = await catchNavigationError(
      harness.handleNavigate(
        gotoScope({
          url: 'https://example.com/search',
          waitFor: 'text',
          text: 'Search results',
          timeoutMs: 2000,
        }),
      ),
    )

    expect(error.code).toBe('WAIT_NOT_CONFIRMED')
    expect(error.message).toContain('was dispatched but has not committed yet')
    expect(error.details).toMatchObject({
      navigationCommitted: false,
      navigationOutcome: 'partial',
      navigationCompleted: false,
      observedUrl: 'https://old.example/',
      observedTitle: 'Old page',
      waitType: 'text',
      waitValue: 'Search results',
    })
  })

  test('keeps the original error shape for non-wait failures', async () => {
    const harness = createNavigationHarness({ waitOutcome: 'other-error' })

    const error = await catchNavigationError(
      harness.handleNavigate(
        gotoScope({ url: 'https://example.com/search', waitFor: 'text', text: 'Search results' }),
      ),
    )

    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.message).toBe('wait text requires --text <text>')
    expect(error.details).not.toHaveProperty('navigationCommitted')
    expect(error.details).toHaveProperty('result')
  })
})

describe('tab list attachNote', () => {
  function summaryTab(id: number, url: string) {
    return {
      id,
      handle: `t${id}`,
      title: `tab ${id}`,
      url,
      active: false,
      pinned: false,
      status: 'complete' as const,
      windowId: 1,
    }
  }

  function tabIdFromInput(input: unknown): number {
    if (typeof input === 'number') return input
    const match = /^t(\d+)$/.exec(String(input || ''))
    return match ? Number(match[1]) : 1
  }

  test('explains ownership and restricted URLs for non-attachable tabs only', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [
        summaryTab(1, 'https://a.example'),
        summaryTab(2, 'https://b.example'),
        summaryTab(3, 'chrome://extensions'),
      ],
    })

    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1', readonly: true },
    })
    const result = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<Record<string, unknown>>
    }

    expect(result.tabs[0]).toMatchObject({
      handle: 't1',
      workspace: 'ai-a',
      attachment: 'readonly',
      attachable: false,
      attachNote: expect.stringContaining('Attached to workspace ai-a'),
    })
    expect(result.tabs[0]!.attachNote).toContain('TAB_BUSY')

    expect(result.tabs[1]).toMatchObject({
      handle: 't2',
      workspace: null,
      attachment: null,
      attachable: true,
    })
    expect(result.tabs[1]).not.toHaveProperty('attachNote')

    expect(result.tabs[2]).toMatchObject({
      handle: 't3',
      workspace: null,
      attachment: null,
      attachable: false,
    })
    expect(result.tabs[2]!.attachNote).toContain('Not an auto-attachable page')
    expect(result.tabs[2]!.attachNote).toContain('chrome://')
  })

  test('concise projection keeps attachNote only when present', () => {
    const projected = presentCommandResult(
      'tab.list',
      {
        tabs: [
          {
            handle: 't1',
            url: 'https://a.example',
            workspace: 'ai-a',
            attachment: 'owned',
            attachable: false,
            attachNote: 'Attached to workspace ai-a; other workspaces cannot attach (TAB_BUSY).',
          },
          {
            handle: 't2',
            url: 'https://b.example',
            workspace: null,
            attachment: null,
            attachable: true,
          },
        ],
      },
      'concise',
    ) as { tabs: Array<Record<string, unknown>> }

    expect(projected.tabs[0]).toMatchObject({
      handle: 't1',
      attachable: false,
      attachNote: expect.stringContaining('TAB_BUSY'),
    })
    expect(projected.tabs[1]).not.toHaveProperty('attachNote')
  })

  test('marks tabs owned by the caller workspace with ownedByYou and a direct-use attachNote', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [
        summaryTab(1, 'https://a.example'),
        summaryTab(2, 'https://b.example'),
        summaryTab(3, 'chrome://extensions'),
      ],
    })

    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })

    const own = (await router.handleCommand({
      command: 'tab.list',
      args: { workspace: 'ai-a' },
    })) as { tabs: Array<Record<string, unknown>> }
    expect(own.tabs[0]).toMatchObject({
      handle: 't1',
      workspace: 'ai-a',
      attachment: 'owned',
      attachable: false,
      ownedByYou: true,
    })
    // attachable:false 只说明它不是“未归属空闲候选”，attachNote 必须明确它属于调用方且可直接用
    expect(own.tabs[0]!.attachNote).toContain('Owned by your current workspace (ai-a)')
    expect(own.tabs[0]!.attachNote).toContain('--tab <handle>')
    expect(own.tabs[0]!.attachNote).toContain('Other workspaces get TAB_BUSY')
    expect(own.tabs[0]!.attachNote).not.toContain('Attached to workspace')

    // 其他调用方看到的仍是原有占用提示，不输出 ownedByYou
    const other = (await router.handleCommand({
      command: 'tab.list',
      args: { workspace: 'ai-b' },
    })) as { tabs: Array<Record<string, unknown>> }
    expect(other.tabs[0]).toMatchObject({ handle: 't1', workspace: 'ai-a', attachable: false })
    expect(other.tabs[0]).not.toHaveProperty('ownedByYou')
    expect(other.tabs[0]!.attachNote).toBe(
      'Attached to workspace ai-a; other workspaces cannot attach (TAB_BUSY). Use tab new or pick an attachable:true tab, or ask the owner to run workspace release.',
    )

    // 未归属空闲标签和受限 URL 都不受 ownedByYou 影响
    expect(own.tabs[1]).toMatchObject({ handle: 't2', attachable: true })
    expect(own.tabs[1]).not.toHaveProperty('ownedByYou')
    expect(own.tabs[1]).not.toHaveProperty('attachNote')
    expect(own.tabs[2]).toMatchObject({ handle: 't3', attachable: false })
    expect(own.tabs[2]).not.toHaveProperty('ownedByYou')
    expect(own.tabs[2]!.attachNote).toContain('Not an auto-attachable page')
  })

  test('tab list without a caller workspace keeps the legacy attachNote and omits ownedByYou', async () => {
    const { router } = createMinimalRouter({
      getTargetTab: async (input) => ({ id: tabIdFromInput(input) }),
      listTabs: async () => [summaryTab(1, 'https://a.example')],
    })

    await router.handleCommand({
      command: 'tab.attach',
      args: { workspace: 'ai-a', handle: 't1' },
    })

    const result = (await router.handleCommand({ command: 'tab.list', args: {} })) as {
      tabs: Array<Record<string, unknown>>
    }
    expect(result.tabs[0]).not.toHaveProperty('ownedByYou')
    expect(result.tabs[0]!.attachNote).toBe(
      'Attached to workspace ai-a; other workspaces cannot attach (TAB_BUSY). Use tab new or pick an attachable:true tab, or ask the owner to run workspace release.',
    )
  })

  test('concise projection keeps ownedByYou only when present', () => {
    const projected = presentCommandResult(
      'tab.list',
      {
        tabs: [
          {
            handle: 't1',
            url: 'https://a.example',
            workspace: 'ai-a',
            attachment: 'owned',
            attachable: false,
            ownedByYou: true,
            attachNote:
              'Owned by your current workspace (ai-a); pass --tab <handle> on page commands directly or run tab attach to set it as default target. Other workspaces get TAB_BUSY.',
          },
          {
            handle: 't2',
            url: 'https://b.example',
            workspace: 'ai-a',
            attachment: 'owned',
            attachable: false,
            attachNote: 'Attached to workspace ai-a; other workspaces cannot attach (TAB_BUSY).',
          },
        ],
      },
      'concise',
    ) as { tabs: Array<Record<string, unknown>> }

    expect(projected.tabs[0]).toMatchObject({
      handle: 't1',
      ownedByYou: true,
      attachNote: expect.stringContaining('Owned by your current workspace'),
    })
    expect(projected.tabs[1]).not.toHaveProperty('ownedByYou')
  })
})
