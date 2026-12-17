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

/**
 * fetch 替身：Bun/Node 类型合并后的 typeof fetch 额外带 preconnect 成员，
 * 用 Object.assign 补上它，避免任何类型断言。
 */
export function stubFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} })
}
