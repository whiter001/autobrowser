import {
  classifyCommandConnectionError,
  COMMAND_EXECUTION_UNKNOWN,
} from '../core/command-outcome.js'
import { normalizeErrorEnvelope } from '../core/error-envelope.js'
import type { CommandResponse } from './client.js'

export { classifyCommandConnectionError }

export interface ConnectionTarget {
  token: string
  relayPort: number
  ipcPort: number
}

export function getLocalControlBaseUrl(ipcPort: number): string {
  return `http://127.0.0.1:${ipcPort}`
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

export function targetsLocalControlServer(baseUrl: string, ipcPort: number): boolean {
  try {
    const url = new URL(baseUrl)
    const port = Number(url.port || (url.protocol === 'https:' ? '443' : '80'))

    return url.protocol === 'http:' && isLoopbackHostname(url.hostname) && port === ipcPort
  } catch {
    return false
  }
}

export function isServerConnectionError(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : error).toLowerCase()

  return (
    message.includes('unable to connect') ||
    message.includes('status unavailable') ||
    message.includes('failed to fetch') ||
    message.includes('fetch failed') ||
    message.includes('network error') ||
    message.includes('econnrefused') ||
    message.includes('connection refused') ||
    message.includes('econnreset')
  )
}

/** 不确定执行结果时的稳定报错：不重试，并指明先查命令状态与页面再决定是否重来。 */
export function buildCommandExecutionUnknownResponse(
  command: string,
  originalMessage: string,
): CommandResponse {
  const message =
    `autobrowser lost the connection to the control server while sending "${command}"; ` +
    'the command may already have run in the browser, so it was not retried automatically.\n' +
    'Inspect the current page first (for example `autobrowser snapshot` or `autobrowser status`), ' +
    'then decide whether running the command again is safe.'

  const envelope = normalizeErrorEnvelope(
    {
      message,
      code: COMMAND_EXECUTION_UNKNOWN,
      details: { command, originalMessage },
      suggestedAction:
        "Run 'autobrowser command list' (or 'autobrowser command status <id>') to check whether the command is still pending, then 'autobrowser status' and 'autobrowser snapshot' to inspect the browser before retrying. Do not blindly replay side-effecting commands such as click, fill, goto or form submissions.",
    },
    { fallbackCode: COMMAND_EXECUTION_UNKNOWN, fillSuggestedAction: false },
  )

  return {
    ok: false,
    error: {
      message: envelope.message,
      code: envelope.code,
      ...(envelope.details !== undefined ? { details: envelope.details } : {}),
      ...(envelope.suggestedAction !== undefined
        ? { suggestedAction: envelope.suggestedAction }
        : {}),
    },
  }
}

export interface ConnectionRecoveryHints {
  localTarget: boolean
  serverStartAttempted: boolean
  serverStarted: boolean
  connectPageAttempted: boolean
  connectPageOpened: boolean
}

export function createConnectionRecoveryHints(localTarget: boolean): ConnectionRecoveryHints {
  return {
    localTarget,
    serverStartAttempted: false,
    serverStarted: false,
    connectPageAttempted: false,
    connectPageOpened: false,
  }
}

export function formatConnectionRecoveryMessage(
  baseUrl: string,
  originalMessage: string,
  options: {
    problem: 'server-unreachable' | 'extension-disconnected'
    recoveryHints: ConnectionRecoveryHints
  },
): string {
  const lines: string[] = []
  const { recoveryHints } = options

  if (options.problem === 'server-unreachable') {
    lines.push(
      recoveryHints.localTarget
        ? `autobrowser could not reach its local control server at ${baseUrl}.`
        : `autobrowser could not reach its configured control server at ${baseUrl}.`,
    )
  } else {
    lines.push('autobrowser is not connected to a browser yet.')
  }

  lines.push('Recovery status:')

  if (recoveryHints.localTarget) {
    if (recoveryHints.serverStartAttempted) {
      lines.push(
        recoveryHints.serverStarted
          ? '- The local autobrowser server was started automatically.'
          : '- autobrowser tried to start the local server automatically, but it did not become ready.',
      )
    } else if (options.problem === 'server-unreachable') {
      lines.push('- The local autobrowser server did not respond.')
    }
  } else if (options.problem === 'server-unreachable') {
    lines.push('- The configured remote autobrowser server was not auto-started.')
  }

  if (recoveryHints.connectPageAttempted || recoveryHints.connectPageOpened) {
    lines.push(
      recoveryHints.connectPageOpened
        ? '- autobrowser opened the connect page automatically.'
        : '- autobrowser tried to open the connect page automatically, but that failed.',
    )
  }

  lines.push('Next steps:')

  let step = 1

  if (!recoveryHints.localTarget) {
    lines.push(`${step}. Make sure the autobrowser server at ${baseUrl} is reachable.`)
    step += 1
  }

  if (recoveryHints.connectPageOpened) {
    lines.push(`${step}. Complete the connect page that autobrowser opened automatically.`)
  } else {
    lines.push(`${step}. Run \`autobrowser connect\` if the connect page is not already open.`)
  }
  step += 1

  lines.push(
    `${step}. Keep Chrome or Edge running with the autobrowser extension installed and enabled.`,
  )
  step += 1

  lines.push(`${step}. Wait for \`autobrowser status\` to show \`extension: connected\`.`)
  step += 1

  lines.push(`${step}. Retry the original command.`)
  lines.push(`Original error: ${originalMessage}`)

  return lines.join('\n')
}
