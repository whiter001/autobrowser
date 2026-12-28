import { describe, expect, test } from 'bun:test'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import {
  dumpIndexedDbSnapshot,
  restoreIndexedDbSnapshot,
} from '../extension/background/indexeddb-state-helper.js'
import {
  buildIndexedDbRestoreExpression,
  buildIndexedDbSnapshotExpression,
} from '../extension/background/page-script-sources.js'
import type {
  IndexedDbSnapshotData,
  IndexedDbSnapshotStore,
} from '../src/core/indexeddb-snapshot.js'

interface FakeStoreEntry {
  key: unknown
  value: unknown
}

interface FakeRequest {
  result: unknown
  error: unknown
  onsuccess: (() => void) | null
  onerror: (() => void) | null
  onupgradeneeded: (() => void) | null
  onblocked: (() => void) | null
  transaction?: FakeTransaction
}

function readPath(value: unknown, path: string): unknown {
  let current: unknown = value
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function deriveKey(value: unknown, keyPath: string | string[]): unknown {
  if (typeof keyPath === 'string') return readPath(value, keyPath)
  if (value === null || typeof value !== 'object') return undefined
  return keyPath.map((path) => readPath(value, path))
}

class FakeStore {
  readonly records = new Map<unknown, FakeStoreEntry>()
  readonly name: string
  readonly keyPath: string | string[] | null
  readonly autoIncrement: boolean

  constructor(name: string, keyPath: string | string[] | null, autoIncrement: boolean) {
    this.name = name
    this.keyPath = keyPath
    this.autoIncrement = autoIncrement
  }

  seedValues(values: readonly unknown[]): this {
    for (const value of values) {
      if (this.keyPath === null) throw new Error('seedValues requires inline keyPath')
      const key = deriveKey(value, this.keyPath)
      if (key === undefined) throw new Error('seed value is missing its keyPath key')
      this.records.set(key, { key, value })
    }
    return this
  }

  seedEntries(entries: ReadonlyArray<readonly [unknown, unknown]>): this {
    for (const [key, value] of entries) {
      this.records.set(key, { key, value })
    }
    return this
  }
}

class FakeObjectStore {
  private readonly tx: FakeTransaction
  private readonly store: FakeStore

  constructor(tx: FakeTransaction, store: FakeStore) {
    this.tx = tx
    this.store = store
  }

  get keyPath(): string | string[] | null {
    return this.store.keyPath
  }

  get autoIncrement(): boolean {
    return this.store.autoIncrement
  }

  put(value: unknown, key?: unknown): void {
    this.tx.recordBackup(this.store)
    let recordKey = key
    if (this.store.keyPath !== null) {
      recordKey = deriveKey(value, this.store.keyPath)
    }
    if (recordKey === undefined) {
      if (this.store.autoIncrement) {
        let max = 0
        for (const entry of this.store.records.values()) {
          if (typeof entry.key === 'number' && entry.key > max) max = entry.key
        }
        recordKey = max + 1
      } else {
        throw new Error(`DataError: missing key for object store ${this.store.name}`)
      }
    }
    this.store.records.set(recordKey, { key: recordKey, value })
  }

  openCursor(): FakeRequest {
    const request: FakeRequest = {
      result: null,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    }
    const entries = [...this.store.records.values()].map((entry) => ({
      key: entry.key,
      value: entry.value,
    }))
    let index = 0
    let continued = false
    const schedule = (): void => {
      queueMicrotask(() => {
        continued = false
        if (index >= entries.length) {
          request.result = null
          request.onsuccess?.()
          this.tx.completeFromCursor()
          return
        }
        const entry = entries[index]!
        index += 1
        request.result = {
          primaryKey: entry.key,
          value: entry.value,
          continue: () => {
            continued = true
            schedule()
          },
        }
        request.onsuccess?.()
        if (!continued) this.tx.completeFromCursor()
      })
    }
    schedule()
    return request
  }
}

class FakeTransaction {
  error: unknown = null
  oncomplete: (() => void) | null = null
  onabort: (() => void) | null = null
  onerror: (() => void) | null = null
  private completed = false
  private aborted = false
  private readonly backups = new Map<string, Map<unknown, FakeStoreEntry>>()
  private readonly db: FakeDatabase
  private readonly storeNames: readonly string[]

  constructor(
    db: FakeDatabase,
    storeNames: readonly string[],
    mode: 'readonly' | 'readwrite' | 'versionchange',
  ) {
    this.db = db
    this.storeNames = storeNames
    if (mode === 'readwrite') {
      // restore helper 在同步 put 循环后才挂 oncomplete；微任务在同步栈之后触发。
      queueMicrotask(() => {
        if (this.aborted || this.completed) return
        this.completed = true
        this.oncomplete?.()
      })
    }
  }

  objectStore(name: string): FakeObjectStore {
    if (!this.storeNames.includes(name)) {
      throw new Error(`NotFoundError: object store ${name} is not in transaction`)
    }
    const store = this.db.findStore(name)
    if (!store) throw new Error(`NotFoundError: object store ${name} missing`)
    return new FakeObjectStore(this, store)
  }

  recordBackup(store: FakeStore): void {
    if (this.backups.has(store.name)) return
    const backup = new Map<unknown, FakeStoreEntry>()
    for (const [key, entry] of store.records) {
      backup.set(key, { key: entry.key, value: entry.value })
    }
    this.backups.set(store.name, backup)
  }

  abort(): void {
    if (this.aborted || this.completed) return
    this.aborted = true
    for (const [name, backup] of this.backups) {
      const store = this.db.findStore(name)
      if (!store) continue
      store.records.clear()
      for (const [key, entry] of backup) store.records.set(key, entry)
    }
    queueMicrotask(() => {
      this.onabort?.()
    })
  }

  completeFromCursor(): void {
    queueMicrotask(() => {
      if (this.aborted || this.completed) return
      this.completed = true
      this.oncomplete?.()
    })
  }
}

class FakeDatabase {
  readonly stores: FakeStore[] = []
  closed = false
  readonly name: string
  version: number

  constructor(name: string, version = 1) {
    this.name = name
    this.version = version
  }

  get objectStoreNames(): string[] {
    return this.stores.map((store) => store.name)
  }

  addStore(
    name: string,
    options: { keyPath?: string | string[] | null; autoIncrement?: boolean } = {},
  ): FakeStore {
    const store = new FakeStore(
      name,
      options.keyPath === undefined ? null : options.keyPath,
      options.autoIncrement ?? false,
    )
    this.stores.push(store)
    return store
  }

  findStore(name: string): FakeStore | undefined {
    return this.stores.find((store) => store.name === name)
  }

  close(): void {
    this.closed = true
  }

  transaction(
    names: string | string[],
    mode: 'readonly' | 'readwrite' | 'versionchange',
  ): FakeTransaction {
    const storeNames = Array.isArray(names) ? names : [names]
    return new FakeTransaction(this, storeNames, mode)
  }
}

class FakeIndexedDbFactory {
  readonly dbs: FakeDatabase[] = []
  readonly openCalls: string[] = []
  upgradeEvents = 0

  addDatabase(name: string, version = 1): FakeDatabase {
    const db = new FakeDatabase(name, version)
    this.dbs.push(db)
    return db
  }

  databaseNames(): string[] {
    return this.dbs.map((db) => db.name)
  }

  databases(): Promise<Array<{ name?: string; version?: number }>> {
    return Promise.resolve(this.dbs.map((db) => ({ name: db.name, version: db.version })))
  }

  open(name: string, version?: number): FakeRequest {
    this.openCalls.push(name)
    const request: FakeRequest = {
      result: null,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    }
    queueMicrotask(() => {
      let db = this.dbs.find((item) => item.name === name)
      const needsUpgrade = !db || (version !== undefined && version > db.version)
      if (needsUpgrade) {
        if (!db) {
          db = new FakeDatabase(name, version ?? 1)
          this.dbs.push(db)
        } else if (version !== undefined) {
          db.version = version
        }
        this.upgradeEvents += 1
        request.result = db
        request.transaction = new FakeTransaction(db, [], 'versionchange')
        request.onupgradeneeded?.()
        request.onsuccess?.()
        return
      }
      request.result = db
      request.onsuccess?.()
    })
    return request
  }
}

async function withFakeIndexedDbEnvironment<T>(
  factory: FakeIndexedDbFactory,
  origin: string,
  run: () => Promise<T>,
): Promise<T> {
  const previousIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: factory,
  })
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: { origin },
  })
  try {
    return await run()
  } finally {
    if (previousIndexedDB) Object.defineProperty(globalThis, 'indexedDB', previousIndexedDB)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation)
    else Reflect.deleteProperty(globalThis, 'location')
  }
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

describe('indexedDB state helper roundtrip', () => {
  test('roundtrips mixed keyed/out-of-line stores with rich values and upsert semantics', async () => {
    const factory = new FakeIndexedDbFactory()
    const db = factory.addDatabase('appdb')
    const protoObj: Record<string, unknown> = { normal: 'x' }
    Object.defineProperty(protoObj, '__proto__', {
      value: 'owned',
      enumerable: true,
      writable: true,
      configurable: true,
    })
    const date = new Date('2026-01-02T03:04:05.000Z')
    const richValue = {
      id: 'rich',
      nested: { deep: { value: 42 }, list: [1, 'two', null, true] },
      date,
      map: new Map<unknown, unknown>([
        ['key', { inner: 'v' }],
        [7, 'seven'],
      ]),
      set: new Set<unknown>(['s1', 2]),
      bytes: new Uint8Array([1, 2, 3, 255]),
      buffer: new Uint8Array([9, 8, 7, 6]).buffer,
      blob: new Blob(['hello blob'], { type: 'text/plain' }),
      specials: {
        nan: NaN,
        infinity: Infinity,
        negZero: -0,
        undef: undefined,
        big: 12345678901234567890n,
      },
      protoObj,
    }
    const keyed = db
      .addStore('keyed', { keyPath: 'id' })
      .seedValues([richValue, { id: 'simple', flag: true }])
    const outOfLine = db.addStore('kv', { keyPath: null }).seedEntries([
      ['kv-1', { label: 'one', blob: new Blob(['kvblob'], { type: 'text/plain' }) }],
      ['kv-2', { count: 2 }],
    ])

    const snapshot = await withFakeIndexedDbEnvironment(factory, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot(),
    )

    expect(snapshot.origin).toBe('https://app.example.com')
    expect(snapshot.databases).toHaveLength(1)
    const dbSnapshot = snapshot.databases[0]!
    expect(dbSnapshot.name).toBe('appdb')
    expect(dbSnapshot.stores.map((store) => store.name).sort()).toEqual(['keyed', 'kv'])
    const keyedSnapshot = dbSnapshot.stores.find((store) => store.name === 'keyed')!
    const kvSnapshot = dbSnapshot.stores.find((store) => store.name === 'kv')!
    expect(keyedSnapshot.records).toHaveLength(2)
    expect(keyedSnapshot.truncated).toBeUndefined()
    expect(kvSnapshot.records).toHaveLength(2)
    expect(kvSnapshot.keyPath).toBeNull()

    // 修改页面原值并加入快照之外的新记录，验证 restore 是 upsert 而非清空
    keyed.records.set('rich', { key: 'rich', value: { id: 'rich', nested: 'changed' } })
    keyed.records.set('extra', { key: 'extra', value: { id: 'extra', data: 'kept' } })
    outOfLine.records.set('kv-1', { key: 'kv-1', value: { label: 'changed' } })
    outOfLine.records.set('kv-extra', { key: 'kv-extra', value: { keep: true } })

    const restoreResult = await withFakeIndexedDbEnvironment(
      factory,
      'https://app.example.com',
      () => restoreIndexedDbSnapshot(jsonClone(snapshot)),
    )

    expect(restoreResult).toEqual({
      restoredDatabases: 1,
      restoredRecords: 4,
      skippedRecords: 0,
      skippedStores: [],
    })

    const restoredRich = keyed.records.get('rich')?.value as {
      id: string
      nested: unknown
      date: Date
      map: Map<unknown, unknown>
      set: Set<unknown>
      bytes: Uint8Array
      buffer: ArrayBuffer
      blob: Blob
      specials: {
        nan: number
        infinity: number
        negZero: number
        undef?: unknown
        big: bigint
      }
      protoObj: Record<string, unknown>
    }

    expect(restoredRich.id).toBe('rich')
    expect(restoredRich.nested).toEqual({ deep: { value: 42 }, list: [1, 'two', null, true] })
    expect(restoredRich.date).toBeInstanceOf(Date)
    expect(restoredRich.date.getTime()).toBe(date.getTime())
    expect(restoredRich.map).toBeInstanceOf(Map)
    expect(restoredRich.map.get('key')).toEqual({ inner: 'v' })
    expect(restoredRich.map.get(7)).toBe('seven')
    expect(restoredRich.set).toBeInstanceOf(Set)
    expect(restoredRich.set.has('s1')).toBeTrue()
    expect(restoredRich.set.has(2)).toBeTrue()
    expect(restoredRich.bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(restoredRich.bytes)).toEqual([1, 2, 3, 255])
    expect(restoredRich.buffer).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(restoredRich.buffer))).toEqual([9, 8, 7, 6])
    expect(restoredRich.blob).toBeInstanceOf(Blob)
    expect(restoredRich.blob.type).toBe('text/plain')
    expect(await restoredRich.blob.text()).toBe('hello blob')

    const specials = restoredRich.specials
    expect(Number.isNaN(specials.nan)).toBeTrue()
    expect(specials.infinity).toBe(Infinity)
    expect(Object.is(specials.negZero, -0)).toBeTrue()
    expect(Object.prototype.hasOwnProperty.call(specials, 'undef')).toBeTrue()
    expect(specials.undef).toBeUndefined()
    expect(specials.big).toBe(12345678901234567890n)
    expect(typeof specials.big).toBe('bigint')

    const restoredProto = restoredRich.protoObj
    expect(Object.prototype.hasOwnProperty.call(restoredProto, '__proto__')).toBeTrue()
    expect(restoredProto['__proto__']).toBe('owned')
    expect(restoredProto.normal).toBe('x')
    expect(Object.getPrototypeOf(restoredProto)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).owned).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'owned')).toBeFalse()

    expect(keyed.records.get('extra')?.value).toEqual({ id: 'extra', data: 'kept' })
    const restoredKv1 = outOfLine.records.get('kv-1')?.value as {
      label: string
      blob: Blob
    }
    expect(restoredKv1.label).toBe('one')
    expect(await restoredKv1.blob.text()).toBe('kvblob')
    expect(outOfLine.records.get('kv-2')?.value).toEqual({ count: 2 })
    expect(outOfLine.records.get('kv-extra')?.value).toEqual({ keep: true })
  }, 30_000)
})

describe('indexedDB snapshot limits and skipped records', () => {
  test('skips circular and function records while exporting other rows', async () => {
    const factory = new FakeIndexedDbFactory()
    const db = factory.addDatabase('skipdb')
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    db.addStore('keyed', { keyPath: 'id' }).seedValues([
      { id: 'ok', data: 'keep' },
      { id: 'cycle', self: circular },
      { id: 'fn', handler: () => 1 },
    ])

    const snapshot = await withFakeIndexedDbEnvironment(factory, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot(),
    )

    expect(snapshot.skippedRecords).toBe(2)
    const storeSnapshot = snapshot.databases[0]?.stores[0]
    expect(storeSnapshot?.name).toBe('keyed')
    expect(storeSnapshot?.records).toHaveLength(1)
    expect(storeSnapshot?.skippedRecords).toBe(2)
    expect(storeSnapshot?.skipReasons?.['circular-ref']).toBe(1)
    expect(storeSnapshot?.skipReasons?.['unsupported-type:function']).toBe(1)
    expect(JSON.stringify(storeSnapshot?.records[0])).toContain('keep')
  })

  test('marks store truncated when maxRecordsPerStore is reached', async () => {
    const factory = new FakeIndexedDbFactory()
    const db = factory.addDatabase('limitdb')
    db.addStore('keyed', { keyPath: 'id' }).seedValues([
      { id: 'r1', value: 1 },
      { id: 'r2', value: 2 },
      { id: 'r3', value: 3 },
    ])

    const snapshot = await withFakeIndexedDbEnvironment(factory, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot({ maxRecordsPerStore: 1 }),
    )

    expect(snapshot.limits.maxRecordsPerStore).toBe(1)
    const storeSnapshot = snapshot.databases[0]?.stores[0]
    expect(storeSnapshot?.records).toHaveLength(1)
    expect(storeSnapshot?.truncated).toBeTrue()
  })

  test('stops at maxTotalBytes, marks result truncated and never exceeds byte budget', async () => {
    const factory = new FakeIndexedDbFactory()
    const db = factory.addDatabase('bytedb')
    db.addStore('keyed', { keyPath: 'id' }).seedValues([
      { id: 'r0', blob: 'x'.repeat(700) },
      { id: 'r1', blob: 'x'.repeat(700) },
      { id: 'r2', blob: 'x'.repeat(700) },
    ])

    const snapshot = await withFakeIndexedDbEnvironment(factory, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot({ maxTotalBytes: 1200 }),
    )

    expect(snapshot.limits.maxTotalBytes).toBe(1200)
    expect(snapshot.truncated).toBeTrue()
    expect(snapshot.bytesApprox).toBeLessThanOrEqual(1200)
    const totalRecords = snapshot.databases
      .flatMap((database) => database.stores)
      .reduce((sum, store: IndexedDbSnapshotStore) => sum + store.records.length, 0)
    expect(totalRecords).toBeLessThan(3)
  })
})

describe('indexedDB restore target validation', () => {
  test('does not open missing databases and reports missing stores or keyPath mismatch', async () => {
    const source = new FakeIndexedDbFactory()
    source
      .addDatabase('missing-db')
      .addStore('s', { keyPath: 'id' })
      .seedValues([{ id: 'm1', v: 1 }])
    const sourcePresent = source.addDatabase('present')
    sourcePresent.addStore('items', { keyPath: 'id' }).seedValues([{ id: 'a', value: 'new' }])
    sourcePresent
      .addStore('no-such-store', { keyPath: 'id' })
      .seedValues([{ id: 'n1', value: 'x' }])
    sourcePresent
      .addStore('wrong-key', { keyPath: 'name' })
      .seedValues([{ name: 'w1', value: 'wrong' }])
    const snapshot = await withFakeIndexedDbEnvironment(source, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot(),
    )

    const target = new FakeIndexedDbFactory()
    const targetPresent = target.addDatabase('present')
    const targetItems = targetPresent.addStore('items', { keyPath: 'id' }).seedValues([
      { id: 'keep', value: 'keep-me' },
      { id: 'a', value: 'old' },
    ])
    targetPresent.addStore('wrong-key', { keyPath: 'id' })

    const result = await withFakeIndexedDbEnvironment(target, 'https://app.example.com', () =>
      restoreIndexedDbSnapshot(jsonClone(snapshot)),
    )

    expect(target.openCalls).toEqual(['present'])
    expect(target.upgradeEvents).toBe(0)
    expect(target.databaseNames()).toEqual(['present'])
    expect(result).toEqual({
      restoredDatabases: 1,
      restoredRecords: 1,
      skippedRecords: 0,
      skippedStores: [
        { database: 'missing-db', store: 's', reason: 'database-not-found' },
        { database: 'present', store: 'no-such-store', reason: 'store-missing' },
        { database: 'present', store: 'wrong-key', reason: 'keyPath-mismatch' },
      ],
    })
    expect(targetItems.records.get('a')?.value).toEqual({ id: 'a', value: 'new' })
    expect(targetItems.records.get('keep')?.value).toEqual({ id: 'keep', value: 'keep-me' })
  })
})

describe('compiled indexedDB helper expressions', () => {
  function sandboxFor(factory: FakeIndexedDbFactory, origin: string) {
    return {
      indexedDB: factory,
      location: { origin },
      Blob,
      TextEncoder,
      ArrayBuffer,
      Uint8Array,
      Map,
      Set,
      Date,
      BigInt,
      setTimeout,
      clearTimeout,
    }
  }

  test('buildIndexedDbSnapshotExpression executes self-contained in a sandbox', async () => {
    const factory = new FakeIndexedDbFactory()
    const db = factory.addDatabase('sandbox-db')
    const context = createContext(sandboxFor(factory, 'https://sandbox.example'))
    // 沙箱内创建测试数据，模拟页面内对象原型；跨 realm 的普通对象原型不匹配会被判为不支持类型
    const seeded = runInContext(
      `([
        { id: 'a', nested: { text: 'hello' }, when: new Date('2026-02-03T04:05:06.000Z') },
        { id: 'b', map: new Map([['k', 1]]), set: new Set([1, 2]), blob: new Blob(['sb'], { type: 'text/plain' }) },
      ])`,
      context,
    ) as unknown[]
    db.addStore('items', { keyPath: 'id' }).seedValues(seeded)

    const snapshot = (await runInContext(
      buildIndexedDbSnapshotExpression(),
      context,
    )) as IndexedDbSnapshotData

    expect(snapshot.origin).toBe('https://sandbox.example')
    expect(snapshot.skippedRecords).toBe(0)
    expect(snapshot.databases.map((database) => database.name)).toEqual(['sandbox-db'])
    expect(snapshot.databases[0]?.stores[0]?.records).toHaveLength(2)
    expect(JSON.stringify(snapshot)).toContain('hello')
    expect(factory.upgradeEvents).toBe(0)
  })

  test('buildIndexedDbRestoreExpression executes self-contained in a sandbox', async () => {
    const source = new FakeIndexedDbFactory()
    source
      .addDatabase('present')
      .addStore('items', { keyPath: 'id' })
      .seedValues([{ id: 'a', value: 'restored' }])
    const snapshot = await withFakeIndexedDbEnvironment(source, 'https://app.example.com', () =>
      dumpIndexedDbSnapshot(),
    )

    const target = new FakeIndexedDbFactory()
    const targetItems = target
      .addDatabase('present')
      .addStore('items', { keyPath: 'id' })
      .seedValues([{ id: 'a', value: 'old' }])

    const restoreResult = await runInNewContext(
      buildIndexedDbRestoreExpression(jsonClone(snapshot)),
      sandboxFor(target, 'https://app.example.com'),
    )

    expect(restoreResult).toEqual({
      restoredDatabases: 1,
      restoredRecords: 1,
      skippedRecords: 0,
      skippedStores: [],
    })
    expect(targetItems.records.get('a')?.value).toEqual({ id: 'a', value: 'restored' })
    expect(target.upgradeEvents).toBe(0)
    expect(target.openCalls).toEqual(['present'])
  })
})
