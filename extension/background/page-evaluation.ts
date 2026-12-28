import { createToolError } from '../../src/core/tool-error.js'
import { PAGE_EVALUATE_DEFAULT_TIMEOUT_MS } from '../../src/core/timeouts.js'
import { createCodedError } from './errors.js'
import { abortAware } from './page-input-navigation-helpers.js'
import type {
  ErrorWithCode,
  EvaluateInTabContextOptions,
  GetFrameExecutionContext,
  SendDebuggerCommand,
  TabInput,
  TabWithId,
} from './types.js'

// 页面脚本挂起时先于 server 100s 命令超时把 evaluate 掐掉，避免长等；默认 60s
interface PageEvaluationDependencies {
  getFrameExecutionContext: GetFrameExecutionContext
  sendDebuggerCommand: SendDebuggerCommand
  clearWorldContext: (key: string) => void
}

function isStaleWorldContextError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /cannot find context/i.test(message)
}

// CDP 超时中断 evaluate 的报错文案不统一（同步挂起是 "Execution was terminated"，
// 部分版本是 "Script execution timed out"），两种都要识别
function isEvaluationTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /timed\s*out|execution was terminated|execution terminated/i.test(message)
}

function createEvaluationTimeoutError(
  timeoutMs: number,
  elapsedMs: number,
): ReturnType<typeof createToolError> {
  // 下一步动作由 src/core/error-actions.ts 的 EVALUATION_TIMEOUT 统一给出，这里只补现场数据
  return createToolError('EVALUATION_TIMEOUT', `page evaluation timed out after ${timeoutMs}ms`, {
    details: { timeoutMs, elapsedMs },
  })
}

// 导航或关标签会销毁执行上下文；这是可预期的中断，不应混在通用扩展错误里
function isEvaluationContextDestroyedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /inspected target navigated or closed|cannot find context with specified id|execution context (?:was )?destroyed/i.test(
    message,
  )
}

function createEvaluationContextDestroyedError(): ErrorWithCode {
  const error = createCodedError(
    'page evaluation context was destroyed by navigation or tab closure',
    'EVAL_CONTEXT_DESTROYED',
  )
  error.suggestedAction =
    "The page navigated or the tab closed, so this eval's execution context no longer exists. Run 'get url' and wait for the new page ('wait --load ...' or 'wait <selector>'), then rerun eval. Do not replay a script that may have side effects before the navigation."
  return error
}

function createPageEvaluationExceptionError(
  description: string,
  exceptionDetails?: { stackTrace?: { callFrames?: unknown[] } },
): ErrorWithCode {
  const error = createCodedError(
    `page evaluation failed: ${description}`,
    'PAGE_EVALUATION_EXCEPTION',
  )
  // 解析失败发生在任何执行之前，没有运行期调用栈；有栈说明脚本已经开始执行。
  // eval 的求值路径回退用这个区分"可以换求值方式"和"绝不能重放"。
  error.hasRuntimeStack = Boolean(exceptionDetails?.stackTrace?.callFrames?.length)
  const invalidCssSelector =
    /failed to execute ['"](?:querySelector|querySelectorAll|matches|closest)['"]/i.test(
      description,
    ) && /not a valid selector/i.test(description)
  const runtimeStack = error.hasRuntimeStack === true
  // JSON.parse 专用：`Unexpected end of input` 是 JS 解析器的措辞，只有明确带 JSON 字样的才归这里
  const nonJsonParseError =
    /not valid json|json parse error|unexpected token\s*<'?|unexpected end of json input|unexpected end of data/i.test(
      description,
    )
  // 解析器风格的 JS 语法错误描述；运行期主动 throw new SyntaxError(...) 也会命中，所以文案用兼容措辞
  const jsSyntaxError =
    /syntaxerror:\s*(?:unexpected token|unexpected identifier|unexpected end of input|unexpected end of script|unexpected reserved word|unexpected keyword|unexpected numeric|unexpected string|unexpected eof|invalid or unexpected token|invalid left-hand side|missing \)|missing \]|missing \}|missing ;|missing formal parameter|missing variable name|await is only valid|illegal return statement|unterminated|identifier .+ has already been declared|invalid regular expression|invalid flags supplied to regexp|missing catch or finally)/i.test(
      description,
    )
  const syntaxHint =
    "Check the original script: this is a JavaScript syntax error, so the script usually failed to parse before running (a script that throws SyntaxError itself at runtime can also produce this). If the script was passed inline via --expr or a positional argument, the shell may have expanded $variables (like $options), backticks, or quotes before autobrowser saw it; for inline scripts containing $ or quotes, pass them with eval --stdin (heredoc: autobrowser eval --stdin <<'EOF' ... EOF, or a PowerShell here-string) or eval --file <path>, fix the syntax error, then retry."
  if (invalidCssSelector) {
    error.suggestedAction =
      'The script was parsed and ran, but the page rejected a CSS selector. Quote CSS attribute values (for example, a[href*="/status/"]); use eval --file <path> or eval --stdin for complex source to keep shell, JavaScript, and CSS quoting separate.'
  } else if (runtimeStack && nonJsonParseError) {
    error.suggestedAction =
      "The script already started running; JSON.parse (or response.json()) failed because the response body is not JSON — most often an HTML error/login/WAF page or an empty body. This is not a shell escaping issue, so --file/--stdin will not fix it. Use const text = await r.text() and try { JSON.parse(text) } catch (e) { return { ok: false, status: r.status, preview: text.slice(0, 200) } } so non-JSON responses come back as values; check status/content-type and 'network requests' to find the real endpoint."
  } else if (jsSyntaxError && !nonJsonParseError) {
    error.suggestedAction = syntaxHint
  } else if (runtimeStack) {
    error.suggestedAction =
      "The script parsed and started executing (runtime stack present) before throwing. Read the exception message and inspect page state ('snapshot', 'console', 'errors') to find the failing call or undefined value; do not treat it as shell escaping or switch frameworks. Guard page-dependent preconditions (such as page globals/config being ready or element presence) and return structured error details instead of throwing."
  } else {
    error.suggestedAction =
      "Check the original script and the exception message, and inspect page state ('snapshot', 'console', 'errors'); pass complex source with eval --file <path> or eval --stdin. If an inline --expr/positional script contained $variables (like $options), backticks or quotes, the shell may also have expanded them before autobrowser saw it."
  }
  return error
}

export function unwrapEvaluationResult<TValue = unknown>(result: unknown): TValue | null {
  if (!result) return null

  const evaluationResult = result as {
    type?: string
    value?: unknown
    description?: string | null
  }
  if (Object.prototype.hasOwnProperty.call(evaluationResult, 'value')) {
    return evaluationResult.value as TValue
  }
  if (evaluationResult.type === 'undefined') return null
  return (evaluationResult.description || null) as TValue | null
}

/** 页面求值与 isolated world 失效重试；只重试尚未成功执行的缓存上下文失效请求。 */
export function createPageEvaluation({
  getFrameExecutionContext,
  sendDebuggerCommand,
  clearWorldContext,
}: PageEvaluationDependencies) {
  async function evaluateInTabContext<TValue = unknown>(
    tabId: TabInput,
    expression: string,
    options: EvaluateInTabContextOptions = {},
  ): Promise<{
    tab: TabWithId
    response: { result: unknown }
    value: TValue | null
  }> {
    const {
      frameSelector,
      commandContext,
      timeoutMs = PAGE_EVALUATE_DEFAULT_TIMEOUT_MS,
      terminateOnTimeout = false,
      ...runtimeOptions
    } = options
    commandContext?.throwIfCancelled()
    const context = await getFrameExecutionContext(tabId, frameSelector)
    commandContext?.throwIfCancelled()
    let { tab, executionContextId } = context

    const evaluate = async (contextId: number | null) => {
      const attemptStartedAt = Date.now()
      let timer: ReturnType<typeof setTimeout> | null = null
      let settled = false
      const evaluation = sendDebuggerCommand<{
        result: unknown
        exceptionDetails?: {
          text?: string
          exception?: { description?: string }
          stackTrace?: { callFrames?: unknown[] }
        }
      }>(
        tab.id,
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          timeout: Math.max(1, Math.floor(timeoutMs)),
          ...(contextId ? { contextId } : {}),
          ...runtimeOptions,
        },
        commandContext,
      )
      // CDP 的 timeout 无法中断 awaitPromise 的挂起等待；看门狗到点后立即以
      // EVALUATION_TIMEOUT 返回，避免 relay 先报 COMMAND_DEADLINE_EXCEEDED。
      // 这里的 timeoutMs 是域内求值预算（默认 60s 或用户 --timeout-ms），不是命令级 deadline：
      // 命令级 deadline 由队列的唯一计时器负责 abort commandContext.signal，下面通过 abortAware
      // 立即以同一原因（COMMAND_DEADLINE_EXCEEDED / COMMAND_CANCELLED）返回，不被本看门狗替代。
      // 终止 JS 只对显式 eval 开启（terminateOnTimeout）：terminateExecution 是 tab 级
      // 全局终止，内部探测外层可能已经放弃等待，默认补发会误伤同 tab 后来开始的求值。
      // terminateExecution 不 await：它自身卡住也不能延迟错误回执；失败只吞掉。
      const watchdog = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            if (settled) return
            settled = true
            if (terminateOnTimeout) {
              void sendDebuggerCommand(tab.id, 'Runtime.terminateExecution', {}).catch(() => {})
            }
            reject(createEvaluationTimeoutError(timeoutMs, Date.now() - attemptStartedAt))
          },
          Math.max(1, Math.floor(timeoutMs)),
        )
      })
      try {
        return await abortAware(Promise.race([evaluation, watchdog]), commandContext)
      } finally {
        settled = true
        if (timer) clearTimeout(timer)
      }
    }

    let response: Awaited<ReturnType<typeof evaluate>>
    const evaluationStartedAt = Date.now()
    try {
      response = await evaluate(executionContextId)
    } catch (error) {
      commandContext?.throwIfCancelled()
      // 看门狗已经给出带本次尝试 elapsedMs 的超时错误，直接透传，不要再包一层丢细节。
      if ((error as ErrorWithCode)?.code === 'EVALUATION_TIMEOUT') throw error
      const message = error instanceof Error ? error.message : String(error)
      // 部分 Chromium 在 Runtime.evaluate 到期时返回 Internal error，而不是超时文本；
      // 只有确实耗尽本次预算才映射，避免把普通的内部错误误报为超时。
      const internalErrorAtDeadline =
        /internal error/i.test(message) &&
        Date.now() - evaluationStartedAt >= Math.max(1, Math.floor(timeoutMs)) - 100
      if (isEvaluationTimeoutError(error) || internalErrorAtDeadline) {
        throw createEvaluationTimeoutError(timeoutMs, Date.now() - evaluationStartedAt)
      }
      const canRetryStaleWorld = Boolean(
        context.worldFromCache && context.worldCacheKey && isStaleWorldContextError(error),
      )
      if (!canRetryStaleWorld) {
        if (isEvaluationContextDestroyedError(error)) {
          throw createEvaluationContextDestroyedError()
        }
        throw error
      }
      clearWorldContext(context.worldCacheKey as string)
      const retryContext = await getFrameExecutionContext(tabId, frameSelector)
      commandContext?.throwIfCancelled()
      tab = retryContext.tab
      executionContextId = retryContext.executionContextId
      try {
        response = await evaluate(executionContextId)
      } catch (retryError) {
        if (isEvaluationContextDestroyedError(retryError)) {
          throw createEvaluationContextDestroyedError()
        }
        throw retryError
      }
    }
    // 页面内表达式抛异常时 CDP 不返回 value，必须把真实异常原因抛给调用方，
    // 否则 description 字符串会被当成正常结果继续传递
    if (response.exceptionDetails) {
      const details = response.exceptionDetails
      const description = details.exception?.description || details.text || 'unknown error'
      if (isEvaluationTimeoutError(description))
        throw createEvaluationTimeoutError(timeoutMs, Date.now() - evaluationStartedAt)
      throw createPageEvaluationExceptionError(description, details)
    }
    return {
      tab,
      response,
      value: unwrapEvaluationResult<TValue>(response.result),
    }
  }

  return { evaluateInTabContext }
}
