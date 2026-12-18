import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import type { PageInputDependencies } from '../extension/background/page-input-context.js'
import { createExtensionState } from '../extension/background/state.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../extension/background/types.js'
import {
  stub,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from './test-doubles.js'

// 受控组件（Ant Design / React）模拟：
// 1) 原生 click 激活先切换 DOM checked，再派发 input/change；
// 2) 事件回调里同步把 checked 回滚成模型值；
// 3) 模型更新与重渲染发生在微任务里，重渲染可能替换或移除节点。

class FakeEvent {
  type: string
  bubbles: boolean

  constructor(type: string, init?: { bubbles?: boolean }) {
    this.type = type
    this.bubbles = init?.bubbles === true
  }
}

class FakeInput {
  checked: boolean
  focusCount = 0
  clickCount = 0
  readonly selector: string
  readonly onEvent: (input: FakeInput, event: FakeEvent) => void

  constructor(
    selector: string,
    checked: boolean,
    onEvent: (input: FakeInput, event: FakeEvent) => void,
  ) {
    this.selector = selector
    this.onEvent = onEvent
    this.checked = checked
  }

  focus(): void {
    this.focusCount += 1
  }

  matches(selector: string): boolean {
    return selector === this.selector
  }

  dispatchEvent(event: FakeEvent): boolean {
    this.onEvent(this, event)
    return true
  }

  /** 模拟浏览器原生 click：先切换 checked，再依次派发 input/change */
  click(): void {
    this.clickCount += 1
    this.checked = !this.checked
    this.dispatchEvent(new FakeEvent('input', { bubbles: true }))
    this.dispatchEvent(new FakeEvent('change', { bubbles: true }))
  }
}

interface ControlledOptions {
  selector?: string
  checked?: boolean
  /** 组件是否接受这次变更，返回 false 表示模型回滚 */
  acceptChange?: (requested: boolean) => boolean
  /** 自定义重渲染行为，默认把受控值写回当前节点 */
  render?: (harness: ControlledCheckbox) => void
}

class ControlledCheckbox {
  readonly selector: string
  controlled: boolean
  node: FakeInput | null
  readonly events: string[] = []
  /** 事件派发后同步读到的 checked（受控组件回滚后的旧值） */
  syncCheckedAfterDispatch: boolean | null = null
  renderCount = 0

  private readonly acceptChange: (requested: boolean) => boolean
  private readonly renderHook?: ((harness: ControlledCheckbox) => void) | undefined

  constructor(options: ControlledOptions = {}) {
    this.selector = options.selector ?? '.ant-checkbox-input'
    this.controlled = options.checked ?? false
    this.acceptChange = options.acceptChange ?? (() => true)
    this.renderHook = options.render
    this.node = this.createNode()
  }

  private createNode(): FakeInput {
    return new FakeInput(this.selector, this.controlled, (input, event) => {
      this.events.push(event.type)
      if (event.type !== 'change') return
      const requested = input.checked
      // 受控组件在事件回调里同步回滚 DOM 值
      input.checked = this.controlled
      this.syncCheckedAfterDispatch = input.checked
      // 模型更新与重渲染在微任务里发生
      queueMicrotask(() => {
        if (this.acceptChange(requested)) {
          this.controlled = requested
        }
        this.render()
      })
    })
  }

  render(): void {
    this.renderCount += 1
    if (this.renderHook) {
      this.renderHook(this)
      return
    }
    if (this.node) {
      this.node.checked = this.controlled
    }
  }
}

function createHarnessDomain(harness: ControlledCheckbox) {
  const pageTimerCalls = { requestAnimationFrame: 0, setTimeout: 0 }
  const fakeDocument = {
    querySelectorAll(selector: string) {
      const node = harness.node
      if (!node) return []
      if (selector === '*') return [node]
      return node.matches(selector) ? [node] : []
    },
    activeElement: null,
  }
  // 后台标签页的极端情况：页面侧 rAF 与 setTimeout 都只登记、永不回调
  const pageRequestAnimationFrame = (_callback: (time: number) => void) => {
    pageTimerCalls.requestAnimationFrame += 1
    return 1
  }
  const pageSetTimeout = (_callback: () => void, _ms?: number) => {
    pageTimerCalls.setTimeout += 1
    return 1
  }
  // 页面表达式在扩展里是拼出来的字符串，这里用 eval 在伪页面作用域里执行，
  // 注入的 document / 页面定时器 / Event 由参数提供。
  // oxlint-disable-next-line no-eval -- 需要复现页面里真实执行的注入脚本
  const runInPage = new Function(
    'document',
    'requestAnimationFrame',
    'setTimeout',
    'Event',
    'source',
    'return eval(source)',
  )

  const pageInput = createPageInputDomain(
    stub<PageInputDependencies>({
      state: createExtensionState(1),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
        async (_tabId: unknown, selector: string) => ({
          tab: { id: 1 },
          resolvedSelector: selector,
        }),
      ),
      resolveFrameTarget: stubResolveFrameTarget({}),
      getFrameExecutionContext: stubGetFrameExecutionContext({}),
      evaluateInTabContext: stub<EvaluateInTabContext>(async (_tabId: unknown, source: string) => {
        const value = await runInPage(
          fakeDocument,
          pageRequestAnimationFrame,
          pageSetTimeout,
          FakeEvent,
          source,
        )
        return { value }
      }),
    }),
  )

  return { pageInput, pageTimerCalls }
}

describe('checkElement 点击后返回重渲染后的真实勾选状态', () => {
  test('受控组件同步回滚后仍返回勾选成功（不是回滚后的旧值）', async () => {
    const harness = new ControlledCheckbox({ checked: false })
    const { pageInput, pageTimerCalls } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: true })
    // 事件派发后同步读到的是回滚后的旧值，说明返回值来自扩展侧等待后的重新读取
    expect(harness.syncCheckedAfterDispatch).toBe(false)
    expect(harness.renderCount).toBe(1)
    // 走原生 click 激活而不是直接写 checked：点击一次，聚焦一次，事件只由 click 产生
    expect(harness.node?.clickCount).toBe(1)
    expect(harness.node?.focusCount).toBe(1)
    expect(harness.events).toEqual(['input', 'change'])
    // 完成过程不依赖页面侧 rAF / setTimeout
    expect(pageTimerCalls).toEqual({ requestAnimationFrame: 0, setTimeout: 0 })
  })

  test('取消勾选同样返回重渲染后的真实状态', async () => {
    const harness = new ControlledCheckbox({ checked: true })
    const { pageInput } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', false, null)

    expect(result).toEqual({ found: true, checked: false })
    expect(harness.syncCheckedAfterDispatch).toBe(true)
    expect(harness.node?.clickCount).toBe(1)
    expect(harness.node?.focusCount).toBe(1)
  })

  test('已经是目标状态时幂等：不点击、不派发事件、不聚焦', async () => {
    const harness = new ControlledCheckbox({ checked: true })
    const { pageInput } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: true })
    expect(harness.node?.clickCount).toBe(0)
    expect(harness.node?.focusCount).toBe(0)
    expect(harness.events).toEqual([])
    expect(harness.renderCount).toBe(0)
    expect(harness.syncCheckedAfterDispatch).toBeNull()
  })

  test('重复勾选不会多点：第二次调用保持既有状态', async () => {
    const harness = new ControlledCheckbox({ checked: false })
    const { pageInput } = createHarnessDomain(harness)

    await expect(pageInput.checkElement(1, '.ant-checkbox-input', true, null)).resolves.toEqual({
      found: true,
      checked: true,
    })
    await expect(pageInput.checkElement(1, '.ant-checkbox-input', true, null)).resolves.toEqual({
      found: true,
      checked: true,
    })

    expect(harness.node?.clickCount).toBe(1)
    expect(harness.events).toEqual(['input', 'change'])
    expect(harness.renderCount).toBe(1)
  })

  test('重渲染替换节点后读取新节点的状态', async () => {
    const holder: { node: FakeInput | null } = { node: null }
    const harness = new ControlledCheckbox({
      checked: false,
      render: (current) => {
        // 受控值写回新节点，旧节点停留在回滚后的旧值
        holder.node = new FakeInput(current.selector, current.controlled, () => {})
        current.node = holder.node
      },
    })
    const { pageInput } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: true })
    expect(holder.node).not.toBeNull()
    expect(harness.node).toBe(holder.node)
    expect(holder.node?.checked).toBe(true)
  })

  test('节点在重渲染后被移除时返回请求值而不是伪造 found:false', async () => {
    const harness = new ControlledCheckbox({
      checked: false,
      render: (current) => {
        current.node = null
      },
    })
    const { pageInput } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: true })
  })

  test('受控组件拒绝变更时返回回滚后的状态，不误报成功', async () => {
    const harness = new ControlledCheckbox({
      checked: false,
      acceptChange: () => false,
    })
    const { pageInput } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: false })
    expect(harness.node?.clickCount).toBe(1)
    expect(harness.renderCount).toBe(1)
  })

  test('初始就找不到元素时仍然报 ELEMENT_NOT_FOUND', async () => {
    const harness = new ControlledCheckbox({ checked: false })
    const { pageInput } = createHarnessDomain(harness)
    harness.node = null

    await expect(
      pageInput.checkElement(1, '.ant-checkbox-input', true, null),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
  })

  test('后台标签页页面 rAF 与定时器都不回调时仍能完成', async () => {
    const harness = new ControlledCheckbox({ checked: false })
    const { pageInput, pageTimerCalls } = createHarnessDomain(harness)

    const result = await pageInput.checkElement(1, '.ant-checkbox-input', true, null)

    expect(result).toEqual({ found: true, checked: true })
    // 页面侧定时器一次都没有被注册，等待完全由扩展侧 sleep 完成
    expect(pageTimerCalls).toEqual({ requestAnimationFrame: 0, setTimeout: 0 })
    expect(harness.syncCheckedAfterDispatch).toBe(false)
    expect(harness.renderCount).toBe(1)
  })
})
