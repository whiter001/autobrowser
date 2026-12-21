import { withDiagnosePointer } from '../core/diagnose.js'
import { normalizeErrorEnvelope, type ErrorEnvelope } from '../core/error-envelope.js'
import { isRecord } from '../core/record.js'
import { ResponseTransferError } from '../core/response-transfer.js'
import type { ResponseAssembler } from '../core/response-transfer.js'
import type { PlaywrightTransportHub } from './playwright-transport.js'
import type { ExtensionConnection } from './runtime-connection.js'
import type { RuntimeTransfer } from './runtime-transfer.js'
import type {
  ErrorWithCode,
  PendingRequest,
  RuntimeState,
  Snapshot,
  TabInfo,
} from './runtime-types.js'
import { normalizePageEpochs } from './runtime-state.js'

/**
 * 扩展消息事件处理：hello / state / heartbeat / 文件与大响应传输 / Playwright 通道 / 命令响应。
 *
 * 消息路由本身不持有状态，所有共享状态由 createRuntime 注入同一份引用；
 * 扩展失败响应在这里统一还原成带 diagnose 指针的 Error。
 */

/** 扩展侧错误响应 → 统一封套（与 CLI / 扩展共用 core 的推导规则）。 */
export function buildExtensionErrorEnvelope(errorPayload: unknown): ErrorEnvelope {
  return normalizeErrorEnvelope(errorPayload, {
    fallbackCode: 'EXTENSION_ERROR',
    fallbackMessage: 'extension command failed',
    fallbackOnEmptyMessage: true,
  })
}

interface ExtensionMessage {
  type?: string
  capabilities?: unknown
  runId?: string
  method?: string
  params?: unknown
  tabs?: TabInfo[]
  activeTabId?: number
  targetTabId?: number | null
  pageEpochs?: Record<string, unknown>
  id?: string
  ok?: boolean
  error?: {
    message?: string
    code?: string
    retryable?: boolean
    details?: unknown
    suggestedAction?: string
  }
  result?: unknown
  sentAt?: string
}

export interface RuntimeMessageDeps {
  runtime: RuntimeState
  snapshot: Snapshot
  pendingRequests: Map<string, PendingRequest>
  responseAssembler: ResponseAssembler
  connection: ExtensionConnection
  transfer: RuntimeTransfer
  playwrightTransports: PlaywrightTransportHub
  applyTabs: (tabs: TabInfo[]) => void
  schedulePersist: () => void
  setError: (message: string) => void
  releasePendingRequest: (id: string, timer?: ReturnType<typeof setTimeout>) => void
}

export function createExtensionMessageHandler(deps: RuntimeMessageDeps): {
  handleExtensionMessage: (rawMessage: unknown) => void
} {
  const {
    runtime,
    snapshot,
    pendingRequests,
    responseAssembler,
    connection,
    transfer,
    playwrightTransports,
  } = deps

  function handleExtensionMessage(rawMessage: unknown): void {
    let message: ExtensionMessage
    try {
      message =
        typeof rawMessage === 'string' ? JSON.parse(rawMessage) : (rawMessage as ExtensionMessage)
    } catch {
      deps.setError('received invalid JSON from extension')
      return
    }

    if (message?.type === 'extension.hello') {
      const capabilities = message.capabilities
      runtime.extensionCapabilities =
        isRecord(capabilities) && capabilities.playwrightRun === 1 ? { playwrightRun: 1 } : {}
      return
    }

    if (message?.type === 'state') {
      if (Array.isArray(message.tabs)) {
        deps.applyTabs(message.tabs)
      }

      if (message.activeTabId !== undefined) {
        snapshot.activeTabId = message.activeTabId
      }

      if (message.targetTabId !== undefined) {
        snapshot.targetTabId = message.targetTabId ?? null
      }

      if (message.pageEpochs !== undefined) {
        snapshot.pageEpochs = normalizePageEpochs(message.pageEpochs)
      }

      // 一次 state 消息统一落盘一次（含只有 activeTabId/targetTabId/pageEpochs 的消息）。
      deps.schedulePersist()

      return
    }

    if (message?.type === 'heartbeat') {
      connection.handleHeartbeat(message.sentAt)
      return
    }

    if (message?.type === 'file.upload') {
      // 文件上传登记必须先于 HTTP 分段到达，否则 relay 无从知道该写到哪里
      transfer.handleFileUploadRegistration(message as Record<string, unknown>)
      return
    }

    if (playwrightTransports.handleMessage(message)) return

    if (typeof message?.id !== 'string') return
    const pending = pendingRequests.get(message.id)
    if (!pending) return

    if (message.type === 'response.upload') {
      transfer.handleResponseUploadRegistration(message.id, message as Record<string, unknown>)
      return
    }

    if (typeof message.type === 'string' && message.type.startsWith('response.')) {
      try {
        const response = responseAssembler.accept(message as Record<string, unknown>)
        if (response) handleExtensionMessage(response)
      } catch (error) {
        transfer.rejectTransfer(message.id, error as Error, 'invalid response transfer')
      }
      return
    }
    if (message.type !== 'response') return

    deps.releasePendingRequest(message.id, pending.timer)
    if (typeof message.ok !== 'boolean' || (message.ok === false && !isRecord(message.error))) {
      pending.reject(new ResponseTransferError('Invalid response envelope'))
      return
    }

    if (message.ok === false) {
      const envelope = buildExtensionErrorEnvelope(message.error)
      const error = new Error(envelope.message) as ErrorWithCode
      error.code = envelope.code
      error.retryable = envelope.retryable
      // 失败详情里带上 diagnose 指针：拿到 id 就能查当时的现场，不必重新复现。
      error.details = withDiagnosePointer(envelope.details || null, {
        commandId: message.id,
        code: error.code,
        command: pending.command,
      })
      // 扩展侧没写建议时用错误码表兜底：漏设建议会让 agent 只看到一句报错
      if (envelope.suggestedAction !== undefined) error.suggestedAction = envelope.suggestedAction
      pending.reject(error)
      return
    }

    // download 的落盘路径由 relay 决定，扩展只负责取字节
    pending.resolve(
      pending.command === 'download' && pending.outputPath && isRecord(message.result)
        ? { ...message.result, path: pending.outputPath }
        : message.result,
    )
  }

  return { handleExtensionMessage }
}
