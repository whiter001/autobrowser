import { describe, expect, test } from 'bun:test'
import {
  batchValuesEqual,
  evaluateBatchStepCondition,
  getBatchStepResultValue,
  normalizeBatchStep,
  resolveBatchStepReferenceIndex,
  validateBatchConditionShape,
  validateBatchWhenReferenceOrder,
  type BatchStepCondition,
} from '../src/core/batch.js'
import { validateCommandArgs } from '../src/core/command-spec.js'

describe('validateBatchConditionShape', () => {
  test('rejects non-object conditions', () => {
    for (const value of [undefined, null, 'when', 5, [], true]) {
      expect(validateBatchConditionShape(value)).toBe('when must be an object')
    }
  })

  test('requires when.step to be a positive integer or non-empty string id', () => {
    for (const step of [undefined, null, 0, -1, 1.5, NaN, '', '   ', true, {}]) {
      expect(validateBatchConditionShape({ step, truthy: true })).toBe(
        'when.step must be a step id string or a positive integer',
      )
    }
    expect(validateBatchConditionShape({ step: 1, truthy: true })).toBeNull()
    expect(validateBatchConditionShape({ step: 'snap', truthy: true })).toBeNull()
    // 字符串 id 形状允许前后空格（归一化保留原值，引用解析再按各端口径比较）
    expect(validateBatchConditionShape({ step: ' snap ', truthy: true })).toBeNull()
  })

  test('validates path, predicate declaration, and boolean operators in original order', () => {
    expect(validateBatchConditionShape({ step: 1, path: 5, truthy: true })).toBe(
      'when.path must be a string',
    )
    expect(validateBatchConditionShape({ step: 1 })).toBe(
      'when must declare exactly one of equals, truthy, or exists',
    )
    expect(validateBatchConditionShape({ step: 1, equals: 1, truthy: true })).toBe(
      'when must declare exactly one of equals, truthy, or exists',
    )
    expect(validateBatchConditionShape({ step: 1, truthy: 'yes' })).toBe(
      'when.truthy must be a boolean',
    )
    expect(validateBatchConditionShape({ step: 1, exists: 1 })).toBe(
      'when.exists must be a boolean',
    )
    // equals 显式 undefined 仍算已声明字段，且不触发 truthy/exists 类型校验
    expect(validateBatchConditionShape({ step: 1, equals: undefined })).toBeNull()
    expect(validateBatchConditionShape({ step: 1, truthy: undefined })).toBeNull()
    expect(validateBatchConditionShape({ step: 1, exists: false })).toBeNull()
    expect(validateBatchConditionShape({ step: 1, path: 'a.b', equals: { x: 1 } })).toBeNull()
  })
})

describe('resolveBatchStepReferenceIndex', () => {
  const steps = [{ id: 'a' }, { id: 'b' }, {}, { id: 'c' }]

  test('resolves 1-based numeric refs against the step count', () => {
    expect(resolveBatchStepReferenceIndex(steps, 1)).toBe(0)
    expect(resolveBatchStepReferenceIndex(steps, 4)).toBe(3)
    expect(resolveBatchStepReferenceIndex(steps, 0)).toBeNull()
    expect(resolveBatchStepReferenceIndex(steps, -1)).toBeNull()
    expect(resolveBatchStepReferenceIndex(steps, 5)).toBeNull()
  })

  test('matches string ids verbatim by default and trimmed with trimStringRef', () => {
    expect(resolveBatchStepReferenceIndex(steps, 'a')).toBe(0)
    expect(resolveBatchStepReferenceIndex(steps, 'c')).toBe(3)
    expect(resolveBatchStepReferenceIndex(steps, ' a ')).toBeNull()
    expect(resolveBatchStepReferenceIndex(steps, ' a ', { trimStringRef: true })).toBe(0)
    expect(resolveBatchStepReferenceIndex(steps, 'missing')).toBeNull()
    expect(resolveBatchStepReferenceIndex(steps, '')).toBeNull()
    // 运行时绕过形状校验的非字符串/数字按引用不到处理
    expect(resolveBatchStepReferenceIndex(steps, true as unknown as string)).toBeNull()
  })
})

describe('validateBatchWhenReferenceOrder', () => {
  const condition = (step: string | number): BatchStepCondition => ({ step, truthy: true })

  test('returns null when every when points to an earlier step', () => {
    expect(
      validateBatchWhenReferenceOrder([
        { id: 'first' },
        { id: 'second', when: condition('first') },
        { when: condition(1) },
        { when: condition(2) },
      ]),
    ).toBeNull()
  })

  test('reports the first missing, self, or later-step reference with its 0-based index', () => {
    expect(validateBatchWhenReferenceOrder([{ when: condition('nope') }])).toEqual({
      index: 0,
      ref: 'nope',
    })
    expect(validateBatchWhenReferenceOrder([{ id: 'a', when: condition('a') }])).toEqual({
      index: 0,
      ref: 'a',
    })
    expect(validateBatchWhenReferenceOrder([{ id: 'a' }, {}, { when: condition(2) }])).toBeNull()
    expect(validateBatchWhenReferenceOrder([{}, { when: condition(2) }, {}])).toEqual({
      index: 1,
      ref: 2,
    })
    expect(validateBatchWhenReferenceOrder([{}, { when: condition(3) }, {}])).toEqual({
      index: 1,
      ref: 3,
    })
    expect(validateBatchWhenReferenceOrder([{}, { when: condition(0) }])).toEqual({
      index: 1,
      ref: 0,
    })
  })

  test('honors trimStringRef for CLI-mapped trimmed ids and skips steps without when', () => {
    expect(
      validateBatchWhenReferenceOrder([{ id: 'snap' }, { id: 'next', when: condition(' snap ') }], {
        trimStringRef: true,
      }),
    ).toBeNull()
    expect(
      validateBatchWhenReferenceOrder([{ id: 'snap' }, { when: condition(' snap ') }]),
    ).toEqual({ index: 1, ref: ' snap ' })
  })
})

describe('batchValuesEqual and getBatchStepResultValue', () => {
  test('compares values deeply with Object.is semantics for primitives', () => {
    expect(batchValuesEqual(NaN, NaN)).toBe(true)
    expect(batchValuesEqual(0, -0)).toBe(false)
    expect(batchValuesEqual(1, '1')).toBe(false)
    expect(batchValuesEqual([1, { a: [2] }], [1, { a: [2] }])).toBe(true)
    expect(batchValuesEqual([1, 2], [2, 1])).toBe(false)
    expect(batchValuesEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(batchValuesEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false)
  })

  test('reads dotted paths through objects and canonical array indexes only', () => {
    const container = {
      value: 1,
      nested: { empty: null, text: '' },
      list: [10, { x: 1 }],
    }
    expect(getBatchStepResultValue(container, undefined)).toEqual({
      exists: true,
      value: container,
    })
    expect(getBatchStepResultValue(container, '')).toEqual({ exists: true, value: container })
    expect(getBatchStepResultValue(container, 'value')).toEqual({ exists: true, value: 1 })
    expect(getBatchStepResultValue(container, 'nested.empty')).toEqual({
      exists: true,
      value: null,
    })
    expect(getBatchStepResultValue(container, 'list.0')).toEqual({ exists: true, value: 10 })
    expect(getBatchStepResultValue(container, 'list.1.x')).toEqual({ exists: true, value: 1 })
    expect(getBatchStepResultValue(container, 'list.01')).toEqual({
      exists: false,
      value: undefined,
    })
    expect(getBatchStepResultValue(container, 'list.5')).toEqual({
      exists: false,
      value: undefined,
    })
    expect(getBatchStepResultValue(container, 'missing')).toEqual({
      exists: false,
      value: undefined,
    })
    expect(getBatchStepResultValue(container, 'value.x')).toEqual({
      exists: false,
      value: undefined,
    })
    expect(getBatchStepResultValue(null, 'value')).toEqual({ exists: false, value: undefined })
    const inherited = Object.create({ inherited: 1 }) as Record<string, unknown>
    expect(getBatchStepResultValue(inherited, 'inherited')).toEqual({
      exists: false,
      value: undefined,
    })
  })
})

describe('evaluateBatchStepCondition', () => {
  const steps = [{ id: 'first' }, { id: 'second' }]
  const results = [
    {
      response: {
        ok: true,
        result: {
          flag: true,
          zero: 0,
          text: '',
          none: null,
          nested: { a: { b: 2 }, list: [1, 2] },
        },
      },
    },
    { skipped: true, response: { ok: true, result: { flag: true } } },
    { response: { ok: false, result: { flag: true } } },
  ]

  test('evaluates exists, truthy, and equals predicates against referenced results', () => {
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'nested.a.b', exists: true }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'missing', exists: true }, steps, results, 1),
    ).toBe(false)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'missing', exists: false }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'flag', truthy: true }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'zero', truthy: false }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'text', truthy: false }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition(
        { step: 'first', path: 'nested', equals: { a: { b: 2 }, list: [1, 2] } },
        steps,
        results,
        1,
      ),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'zero', equals: 0 }, steps, results, 1),
    ).toBe(true)
    expect(
      evaluateBatchStepCondition(
        { step: 1, path: 'missing', equals: undefined },
        steps,
        results,
        1,
      ),
    ).toBe(false)
    // 引用整步结果（无 path）时按整个 result 比较
    expect(
      evaluateBatchStepCondition(
        {
          step: 1,
          equals: {
            flag: true,
            zero: 0,
            text: '',
            none: null,
            nested: { a: { b: 2 }, list: [1, 2] },
          },
        },
        steps,
        results,
        1,
      ),
    ).toBe(true)
  })

  test('rejects self/later/out-of-range/unfinished/skipped/failed references', () => {
    // 引用自身
    expect(
      evaluateBatchStepCondition({ step: 1, path: 'flag', truthy: true }, steps, results, 0),
    ).toBe(false)
    // 引用后续步骤
    expect(
      evaluateBatchStepCondition({ step: 2, path: 'flag', truthy: true }, steps, results, 0),
    ).toBe(false)
    // 越界数字引用
    expect(
      evaluateBatchStepCondition({ step: 9, path: 'flag', truthy: true }, steps, results, 1),
    ).toBe(false)
    // 引用未执行步骤（results 尚未补齐）
    expect(
      evaluateBatchStepCondition(
        { step: 2, path: 'flag', truthy: true },
        steps.slice(0, 2),
        [results[0]!],
        1,
      ),
    ).toBe(false)
    // 被引用步骤被跳过或执行失败
    expect(
      evaluateBatchStepCondition({ step: 2, path: 'flag', truthy: true }, steps, results, 2),
    ).toBe(false)
    expect(
      evaluateBatchStepCondition({ step: 3, path: 'flag', truthy: true }, steps, results, 3),
    ).toBe(false)
    // 条件没有任何谓词时按原逻辑返回 false
    expect(evaluateBatchStepCondition({ step: 1, path: 'flag' }, steps, results, 1)).toBe(false)
  })
})

describe('normalizeBatchStep shares when validation reasons', () => {
  test('prefixes shared reason with the step index and preserves condition construction', () => {
    expect(() => normalizeBatchStep({ command: 'snapshot', when: { step: 0 } }, 1)).toThrow(
      'invalid batch step 2: when.step must be a step id string or a positive integer',
    )
    expect(() =>
      normalizeBatchStep({ command: 'snapshot', when: { step: 1, truthy: 'yes' } }, 0),
    ).toThrow('invalid batch step 1: when.truthy must be a boolean')
    expect(() =>
      normalizeBatchStep({ command: 'snapshot', when: { step: 1, path: 5, truthy: true } }, 0),
    ).toThrow('invalid batch step 1: when.path must be a string')

    const withUndefinedEquals = normalizeBatchStep(
      { command: 'snapshot', when: { step: ' snap ', equals: undefined } },
      0,
    )
    expect(withUndefinedEquals.when).toEqual({ step: ' snap ' })
    expect('equals' in (withUndefinedEquals.when ?? {})).toBe(false)

    const full = normalizeBatchStep(
      { command: 'snapshot', when: { step: 1, path: 'a.b', equals: { x: 1 } } },
      0,
    )
    expect(full.when).toEqual({ step: 1, path: 'a.b', equals: { x: 1 } })
    expect(
      normalizeBatchStep({ command: 'snapshot', when: { step: 1, exists: false } }, 0).when,
    ).toEqual({
      step: 1,
      exists: false,
    })
  })

  test('protocol validation still reports the identical wrapped messages', () => {
    expect(() =>
      validateCommandArgs('batch', {
        steps: [{ command: 'snapshot', when: { step: 1, exists: 'no' } }],
      }),
    ).toThrow('invalid command arguments for batch: step 1: when.exists must be a boolean')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          { command: 'snapshot', when: { step: 1, truthy: true }, id: ' a ' },
          { command: 'snapshot', id: 'a' },
        ],
      }),
    ).toThrow('invalid command arguments for batch: step 2: duplicate step id: a')
    expect(() =>
      validateCommandArgs('batch', {
        steps: [
          { command: 'snapshot', id: 'a' },
          { command: 'snapshot', when: { step: ' a ', truthy: true } },
        ],
      }),
    ).not.toThrow()
  })
})
