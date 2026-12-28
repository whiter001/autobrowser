/**
 * 页面内 IndexedDB 快照导出/恢复 helper：由构建期编译为自包含 IIFE 注入目标页面执行。
 * 与 sessionStorage/localStorage 快照的差异在于 IndexedDB 存的是结构化克隆对象，需要显式编码 Blob/二进制/Map 等类型，
 * 且单个不可编码记录只跳过并计数，不让整条登录态快照失败。
 */

import { DEFAULT_INDEXEDDB_SNAPSHOT_LIMITS } from '../../src/core/indexeddb-snapshot.js'
import { INDEXEDDB_SNAPSHOT_OPEN_TIMEOUT_MS } from '../../src/core/timeouts.js'
import type {
  IndexedDbRestoreResult,
  IndexedDbSnapshotData,
  IndexedDbSnapshotLimits,
  IndexedDbSnapshotRecord,
  IndexedDbSnapshotStore,
} from '../../src/core/indexeddb-snapshot.js'

interface RawRow {
  key: unknown
  value: unknown
}

interface DecodedRow {
  key: unknown
  value: unknown
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX: Record<string, number> = Object.fromEntries(
  Array.from(B64_ALPHABET, (ch, index) => [ch, index]),
)
const MAX_ENCODE_DEPTH = 12

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    const n = a * 65536 + (b ?? 0) * 256 + (c ?? 0)
    parts.push(B64_ALPHABET[Math.floor(n / 262144)]!)
    parts.push(B64_ALPHABET[Math.floor(n / 4096) % 64]!)
    parts.push(b === undefined ? '=' : B64_ALPHABET[Math.floor(n / 64) % 64]!)
    parts.push(c === undefined ? '=' : B64_ALPHABET[n % 64]!)
  }
  return parts.join('')
}

function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.replace(/\s+/g, '')
  const padded = clean.padEnd(Math.ceil(clean.length / 4) * 4, '=')
  const groups = Math.floor(padded.length / 4)
  const out: number[] = []
  for (let i = 0; i < groups; i += 1) {
    const c0 = B64_INDEX[padded[i * 4]!]
    const c1 = B64_INDEX[padded[i * 4 + 1]!]
    const ch2 = padded[i * 4 + 2]!
    const ch3 = padded[i * 4 + 3]!
    const c2 = ch2 === '=' ? 0 : B64_INDEX[ch2]
    const c3 = ch3 === '=' ? 0 : B64_INDEX[ch3]
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
      throw new Error('invalid base64 in indexedDB snapshot')
    }
    const n = c0 * 262144 + c1 * 4096 + c2 * 64 + c3
    out.push(Math.floor(n / 65536))
    if (ch2 !== '=') out.push(Math.floor(n / 256) % 256)
    if (ch3 !== '=') out.push(n % 256)
  }
  return new Uint8Array(out)
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer
}

type TypedArrayViewConstructor = new (buffer: ArrayBuffer) => ArrayBufferView

function bytesToView(bytes: Uint8Array, ctorName: string): ArrayBufferView {
  const buffer = toExactArrayBuffer(bytes)
  if (ctorName === 'ArrayBuffer' || !ctorName) return new Uint8Array(buffer)
  const candidate = (globalThis as unknown as Record<string, unknown>)[ctorName]
  if (typeof candidate !== 'function') return new Uint8Array(buffer)
  const Ctor = candidate as TypedArrayViewConstructor
  try {
    return new Ctor(buffer)
  } catch {
    return new Uint8Array(buffer)
  }
}

async function encodeValue(value: unknown, seen: Set<object>, depth: number): Promise<unknown> {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isFinite(value) && !Object.is(value, -0)) return value
    return { __t: 'n', v: Object.is(value, -0) ? '-0' : String(value) }
  }
  if (value === undefined) return { __t: 'u' }
  if (typeof value === 'bigint') return { __t: 'i', v: value.toString() }
  if (typeof value !== 'object') throw new Error(`unsupported-type:${typeof value}`)
  if (depth >= MAX_ENCODE_DEPTH) throw new Error('max-depth')
  if (seen.has(value)) throw new Error('circular-ref')
  seen.add(value)
  try {
    const tag = Object.prototype.toString.call(value)
    if (Array.isArray(value)) {
      const items: unknown[] = []
      for (const item of value) items.push(await encodeValue(item, seen, depth + 1))
      return { __t: 'a', v: items }
    }
    if (tag === '[object Date]') {
      const time = (value as Date).getTime()
      if (!Number.isFinite(time)) throw new Error('invalid-date')
      return { __t: 'd', v: time }
    }
    if (value instanceof ArrayBuffer || tag === '[object ArrayBuffer]') {
      return {
        __t: 'b',
        v: bytesToBase64(new Uint8Array(value as ArrayBuffer)),
        ctor: 'ArrayBuffer',
      }
    }
    if (ArrayBuffer.isView(value)) {
      const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      return { __t: 'b', v: bytesToBase64(view), ctor: value.constructor.name }
    }
    if (tag === '[object Blob]') {
      const blob = value as { arrayBuffer(): Promise<ArrayBuffer>; type: string }
      const bytes = new Uint8Array(await blob.arrayBuffer())
      return { __t: 'blob', v: bytesToBase64(bytes), mime: blob.type || '' }
    }
    if (tag === '[object Map]') {
      const entries: unknown[] = []
      for (const [k, v] of (value as Map<unknown, unknown>).entries()) {
        entries.push([await encodeValue(k, seen, depth + 1), await encodeValue(v, seen, depth + 1)])
      }
      return { __t: 'm', v: entries }
    }
    if (tag === '[object Set]') {
      const items: unknown[] = []
      for (const item of (value as Set<unknown>).values()) {
        items.push(await encodeValue(item, seen, depth + 1))
      }
      return { __t: 's', v: items }
    }
    const proto = Object.getPrototypeOf(value) as object | null
    if (proto === Object.prototype || proto === null) {
      const entries: Array<[string, unknown]> = []
      for (const key of Object.keys(value)) {
        entries.push([
          key,
          await encodeValue((value as Record<string, unknown>)[key], seen, depth + 1),
        ])
      }
      return { __t: 'o', v: entries }
    }
    throw new Error(`unsupported-type:${tag}`)
  } finally {
    seen.delete(value)
  }
}

function decodeValue(encoded: unknown, depth: number): unknown {
  if (encoded === null || typeof encoded === 'string' || typeof encoded === 'boolean')
    return encoded
  if (typeof encoded === 'number') {
    if (!Number.isFinite(encoded)) throw new Error('non-finite raw number in snapshot')
    return encoded
  }
  if (depth >= MAX_ENCODE_DEPTH * 2 || !isRecord(encoded)) {
    throw new Error('invalid encoded value in indexedDB snapshot')
  }
  const tag = encoded.__t
  const payload = encoded.v
  if (tag === 'u') return undefined
  if (tag === 'n') {
    if (typeof payload !== 'string') throw new Error('invalid number tag')
    return Number(payload)
  }
  if (tag === 'i') {
    if (typeof payload !== 'string') throw new Error('invalid bigint tag')
    return BigInt(payload)
  }
  if (tag === 'd') {
    if (typeof payload !== 'number') throw new Error('invalid date tag')
    return new Date(payload)
  }
  if (tag === 'b') {
    if (typeof payload !== 'string') throw new Error('invalid binary tag')
    const bytes = base64ToBytes(payload)
    const ctor = typeof encoded.ctor === 'string' ? encoded.ctor : 'ArrayBuffer'
    return ctor === 'ArrayBuffer' ? toExactArrayBuffer(bytes) : bytesToView(bytes, ctor)
  }
  if (tag === 'blob') {
    if (typeof payload !== 'string') throw new Error('invalid blob tag')
    const bytes = base64ToBytes(payload)
    const mime = typeof encoded.mime === 'string' ? encoded.mime : ''
    return typeof Blob !== 'undefined'
      ? new Blob([bytes], { type: mime })
      : toExactArrayBuffer(bytes)
  }
  if (tag === 'a') {
    if (!Array.isArray(payload)) throw new Error('invalid array tag')
    return payload.map((item) => decodeValue(item, depth + 1))
  }
  if (tag === 'o') {
    if (!Array.isArray(payload)) throw new Error('invalid object tag')
    const out: Record<string, unknown> = {}
    for (const pair of payload) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
        throw new Error('invalid object entry tag')
      }
      Object.defineProperty(out, pair[0], {
        value: decodeValue(pair[1], depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  if (tag === 'm') {
    if (!Array.isArray(payload)) throw new Error('invalid map tag')
    const map = new Map<unknown, unknown>()
    for (const pair of payload) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('invalid map entry')
      map.set(decodeValue(pair[0], depth + 1), decodeValue(pair[1], depth + 1))
    }
    return map
  }
  if (tag === 's') {
    if (!Array.isArray(payload)) throw new Error('invalid set tag')
    return new Set(payload.map((item) => decodeValue(item, depth + 1)))
  }
  throw new Error('unknown indexedDB snapshot value tag')
}

function byteLengthOf(text: string): number {
  return typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(text).length
    : text.length * 2
}

function normalizeLimit(value: unknown, fallback: number, min: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min
    ? Math.floor(value)
    : fallback
}

function openDatabaseWithoutVersion(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`open IndexedDB ${name} timed out`))
    }, INDEXEDDB_SNAPSHOT_OPEN_TIMEOUT_MS)
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      action()
    }
    const request = factory.open(name)
    request.onsuccess = () => finish(() => resolve(request.result))
    request.onerror = () =>
      finish(() => reject(request.error ?? new Error(`open IndexedDB ${name} failed`)))
    request.onupgradeneeded = () => {
      // 不传 version 不应触发升级；若意外触发立刻中止，避免快照操作改动库结构。
      request.transaction?.abort()
    }
    request.onblocked = () => finish(() => reject(new Error(`open IndexedDB ${name} blocked`)))
  })
}

function collectStoreRawRows(
  db: IDBDatabase,
  storeName: string,
  maxRecords: number,
): Promise<{
  rows: RawRow[]
  keyPath: string | string[] | null
  autoIncrement: boolean
  hitCountLimit: boolean
}> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction
    try {
      transaction = db.transaction(storeName, 'readonly')
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const store = transaction.objectStore(storeName)
    const rawKeyPath = store.keyPath as string | string[] | null
    const keyPath =
      rawKeyPath === null || Array.isArray(rawKeyPath) || typeof rawKeyPath === 'string'
        ? rawKeyPath
        : null
    const autoIncrement = Boolean(store.autoIncrement)
    const rows: RawRow[] = []
    let hitCountLimit = false
    const request = store.openCursor()
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return
      // 同步取出快照值，后续 Blob 异步编码放到事务外，避免 cursor 所在事务已自动提交。
      const key = cursor.primaryKey as unknown
      const value = cursor.value as unknown
      if (rows.length >= maxRecords) {
        hitCountLimit = true
        return
      }
      rows.push({ key, value })
      cursor.continue()
    }
    request.onerror = () => {
      reject(request.error ?? new Error(`read store ${storeName} failed`))
    }
    transaction.oncomplete = () => {
      resolve({ rows, keyPath, autoIncrement, hitCountLimit })
    }
    transaction.onabort = () => {
      reject(transaction.error ?? new Error(`read store ${storeName} aborted`))
    }
  })
}

function keyPathsEqual(a: string | string[] | null, b: string | string[] | null): boolean {
  if (a === null || b === null) return a === b
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index])
  }
  return typeof a === 'string' && typeof b === 'string' && a === b
}

export async function dumpIndexedDbSnapshot(
  options?: Partial<IndexedDbSnapshotLimits>,
): Promise<IndexedDbSnapshotData> {
  const factory = globalThis.indexedDB
  if (!factory || typeof factory.databases !== 'function') {
    throw new Error('indexedDB.databases() is not available in this context')
  }
  const limits: IndexedDbSnapshotLimits = {
    maxDatabases: normalizeLimit(
      options?.maxDatabases,
      DEFAULT_INDEXEDDB_SNAPSHOT_LIMITS.maxDatabases,
      1,
    ),
    maxRecordsPerStore: normalizeLimit(
      options?.maxRecordsPerStore,
      DEFAULT_INDEXEDDB_SNAPSHOT_LIMITS.maxRecordsPerStore,
      1,
    ),
    maxTotalBytes: normalizeLimit(
      options?.maxTotalBytes,
      DEFAULT_INDEXEDDB_SNAPSHOT_LIMITS.maxTotalBytes,
      1024,
    ),
  }

  const infos = await factory.databases()
  const names: string[] = []
  for (const info of infos) {
    if (info.name && !names.includes(info.name)) names.push(info.name)
  }
  names.sort()

  const result: IndexedDbSnapshotData = {
    capturedAt: new Date().toISOString(),
    origin: typeof location !== 'undefined' ? location.origin : '',
    databases: [],
    skippedDatabases: 0,
    skippedRecords: 0,
    truncated: false,
    bytesApprox: 0,
    limits,
  }
  const errors: Array<{ database: string; reason: string }> = []
  let bytesUsed = byteLengthOf(
    JSON.stringify({ capturedAt: result.capturedAt, origin: result.origin }),
  )
  let stopForBytes = false

  const selectedNames = names.slice(0, limits.maxDatabases)
  if (names.length > selectedNames.length) {
    result.truncated = true
    result.skippedDatabases += names.length - selectedNames.length
  }

  for (const dbName of selectedNames) {
    if (stopForBytes) {
      result.truncated = true
      result.skippedDatabases += 1
      continue
    }
    let db: IDBDatabase | null = null
    try {
      db = await openDatabaseWithoutVersion(factory, dbName)
      const storeNames = Array.from(db.objectStoreNames as unknown as ArrayLike<string>)
      const storesOut: IndexedDbSnapshotStore[] = []
      for (const storeName of storeNames) {
        if (stopForBytes) break
        const collected = await collectStoreRawRows(db, storeName, limits.maxRecordsPerStore)
        const storeEntry: IndexedDbSnapshotStore = {
          name: storeName,
          keyPath: collected.keyPath,
          autoIncrement: collected.autoIncrement,
          records: [],
          skippedRecords: 0,
        }
        if (collected.hitCountLimit) storeEntry.truncated = true
        const skipReasons: Record<string, number> = {}
        for (const row of collected.rows) {
          try {
            const encodedKey = await encodeValue(row.key, new Set(), 0)
            const encodedValue = await encodeValue(row.value, new Set(), 0)
            const record: IndexedDbSnapshotRecord = { key: encodedKey, value: encodedValue }
            const recordBytes = byteLengthOf(JSON.stringify(record))
            if (bytesUsed + recordBytes > limits.maxTotalBytes) {
              storeEntry.truncated = true
              result.truncated = true
              stopForBytes = true
              break
            }
            bytesUsed += recordBytes
            storeEntry.records.push(record)
          } catch (error) {
            storeEntry.skippedRecords += 1
            result.skippedRecords += 1
            const reason = (error instanceof Error ? error.message : String(error)).slice(0, 80)
            skipReasons[reason] = (skipReasons[reason] ?? 0) + 1
          }
        }
        if (Object.keys(skipReasons).length > 0) storeEntry.skipReasons = skipReasons
        if (storeEntry.records.length > 0 || storeEntry.skippedRecords > 0) {
          storesOut.push(storeEntry)
        }
      }
      if (storesOut.length > 0) {
        result.databases.push({
          name: dbName,
          version: Number(db.version) || 1,
          stores: storesOut,
        })
      }
    } catch (error) {
      result.skippedDatabases += 1
      errors.push({
        database: dbName,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
      })
    } finally {
      db?.close()
    }
  }

  result.bytesApprox = bytesUsed
  if (errors.length > 0) result.errors = errors
  return result
}

function decodeStoreRows(records: readonly IndexedDbSnapshotRecord[]): {
  rows: DecodedRow[]
  skipped: number
} {
  const rows: DecodedRow[] = []
  let skipped = 0
  for (const record of records) {
    try {
      rows.push({
        key: decodeValue(record.key, 0),
        value: decodeValue(record.value, 0),
      })
    } catch {
      skipped += 1
    }
  }
  return { rows, skipped }
}

export async function restoreIndexedDbSnapshot(
  data: IndexedDbSnapshotData,
): Promise<IndexedDbRestoreResult> {
  if (!data || !Array.isArray(data.databases)) {
    throw new Error('indexedDB snapshot payload must contain a databases array')
  }
  const factory = globalThis.indexedDB
  if (!factory || typeof factory.databases !== 'function') {
    throw new Error('indexedDB.databases() is not available in this context')
  }

  const result: IndexedDbRestoreResult = {
    restoredDatabases: 0,
    restoredRecords: 0,
    skippedRecords: 0,
    skippedStores: [],
  }

  // 先用 databases() 过滤目标 origin 上不存在的库名，避免 indexedDB.open(name) 隐式新建空库。
  const existingInfos = await factory.databases()
  const existingNames = new Set<string>()
  for (const info of existingInfos) {
    if (info.name) existingNames.add(info.name)
  }

  for (const dbSnapshot of data.databases) {
    const dbName = typeof dbSnapshot?.name === 'string' ? dbSnapshot.name : ''
    const stores = Array.isArray(dbSnapshot?.stores) ? dbSnapshot.stores : []
    if (!dbName || !existingNames.has(dbName)) {
      for (const store of stores) {
        result.skippedStores.push({
          database: dbName || '(unnamed)',
          store: store.name,
          reason: 'database-not-found',
        })
      }
      continue
    }

    let db: IDBDatabase | null = null
    try {
      db = await openDatabaseWithoutVersion(factory, dbName)
      const liveNames = new Set<string>(
        Array.from(db.objectStoreNames as unknown as ArrayLike<string>),
      )
      const jobs: Array<{
        store: IndexedDbSnapshotStore
        target: IDBObjectStore
        rows: DecodedRow[]
      }> = []
      for (const store of stores) {
        if (!liveNames.has(store.name)) {
          result.skippedStores.push({
            database: dbName,
            store: store.name,
            reason: 'store-missing',
          })
          continue
        }
        const txCheck = db.transaction(store.name, 'readonly')
        const targetStore = txCheck.objectStore(store.name)
        const rawKeyPath = targetStore.keyPath as string | string[] | null
        const liveKeyPath: string | string[] | null =
          rawKeyPath === null || Array.isArray(rawKeyPath) || typeof rawKeyPath === 'string'
            ? rawKeyPath
            : null
        const decoded = decodeStoreRows(Array.isArray(store.records) ? store.records : [])
        result.skippedRecords += decoded.skipped
        if (
          liveKeyPath === null ? store.keyPath !== null : !keyPathsEqual(liveKeyPath, store.keyPath)
        ) {
          result.skippedStores.push({
            database: dbName,
            store: store.name,
            reason: 'keyPath-mismatch',
          })
          continue
        }
        jobs.push({ store, target: targetStore, rows: decoded.rows })
      }

      if (jobs.length === 0) continue

      await new Promise<void>((resolve, reject) => {
        const tx = db!.transaction(
          jobs.map((job) => job.store.name),
          'readwrite',
        )
        let putError: Error | null = null
        for (const job of jobs) {
          try {
            const liveTarget = tx.objectStore(job.store.name)
            for (const row of job.rows) {
              if (job.store.keyPath === null) {
                liveTarget.put(row.value, row.key as IDBValidKey)
              } else {
                liveTarget.put(row.value)
              }
            }
          } catch (error) {
            putError = error instanceof Error ? error : new Error(String(error))
            try {
              tx.abort()
            } catch {
              // abort 已触发时忽略重复调用
            }
            break
          }
        }
        tx.oncomplete = () => resolve()
        tx.onabort = () =>
          reject(putError ?? tx.error ?? new Error(`restore IndexedDB ${dbName} aborted`))
        tx.onerror = () => {
          // 错误详情统一在 onabort/oncomplete 分支结算，防止事务错误冒泡触发页面未捕获异常
        }
      })

      result.restoredDatabases += 1
      for (const job of jobs) result.restoredRecords += job.rows.length
    } catch (error) {
      const reason = `transaction-failed:${(error instanceof Error ? error.message : String(error)).slice(0, 60)}`
      for (const store of stores) {
        if (
          !result.skippedStores.some(
            (item) => item.database === dbName && item.store === store.name,
          )
        ) {
          result.skippedStores.push({ database: dbName, store: store.name, reason })
        }
      }
    } finally {
      db?.close()
    }
  }

  return result
}
