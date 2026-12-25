import { describe, expect, test } from 'bun:test'
import { createPageInputDomain } from '../extension/background/page-input.js'
import { createExtensionState } from '../extension/background/state.js'
import type { SendDebuggerCommand } from '../extension/background/types.js'
import { stub, stubTab } from './test-doubles.js'

function createPressHarness(options: { failKeyDown?: boolean; failKeyUp?: boolean } = {}) {
  const calls: Array<{
    method: string
    type?: string | undefined
    params?: Record<string, unknown> | undefined
  }> = []

  const pageInput = createPageInputDomain({
    state: createExtensionState(9222),
    getTargetTab: async () => stubTab(1, { url: 'https://example.com' }),
    resolveElementSelectorForTab: async () => {
      throw new Error('unused in pressKey tests')
    },
    resolveFrameTarget: async () => {
      throw new Error('unused in pressKey tests')
    },
    getFrameExecutionContext: async () => {
      throw new Error('unused in pressKey tests')
    },
    evaluateInTabContext: async () => {
      throw new Error('unused in pressKey tests')
    },
    sendDebuggerCommand: stub<SendDebuggerCommand>(
      async (_tabId: number, method: string, params?: Record<string, unknown>) => {
        const type = (params as { type?: string } | undefined)?.type
        calls.push({ method, type, params })
        if (method === 'Input.dispatchKeyEvent' && type === 'keyDown' && options.failKeyDown) {
          throw new Error('keyDown failed')
        }
        if (method === 'Input.dispatchKeyEvent' && type === 'keyUp' && options.failKeyUp) {
          throw new Error('keyUp failed')
        }
        return undefined
      },
    ),
  })

  return { pageInput, calls }
}

describe('pressKey keyUp fallback', () => {
  test('attempts keyUp in finally even when keyDown fails, and keeps the keyDown error', async () => {
    const { pageInput, calls } = createPressHarness({ failKeyDown: true, failKeyUp: true })

    await expect(pageInput.pressKey(1, 'Enter')).rejects.toThrow('keyDown failed')
    // keyUp 在 finally 里仍然被尝试，且它的失败没有掩盖原始 keyDown 错误
    expect(calls.map((call) => call.type)).toEqual(['keyDown', 'keyUp'])
  })

  test('surfaces the keyUp failure when keyDown succeeded', async () => {
    const { pageInput, calls } = createPressHarness({ failKeyUp: true })

    await expect(pageInput.pressKey(1, 'Enter')).rejects.toThrow('keyUp failed')
    expect(calls.map((call) => call.type)).toEqual(['keyDown', 'keyUp'])
  })

  test('returns pressed when both events succeed', async () => {
    const { pageInput, calls } = createPressHarness()

    await expect(pageInput.pressKey(1, 'Enter')).resolves.toEqual({ key: 'Enter', pressed: true })
    expect(calls.map((call) => call.type)).toEqual(['keyDown', 'keyUp'])
  })

  test('sends Enter virtual key codes required by component keyboard handlers', async () => {
    const { pageInput, calls } = createPressHarness()

    await pageInput.pressKey(1, 'Enter')

    for (const call of calls) {
      expect(call.params).toMatchObject({
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      })
    }
  })

  test('sends letter key code and modifiers for Control+A', async () => {
    const { pageInput, calls } = createPressHarness()

    await pageInput.pressKey(1, 'Control+A')

    for (const call of calls) {
      expect(call.params).toMatchObject({
        key: 'A',
        code: 'KeyA',
        modifiers: 2,
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
      })
    }
  })

  test('sends CDP modifier bits Alt=1 Ctrl=2 Meta=4 Shift=8 for modifier aliases', async () => {
    const { pageInput, calls } = createPressHarness()

    await pageInput.pressKey(1, 'cmd+a')
    await pageInput.pressKey(1, 'Command+A')
    await pageInput.pressKey(1, 'CTRL+shift+Z')
    await pageInput.pressKey(1, 'option+Backspace')
    await pageInput.pressKey(1, 'Shift+A')
    await pageInput.pressKey(1, 'Meta+A')

    const keyDowns = calls.filter((call) => call.type === 'keyDown')
    expect(keyDowns[0]!.params).toMatchObject({ key: 'a', code: 'KeyA', modifiers: 4 })
    expect(keyDowns[1]!.params).toMatchObject({ key: 'A', code: 'KeyA', modifiers: 4 })
    expect(keyDowns[2]!.params).toMatchObject({ key: 'Z', code: 'KeyZ', modifiers: 10 })
    expect(keyDowns[3]!.params).toMatchObject({
      key: 'Backspace',
      code: 'Backspace',
      modifiers: 1,
    })
    expect(keyDowns[4]!.params).toMatchObject({ key: 'A', code: 'KeyA', modifiers: 8 })
    expect(keyDowns[5]!.params).toMatchObject({ key: 'A', code: 'KeyA', modifiers: 4 })
  })

  test('resolves lowercase special/function keys and treats prototype property names safely', async () => {
    const { pageInput, calls } = createPressHarness()

    await pageInput.pressKey(1, 'enter')
    await pageInput.pressKey(1, 'backspace')
    await pageInput.pressKey(1, 'f5')
    await pageInput.pressKey(1, 'constructor')
    await pageInput.pressKey(1, '__proto__')

    const keyDowns = calls.filter((call) => call.type === 'keyDown')
    expect(keyDowns[0]!.params).toMatchObject({
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    })
    expect(keyDowns[1]!.params).toMatchObject({
      key: 'Backspace',
      code: 'Backspace',
      windowsVirtualKeyCode: 8,
    })
    expect(keyDowns[2]!.params).toMatchObject({ key: 'F5', code: 'F5', windowsVirtualKeyCode: 116 })
    expect(keyDowns[3]!.params).toMatchObject({ key: 'constructor', modifiers: 0 })
    expect(keyDowns[4]!.params).toMatchObject({ key: '__proto__', modifiers: 0 })
  })
})
