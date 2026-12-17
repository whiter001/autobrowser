import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm, type FileHandle } from 'node:fs/promises'

export async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  createTimeoutError: () => Error,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => {})
      reject(createTimeoutError())
    }, idleTimeoutMs)
  })
  try {
    return await Promise.race([reader.read(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Uint8Array)
  return hash.digest('hex')
}

const UPLOAD_CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/

type ParsedUploadByteRange =
  | { ok: true; start: number; end: number; total: number; expectedBytes: number }
  | { ok: false; code: 'content-range' | 'byte-range' }

/**
 * 解析并校验上传分段的 Content-Range：格式、安全整数、区间边界与总大小。
 * 错误类型、HTTP 状态码与偏移匹配由各自的 Store 按自身语义抛出。
 */
export function parseUploadContentRange(
  contentRange: string | null,
  totalBytes: number,
): ParsedUploadByteRange {
  const match = UPLOAD_CONTENT_RANGE_PATTERN.exec(contentRange || '')
  if (!match) return { ok: false, code: 'content-range' }
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total ||
    total !== totalBytes
  )
    return { ok: false, code: 'byte-range' }
  return { ok: true, start, end, total, expectedBytes: end - start + 1 }
}

export async function writeAllAt(
  file: FileHandle,
  bytes: Uint8Array,
  position: number,
  noProgressMessage: string,
): Promise<void> {
  let written = 0
  while (written < bytes.byteLength) {
    const result = await file.write(bytes, written, bytes.byteLength - written, position + written)
    if (result.bytesWritten <= 0) throw new Error(noProgressMessage)
    written += result.bytesWritten
  }
}

/** 按 requestId 找出待释放的上传 transferId 列表。 */
export function uploadTransferIdsForRequest(
  uploads: Map<string, { requestId: string }>,
  requestId: string,
): string[] {
  return [...uploads.entries()]
    .filter(([, upload]) => upload.requestId === requestId)
    .map(([transferId]) => transferId)
}

/**
 * 标记 released 并从活跃表摘除；reservedBytes 的扣减仍由各 Store 在删除文件之前自行完成，
 * 不能挪到 await 删除文件之后，否则并发 register 会看到未释放的预算。
 */
export function detachUpload<T extends { released: boolean; totalBytes: number }>(
  uploads: Map<string, T>,
  transferId: string,
): T | undefined {
  const upload = uploads.get(transferId)
  if (!upload) return undefined
  upload.released = true
  uploads.delete(transferId)
  return upload
}

/** 删除上传临时文件；文件不存在或删除失败都不影响释放结果。 */
export function removeUploadFile(filePath: string): Promise<void> {
  return rm(filePath, { force: true }).catch(() => {})
}
