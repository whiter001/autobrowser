import { describe, expect, test } from 'bun:test'
import { AGENT_FRAME_REF_ATTRIBUTE } from '../src/core/agent-handles.js'
import { AGENT_ELEMENT_REF_ATTRIBUTE } from '../src/core/agent-selectors.js'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import { stub } from './test-doubles.js'
import { serializeCommandError } from '../extension/background/errors.js'
import {
  ObserveNode,
  ObserveInput,
  ObserveAnchor,
  ObserveFrame,
  ObserveDocument,
  expressionHarness,
  forceNodeLimitSaturation,
  injectYieldHook,
  combineTransforms,
  createSnapshotFixture,
} from './fixtures/page-observe-harness.js'
import type { ObservedSnapshot, ObservedSnapshotDetail } from './fixtures/page-observe-harness.js'

describe('executed observation expressions', () => {
  test('find deduplicates native and indexed labels by DOM identity for exact names', async () => {
    const input = new ObserveInput()
    input.id = 'control-99'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', input.id)
    label.innerText = 'Control 99'
    Object.assign(input, { labels: [label] })
    const doc = new ObserveDocument([input, label])
    const h = expressionHarness(doc)
    const result = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'textbox',
        name: 'Control 99',
        exact: true,
      }),
      null,
    )
    expect(result.match?.name).toBe('Control 99')
    expect(result.match?.ref).toBe('@e1#p1')
    // 整页 find 在候选时点重新收集一次：初始收集 + 候选收集
    expect(doc.queries).toBe(2)
  })

  test('find retains distinct same-text wrapping and external labels from both sources', async () => {
    for (const nativeIncludesExternal of [false, true]) {
      const input = new ObserveInput()
      input.id = 'control'
      const wrapping = new ObserveNode('LABEL')
      wrapping.innerText = 'Control'
      wrapping.children = [input]
      const external = new ObserveNode('LABEL')
      external.setAttribute('for', input.id)
      external.innerText = 'Control'
      Object.assign(input, { labels: nativeIncludesExternal ? [wrapping, external] : [wrapping] })
      const doc = new ObserveDocument([wrapping, input, external])
      const h = expressionHarness(doc)
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({
          strategy: 'role',
          role: 'textbox',
          name: 'Control Control',
          exact: true,
        }),
        null,
      )
      expect(result.match?.name).toBe('Control Control')
      expect(doc.queries).toBe(2)
    }
  })

  test('snapshot refreshes the DOM at every stage and needs five traversals for a full document', async () => {
    const doc = createSnapshotFixture()
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 整页 snapshot 分阶段刷新：初始收集 + 候选/frame + elementRef + frameRef + 摘要
    expect(doc.queries).toBe(5)
    expect(snapshot.elements.map((element) => element.ref)).toEqual(['@e1#p1', '@e2#p1'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Save', 'Docs'])
    expect(snapshot.elements.map((element) => element.role)).toEqual(['button', 'link'])
    expect(snapshot.headings.map((heading) => heading.text)).toEqual(['Section'])
    expect(snapshot.buttons.map((button) => button.text)).toEqual(['Save'])
    expect(snapshot.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
  })

  test('subtree snapshot keeps scanning the whole document for ref high water', async () => {
    const link = new ObserveAnchor()
    link.innerText = 'Book title'
    const host = new ObserveNode('Z-BOOKCARD')
    host.id = 'card'
    host.children = [link]
    const doc = new ObserveDocument([host])

    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#card',
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 子树 scope 只覆盖自身，ref 高水位仍需扫描整个 document
    expect(doc.queries).toBe(6)
    expect(scoped.elements.map((element) => element.text)).toEqual(['Book title'])
  })

  test('snapshot falls back to full queries when the deep collection is saturated', async () => {
    const doc = createSnapshotFixture()
    const saturated = expressionHarness(doc, {
      transformExpression: forceNodeLimitSaturation,
    })

    const snapshot = (await saturated.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 初始收集已饱和：整轮都走旧的完整查询，不再做无效收集（与旧路径同为 7 次）
    expect(doc.queries).toBe(7)
    expect(snapshot.elements.map((element) => element.ref)).toEqual(['@e1#p1', '@e2#p1'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Save', 'Docs'])
    expect(snapshot.headings.map((heading) => heading.text)).toEqual(['Section'])
    expect(snapshot.buttons.map((button) => button.text)).toEqual(['Save'])
    expect(snapshot.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
  })

  test('snapshot spends one extra collection to notice a mid-run saturation', async () => {
    const buildFixture = () => {
      const doc = createSnapshotFixture()
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后把节点数推过上限：候选阶段的收集才会发现截断
        for (let count = 0; count < 2; count += 1) {
          const button = new ObserveNode('BUTTON')
          button.innerText = `Late ${count}`
          doc.nodes.push(button)
        }
      }
      return doc
    }
    const limitExpression = (expression: string) => {
      const limited = expression.replace(
        'const nodeLimit = normalizeMaxNodes();',
        'const nodeLimit = 5;',
      )
      expect(limited).not.toBe(expression)
      return limited
    }

    const midDoc = buildFixture()
    const midSaturation = expressionHarness(midDoc, {
      transformExpression: combineTransforms(limitExpression, injectYieldHook),
    })
    const midSnapshot = (await midSaturation.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    const legacyDoc = buildFixture()
    const legacy = expressionHarness(legacyDoc, {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const legacySnapshot = (await legacy.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail

    // 只有发现截断的那一次收集是额外的：旧路径 7 次 + 1 次探测
    expect(midDoc.queries).toBe(8)
    expect(legacyDoc.queries).toBe(7)
    expect(midSnapshot.elements.map((element) => element.text)).toEqual(
      legacySnapshot.elements.map((element) => element.text),
    )
    expect(midSnapshot.elements.map((element) => element.ref)).toEqual(
      legacySnapshot.elements.map((element) => element.ref),
    )
  })

  test('find falls back to full queries when the deep collection is saturated', async () => {
    const button = new ObserveNode('BUTTON')
    button.innerText = 'Save'
    const plainDoc = new ObserveDocument([button])
    const plain = expressionHarness(plainDoc)
    const plainResult = await plain.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )
    expect(plainDoc.queries).toBe(2)

    const saturatedButton = new ObserveNode('BUTTON')
    saturatedButton.innerText = 'Save'
    const doc = new ObserveDocument([saturatedButton])
    const saturated = expressionHarness(doc, {
      transformExpression: forceNodeLimitSaturation,
    })
    const saturatedResult = await saturated.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )

    // 初始收集已饱和：直接回退旧的完整查询（与旧路径同为 2 次）
    expect(doc.queries).toBe(2)
    expect(saturatedResult.match).toEqual(plainResult.match)
  })

  test('find reuses one candidate collection for interactive and specialised selectors', async () => {
    const input = new ObserveInput()
    input.id = 'field'
    input.value = 'Street'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'field')
    label.innerText = 'Street name'
    const doc = new ObserveDocument([input, label])

    const h = expressionHarness(doc)
    const result = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Street name', exact: true }),
      null,
    )

    expect(result.match?.name).toBe('Street name')
    // 初始收集 + 候选收集；label 策略不再单独扫一次全树（旧路径为 3 次）
    expect(doc.queries).toBe(2)
  })

  test('snapshot refreshes the DOM after the first yield exactly like the legacy query path', async () => {
    const buildFixture = () => {
      const original = new ObserveNode('BUTTON')
      original.innerText = 'Original'
      const removed = new ObserveNode('BUTTON')
      removed.innerText = 'Removed'
      const inserted = new ObserveNode('BUTTON')
      inserted.innerText = 'Inserted'
      const doc = new ObserveDocument([original, removed])
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后：删除旧目标、新增目标并重排
        doc.nodes = [original, inserted]
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 首个 yield 之后的 DOM 变化必须被看到，且与旧查询路径逐字段一致
    expect(optimized.elements.map((element) => element.text)).toEqual(['Original', 'Inserted'])
    expect(optimized.elements.map((element) => element.ref)).toEqual(
      legacy.elements.map((element) => element.ref),
    )
    expect(optimized.elements.map((element) => element.text)).toEqual(
      legacy.elements.map((element) => element.text),
    )
  })

  test('snapshot refreshes ref carriers and summaries after the element loop yield', async () => {
    const buildFixture = () => {
      const buttons = Array.from({ length: 25 }, (_, index) => {
        const button = new ObserveNode('BUTTON')
        button.innerText = `Button ${index}`
        return button
      })
      const doc = new ObserveDocument(buttons)
      const frame = new ObserveFrame()
      doc.nodes.push(frame)
      const late = new ObserveNode('H2')
      late.innerText = 'Late Heading'
      const frameHolder = new ObserveNode('DIV')
      frameHolder.setAttribute(AGENT_FRAME_REF_ATTRIBUTE, 'f3')
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 4) return
        // 元素循环里的 yield 之后新增节点：frame ref 载体与摘要都必须重新收集
        doc.nodes.push(late, frameHolder)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    expect(optimized.elements).toHaveLength(25)
    // 摘要在元素循环之后重新收集，必须看到 yield 期间新增的标题
    expect(optimized.headings.map((heading) => heading.text)).toEqual(['Late Heading'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(
      legacy.headings.map((heading) => heading.text),
    )
    // frame ref 高水位在元素循环之后重新收集，必须被新节点抬到 f3 之后
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(['@f4#p1'])
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(
      legacy.frames.map((frame) => frame.ref),
    )
  })

  test('snapshot refreshes element ref carriers after the frames yield', async () => {
    const buildFixture = () => {
      const button = new ObserveNode('BUTTON')
      button.innerText = 'Original'
      const doc = new ObserveDocument([button])
      const refHolder = new ObserveNode('DIV')
      refHolder.setAttribute(AGENT_ELEMENT_REF_ATTRIBUTE, 'e5')
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 3) return
        // frame 阶段之后的 yield 期间新增带 ref 的节点，元素 ref 高水位必须重新收集
        doc.nodes.push(refHolder)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 高水位被新节点抬到 5：新分配的元素 ref 从 e6 开始
    expect(optimized.elements.map((element) => element.ref)).toEqual(['@e6#p1'])
    expect(optimized.elements.map((element) => element.ref)).toEqual(
      legacy.elements.map((element) => element.ref),
    )
  })

  test('snapshot collects summaries after the frame ref attribute write', async () => {
    const buildFixture = () => {
      const frame = new ObserveFrame()
      const doc = new ObserveDocument([frame])
      const afterRef = new ObserveNode('H2')
      afterRef.innerText = 'After Frame Ref'
      const setAttribute = frame.setAttribute.bind(frame)
      frame.setAttribute = (key: string, value: string) => {
        setAttribute(key, value)
        // 模拟 attributeChangedCallback 触发的同步 DOM 变化
        if (key === AGENT_FRAME_REF_ATTRIBUTE) doc.nodes.push(afterRef)
      }
      return doc
    }

    const optimized = (await expressionHarness(buildFixture()).domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshotDetail
    const legacy = (await expressionHarness(buildFixture(), {
      transformExpression: forceNodeLimitSaturation,
    }).domain.snapshotTab(1, null, { responseFormat: 'detailed' })) as ObservedSnapshotDetail

    // 摘要必须晚于 frame ref 写入，才能看到写入触发的 DOM 变化
    expect(optimized.frames.map((frame) => frame.ref)).toEqual(['@f1#p1'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(['After Frame Ref'])
    expect(optimized.headings.map((heading) => heading.text)).toEqual(
      legacy.headings.map((heading) => heading.text),
    )
  })

  test('find refreshes candidates after the first yield and keeps the broad text timing', async () => {
    const buildFixture = () => {
      const original = new ObserveNode('BUTTON')
      original.innerText = 'Original'
      const broad = new ObserveNode('DIV')
      broad.innerText = 'Broad Target'
      const doc = new ObserveDocument([original, broad])
      const insertedButton = new ObserveNode('BUTTON')
      insertedButton.innerText = 'Inserted Target'
      const insertedBroad = new ObserveNode('DIV')
      insertedBroad.innerText = 'Broad Target'
      doc.__autobrowserTestHook__ = (index) => {
        if (index !== 1) return
        // 首个 yield 之后插入可交互目标与同名纯文本节点
        doc.nodes = [original, broad, insertedButton, insertedBroad]
      }
      return doc
    }

    // 首个 yield 之后插入的可交互目标必须能被找到
    const optimizedHarness = expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    })
    const legacyHarness = expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const optimizedFound = await optimizedHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Inserted Target' }),
      null,
    )
    const legacyFound = await legacyHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Inserted Target' }),
      null,
    )
    expect(optimizedFound.match?.text).toBe('Inserted Target')
    expect(optimizedFound.match).toEqual(legacyFound.match)

    // broad text 兜底仍使用初始收集：yield 之后插入的同名节点不会被它看到
    const optimizedBroadHarness = expressionHarness(buildFixture(), {
      transformExpression: injectYieldHook,
    })
    const legacyBroadHarness = expressionHarness(buildFixture(), {
      transformExpression: combineTransforms(forceNodeLimitSaturation, injectYieldHook),
    })
    const optimizedBroad = await optimizedBroadHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'text',
        query: 'Broad Target',
        requireUnique: true,
      }),
      null,
    )
    const legacyBroad = await legacyBroadHarness.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'text',
        query: 'Broad Target',
        requireUnique: true,
      }),
      null,
    )
    expect(optimizedBroad.match?.text).toBe('Broad Target')
    expect(optimizedBroad.match).toEqual(legacyBroad.match)
  })

  test('ambiguity candidates survive the real command error serializer', async () => {
    const h = expressionHarness(
      new ObserveDocument(Array.from({ length: 25 }, () => new ObserveNode())),
    )
    const error = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({
          strategy: 'role',
          role: 'button',
          requireUnique: true,
        }),
        null,
      )
      .then(
        () => {
          throw new Error('expected ambiguity')
        },
        (error: unknown) => error,
      )
    const serialized = JSON.parse(JSON.stringify(serializeCommandError(error)))
    expect(serialized.code).toBe('AMBIGUOUS_TARGET')
    expect(serialized.details.candidates).toHaveLength(10)
    expect(serialized.details.candidates[0].ref).toBe('@e1#p1')
    expect(serialized.suggestedAction).toContain('--exact')
    expect(new TextEncoder().encode(JSON.stringify(serialized)).length).toBeLessThan(20000)
  })

  test('password values are never read or included in names, text, signatures or payloads', async () => {
    const unlabeled = new ObserveInput(),
      labeled = new ObserveInput(),
      aria = new ObserveInput()
    const nodes = [unlabeled, labeled, aria]
    const secret = 'private-password-do-not-export'
    let valueReads = 0
    for (const node of nodes) {
      node.type = 'password'
      node.setAttribute('type', 'password')
      node.innerText = secret
      Object.defineProperty(node, 'value', {
        configurable: true,
        get: () => {
          valueReads++
          return secret
        },
      })
    }
    labeled.id = 'password'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'password')
    label.innerText = 'Account password'
    aria.setAttribute('aria-label', 'Secret input')
    const h = expressionHarness(new ObserveDocument([...nodes, label]))
    const first = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(first.elements.map((node) => node.value)).toEqual([null, null, null])
    expect(first.elements.map((node) => node.name)).toEqual([
      '',
      'Account password',
      'Secret input',
    ])
    expect(first.elements.map((node) => node.text)).toEqual(['', '', ''])
    const signatures = (h.payloads.at(-1) as { signatures: string[] }).signatures
    for (const node of nodes)
      Object.defineProperty(node, 'value', {
        get: () => {
          valueReads++
          return 'changed-password'
        },
      })
    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(delta.elements).toHaveLength(0)
    expect((h.payloads.at(-1) as { signatures: string[] }).signatures).toEqual(signatures)
    expect(valueReads).toBe(0)
    expect(JSON.stringify(h.payloads)).not.toContain(secret)
    expect(JSON.stringify(h.payloads)).not.toContain('changed-password')
  })
})
