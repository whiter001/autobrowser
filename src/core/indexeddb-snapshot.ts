/**
 * IndexedDB 登录态快照的数据结构（JSON 可序列化）与默认上限常量。
 * 这里只放纯类型与数字常量：DOM 类型和页面 API 留给页面 helper 模块使用，保证 src/core 同构纯净。
 */

export interface IndexedDbSnapshotLimits {
  maxDatabases: number
  maxRecordsPerStore: number
  maxTotalBytes: number
}

export const DEFAULT_INDEXEDDB_SNAPSHOT_LIMITS: IndexedDbSnapshotLimits = {
  maxDatabases: 20,
  maxRecordsPerStore: 1000,
  maxTotalBytes: 4 * 1024 * 1024,
}

export interface IndexedDbSnapshotRecord {
  /** 结构化编码后的 key 与 value（见 indexeddb-state-helper 的编码格式）。 */
  key: unknown
  value: unknown
}

export interface IndexedDbSnapshotStore {
  name: string
  keyPath: string | string[] | null
  autoIncrement: boolean
  records: IndexedDbSnapshotRecord[]
  skippedRecords: number
  skipReasons?: Record<string, number>
  truncated?: boolean
}

export interface IndexedDbSnapshotDatabase {
  name: string
  version: number
  stores: IndexedDbSnapshotStore[]
}

export interface IndexedDbSnapshotData {
  capturedAt: string
  origin: string
  databases: IndexedDbSnapshotDatabase[]
  skippedDatabases: number
  skippedRecords: number
  truncated: boolean
  bytesApprox: number
  limits: IndexedDbSnapshotLimits
  /** 读取失败的库及原因（库级失败不影响其它库继续导出）。 */
  errors?: Array<{ database: string; reason: string }>
}

export interface IndexedDbRestoreResult {
  restoredDatabases: number
  restoredRecords: number
  skippedRecords: number
  skippedStores: Array<{ database: string; store: string; reason: string }>
}
