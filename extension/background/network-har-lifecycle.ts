import type {
  ExtensionState,
  GetTargetTab,
  NetworkRequestRecord,
  SendDebuggerCommand,
  TabInput,
} from './types.js'
import { compareHarRecords } from '../../src/core/har.js'
import { buildHar } from './network-har.js'
import {
  DEFAULT_HAR_MAX_BODY_BYTES,
  DEFAULT_HAR_MAX_REQUESTS,
  normalizeCheckpointRecovery,
} from './network-capture.js'
import type { HarCheckpointRecovery, createHarCaptureController } from './network-capture.js'
import type { createBodyFetcher } from './network-body.js'
import { evictedRequests } from './network-records.js'
import { NETWORK_ENABLE_PARAMS } from './network-enable-params.js'
import { createCodedError } from './errors.js'

export interface HarLifecycleDependencies {
  state: ExtensionState
  getTargetTab: GetTargetTab
  sendDebuggerCommand: SendDebuggerCommand
  captureController: ReturnType<typeof createHarCaptureController>
  bodyFetcher: ReturnType<typeof createBodyFetcher>
}

export function createHarLifecycleController({
  state,
  getTargetTab,
  sendDebuggerCommand,
  captureController,
  bodyFetcher,
}: HarLifecycleDependencies): {
  startHar: (
    tabId: TabInput,
    options?: {
      maxRequests?: number | null
      maxBodyBytes?: number | null
      includePattern?: string
      excludePattern?: string
    },
  ) => Promise<Record<string, unknown>>
  stopHar: (options?: {
    captureId?: string
    includeUrls?: boolean
  }) => Promise<Record<string, unknown>>
  getHarStatus: () => Promise<Record<string, unknown>>
  recoverHar: () => Promise<Record<string, unknown>>
} {
  // 不同 tab 的命令队列彼此独立，HAR start 需要在这里全局串行，避免检查后互相覆盖。
  let harStartTail: Promise<void> = Promise.resolve()

  async function startHar(
    tabId: TabInput,
    options: {
      maxRequests?: number | null
      maxBodyBytes?: number | null
      includePattern?: string
      excludePattern?: string
    } = {},
  ): Promise<Record<string, unknown>> {
    let releaseStart!: () => void
    const previousStart = harStartTail
    harStartTail = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    try {
      await previousStart
      // busy 检查必须位于任何副作用之前；锁保证检查后到 capture 发布前不会被另一 tab 插队。
      const activeCapture = captureController.getCapture()
      if (state.network.harRecording && activeCapture) {
        const activeCaptureId = captureController.getCaptureId(activeCapture)
        throw createCodedError(
          activeCaptureId
            ? `HAR capture is already active (captureId: ${activeCaptureId})`
            : 'HAR capture is already active',
          'HAR_CAPTURE_BUSY',
          {
            details: {
              captureId: activeCaptureId,
              captureTabId: activeCapture.tabId ?? null,
            },
            suggestedAction: activeCaptureId
              ? `Wait for the capture owner to finish. Only if this workflow owns that capture, run network har stop --capture-id ${activeCaptureId} before starting a new capture; never stop another workflow's capture.`
              : "Wait for the capture owner to finish. Only if this workflow owns that legacy capture, run network har stop before starting a new capture; never stop another workflow's capture.",
          },
        )
      }
      const tab = await getTargetTab(tabId)
      bodyFetcher.resetBodyCapture()
      await sendDebuggerCommand(tab.id, 'Network.enable', NETWORK_ENABLE_PARAMS)
      state.network.harRecording = true
      state.network.harStartedAt = new Date().toISOString()
      state.network.harMaxRequests =
        options.maxRequests === undefined ? DEFAULT_HAR_MAX_REQUESTS : options.maxRequests
      state.network.harMaxBodyBytes =
        options.maxBodyBytes === undefined ? DEFAULT_HAR_MAX_BODY_BYTES : options.maxBodyBytes
      const session = captureController.createCapture(tab.id, options)
      captureController.setCapture(session)
      // capture 已经生效，checkpoint 失败不能伪装成 start 失败而让调用方丢失 captureId。
      let checkpointError: string | null = null
      let checkpointRecovery: HarCheckpointRecovery | null = null
      try {
        checkpointRecovery = await captureController.writeHarCheckpoint()
      } catch (error) {
        checkpointError = error instanceof Error ? error.message : String(error)
      }
      return {
        recording: true,
        captureId: session.id,
        captureTabId: tab.id,
        includePattern: session.includePattern,
        excludePattern: session.excludePattern,
        startedAt: session.startedAt,
        maxRequests: session.maxRequests,
        maxBodyBytes: session.maxBodyBytes,
        checkpoint: checkpointError
          ? { saved: false, error: checkpointError }
          : {
              saved: true,
              ...(checkpointRecovery ? { recovery: checkpointRecovery } : {}),
            },
        ...(checkpointError
          ? {
              suggestedAction:
                'HAR capture started, but its recovery checkpoint could not be saved. Keep the returned captureId and stop the capture normally when finished.',
            }
          : {}),
      }
    } finally {
      releaseStart()
    }
  }

  async function stopHar(
    options: { captureId?: string; includeUrls?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const session = captureController.getCapture()
    if (options.captureId !== undefined) {
      if (typeof options.captureId !== 'string' || !options.captureId.trim()) {
        throw new Error('captureId must be a non-empty string')
      }
      if (!state.network.harRecording || !session) {
        throw new Error('HAR capture is not recording')
      }
      if (options.captureId !== captureController.getCaptureId(session)) {
        throw new Error('HAR captureId does not match the active capture')
      }
    }
    if (options.includeUrls !== undefined && typeof options.includeUrls !== 'boolean') {
      throw new Error('includeUrls must be a boolean')
    }
    const startedAt = session?.startedAt ?? state.network.harStartedAt
    const stoppedAt = new Date().toISOString()
    // 快照持有旧记录对象与该 capture 的逻辑等待，不受后续 start/同 key 请求影响。
    const requests = captureController.captureRequests(session)
    const pending = [...(session?.pending || [])]
    state.network.harRecording = false
    state.network.harStartedAt = null
    state.network.harMaxRequests = DEFAULT_HAR_MAX_REQUESTS
    state.network.harMaxBodyBytes = DEFAULT_HAR_MAX_BODY_BYTES
    captureController.clearCheckpointTimer()
    await Promise.allSettled(pending)

    const retained = requests.filter((record) => !evictedRequests.has(record))
    let checkpointError: string | null = null
    let checkpointRecovery: HarCheckpointRecovery | null = null
    try {
      if (captureController.getCapture() === session && !state.network.harRecording) {
        // 恢复副本按 4MiB/16KiB 裁剪；上面的 har 与 requestCount 仍基于完整 retained。
        checkpointRecovery = await captureController.writeHarCheckpoint(
          captureController.checkpointPayload(false, session, retained),
        )
      }
    } catch (error) {
      checkpointError = error instanceof Error ? error.message : String(error)
    }
    return {
      recording: false,
      captureId: captureController.getCaptureId(session),
      ...(options.includeUrls
        ? { urls: [...new Set(retained.flatMap((record) => (record.url ? [record.url] : [])))] }
        : {}),
      captureTabId: session?.tabId ?? null,
      includePattern: session?.includePattern ?? null,
      excludePattern: session?.excludePattern ?? null,
      startedAt,
      stoppedAt,
      requestCount: retained.length,
      bodyCapture: bodyFetcher.getBodyCaptureStatus(),
      har: buildHar(retained),
      checkpoint: checkpointError
        ? { saved: false, error: checkpointError }
        : {
            saved: true,
            ...(checkpointRecovery ? { recovery: checkpointRecovery } : {}),
          },
      ...(checkpointError
        ? {
            suggestedAction:
              'HAR export succeeded, but the checkpoint could not be saved. Use the returned HAR from this stop result; for long captures, restart with lower --har-max-body-bytes/--har-max-requests instead of --har-unlimited.',
          }
        : {}),
    }
  }

  async function getHarStatus(): Promise<Record<string, unknown>> {
    const checkpoint = await captureController.readHarCheckpoint()
    const requestCount = Array.isArray(checkpoint?.requests) ? checkpoint.requests.length : 0
    const recovery = normalizeCheckpointRecovery(checkpoint?.recovery)
    const capture = captureController.getCapture()
    const lastCheckpointError = captureController.getLastCheckpointError()
    // 顶层 recording 是当前扩展运行时的实时状态，checkpoint.recording 是上次落盘的持久化状态。
    // 运行态重建后二者可能不一致：checkpoint 仍记着 true，但内存里已没有活动 capture。
    // stale 只描述这一种"看起来在录、实际没有"的歧义，正常停止（皆为 false）不算 stale。
    const checkpointRecording = checkpoint?.recording === true
    const stale = !state.network.harRecording && checkpointRecording
    const result: Record<string, unknown> = {
      recording: state.network.harRecording,
      captureId: captureController.getCaptureId(capture),
      captureTabId: capture?.tabId ?? null,
      captureRequestCount: captureController.captureRequests(capture).length,
      startedAt: state.network.harStartedAt,
      requestCount: state.network.requests.length,
      bodyCapture: bodyFetcher.getBodyCaptureStatus(),
      checkpoint: checkpoint
        ? {
            available: true,
            recoverable: requestCount > 0,
            recording: checkpointRecording,
            stale,
            captureId: typeof checkpoint.captureId === 'string' ? checkpoint.captureId : null,
            captureTabId:
              typeof checkpoint.captureTabId === 'number' ? checkpoint.captureTabId : null,
            startedAt: checkpoint.startedAt ?? null,
            updatedAt: checkpoint.updatedAt ?? null,
            requestCount,
            ...(recovery ? { recovery } : {}),
            ...(lastCheckpointError ? { error: lastCheckpointError } : {}),
          }
        : {
            available: false,
            recoverable: false,
            stale: false,
            captureId: null,
            ...(lastCheckpointError ? { error: lastCheckpointError } : {}),
          },
    }
    if (stale) {
      result.suggestedAction =
        'No HAR capture is currently active; this checkpoint is from a previous capture. ' +
        'Run network har recover to export the old checkpoint, or network har start to begin a new capture (which replaces the old checkpoint).'
    }
    return result
  }

  async function recoverHar(): Promise<Record<string, unknown>> {
    const checkpoint = await captureController.readHarCheckpoint()
    const requests = Array.isArray(checkpoint?.requests)
      ? (checkpoint.requests as NetworkRequestRecord[])
      : []
    if (!checkpoint || requests.length === 0) {
      throw new Error('no HAR checkpoint is available')
    }
    const recovery = normalizeCheckpointRecovery(checkpoint.recovery)
    return {
      recording: checkpoint.recording === true,
      captureId: typeof checkpoint.captureId === 'string' ? checkpoint.captureId : null,
      recovered: true,
      captureTabId: typeof checkpoint.captureTabId === 'number' ? checkpoint.captureTabId : null,
      startedAt: checkpoint.startedAt ?? null,
      stoppedAt: checkpoint.updatedAt ?? null,
      requestCount: requests.length,
      // 恢复副本可能经过有界裁剪：原 capture 的请求数与被丢弃/截断的量随结果返回。
      ...(recovery ? { recovery } : {}),
      har: buildHar([...requests].sort((left, right) => compareHarRecords(left, right))),
    }
  }

  return {
    startHar,
    stopHar,
    getHarStatus,
    recoverHar,
  }
}
