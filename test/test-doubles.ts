import type {
  GetFrameExecutionContext,
  ResolvedFrameTarget,
  ResolveFrameTarget,
  SendDebuggerCommand,
  TabWithId,
} from '../extension/background/types.js'

/**
 * 测试替身 helper：测试只需实现被测路径用到的成员，再收窄成完整类型。
 *
 * 通过 `Partial<T>` 中转：单次 `as` 收窄为 T，避免对象字面量缺字段时的 TS2352，
 * 也避免双重断言。这里集中封装断言，测试文件统一从这里导入。
 */
export function stub<T>(impl: Partial<T>): T {
  return impl as T
}

/** 数组 fixture helper：元素只写断言用到的字段，再收窄为完整元素类型。 */
export function stubArray<T>(items: readonly Partial<T>[]): T[] {
  return items as T[]
}

/** `chrome.storage.local.get<T>()` 的泛型替身：把 mock 返回值收窄为调用方请求的 T。 */
export function storageValue<T>(value: unknown): T {
  return value as T
}

type StorageLocalGet = <T extends Record<string, unknown> = Record<string, unknown>>(
  keys: string | string[] | null,
) => Promise<T>

/**
 * session/connection 依赖里的泛型 storageLocalGet 替身：
 * 原样保留传入函数（不额外包裹 async），只补齐泛型返回签名。
 */
export function stubStorageLocalGet(
  impl: (keys: string | string[] | null) => Promise<Record<string, unknown>>,
): StorageLocalGet {
  return stub<StorageLocalGet>(impl)
}

/**
 * fetch 替身：Bun/Node 类型合并后的 typeof fetch 额外带 preconnect 成员，
 * 用 Object.assign 补上它，避免任何类型断言。
 */
export function stubFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} })
}

/** 最小 tab 替身：TabWithId 是 chrome.tabs.Tab 的交集，字段很多，测试通常只需要 id。 */
export function stubTab(id: number, extra: Partial<TabWithId> = {}): TabWithId {
  return stub<TabWithId>({ id, ...extra })
}

/**
 * 领域方法包替身：路由测试只构造部分领域成员，且方法返回简化结果。
 * 与 stub 不同，不逐个校验方法签名；对象原样收窄，不复制、不增删字段。
 */
export function stubDomain<T extends object>(impl: object): T {
  return impl as T
}

/** 泛型 CDP 命令替身：对调用方请求的任意 TResult 都返回同一个固定值。 */
export function stubDebuggerCommand(value: unknown): SendDebuggerCommand {
  return async <TResult>() => value as TResult
}

/**
 * 把具体实现适配成泛型 CDP 命令签名：保留调用语义，只补齐 TResult。
 * 用于「本地函数返回值类型比泛型签名窄」的场景。
 */
export function asDebuggerCommand(
  impl: (tabId: number, method: string, params?: Record<string, unknown>) => unknown,
): SendDebuggerCommand {
  return async <TResult>(tabId: number, method: string, params?: Record<string, unknown>) =>
    (await impl(tabId, method, params)) as TResult
}

/** frame 目标替身：只实现用到的字段。 */
export function stubResolveFrameTarget(target: Partial<ResolvedFrameTarget>): ResolveFrameTarget {
  return async () => stub<ResolvedFrameTarget>(target)
}

/** frame 执行上下文替身：只实现用到的字段。 */
export function stubGetFrameExecutionContext(
  context: Partial<Awaited<ReturnType<GetFrameExecutionContext>>>,
): GetFrameExecutionContext {
  return async () => stub(context)
}
