/**
 * 视频回传分段协议（扩展内部协议，不改变任何对外协议字段）。
 *
 * 为什么必须分段：MV3 的 runtime 消息是单条 JSON，64MiB 视频的 base64 约 89MiB，
 * 单条消息回传既超出常规消息体量，也无法在中途发现缺段/损坏；分段后逐段带序号、长度与摘要，
 * 接收端必须收齐并校验通过才产出结果，不允许「半个视频」被当成成功。
 *
 * 帧结构：
 * - start：transferId、sessionId、tabId、totalChunks、totalBytes、totalChars、chunkBytes、
 *   mimeType、sha256（整段视频摘要）、sequence=0
 * - chunk：transferId、sessionId、tabId、sequence（0 起）、totalChunks、data（base64 片段）、
 *   chars（data 长度）、bytes（该片段解码后的原始字节数）、sha256（该片段原始字节摘要）
 * - end：transferId、sessionId、tabId、sequence（=totalChunks）、totalChunks、totalBytes、
 *   totalChars、sha256（整段视频摘要）
 * - error：transferId、sessionId、tabId、message、可选 code（发送端本地失败时补发）
 *
 * 每段原始字节数取 3 的倍数，因此每段 base64 独立可解码、无需跨段拼接即可校验。
 * 重组规则：段序号必须严格连续；每段校验 chars/data 长度、bytes 与解码长度、片段摘要；
 * end 必须带齐 totalChunks 段且整段摘要与 start 一致，否则整次传输失败并释放已缓冲数据。
 */

export const VIDEO_MAX_BYTES = 64 * 1024 * 1024
export const VIDEO_TOO_LARGE_MESSAGE = 'Video exceeds the 64MiB limit'

/** 单段原始字节数：3 的倍数，保证每段 base64 无跨段填充、可独立解码校验。 */
export const VIDEO_TRANSFER_CHUNK_BYTES = 192 * 1024
export const VIDEO_TRANSFER_CHUNK_CHARS = (VIDEO_TRANSFER_CHUNK_BYTES / 3) * 4
/** 段长下限：限制分片数量，避免用极短片段绕过内存/轮次预算。 */
const MIN_CHUNK_BYTES = 3 * 1024

export const VIDEO_TRANSFER_START = 'autobrowser.video.transfer.start'
export const VIDEO_TRANSFER_CHUNK = 'autobrowser.video.transfer.chunk'
export const VIDEO_TRANSFER_END = 'autobrowser.video.transfer.end'
export const VIDEO_TRANSFER_ERROR = 'autobrowser.video.transfer.error'

const VIDEO_TRANSFER_PREFIX = 'autobrowser.video.transfer.'
const SHA256_PATTERN = /^[a-f0-9]{64}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const MAX_CONCURRENT_TRANSFERS = 8

/** offscreen 会话快照：握手时由 offscreen 报告，background 据此恢复或清理。 */
export interface VideoSessionInfo {
  tabId: number
  sessionId: string
  startedAt: string
  maxDurationMs: number
  /** 已产出的原始字节数（录制中为累计 chunk 字节，完成后为最终字节数）。 */
  bytes: number
  mimeType: string
  state: 'recording' | 'stopping' | 'completed'
}

export interface VideoTransferResult {
  tabId: number
  sessionId: string
  transferId: string
  data: string
  bytes: number
  mimeType: string
}

export interface VideoTransferAck {
  ok?: boolean
  error?: string
  code?: string
}

export type VideoTransferErrorCode = 'VIDEO_ERROR' | 'RESPONSE_TOO_LARGE'

export class VideoTransferError extends Error {
  readonly code: VideoTransferErrorCode

  constructor(message: string, code: VideoTransferErrorCode = 'VIDEO_ERROR') {
    super(message)
    this.name = 'VideoTransferError'
    this.code = code
  }
}

export function isVideoTransferMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const type = (message as { type?: unknown }).type
  return typeof type === 'string' && type.startsWith(VIDEO_TRANSFER_PREFIX)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): VideoTransferErrorCode {
  return error instanceof VideoTransferError ? error.code : 'VIDEO_ERROR'
}

/** 分段编码：一次 btoa 传入超大字符串会爆调用栈，按 32KiB 切片拼装。 */
export function encodeBase64(bytes: Uint8Array): string {
  const pieceSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += pieceSize) {
    const piece = bytes.subarray(offset, Math.min(offset + pieceSize, bytes.length))
    let text = ''
    for (let index = 0; index < piece.length; index += 1) {
      text += String.fromCharCode(piece[index]!)
    }
    binary += text
  }
  return btoa(binary)
}

export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 4 !== 0) throw new VideoTransferError('Invalid video chunk base64 length')
  if (!BASE64_PATTERN.test(text)) throw new VideoTransferError('Invalid video chunk base64 data')
  const binary = atob(text)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer)
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
}

export interface VideoTransferSenderOptions {
  transferId: string
  sessionId: string
  tabId: number
  mimeType: string
  bytes: Uint8Array
  chunkBytes?: number
  signal?: AbortSignal
  sendFrame: (frame: Record<string, unknown>) => Promise<VideoTransferAck>
}

/**
 * 发送端：按段发送并等待接收端逐段回执，回执失败立刻中止。
 * 发送端本地失败才补发 error 帧；接收端已拒绝（ack 失败）时不再重复通知。
 */
export async function sendVideoTransfer(options: VideoTransferSenderOptions): Promise<void> {
  const { transferId, sessionId, tabId, mimeType, bytes, sendFrame } = options
  const chunkBytes = options.chunkBytes ?? VIDEO_TRANSFER_CHUNK_BYTES
  if (
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < MIN_CHUNK_BYTES ||
    chunkBytes % 3 !== 0 ||
    chunkBytes > VIDEO_TRANSFER_CHUNK_BYTES
  ) {
    throw new VideoTransferError('Invalid video transfer chunk size')
  }
  // 与旧实现一致：超过 64MiB 直接按 RESPONSE_TOO_LARGE 拒绝，不开始传输。
  if (bytes.byteLength > VIDEO_MAX_BYTES) {
    throw new VideoTransferError(VIDEO_TOO_LARGE_MESSAGE, 'RESPONSE_TOO_LARGE')
  }
  const totalBytes = bytes.byteLength
  const totalChunks = Math.ceil(totalBytes / chunkBytes)
  const totalChars = Math.ceil(totalBytes / 3) * 4
  const sha256 = await sha256Hex(bytes)
  const checkAbort = () => {
    if (options.signal?.aborted) throw new VideoTransferError('Video transfer was cancelled')
  }
  let ackRejected = false
  const expectAck = async (frame: Record<string, unknown>) => {
    const ack = await sendFrame(frame)
    if (ack?.ok === true) return
    ackRejected = true
    throw new VideoTransferError(
      typeof ack?.error === 'string' && ack.error ? ack.error : 'Video transfer was rejected',
      ack?.code === 'RESPONSE_TOO_LARGE' ? 'RESPONSE_TOO_LARGE' : 'VIDEO_ERROR',
    )
  }
  let started = false
  try {
    checkAbort()
    await expectAck({
      type: VIDEO_TRANSFER_START,
      transferId,
      sessionId,
      tabId,
      sequence: 0,
      totalChunks,
      totalBytes,
      totalChars,
      chunkBytes,
      mimeType,
      sha256,
    })
    started = true
    for (let sequence = 0; sequence < totalChunks; sequence += 1) {
      checkAbort()
      const offset = sequence * chunkBytes
      const slice = bytes.subarray(offset, Math.min(offset + chunkBytes, totalBytes))
      const data = encodeBase64(slice)
      await expectAck({
        type: VIDEO_TRANSFER_CHUNK,
        transferId,
        sessionId,
        tabId,
        sequence,
        totalChunks,
        data,
        chars: data.length,
        bytes: slice.byteLength,
        sha256: await sha256Hex(slice),
      })
    }
    checkAbort()
    await expectAck({
      type: VIDEO_TRANSFER_END,
      transferId,
      sessionId,
      tabId,
      sequence: totalChunks,
      totalChunks,
      totalBytes,
      totalChars,
      sha256,
    })
  } catch (error) {
    if (started && !ackRejected) {
      try {
        await sendFrame({
          type: VIDEO_TRANSFER_ERROR,
          transferId,
          sessionId,
          tabId,
          message: errorMessage(error),
          code: errorCode(error),
        })
      } catch {
        // 连接已断开/无接收端时错误帧同样发不出去；等待者由 stop 响应失败或握手清理收敛。
      }
    }
    throw error instanceof VideoTransferError
      ? error
      : new VideoTransferError(errorMessage(error), errorCode(error))
  }
}

interface IncomingVideoTransfer {
  transferId: string
  sessionId: string
  tabId: number
  totalChunks: number
  totalBytes: number
  totalChars: number
  chunkBytes: number
  mimeType: string
  sha256: string
  chunks: string[]
  receivedBytes: number
  receivedChars: number
}

function readStringField(message: Record<string, unknown>, field: string): string {
  const value = message[field]
  if (typeof value !== 'string' || !value) {
    throw new VideoTransferError(`Invalid video transfer ${field}`)
  }
  return value
}

function readNonNegativeIntField(message: Record<string, unknown>, field: string): number {
  const value = message[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new VideoTransferError(`Invalid video transfer ${field}`)
  }
  return value
}

function readPositiveIntField(message: Record<string, unknown>, field: string): number {
  const value = readNonNegativeIntField(message, field)
  if (value <= 0) throw new VideoTransferError(`Invalid video transfer ${field}`)
  return value
}

/**
 * 接收端重组器：按 transferId 累积分段，任何校验失败都释放整次传输并抛错，
 * 只有 end 帧且全部段校验通过后才返回完整结果。
 */
export class VideoTransferAssembler {
  private readonly transfers = new Map<string, IncomingVideoTransfer>()

  release(transferId: string): void {
    this.transfers.delete(transferId)
  }

  clear(): void {
    this.transfers.clear()
  }

  activeTransferIds(): string[] {
    return [...this.transfers.keys()]
  }

  async accept(message: Record<string, unknown>): Promise<VideoTransferResult | null> {
    const type = message.type
    if (type === VIDEO_TRANSFER_ERROR) {
      const transferId = typeof message.transferId === 'string' ? message.transferId : ''
      if (transferId) this.release(transferId)
      const code = message.code === 'RESPONSE_TOO_LARGE' ? 'RESPONSE_TOO_LARGE' : 'VIDEO_ERROR'
      const text =
        typeof message.message === 'string' && message.message
          ? message.message
          : 'Video transfer failed'
      throw new VideoTransferError(text, code)
    }
    if (type === VIDEO_TRANSFER_START) return this.acceptStart(message)
    if (type === VIDEO_TRANSFER_CHUNK) return await this.acceptChunk(message)
    if (type === VIDEO_TRANSFER_END) return await this.acceptEnd(message)
    throw new VideoTransferError('Unknown video transfer frame')
  }

  private acceptStart(message: Record<string, unknown>): null {
    const transferId = readStringField(message, 'transferId')
    if (this.transfers.has(transferId)) {
      throw new VideoTransferError('Duplicate video transfer start')
    }
    if (this.transfers.size >= MAX_CONCURRENT_TRANSFERS) {
      throw new VideoTransferError('Too many concurrent video transfers')
    }
    const sessionId = readStringField(message, 'sessionId')
    const tabId = readPositiveIntField(message, 'tabId')
    const totalBytes = readNonNegativeIntField(message, 'totalBytes')
    const totalChars = readNonNegativeIntField(message, 'totalChars')
    const totalChunks = readNonNegativeIntField(message, 'totalChunks')
    const chunkBytes = readPositiveIntField(message, 'chunkBytes')
    const mimeType = readStringField(message, 'mimeType')
    const sha256 = readStringField(message, 'sha256')
    if (message.sequence !== 0) {
      throw new VideoTransferError('Invalid video transfer start sequence')
    }
    if (!SHA256_PATTERN.test(sha256)) {
      throw new VideoTransferError('Invalid video transfer sha256')
    }
    if (totalBytes > VIDEO_MAX_BYTES) {
      throw new VideoTransferError(VIDEO_TOO_LARGE_MESSAGE, 'RESPONSE_TOO_LARGE')
    }
    if (
      chunkBytes < MIN_CHUNK_BYTES ||
      chunkBytes % 3 !== 0 ||
      chunkBytes > VIDEO_TRANSFER_CHUNK_BYTES
    ) {
      throw new VideoTransferError('Invalid video transfer chunk size')
    }
    if (totalChars !== Math.ceil(totalBytes / 3) * 4) {
      throw new VideoTransferError('Invalid video transfer totalChars')
    }
    if (totalChunks !== Math.ceil(totalBytes / chunkBytes)) {
      throw new VideoTransferError('Invalid video transfer totalChunks')
    }
    this.transfers.set(transferId, {
      transferId,
      sessionId,
      tabId,
      totalChunks,
      totalBytes,
      totalChars,
      chunkBytes,
      mimeType,
      sha256,
      chunks: [],
      receivedBytes: 0,
      receivedChars: 0,
    })
    return null
  }

  private async acceptChunk(message: Record<string, unknown>): Promise<null> {
    const transferId = readStringField(message, 'transferId')
    const transfer = this.transfers.get(transferId)
    if (!transfer) throw new VideoTransferError('Video transfer has not started')
    try {
      if (readStringField(message, 'sessionId') !== transfer.sessionId) {
        throw new VideoTransferError('Video transfer session mismatch')
      }
      if (readPositiveIntField(message, 'tabId') !== transfer.tabId) {
        throw new VideoTransferError('Video transfer tab mismatch')
      }
      const sequence = readNonNegativeIntField(message, 'sequence')
      if (sequence !== transfer.chunks.length) {
        throw new VideoTransferError('Out-of-order or duplicate video chunk')
      }
      if (sequence >= transfer.totalChunks) {
        throw new VideoTransferError('Unexpected video chunk beyond totalChunks')
      }
      if (message.totalChunks !== transfer.totalChunks) {
        throw new VideoTransferError('Video transfer totalChunks mismatch')
      }
      const data = message.data
      const maxChars = (transfer.chunkBytes / 3) * 4
      if (typeof data !== 'string' || !data.length || data.length > maxChars) {
        throw new VideoTransferError('Invalid video chunk size')
      }
      const chars = readPositiveIntField(message, 'chars')
      if (chars !== data.length) {
        throw new VideoTransferError('Video chunk chars does not match its data')
      }
      const bytes = readNonNegativeIntField(message, 'bytes')
      const expectedBytes =
        sequence < transfer.totalChunks - 1
          ? transfer.chunkBytes
          : transfer.totalBytes - transfer.chunkBytes * (transfer.totalChunks - 1)
      if (bytes !== expectedBytes) {
        throw new VideoTransferError('Invalid video chunk byte length')
      }
      if (data.length !== Math.ceil(bytes / 3) * 4) {
        throw new VideoTransferError('Video chunk base64 length does not match its bytes')
      }
      if (
        transfer.receivedBytes + bytes > transfer.totalBytes ||
        transfer.receivedChars + chars > transfer.totalChars
      ) {
        throw new VideoTransferError('Video transfer exceeds its declared totals')
      }
      const sha256 = readStringField(message, 'sha256')
      if (!SHA256_PATTERN.test(sha256)) {
        throw new VideoTransferError('Invalid video chunk sha256')
      }
      const decoded = decodeBase64(data)
      if (decoded.byteLength !== bytes) {
        throw new VideoTransferError('Video chunk decoded byte length mismatch')
      }
      if ((await sha256Hex(decoded)) !== sha256) {
        throw new VideoTransferError('Video chunk sha256 mismatch')
      }
      transfer.chunks.push(data)
      transfer.receivedBytes += bytes
      transfer.receivedChars += chars
      return null
    } catch (error) {
      this.release(transferId)
      throw error
    }
  }

  private async acceptEnd(message: Record<string, unknown>): Promise<VideoTransferResult> {
    const transferId = readStringField(message, 'transferId')
    const transfer = this.transfers.get(transferId)
    if (!transfer) throw new VideoTransferError('Video transfer has not started')
    try {
      if (readStringField(message, 'sessionId') !== transfer.sessionId) {
        throw new VideoTransferError('Video transfer session mismatch')
      }
      if (readPositiveIntField(message, 'tabId') !== transfer.tabId) {
        throw new VideoTransferError('Video transfer tab mismatch')
      }
      const sequence = readNonNegativeIntField(message, 'sequence')
      if (sequence !== transfer.totalChunks || transfer.chunks.length !== transfer.totalChunks) {
        throw new VideoTransferError('Incomplete video transfer')
      }
      if (message.totalChunks !== transfer.totalChunks) {
        throw new VideoTransferError('Video transfer totalChunks mismatch')
      }
      if (message.totalBytes !== transfer.totalBytes) {
        throw new VideoTransferError('Video transfer totalBytes mismatch')
      }
      if (message.totalChars !== transfer.totalChars) {
        throw new VideoTransferError('Video transfer totalChars mismatch')
      }
      if (
        transfer.receivedBytes !== transfer.totalBytes ||
        transfer.receivedChars !== transfer.totalChars
      ) {
        throw new VideoTransferError('Incomplete video transfer')
      }
      const sha256 = readStringField(message, 'sha256')
      if (sha256 !== transfer.sha256) {
        throw new VideoTransferError('Video transfer sha256 mismatch')
      }
      const data = transfer.chunks.join('')
      if (data.length !== transfer.totalChars) {
        throw new VideoTransferError('Reassembled video length does not match totalChars')
      }
      // 逐段摘要已校验；这里再对整段重组结果做整文件摘要，防止跨段拼接/遗漏。
      const whole = new Uint8Array(transfer.totalBytes)
      let offset = 0
      for (const chunk of transfer.chunks) {
        const decoded = decodeBase64(chunk)
        whole.set(decoded, offset)
        offset += decoded.byteLength
      }
      if (offset !== transfer.totalBytes) {
        throw new VideoTransferError('Incomplete video transfer')
      }
      if ((await sha256Hex(whole)) !== transfer.sha256) {
        throw new VideoTransferError('Video transfer sha256 mismatch')
      }
      const result: VideoTransferResult = {
        tabId: transfer.tabId,
        sessionId: transfer.sessionId,
        transferId,
        data,
        bytes: transfer.totalBytes,
        mimeType: transfer.mimeType,
      }
      this.release(transferId)
      return result
    } catch (error) {
      this.release(transferId)
      throw error
    }
  }
}
