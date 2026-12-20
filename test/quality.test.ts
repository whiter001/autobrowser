import { describe, expect, test } from 'bun:test'
import { readDotPath } from '../src/node/path.js'
import {
  canonicalizeUniqueKey,
  evaluateFinalQuality,
  evaluateItemQuality,
  FinalQualityEvaluator,
  normalizeCollectExpect,
  normalizeExtractExpect,
  normalizeQualityPath,
  QUALITY_MAX_FAILURES,
  QUALITY_MAX_SAMPLES,
  readQualityPath,
} from '../src/node/quality.js'

// ---------- spec 校验 ----------

describe('normalizeQualityPath', () => {
  test('接受点路径并去掉两端空白', () => {
    expect(normalizeQualityPath(' title ', 'path')).toBe('title')
    expect(normalizeQualityPath('data.items.0.id', 'path')).toBe('data.items.0.id')
  })

  const invalid: Array<[string, unknown]> = [
    ['非字符串', 1],
    ['空字符串', ''],
    ['只有空白', '   '],
    ['空段', 'a..b'],
    ['结尾的点', 'a.'],
    ['原型键', '__proto__'],
    ['构造器', 'constructor'],
    ['嵌套原型键', 'a.__proto__.b'],
  ]

  for (const [label, value] of invalid) {
    test(`拒绝非法路径：${label}`, () => {
      expect(() => normalizeQualityPath(value, 'path')).toThrow()
    })
  }
})

describe('normalizeExtractExpect', () => {
  test('接受合法断言并保持形状', () => {
    const normalized = normalizeExtractExpect({
      minItems: 3,
      maxInvalidRatio: 0.25,
      nonEmpty: ['title', 'author.name'],
      pattern: { title: '^W' },
      range: { price: { min: 1, max: 100 } },
    })

    expect(normalized).toEqual({
      minItems: 3,
      maxInvalidRatio: 0.25,
      nonEmpty: ['title', 'author.name'],
      pattern: { title: '^W' },
      range: { price: { min: 1, max: 100 } },
    })
  })

  test('省略的断言不会凭空出现', () => {
    expect(normalizeExtractExpect({ minItems: 1 })).toEqual({ minItems: 1 })
  })

  const invalid: Array<[string, unknown]> = [
    ['非对象', 'x'],
    ['未知键', { minItems: 1, nope: true }],
    ['minItems 为负', { minItems: -1 }],
    ['minItems 非整数', { minItems: 1.5 }],
    ['minItems 为字符串', { minItems: '3' }],
    ['maxInvalidRatio 小于 0', { maxInvalidRatio: -0.1 }],
    ['maxInvalidRatio 大于 1', { maxInvalidRatio: 1.1 }],
    ['maxInvalidRatio 非数值', { maxInvalidRatio: '0.5' }],
    ['maxInvalidRatio 为 NaN', { maxInvalidRatio: Number.NaN }],
    ['nonEmpty 不是数组', { nonEmpty: 'title' }],
    ['nonEmpty 含空路径', { nonEmpty: [''] }],
    ['nonEmpty 含原型键', { nonEmpty: ['__proto__'] }],
    ['pattern 不是对象', { pattern: 'title' }],
    ['pattern 的正则非法', { pattern: { title: '([' } }],
    ['pattern 的正则不是字符串', { pattern: { title: 1 } }],
    ['pattern 的键是原型键', JSON.parse('{"pattern":{"__proto__":"a"}}')],
    ['range 不是对象', { range: 'price' }],
    ['range 的值不是对象', { range: { price: 1 } }],
    ['range 含未知键', { range: { price: { min: 1, max: 2, step: 1 } } }],
    ['range 的 min 不是有限数', { range: { price: { min: Number.POSITIVE_INFINITY } } }],
    ['range 的 max 不是有限数', { range: { price: { max: Number.NaN } } }],
    ['range 的 min 大于 max', { range: { price: { min: 10, max: 1 } } }],
    ['range 的键是原型键', { range: { constructor: { min: 1 } } }],
  ]

  for (const [label, value] of invalid) {
    test(`拒绝非法 expect：${label}`, () => {
      expect(() => normalizeExtractExpect(value)).toThrow()
    })
  }
})

describe('normalizeCollectExpect', () => {
  test('页级断言不含 maxInvalidRatio', () => {
    const normalized = normalizeCollectExpect({
      page: {
        minItems: 2,
        nonEmpty: ['title'],
        pattern: { id: '^\\d+$' },
        range: { price: { min: 0 } },
      },
      final: { totalMinItems: 10, uniqueBy: 'id', maxMissingRatio: { title: 0.1 } },
    })

    expect(normalized?.page).toEqual({
      minItems: 2,
      nonEmpty: ['title'],
      pattern: { id: '^\\d+$' },
      range: { price: { min: 0 } },
    })
    expect(normalized?.final).toEqual({
      totalMinItems: 10,
      uniqueBy: 'id',
      maxMissingRatio: { title: 0.1 },
    })
  })

  test('省略 expect 时返回 undefined', () => {
    expect(normalizeCollectExpect(undefined)).toBeUndefined()
  })

  const invalid: Array<[string, unknown]> = [
    ['非对象', []],
    ['未知顶层键', { nope: 1 }],
    ['页级含 maxInvalidRatio', { page: { maxInvalidRatio: 0.5 } }],
    ['页级含未知键', { page: { minItems: 1, nope: 1 } }],
    ['最终含未知键', { final: { nope: 1 } }],
    ['final.totalMinItems 为负', { final: { totalMinItems: -1 } }],
    ['final.uniqueBy 是原型键', { final: { uniqueBy: '__proto__' } }],
    ['final.maxMissingRatio 超界', { final: { maxMissingRatio: { title: 1.5 } } }],
    ['final.maxMissingRatio 为负', { final: { maxMissingRatio: { title: -0.5 } } }],
    ['final.maxMissingRatio 的键是原型键', { final: { maxMissingRatio: { constructor: 0.5 } } }],
  ]

  for (const [label, value] of invalid) {
    test(`拒绝非法 collect expect：${label}`, () => {
      expect(() => normalizeCollectExpect(value)).toThrow()
    })
  }
})

// ---------- 条目级求值 ----------

describe('evaluateItemQuality', () => {
  const items = [
    { title: 'Widget A', price: 19.5, author: { name: 'Ada' } },
    { title: 'Widget B', price: 25, author: { name: '' } },
    { title: '', price: 'abc', author: { name: 'Bob' } },
  ]

  test('minItems 比较有效条目数', () => {
    expect(evaluateItemQuality(items, { minItems: 3 }).ok).toBe(true)
    const failed = evaluateItemQuality(items, { minItems: 4 })
    expect(failed.ok).toBe(false)
    expect(failed.failures[0]).toMatchObject({
      rule: 'MIN_ITEMS',
      expected: 4,
      actual: 3,
    })
    expect(failed.stats.itemCount).toBe(3)
  })

  test('invalidRatio 用无效条目数计算，分母为 0 时是 0', () => {
    const empty = evaluateItemQuality([], { maxInvalidRatio: 0 }, { invalidCount: 0 })
    expect(empty.stats.invalidRatio).toBe(0)
    expect(empty.ok).toBe(true)

    const failed = evaluateItemQuality(items, { maxInvalidRatio: 0.2 }, { invalidCount: 2 })
    expect(failed.stats.invalidRatio).toBeCloseTo(2 / 5)
    expect(failed.ok).toBe(false)
    expect(failed.failures[0]).toMatchObject({ rule: 'MAX_INVALID_RATIO' })

    // 分母为 0（没有有效条目也没有无效条目）时占比是 0，不会误判
    expect(evaluateItemQuality([], { maxInvalidRatio: 0 }).ok).toBe(true)
  })

  test('nonEmpty 对 null/undefined/空字符串失败，0 与 false 通过', () => {
    const rows = [
      { title: 'ok' },
      { title: null },
      { title: '' },
      { title: undefined },
      { title: 0 },
      { title: false },
    ]
    const evaluation = evaluateItemQuality(rows, { nonEmpty: ['title'] })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.stats.missingCounts.title).toBe(3)
    expect(evaluation.failures[0]).toMatchObject({ rule: 'NON_EMPTY', field: 'title', count: 3 })
  })

  test('nonEmpty 支持点路径', () => {
    const evaluation = evaluateItemQuality(items, { nonEmpty: ['author.name'] })
    expect(evaluation.stats.missingCounts['author.name']).toBe(1)
    expect(evaluation.failures[0]).toMatchObject({ field: 'author.name' })
  })

  test('pattern 对字符串化标量匹配，null 与对象失败', () => {
    const rows = [{ id: 42 }, { id: '42' }, { id: null }, { id: { value: 42 } }]
    const evaluation = evaluateItemQuality(rows, { pattern: { id: '^\\d+$' } })
    expect(evaluation.stats.patternFailures.id).toBe(2)
    expect(evaluation.failures[0]).toMatchObject({ rule: 'PATTERN', field: 'id' })
  })

  test('range 只接受有限数值', () => {
    const rows = [
      { price: 10 },
      { price: 20 },
      { price: '30' },
      { price: Number.NaN },
      { price: 5 },
    ]
    const evaluation = evaluateItemQuality(rows, { range: { price: { min: 6, max: 15 } } })
    // 20 越界、'30' 不是数值、NaN 不是有限数值、5 低于下限
    expect(evaluation.stats.rangeFailures.price).toBe(4)
    expect(evaluation.failures[0]).toMatchObject({ rule: 'RANGE', field: 'price' })
  })

  test('失败按字段聚合并有界', () => {
    const nonEmpty: Record<string, true> = {}
    for (let index = 0; index < 30; index += 1) nonEmpty[`field${index}`] = true
    const rows = Array.from({ length: 10 }, () => ({}))
    const evaluation = evaluateItemQuality(rows, { nonEmpty: Object.keys(nonEmpty) })

    expect(evaluation.ok).toBe(false)
    expect(evaluation.failures).toHaveLength(QUALITY_MAX_FAILURES)
    expect(evaluation.failureCount).toBe(30)
    expect(evaluation.failuresTruncated).toBe(true)
    // 每个字段只带有限个样本行号
    expect(evaluation.failures[0]!.samples.length).toBeLessThanOrEqual(QUALITY_MAX_SAMPLES)
    expect(evaluation.failures[0]!.count).toBe(10)
  })

  test('没有断言时恒定通过', () => {
    expect(evaluateItemQuality(items, {}).ok).toBe(true)
  })

  test('单趟求值保持失败顺序、统计键与样本行号', () => {
    const rows = [
      { title: 'ok', meta: { author: 'Ada', slug: 'abc' }, code: 'AB', price: 10, score: 3 },
      { title: '', meta: { author: 'Bob', slug: 'valid-slug' }, code: 'A1', price: 50, score: 5 },
      { title: '', meta: { author: null, slug: 'BAD' }, code: 'ABC', price: 100, score: 1 },
      { title: 'T3', meta: { author: 'Dan', slug: 'ok-slug' }, code: '', price: 101, score: 0 },
      {
        title: 'T4',
        meta: { author: 'Eve', slug: '' },
        code: 'X',
        price: Number.NaN,
        score: '3',
      },
      { title: null, meta: {}, code: 'YZ', price: Number.POSITIVE_INFINITY, score: 2 },
      // meta 整个缺失：嵌套路径同时计入 nonEmpty 与 pattern 失败
      { title: '', code: '12', price: -1, score: 6 },
      {
        title: '   ',
        meta: { author: '   ', slug: 'x' },
        code: 'LAST',
        price: 0,
        score: 2,
      },
      { title: '', meta: { author: 'Gus', slug: 'good' }, code: 'bad!', price: 20, score: 4 },
      { title: '', meta: { author: '', slug: 'ok' }, code: 'OK', price: 30, score: 3 },
    ].map((row, index) => ({ id: index, status: 'active', rank: 3, ...row }))

    const evaluation = evaluateItemQuality(rows, {
      nonEmpty: ['title', 'meta.author', 'id'],
      pattern: {
        code: '^[A-Z]+$',
        'meta.slug': '^[a-z-]+$',
        status: '^active$',
      },
      range: {
        price: { min: 0, max: 100 },
        score: { min: 1, max: 5 },
        rank: { min: 1, max: 5 },
      },
    })

    expect(evaluation).toEqual({
      ok: false,
      failures: [
        {
          rule: 'NON_EMPTY',
          field: 'title',
          message: '6 item(s) have an empty or missing "title"',
          count: 6,
          samples: [1, 2, 5, 6, 8],
        },
        {
          rule: 'NON_EMPTY',
          field: 'meta.author',
          message: '4 item(s) have an empty or missing "meta.author"',
          count: 4,
          samples: [2, 5, 6, 9],
        },
        {
          rule: 'PATTERN',
          field: 'code',
          message: '4 item(s) do not match "^[A-Z]+$" for "code"',
          count: 4,
          samples: [1, 3, 6, 8],
        },
        {
          rule: 'PATTERN',
          field: 'meta.slug',
          message: '4 item(s) do not match "^[a-z-]+$" for "meta.slug"',
          count: 4,
          samples: [2, 4, 5, 6],
        },
        {
          rule: 'RANGE',
          field: 'price',
          message: '4 item(s) are outside the allowed range for "price"',
          count: 4,
          samples: [3, 4, 5, 6],
        },
        {
          rule: 'RANGE',
          field: 'score',
          message: '3 item(s) are outside the allowed range for "score"',
          count: 3,
          samples: [3, 4, 6],
        },
      ],
      failureCount: 6,
      failuresTruncated: false,
      stats: {
        itemCount: 10,
        invalidCount: 0,
        invalidRatio: 0,
        missingCounts: { title: 6, 'meta.author': 4, id: 0 },
        patternFailures: { code: 4, 'meta.slug': 4, status: 0 },
        rangeFailures: { price: 4, score: 3, rank: 0 },
      },
    })
  })
})

describe('canonicalizeUniqueKey', () => {
  test('数字、字符串、布尔互相可区分', () => {
    const keys = [canonicalizeUniqueKey(1), canonicalizeUniqueKey('1'), canonicalizeUniqueKey(true)]
    expect(new Set(keys).size).toBe(3)
  })

  test('对象与它的 JSON 文本不是同一个键', () => {
    expect(canonicalizeUniqueKey({ a: 1 })).not.toBe(canonicalizeUniqueKey('{"a":1}'))
  })

  test('数组与它的 JSON 文本不是同一个键', () => {
    expect(canonicalizeUniqueKey([1, 2])).not.toBe(canonicalizeUniqueKey('[1,2]'))
  })

  test('对象键序不同但结构相同时键相同', () => {
    expect(canonicalizeUniqueKey({ a: 1, b: 2 })).toBe(canonicalizeUniqueKey({ b: 2, a: 1 }))
  })

  test('无法序列化的值返回 undefined', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(canonicalizeUniqueKey(circular)).toBeUndefined()
    expect(canonicalizeUniqueKey(() => 'x')).toBeUndefined()
    expect(canonicalizeUniqueKey(Symbol('x'))).toBeUndefined()
    // 非普通对象没有稳定的结构表示，按不可用处理而不是误判成同一个键
    expect(canonicalizeUniqueKey(new Date(0))).toBeUndefined()
  })

  test('取值时抛错的属性不会让闸门崩掉', () => {
    const hostile = {
      get boom(): string {
        throw new Error('nope')
      },
    }
    expect(canonicalizeUniqueKey(hostile)).toBeUndefined()
  })

  test('同一个对象在兄弟字段里重复出现不算循环引用', () => {
    const shared = { a: 1 }
    expect(canonicalizeUniqueKey({ x: shared, y: shared })).toBeDefined()
  })
})

describe('readQualityPath', () => {
  test('按点路径读取对象与数组', () => {
    expect(readQualityPath({ data: { items: [{ id: 1 }] } }, 'data.items.0.id')).toBe(1)
    expect(readQualityPath({ data: null }, 'data.items')).toBeUndefined()
    expect(readQualityPath({}, 'missing')).toBeUndefined()
  })

  test('只读自有属性，不穿透原型', () => {
    expect(readQualityPath({}, 'toString')).toBeUndefined()
    expect(readQualityPath({ toString: 'own' }, 'toString')).toBe('own')
  })

  test('接受预编译 segments 数组，与字符串形式一致', () => {
    const value = {
      data: {
        items: [
          { profile: { name: 'Ada' } },
          { profile: { name: 'Bob' } },
          { profile: { name: 'Cara' } },
        ],
      },
    }
    const segments = ['data', 'items', '1', 'profile', 'name'] as const
    expect(readQualityPath(value, segments)).toBe('Bob')
    expect(readQualityPath(value, 'data.items.1.profile.name')).toBe('Bob')

    // 数组下标越界与非数字段的行为和原字符串路径一致
    expect(readQualityPath(value, ['data', 'items', 'x', 'profile'])).toBeUndefined()
    expect(readQualityPath(value, 'data.items.x.profile')).toBeUndefined()
    expect(readQualityPath(value, ['data', 'items', '9'])).toBeUndefined()
    expect(readQualityPath(value, 'data.items.9')).toBeUndefined()

    // 数组是已编译 segments：单段中的点不会被再次拆分
    expect(readQualityPath({ 'a.b': 7 }, ['a.b'])).toBe(7)
    expect(readQualityPath({ 'a.b': 7 }, 'a.b')).toBeUndefined()

    const inherited = Object.create({ inherited: { value: 'proto' } })
    expect(readQualityPath(inherited, ['inherited', 'value'])).toBeUndefined()
    expect(readQualityPath(inherited, 'inherited.value')).toBeUndefined()
    expect(readQualityPath({ inherited: { value: 'own' } }, ['inherited', 'value'])).toBe('own')

    // preserve 模式不清理未处理数组：空段与空白段仍按原样作为段名，与字符串形式一致
    const preserveValue = { ' data ': { '': { ' items ': 5 } } }
    expect(readQualityPath(preserveValue, [' data ', '', ' items '])).toBe(5)
    expect(readQualityPath(preserveValue, ' data .. items ')).toBe(5)
    expect(readQualityPath({ data: { items: 5 } }, [' data ', 'items'])).toBeUndefined()
    expect(readQualityPath({ data: { items: 5 } }, ' data .items')).toBeUndefined()
  })
})

describe('readDotPath', () => {
  test('数组 segments 与字符串路径遵循相同的 segmentMode 与 ownOnly', () => {
    const value = { data: { items: [{ price: 5 }] } }
    const segments = ['data', 'items', '0', 'price'] as const
    expect(readDotPath(value, segments, { segmentMode: 'preserve', ownOnly: true })).toBe(5)
    expect(
      readDotPath(value, 'data.items.0.price', { segmentMode: 'preserve', ownOnly: true }),
    ).toBe(5)
    expect(
      readDotPath(value, ' data . items . 0 . price ', {
        segmentMode: 'trim-and-drop-empty',
        ownOnly: true,
      }),
    ).toBe(5)
    expect(
      readDotPath(value, segments, { segmentMode: 'trim-and-drop-empty', ownOnly: true }),
    ).toBe(5)

    const inherited = Object.create({ secret: { value: 1 } })
    const options = { segmentMode: 'preserve', ownOnly: true } as const
    expect(readDotPath(inherited, 'secret.value', options)).toBeUndefined()
    expect(readDotPath(inherited, ['secret', 'value'], options)).toBeUndefined()
    expect(
      readDotPath(inherited, ['secret', 'value'], { segmentMode: 'preserve', ownOnly: false }),
    ).toBe(1)
  })

  test('未清理数组在 trim-and-drop-empty 下与字符串一致且不会二次拆分', () => {
    const value = { data: { items: [{ price: 5 }] } }
    const trimOptions = { segmentMode: 'trim-and-drop-empty', ownOnly: true } as const
    const dirtySegments = [' data ', '', ' items ', ' 0 ', ' price '] as const
    expect(readDotPath(value, dirtySegments, trimOptions)).toBe(5)
    expect(readDotPath(value, ' data .. items . 0 . price ', trimOptions)).toBe(5)
    expect(readDotPath(value, [' data ', 'items', '0', 'price'], trimOptions)).toBe(5)

    // 数组跳过 split：单段里的点不会二次拆开，但段本身仍统一 trim/drop-empty
    expect(readDotPath({ 'a.b': { c: 7 } }, [' a.b ', '', ' c '], trimOptions)).toBe(7)
    expect(readDotPath({ a: { b: { c: 7 } } }, [' a.b ', '', ' c '], trimOptions)).toBeUndefined()

    // 全空白/空段清理后没有任何段：返回根对象
    const root = { data: { items: [{ price: 5 }] } }
    expect(readDotPath(root, ['   ', '', '\t', '  '], trimOptions)).toBe(root)
    expect(readDotPath(root, ['   '], trimOptions)).toBe(root)
    expect(readDotPath(root, '   . .\t.  ', trimOptions)).toBe(root)

    // preserve 行为不变：数组和字符串都不 trim/drop-empty
    const preserveOptions = { segmentMode: 'preserve', ownOnly: true } as const
    const preserveValue = { ' data ': { items: 5 } }
    expect(readDotPath(preserveValue, [' data ', 'items'], preserveOptions)).toBe(5)
    expect(readDotPath(preserveValue, ' data .items', preserveOptions)).toBe(5)
    expect(
      readDotPath({ data: { items: 5 } }, [' data ', 'items'], preserveOptions),
    ).toBeUndefined()
  })
})

// ---------- 最终求值 ----------

describe('evaluateFinalQuality', () => {
  test('totalMinItems 统计输出条目数', () => {
    const rows = [{ id: 1 }, { id: 2 }]
    expect(evaluateFinalQuality(rows, { totalMinItems: 2 }).ok).toBe(true)
    const failed = evaluateFinalQuality(rows, { totalMinItems: 3 })
    expect(failed.ok).toBe(false)
    expect(failed.failures[0]).toMatchObject({ rule: 'TOTAL_MIN_ITEMS', expected: 3, actual: 2 })
    expect(failed.totalCount).toBe(2)
  })

  test('uniqueBy 对缺失键与重复键都失败', () => {
    const rows = [{ id: 'a' }, { id: 'a' }, { id: null }]
    const failed = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(failed.ok).toBe(false)
    expect(failed.duplicateCount).toBe(1)
    expect(failed.failures[0]).toMatchObject({ rule: 'UNIQUE_BY', field: 'id' })
    expect(failed.failures[0]!.count).toBe(2)
  })

  test('uniqueBy 通过时没有失败', () => {
    const rows = [{ id: 'a' }, { id: 'b' }]
    expect(evaluateFinalQuality(rows, { uniqueBy: 'id' }).ok).toBe(true)
  })

  test('uniqueBy 区分数字与同名字符串', () => {
    const rows = [{ id: 1 }, { id: '1' }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(true)
    expect(evaluation.duplicateCount).toBe(0)
  })

  test('uniqueBy 区分布尔与同名字符串', () => {
    const rows = [{ id: true }, { id: 'true' }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(true)
    expect(evaluation.duplicateCount).toBe(0)
  })

  test('uniqueBy 区分对象与它的 JSON 文本', () => {
    const rows = [{ id: { a: 1 } }, { id: '{"a":1}' }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(true)
    expect(evaluation.duplicateCount).toBe(0)
  })

  test('uniqueBy 区分数组与它的 JSON 文本', () => {
    const rows = [{ id: [1, 2] }, { id: '[1,2]' }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(true)
    expect(evaluation.duplicateCount).toBe(0)
  })

  test('uniqueBy 对同结构对象不受键序影响', () => {
    const rows = [{ id: { a: 1, b: 2 } }, { id: { b: 2, a: 1 } }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.duplicateCount).toBe(1)
  })

  test('uniqueBy 对循环引用安全失败而不是崩溃', () => {
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    const rows = [{ id: circular }, { id: { name: 'loop' } }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(false)
    // 循环引用的键算不可用，既不算缺失也不算重复，更不能崩掉
    expect(evaluation.unusableKeyCount).toBe(1)
    expect(evaluation.duplicateCount).toBe(0)
    expect(evaluation.failures[0]).toMatchObject({ rule: 'UNIQUE_BY', field: 'id' })
  })

  test('uniqueBy 对无法序列化的值安全失败', () => {
    const rows = [{ id: () => 'x' }, { id: 'x' }]
    const evaluation = evaluateFinalQuality(rows, { uniqueBy: 'id' })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.unusableKeyCount).toBe(1)
    expect(evaluation.duplicateCount).toBe(0)
  })

  test('maxMissingRatio 统计 null/undefined/空串的占比', () => {
    const rows = [{ title: 'a' }, { title: '' }, { title: null }, {}]
    const failed = evaluateFinalQuality(rows, { maxMissingRatio: { title: 0.5 } })
    expect(failed.ok).toBe(false)
    expect(failed.missingCounts.title).toBe(3)
    expect(failed.failures[0]).toMatchObject({ rule: 'MISSING_RATIO', field: 'title' })

    expect(evaluateFinalQuality(rows, { maxMissingRatio: { title: 0.75 } }).ok).toBe(true)
  })

  test('增量求值器与一次性求值结果一致', () => {
    const rows = [{ id: 'a', title: 'x' }, { id: 'b' }]
    const assertions = { totalMinItems: 2, uniqueBy: 'id', maxMissingRatio: { title: 0.5 } }
    const evaluator = new FinalQualityEvaluator(assertions)
    for (const row of rows) evaluator.add(row)
    expect(evaluator.finish()).toEqual(evaluateFinalQuality(rows, assertions))
  })
})
