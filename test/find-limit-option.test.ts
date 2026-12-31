import { describe, expect, test } from 'bun:test'
import { parseFindArgs } from '../src/cli/parse.js'
import { validateCommandArgs } from '../src/core/command-spec.js'
import { lazyValue } from '../extension/background/lazy.js'
import { createFindCommandHandler } from '../extension/background/handlers/find.js'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'
import { stub } from './test-doubles.js'
import type { PageInputDomain, PageObserveDomain } from '../extension/background/command-domains.js'
import type {
  FindSemanticTargetOptions,
  SemanticTargetResult,
} from '../extension/background/page-observe-find.js'
import type { CommandArgs, FrameSelector, TabInput } from '../extension/background/types.js'

describe('find --limit CLI option', () => {
  test('maps --limit to candidates and drops the limit field', () => {
    const args = parseFindArgs(['text', 'kw', 'locate', '--limit', '5'])

    expect(args).toEqual({
      strategy: 'text',
      query: 'kw',
      exact: false,
      candidates: 5,
      action: 'locate',
    })
    expect('limit' in args).toBe(false)
  })

  test('routes --limit to the extension as candidates', async () => {
    const result = await runCli(['find', 'text', 'kw', 'locate', '--limit', '5'])

    expect(result.exitCode).toBe(0)
    expect(result.fetchCalls).toHaveLength(1)
    expect(result.fetchCalls[0]!.body).toEqual({
      command: 'find',
      args: {
        strategy: 'text',
        query: 'kw',
        exact: false,
        candidates: 5,
        action: 'locate',
      },
    })
  })

  test('rejects --limit combined with --candidates even with the same value', async () => {
    const result = await runCli([
      'find',
      'text',
      'kw',
      'locate',
      '--limit',
      '5',
      '--candidates',
      '5',
    ])

    expect(result.exitCode).toBe(1)
    expect(cliErrorPayload(result.stdout).error.message).toContain(
      '--limit cannot be combined with --candidates',
    )
  })

  test('rejects --limit with --position and non-locate actions', async () => {
    const withPosition = await runCli([
      'find',
      'text',
      'kw',
      'locate',
      '--limit',
      '5',
      '--position',
      'last',
    ])
    expect(withPosition.exitCode).toBe(1)
    expect(cliErrorPayload(withPosition.stdout).error.message).toContain(
      '--limit cannot be combined with --position',
    )

    const nonLocate = await runCli(['find', 'text', 'kw', 'click', '--limit', '5'])
    expect(nonLocate.exitCode).toBe(1)
    expect(cliErrorPayload(nonLocate.stdout).error.message).toContain(
      '--limit only supports the locate action',
    )
  })

  test('rejects non-positive or non-integer --limit values', () => {
    expect(() => parseFindArgs(['text', 'kw', 'locate', '--limit', '0'])).toThrow(
      'limit must be a positive integer',
    )
    expect(() => parseFindArgs(['text', 'kw', 'locate', '--limit', '1.5'])).toThrow(
      'limit must be a positive integer',
    )
    expect(() => parseFindArgs(['text', 'kw', 'locate', '--limit', 'x'])).toThrow(
      'limit must be a positive integer',
    )
    expect(() => parseFindArgs(['text', 'kw', 'locate', '--limit'])).toThrow('missing limit value')
  })
})

describe('find limit protocol validation', () => {
  test('accepts a positive integer limit and passes it through', () => {
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 5 }),
    ).not.toThrow()
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 5, action: 'locate' }),
    ).not.toThrow()
  })

  test('rejects invalid limit values', () => {
    expect(() => validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 0 })).toThrow(
      'limit must be a positive integer',
    )
    expect(() => validateCommandArgs('find', { strategy: 'text', query: 'x', limit: -1 })).toThrow(
      'limit must be a non-negative integer',
    )
    expect(() => validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 1.5 })).toThrow(
      'limit must be a non-negative integer',
    )
    expect(() => validateCommandArgs('find', { strategy: 'text', query: 'x', limit: '5' })).toThrow(
      'limit must be a finite number',
    )
  })

  test('rejects limit conflicts with candidates, position, and non-locate actions', () => {
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 5, candidates: 5 }),
    ).toThrow('candidates cannot be combined with limit')
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 5, position: 'last' }),
    ).toThrow('limit cannot be combined with position')
    expect(() =>
      validateCommandArgs('find', { strategy: 'text', query: 'x', limit: 5, action: 'click' }),
    ).toThrow('limit only supports the locate action')
  })
})

describe('find handler limit fallback', () => {
  function createFindLimitHarness() {
    const calls: FindSemanticTargetOptions[] = []
    const pageObserve = lazyValue(
      stub<PageObserveDomain>({
        findSemanticTarget: async (
          _tabId: TabInput,
          options: FindSemanticTargetOptions,
          _frameSelector: FrameSelector,
        ) => {
          calls.push(options)
          return {
            found: true,
            pageEpoch: 1,
            candidates: [{ ref: '@e1#p1', tag: 'button', role: 'button', name: '确定' }],
          } satisfies SemanticTargetResult
        },
      }),
    )
    const pageInput = lazyValue(stub<PageInputDomain>({}))
    const handler = createFindCommandHandler({ pageInput, pageObserve })
    return { run: (args: CommandArgs) => handler(1, args, null), calls }
  }

  test('falls back to args.limit when candidates is absent', async () => {
    const h = createFindLimitHarness()

    const result = await h.run({ strategy: 'text', query: 'x', action: 'locate', limit: 5 })

    expect(h.calls[0]?.candidates).toBe(5)
    expect(result).toMatchObject({ found: true })
  })

  test('prefers candidates over limit when both are present', async () => {
    const h = createFindLimitHarness()

    await h.run({ strategy: 'text', query: 'x', action: 'locate', candidates: 2, limit: 5 })

    expect(h.calls[0]?.candidates).toBe(2)
  })
})
