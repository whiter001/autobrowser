import { describe, expect, test } from 'bun:test'
import { cliErrorPayload, runCli } from './command-line-test-utils.js'

describe('cdp domain guard CLI', () => {
  test('maps --allow-domain-disable to allowDomainDisable args', async () => {
    const trailing = await runCli(['cdp', 'Runtime.disable', '--allow-domain-disable'])
    expect(trailing.exitCode).toBe(0)
    expect(trailing.fetchCalls[0]!.body).toEqual({
      command: 'cdp',
      args: { method: 'Runtime.disable', params: {}, allowDomainDisable: true },
    })

    const flaggedParams = await runCli([
      'cdp',
      'Runtime.disable',
      '--params',
      '{}',
      '--allow-domain-disable',
    ])
    expect(flaggedParams.exitCode).toBe(0)
    expect(flaggedParams.fetchCalls[0]!.body?.args).toEqual({
      method: 'Runtime.disable',
      params: {},
      allowDomainDisable: true,
    })
  })

  test('rejects blocked disable methods before sending without opt-out', async () => {
    const result = await runCli(['cdp', 'Runtime.disable'])
    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
    const error = cliErrorPayload(result.stdout).error
    expect(error.code).toBe('INVALID_COMMAND_ARGS')
    expect(error.message).toContain('Runtime.disable')
    expect(error.message).toContain('allowDomainDisable')
  })

  test('does not treat --allow-domain-disable after -- as a flag', async () => {
    const result = await runCli(['cdp', 'Runtime.disable', '--', '--allow-domain-disable'])
    expect(result.exitCode).toBe(1)
    expect(result.fetchCalls).toHaveLength(0)
  })
})
