import { describe, expect, test } from 'bun:test'
import {
  decodeBase64,
  encodeBase64,
  sendVideoTransfer,
  sha256Hex,
  VIDEO_MAX_BYTES,
  VIDEO_TOO_LARGE_MESSAGE,
  VIDEO_TRANSFER_CHUNK,
  VIDEO_TRANSFER_CHUNK_BYTES,
  VIDEO_TRANSFER_END,
  VIDEO_TRANSFER_ERROR,
  VIDEO_TRANSFER_START,
  VideoTransferAssembler,
  VideoTransferError,
} from '../extension/background/video-transfer.js'

const TEST_CHUNK_BYTES = 3 * 1024

function patternBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(length))
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 31 + 7) % 256
  return bytes
}

async function collectFrames(
  bytes: Uint8Array,
  chunkBytes = TEST_CHUNK_BYTES,
  overrides?: { tabId?: number; sessionId?: string; transferId?: string },
): Promise<Array<Record<string, unknown>>> {
  const frames: Array<Record<string, unknown>> = []
  await sendVideoTransfer({
    transferId: overrides?.transferId ?? 'transfer-1',
    sessionId: overrides?.sessionId ?? 'session-1',
    tabId: overrides?.tabId ?? 1,
    mimeType: 'video/webm',
    bytes,
    chunkBytes,
    sendFrame: async (frame) => {
      frames.push(frame)
      return { ok: true }
    },
  })
  return frames
}

async function reassemble(
  frames: Array<Record<string, unknown>>,
): Promise<Awaited<ReturnType<VideoTransferAssembler['accept']>>> {
  const assembler = new VideoTransferAssembler()
  let result: Awaited<ReturnType<VideoTransferAssembler['accept']>> = null
  for (const frame of frames) {
    const next = await assembler.accept(frame)
    if (next) result = next
  }
  return result
}

describe('video segmented transfer protocol', () => {
  test('reassembles multiple chunks and preserves base64/bytes/mimeType', async () => {
    const bytes = patternBytes(20_000)
    const frames = await collectFrames(bytes)
    expect(frames[0]).toMatchObject({
      type: VIDEO_TRANSFER_START,
      sequence: 0,
      tabId: 1,
      sessionId: 'session-1',
      transferId: 'transfer-1',
      totalBytes: 20_000,
      totalChars: encodeBase64(bytes).length,
      totalChunks: Math.ceil(20_000 / TEST_CHUNK_BYTES),
      chunkBytes: TEST_CHUNK_BYTES,
      mimeType: 'video/webm',
    })
    expect(frames.map((frame) => frame.type)).toEqual([
      VIDEO_TRANSFER_START,
      ...Array<unknown>(Math.ceil(20_000 / TEST_CHUNK_BYTES)).fill(VIDEO_TRANSFER_CHUNK),
      VIDEO_TRANSFER_END,
    ])
    const firstChunk = frames[1]!
    expect(firstChunk).toMatchObject({
      type: VIDEO_TRANSFER_CHUNK,
      sequence: 0,
      totalChunks: Math.ceil(20_000 / TEST_CHUNK_BYTES),
      bytes: TEST_CHUNK_BYTES,
      chars: (TEST_CHUNK_BYTES / 3) * 4,
    })
    expect(typeof firstChunk.sha256).toBe('string')
    expect((firstChunk.sha256 as string).length).toBe(64)

    const result = await reassemble(frames)
    expect(result).toMatchObject({
      tabId: 1,
      sessionId: 'session-1',
      transferId: 'transfer-1',
      bytes: 20_000,
      mimeType: 'video/webm',
    })
    expect(Buffer.from(result!.data, 'base64')).toEqual(Buffer.from(bytes))
    expect(result!.data).toBe(encodeBase64(bytes))
    expect(decodeBase64(result!.data)).toEqual(bytes)
    expect(await sha256Hex(bytes)).toHaveLength(64)
  })

  test('round trips an empty video without chunks', async () => {
    const frames = await collectFrames(new Uint8Array(0))
    expect(frames.map((frame) => frame.type)).toEqual([VIDEO_TRANSFER_START, VIDEO_TRANSFER_END])
    expect(frames[0]).toMatchObject({ totalBytes: 0, totalChars: 0, totalChunks: 0 })
    const result = await reassemble(frames)
    expect(result).toMatchObject({ data: '', bytes: 0, mimeType: 'video/webm' })
  })

  test('rejects missing, out-of-order and duplicate chunks instead of yielding a partial video', async () => {
    const frames = await collectFrames(patternBytes(10_000))
    const start = frames[0]!
    const chunks = frames.slice(1, -1)
    const end = frames.at(-1)!
    expect(chunks.length).toBeGreaterThan(2)

    // 乱序：跳过第 0 段直接送第 1 段
    const outOfOrder = new VideoTransferAssembler()
    await outOfOrder.accept(start)
    await expect(outOfOrder.accept(chunks[1]!)).rejects.toMatchObject({
      code: 'VIDEO_ERROR',
      message: 'Out-of-order or duplicate video chunk',
    })
    expect(outOfOrder.activeTransferIds()).toEqual([])

    // 重复段
    const duplicate = new VideoTransferAssembler()
    await duplicate.accept(start)
    await duplicate.accept(chunks[0]!)
    await expect(duplicate.accept(chunks[0]!)).rejects.toThrow(
      'Out-of-order or duplicate video chunk',
    )

    // 缺段：漏掉最后一段就发 end
    const missing = new VideoTransferAssembler()
    await missing.accept(start)
    for (const chunk of chunks.slice(0, -1)) await missing.accept(chunk)
    await expect(missing.accept(end)).rejects.toThrow('Incomplete video transfer')
    expect(missing.activeTransferIds()).toEqual([])
  })

  test('rejects corrupted chunks (digest, length, base64, whole-file digest)', async () => {
    const bytes = patternBytes(8_000)
    const frames = await collectFrames(bytes)
    const start = frames[0]!
    const chunkIndex = frames.findIndex((frame) => frame.type === VIDEO_TRANSFER_CHUNK)
    const original = frames[chunkIndex]!
    const data = String(original.data)
    const tamperedData = data.slice(0, -1) + (data.endsWith('A') ? 'B' : 'A')
    expect(tamperedData).not.toBe(data)
    expect(tamperedData.length).toBe(data.length)

    const corruptedFrames: Array<Record<string, unknown>> = [
      { ...original, data: tamperedData },
      { ...original, bytes: Number(original.bytes) + 1 },
      { ...original, chars: Number(original.chars) + 4 },
      { ...original, data: '!!!!', chars: 4 },
      { ...original, sha256: '0'.repeat(64) },
    ]
    for (const corrupted of corruptedFrames) {
      const assembler = new VideoTransferAssembler()
      await assembler.accept(start)
      for (let index = 1; index < chunkIndex; index += 1) await assembler.accept(frames[index]!)
      await expect(assembler.accept(corrupted)).rejects.toBeInstanceOf(VideoTransferError)
      // 校验失败必须释放已缓冲的分段，不能留下半成品
      expect(assembler.activeTransferIds()).toEqual([])
    }

    // 整段摘要与 start 不一致
    const badEnd = { ...frames.at(-1)!, sha256: 'f'.repeat(64) }
    const assembler = new VideoTransferAssembler()
    for (const frame of frames.slice(0, -1)) await assembler.accept(frame)
    await expect(assembler.accept(badEnd)).rejects.toThrow('Video transfer sha256 mismatch')
    expect(assembler.activeTransferIds()).toEqual([])
  })

  test('rejects mismatched session/tab and malformed start frames', async () => {
    const frames = await collectFrames(patternBytes(5_000))
    const mismatched = new VideoTransferAssembler()
    await mismatched.accept(frames[0]!)
    await expect(mismatched.accept({ ...frames[1]!, sessionId: 'other-session' })).rejects.toThrow(
      'Video transfer session mismatch',
    )

    const wrongTab = new VideoTransferAssembler()
    await wrongTab.accept(frames[0]!)
    await expect(wrongTab.accept({ ...frames[1]!, tabId: 2 })).rejects.toThrow(
      'Video transfer tab mismatch',
    )

    const assembler = new VideoTransferAssembler()
    await expect(
      assembler.accept({ ...frames[0]!, totalChars: Number(frames[0]!.totalChars) + 4 }),
    ).rejects.toThrow('Invalid video transfer totalChars')
    await expect(assembler.accept({ ...frames[0]!, sequence: 1 })).rejects.toThrow(
      'Invalid video transfer start sequence',
    )
  })

  test('oversized videos keep RESPONSE_TOO_LARGE semantics on both sender and receiver', async () => {
    const assembler = new VideoTransferAssembler()
    const totalBytes = VIDEO_MAX_BYTES + 1
    await expect(
      assembler.accept({
        type: VIDEO_TRANSFER_START,
        transferId: 'huge',
        sessionId: 'session-1',
        tabId: 1,
        sequence: 0,
        totalChunks: Math.ceil(totalBytes / VIDEO_TRANSFER_CHUNK_BYTES),
        totalBytes,
        totalChars: Math.ceil(totalBytes / 3) * 4,
        chunkBytes: VIDEO_TRANSFER_CHUNK_BYTES,
        mimeType: 'video/webm',
        sha256: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', message: VIDEO_TOO_LARGE_MESSAGE })

    const frames: Array<Record<string, unknown>> = []
    await expect(
      sendVideoTransfer({
        transferId: 'huge-sender',
        sessionId: 'session-1',
        tabId: 1,
        mimeType: 'video/webm',
        bytes: { byteLength: totalBytes } as unknown as Uint8Array,
        sendFrame: async (frame) => {
          frames.push(frame)
          return { ok: true }
        },
      }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', message: VIDEO_TOO_LARGE_MESSAGE })
    expect(frames).toEqual([])
  })

  test('ack rejection stops sending and local abort sends an error frame', async () => {
    const bytes = patternBytes(20_000)
    const rejectedFrames: Array<Record<string, unknown>> = []
    await expect(
      sendVideoTransfer({
        transferId: 'reject-1',
        sessionId: 'session-1',
        tabId: 1,
        mimeType: 'video/webm',
        bytes,
        chunkBytes: TEST_CHUNK_BYTES,
        sendFrame: async (frame) => {
          rejectedFrames.push(frame)
          if (frame.type === VIDEO_TRANSFER_CHUNK && frame.sequence === 1) {
            return { ok: false, error: 'bad chunk', code: 'VIDEO_ERROR' }
          }
          return { ok: true }
        },
      }),
    ).rejects.toMatchObject({ message: 'bad chunk', code: 'VIDEO_ERROR' })
    expect(rejectedFrames.at(-1)).toMatchObject({
      type: VIDEO_TRANSFER_CHUNK,
      sequence: 1,
    })

    const controller = new AbortController()
    const abortedFrames: Array<Record<string, unknown>> = []
    await expect(
      sendVideoTransfer({
        transferId: 'abort-1',
        sessionId: 'session-1',
        tabId: 1,
        mimeType: 'video/webm',
        bytes,
        chunkBytes: TEST_CHUNK_BYTES,
        signal: controller.signal,
        sendFrame: async (frame) => {
          abortedFrames.push(frame)
          if (frame.type === VIDEO_TRANSFER_CHUNK && frame.sequence === 0) controller.abort()
          return { ok: true }
        },
      }),
    ).rejects.toMatchObject({ message: 'Video transfer was cancelled' })
    expect(abortedFrames.at(-1)).toMatchObject({
      type: VIDEO_TRANSFER_ERROR,
      transferId: 'abort-1',
      sessionId: 'session-1',
      tabId: 1,
    })
  })

  test('error frame aborts an in-flight transfer and releases state', async () => {
    const frames = await collectFrames(patternBytes(100))
    const assembler = new VideoTransferAssembler()
    await assembler.accept(frames[0]!)
    await expect(
      assembler.accept({
        type: VIDEO_TRANSFER_ERROR,
        transferId: 'transfer-1',
        sessionId: 'session-1',
        tabId: 1,
        message: 'boom',
      }),
    ).rejects.toMatchObject({ message: 'boom', code: 'VIDEO_ERROR' })
    expect(assembler.activeTransferIds()).toEqual([])
  })
})
