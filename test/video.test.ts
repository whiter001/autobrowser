import { describe, expect, test } from 'bun:test'
import type { ActionInvocationRecord } from '../extension/background/action-invocation.js'
import { createVideoDomain } from '../extension/background/video.js'
import { stub, stubTab } from './test-doubles.js'

function createVideoHarness(
  bytes = 4,
  options: {
    getMediaStreamId?: (tabId: number) => Promise<string>
    actionInvocation?: ActionInvocationRecord
  } = {},
) {
  const messages: Array<Record<string, unknown>> = []
  const expressions: Array<{ source: string; options: unknown }> = []
  let resultListener:
    | ((result: { tabId: number; data: string; bytes: number; mimeType: string }) => void)
    | undefined
  const domain = createVideoDomain({
    getTargetTab: async () => stubTab(1),
    evaluateInTabContext: stub<Parameters<typeof createVideoDomain>[0]['evaluateInTabContext']>(
      async (_tab: unknown, source: string, options: unknown) => {
        expressions.push({ source, options })
        return { value: undefined }
      },
    ),
    browser: {
      getMediaStreamId: options.getMediaStreamId ?? (async () => 'stream-id'),
      ...(options.actionInvocation
        ? { readActionInvocation: async () => options.actionInvocation! }
        : {}),
      ensureOffscreen: async () => {},
      sendMessage: async (message) => {
        messages.push(message)
        if (message.type === 'autobrowser.video.stop') {
          queueMicrotask(() => {
            resultListener?.({ tabId: 1, data: 'VklERU8=', bytes, mimeType: 'video/webm' })
          })
        }
        return { ok: true }
      },
      addResultListener: (listener) => {
        resultListener = listener
      },
    },
  })
  return { domain, messages, expressions }
}

describe('video recording domain', () => {
  test('records chapters and action callouts through the full lifecycle', async () => {
    const { domain, messages, expressions } = createVideoHarness()
    expect(await domain.start(1)).toMatchObject({ recording: true })
    await expect(domain.start(1)).rejects.toMatchObject({ code: 'VIDEO_ACTIVE' })
    await domain.chapter(1, 'Chapter 1', 'Details', 1000)
    await domain.showActions(1, {
      durationMs: 600,
      position: 'top:1px;right:1px;',
      highlightStyle: '2px solid red',
    })
    await domain.handleAction('click', 1, null, '#submit', true)
    expect(expressions[0]!.source).toContain('autobrowser-video-callout')
    expect(expressions[0]!.source).toContain('2px solid red')
    expect(expressions[0]!.source).toContain('click')
    const result = await domain.stop(1)
    expect(result).toMatchObject({
      recording: false,
      data: 'VklERU8=',
      bytes: 4,
      chapters: [{ title: 'Chapter 1', description: 'Details', durationMs: 1000 }],
    })
    expect(messages.map((message) => message.type)).toEqual([
      'autobrowser.video.start',
      'autobrowser.video.stop',
    ])
    await domain.hideActions(1)
    expect(expressions.at(-1)!.source).toContain('remove()')
  })

  test('rejects stopping an inactive recording and oversized videos', async () => {
    const { domain } = createVideoHarness(64 * 1024 * 1024 + 1)
    await expect(domain.stop(1)).rejects.toMatchObject({ code: 'VIDEO_NOT_STARTED' })
    await domain.start(1)
    await expect(domain.stop(1)).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' })
  })

  test('cleans up when the tab detaches', async () => {
    const { domain, messages } = createVideoHarness()
    await domain.start(1)
    domain.handleDetach(1)
    expect(await domain.status(1)).toMatchObject({ recording: false })
    expect(messages.at(-1)).toMatchObject({ type: 'autobrowser.video.stop' })
  })

  test('stops automatically at maxDurationMs and preserves the result', async () => {
    const { domain } = createVideoHarness()
    await domain.start(1, 1)
    await Bun.sleep(15)
    expect(await domain.status(1)).toMatchObject({ recording: false })
    expect(await domain.stop(1)).toMatchObject({ recording: false, data: 'VklERU8=' })
  })

  test('maps the Chromium "not invoked" rejection to VIDEO_TAB_NOT_INVOKED without starting a recording', async () => {
    const chromiumMessage =
      'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.'
    const { domain, messages } = createVideoHarness(4, {
      getMediaStreamId: async () => {
        throw new Error(chromiumMessage)
      },
      actionInvocation: { tabs: { '2': '2026-12-22T10:00:00.000Z' } },
    })
    const rejection = await domain.start(1).then(
      () => null,
      (error: unknown) => error as Record<string, unknown>,
    )
    expect(rejection).not.toBeNull()
    expect(rejection?.code).toBe('VIDEO_TAB_NOT_INVOKED')
    // 主文案是面向用户的下一步提示，不是 Chromium 原文；原文留在 details 里供排查。
    expect(String(rejection?.message)).not.toBe(chromiumMessage)
    expect(String(rejection?.message)).toContain('toolbar icon')
    expect(rejection?.details).toEqual({
      tabId: 1,
      invokedTabId: 2,
      invokedAt: '2026-12-22T10:00:00.000Z',
      chromiumMessage,
    })
    // 失败点在录制开始之前：没有向 offscreen 发送 video.start，也没有留下活动录制。
    expect(messages).toEqual([])
    expect(await domain.status(1)).toMatchObject({ recording: false })
  })

  test('passes through other tabCapture failures unchanged', async () => {
    const { domain } = createVideoHarness(4, {
      getMediaStreamId: async () => {
        throw new Error('Chrome pages cannot be captured.')
      },
    })
    const rejection = await domain.start(1).then(
      () => null,
      (error: unknown) => error as Record<string, unknown>,
    )
    expect(rejection).not.toBeNull()
    expect(rejection?.code).toBeUndefined()
    expect(String(rejection?.message)).toBe('Chrome pages cannot be captured.')
  })

  test('status reports the read-only invokedTabId/invokedAt diagnostics', async () => {
    const empty = createVideoHarness()
    expect(await empty.domain.status(1)).toMatchObject({
      invokedTabId: null,
      invokedAt: null,
    })

    const recorded = createVideoHarness(4, {
      actionInvocation: {
        tabs: { '2': '2026-12-22T10:00:00.000Z', '5': '2026-12-22T10:05:00.000Z' },
      },
    })
    expect(await recorded.domain.status(1)).toMatchObject({
      recording: false,
      invokedTabId: 5,
      invokedAt: '2026-12-22T10:05:00.000Z',
    })
  })
})
