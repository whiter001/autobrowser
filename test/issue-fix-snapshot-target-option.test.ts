import { describe, expect, test } from 'bun:test'
import { ObserveDocument, ObserveNode, expressionHarness } from './fixtures/page-observe-harness.js'

type SnapshotRecord = Record<string, unknown> & {
  elements: Array<Record<string, unknown>>
  text?: string
  warnings?: string[]
  emptyReason?: string
  suggestedAction?: string
  targetMatchedCount?: number
  targetVisibleCount?: number
  targetAmbiguous?: boolean
  targetMergedFromFallback?: boolean
}

function setParentNode(child: ObserveNode, parent: ObserveNode): void {
  Object.defineProperty(child, 'parentElement', { value: parent, configurable: true })
}

/** 模拟 fade/transition 期间的祖先 opacity:0：只影响 getComputedStyle，不放宽可见性判定。 */
function styleHiddenDocument(nodes: ObserveNode[], hidden: Set<ObserveNode>): ObserveDocument {
  const doc = new ObserveDocument(nodes)
  const visible = { display: 'block', visibility: 'visible', opacity: '1' }
  Reflect.set(doc.defaultView, 'getComputedStyle', (node: ObserveNode) =>
    hidden.has(node) ? { ...visible, opacity: '0' } : visible,
  )
  return doc
}

function elementSelectItem(label: string): ObserveNode {
  const item = new ObserveNode('LI')
  item.className = 'el-select-dropdown__item'
  item.innerText = label
  return item
}

function antSelectOption(label: string): ObserveNode {
  const item = new ObserveNode('DIV')
  item.className = 'ant-select-item ant-select-item-option'
  item.innerText = label
  return item
}

describe('issue 7: component select option discovery', () => {
  test('element ui and ant select option items infer option role and are collected by snapshot', async () => {
    const h = expressionHarness(
      new ObserveDocument([elementSelectItem('杭州'), antSelectOption('上海')]),
    )

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as SnapshotRecord
    expect(
      snapshot.elements.map((element) => ({ role: element.role, name: element.name })),
    ).toEqual([
      { role: 'option', name: '杭州' },
      { role: 'option', name: '上海' },
    ])

    const optionsOnly = (await h.domain.snapshotTab(1, null, {
      roles: ['option'],
      responseFormat: 'detailed',
    })) as SnapshotRecord
    expect(optionsOnly.elements).toHaveLength(2)

    // 显式按 button 过滤时不会混入 option 语义的下拉项
    const buttonsOnly = (await h.domain.snapshotTab(1, null, {
      roles: ['button'],
      responseFormat: 'detailed',
    })) as SnapshotRecord
    expect(buttonsOnly.elements).toHaveLength(0)
  })

  test('explicit role still wins over select option class inference', async () => {
    const item = elementSelectItem('更多')
    item.setAttribute('role', 'menuitem')
    const h = expressionHarness(new ObserveDocument([item]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as SnapshotRecord
    expect(snapshot.elements[0]).toMatchObject({ role: 'menuitem', name: '更多' })
  })

  test('plain list items without option component classes are not inferred as options', async () => {
    const plain = new ObserveNode('LI')
    plain.innerText = '普通列表项'
    const h = expressionHarness(new ObserveDocument([plain]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      roles: ['option'],
      responseFormat: 'detailed',
    })) as SnapshotRecord
    expect(snapshot.elements).toHaveLength(0)
  })
})

describe('issue 6: snapshot target metadata, empty-shell fallback and empty hints', () => {
  test('multiple target matches fall back to another visible container when the first is an empty shell', async () => {
    const emptyShell = new ObserveNode('DIV')
    emptyShell.className = 'el-main'
    const filled = new ObserveNode('DIV')
    filled.className = 'el-main'
    filled.innerText = '表单内容'
    const button = new ObserveNode('BUTTON')
    button.innerText = '提交'
    setParentNode(button, filled)
    filled.children = [button]
    const h = expressionHarness(new ObserveDocument([emptyShell, filled]))

    const result = (await h.domain.snapshotTab(1, null, {
      selector: '.el-main',
      responseFormat: 'detailed',
    })) as SnapshotRecord

    expect(result.targetMatchedCount).toBe(2)
    expect(result.targetVisibleCount).toBe(2)
    expect(result.targetAmbiguous).toBe(true)
    expect(result.targetMergedFromFallback).toBe(true)
    expect(result.elements).toHaveLength(1)
    expect(result.elements[0]).toMatchObject({ role: 'button', name: '提交' })
    expect(result.text).toBe('表单内容')
    expect(result.warnings?.[0]).toContain('first visible match had no snapshot elements')
    expect(result).not.toHaveProperty('emptyReason')
  })

  test('fade-hidden targets report TARGET_NOT_VISIBLE without relaxing visibility rules', async () => {
    const oldDialog = new ObserveNode('DIV')
    oldDialog.className = 'el-dialog'
    oldDialog.innerText = '旧弹窗'
    const newDialog = new ObserveNode('DIV')
    newDialog.className = 'el-dialog'
    newDialog.innerText = '新弹窗'
    const button = new ObserveNode('BUTTON')
    button.innerText = '新弹窗按钮'
    setParentNode(button, newDialog)
    newDialog.children = [button]
    const doc = styleHiddenDocument(
      [oldDialog, newDialog],
      new Set<ObserveNode>([oldDialog, newDialog]),
    )
    const h = expressionHarness(doc)

    const result = (await h.domain.snapshotTab(1, null, {
      selector: '.el-dialog',
    })) as SnapshotRecord

    expect(result.elements).toHaveLength(0)
    expect(result.emptyReason).toBe('TARGET_NOT_VISIBLE')
    expect(result.targetMatchedCount).toBe(2)
    expect(result.targetVisibleCount).toBe(0)
    expect(result.targetAmbiguous).toBe(true)
    expect(result).not.toHaveProperty('targetMergedFromFallback')
    expect(result.warnings?.join(' ')).toContain('none is currently visible')
    expect(result.warnings?.join(' ')).toContain('wait')
    expect(result.suggestedAction).toContain('wait')
  })

  test('multiple visible targets without actionable elements explain how to narrow down', async () => {
    const first = new ObserveNode('DIV')
    first.className = 'panel'
    first.innerText = 'A'
    const second = new ObserveNode('DIV')
    second.className = 'panel'
    second.innerText = 'B'
    const h = expressionHarness(new ObserveDocument([first, second]))

    const result = (await h.domain.snapshotTab(1, null, { selector: '.panel' })) as SnapshotRecord

    expect(result.elements).toHaveLength(0)
    expect(result.emptyReason).toBe('NO_MATCHING_ELEMENTS')
    expect(result.targetMatchedCount).toBe(2)
    expect(result.targetVisibleCount).toBe(2)
    expect(result.targetAmbiguous).toBe(true)
    expect(result).not.toHaveProperty('targetMergedFromFallback')
    expect(result.warnings?.join(' ')).toContain('specific CSS selector')
    expect(result.warnings?.join(' ')).toContain('--role')
    expect(result.suggestedAction).toContain('--role')
  })

  test('concise snapshots expose target diagnostics only when --target is used', async () => {
    const shell = new ObserveNode('DIV')
    shell.className = 'el-main'
    const filled = new ObserveNode('DIV')
    filled.className = 'el-main'
    const button = new ObserveNode('BUTTON')
    button.innerText = '提交'
    setParentNode(button, filled)
    filled.children = [button]
    const h = expressionHarness(new ObserveDocument([shell, filled]))

    const targeted = (await h.domain.snapshotTab(1, null, {
      selector: '.el-main',
    })) as SnapshotRecord
    expect(targeted.targetMatchedCount).toBe(2)
    expect(targeted.targetVisibleCount).toBe(2)
    expect(targeted.targetAmbiguous).toBe(true)
    expect(targeted.targetMergedFromFallback).toBe(true)
    expect(targeted.warnings).toHaveLength(1)
    expect(targeted).not.toHaveProperty('text')

    const plain = (await h.domain.snapshotTab(1, null)) as SnapshotRecord
    for (const key of [
      'targetMatchedCount',
      'targetVisibleCount',
      'targetAmbiguous',
      'targetMergedFromFallback',
      'emptyReason',
      'warnings',
    ]) {
      expect(plain).not.toHaveProperty(key)
    }
  })

  test('single target match reports unambiguous metadata without fallback markers', async () => {
    const panel = new ObserveNode('DIV')
    panel.className = 'panel'
    const button = new ObserveNode('BUTTON')
    button.innerText = '确定'
    setParentNode(button, panel)
    panel.children = [button]
    const h = expressionHarness(new ObserveDocument([panel]))

    const result = (await h.domain.snapshotTab(1, null, {
      selector: '.panel',
      responseFormat: 'detailed',
    })) as SnapshotRecord

    expect(result.targetMatchedCount).toBe(1)
    expect(result.targetVisibleCount).toBe(1)
    expect(result.targetAmbiguous).toBe(false)
    expect(result).not.toHaveProperty('targetMergedFromFallback')
    expect(result).not.toHaveProperty('emptyReason')
    expect(result).not.toHaveProperty('warnings')
    expect(result.elements).toHaveLength(1)
  })
})
