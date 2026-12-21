import { expect } from 'bun:test'
import { createPageInputDomain } from '../../extension/background/page-input.js'
import { createOperationContext } from '../../extension/background/operation-context.js'
import { createExtensionState } from '../../extension/background/state.js'
import type { PageInputDependencies } from '../../extension/background/page-input-context.js'
import type {
  EvaluateInTabContext,
  ResolveElementSelectorForTab,
} from '../../extension/background/types.js'
import {
  stub,
  stubDebuggerCommand,
  stubGetFrameExecutionContext,
  stubResolveFrameTarget,
  stubTab,
} from '../test-doubles.js'

// 可取消的命令执行上下文：命令队列运行期通过 cancelled 表达取消/超时，
// page-input 在每个新 CDP 副作用之前读取它
export function createCancellableContext() {
  const operation = createOperationContext('page-input-test', null)
  return { context: operation.context, cancel: () => operation.cancel('test cancellation') }
}

export function createPageInput(evaluateValue: unknown) {
  return createPageInputDomain(
    stub<PageInputDependencies>({
      state: createExtensionState(1),
      getTargetTab: async () => stubTab(1),
      resolveElementSelectorForTab: stub<ResolveElementSelectorForTab>(
        async (_tabId: unknown, selector: unknown) => ({
          tab: { id: 1 },
          resolvedSelector: selector,
        }),
      ),
      resolveFrameTarget: stubResolveFrameTarget({}),
      getFrameExecutionContext: stubGetFrameExecutionContext({}),
      evaluateInTabContext: stub<EvaluateInTabContext>(async () => ({
        tab: { id: 1 },
        response: { result: undefined },
        value: evaluateValue,
      })),
      sendDebuggerCommand: stubDebuggerCommand(undefined),
    }),
  )
}

export function expectElementNotFound(promise: Promise<unknown>, selector: string) {
  const isRef = selector.startsWith('@e')
  return expect(promise).rejects.toMatchObject({
    message: `element not found: ${selector}`,
    code: isRef ? 'STALE_REFERENCE' : 'ELEMENT_NOT_FOUND',
    suggestedAction: expect.stringContaining(isRef ? 'snapshot' : 'selected frame'),
  })
}
export function executePageExpression(expression: string, document: unknown) {
  return new Function(
    'document',
    'MouseEvent',
    'PointerEvent',
    'expression',
    'return eval(expression)',
  )(
    document,
    class {
      type: string
      constructor(type: string, options: object) {
        this.type = type
        Object.assign(this, options)
      }
    },
    class {
      type: string
      constructor(type: string, options: object) {
        this.type = type
        Object.assign(this, options)
      }
    },
    expression,
  )
}
