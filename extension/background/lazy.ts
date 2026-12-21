/**
 * 依赖惰性访问器。
 *
 * 组合根把每个域包成 Lazy：命令路由与命令注册表建立时只传递访问器，
 * 只有真正执行到需要该域的代码路径时才调用它构造实例。用显式函数注入而不是
 * 全局可变单例或 Proxy，依赖关系仍然集中在组合根，测试也能观察各域是否已构造。
 */
export type Lazy<T> = (() => T) & {
  /** 是否已构造（不触发构造）：用于测试断言与“未用过的域无需收尾”这类显式分支。 */
  isInitialized: () => boolean
}

/**
 * 已构造值的访问器：测试和显式传入具体依赖的调用方使用。
 * 语义上标记为已初始化，连接收尾等分支仍会按正常路径调用它。
 */
export function lazyValue<T>(value: T): Lazy<T> {
  const get = (() => value) as Lazy<T>
  get.isInitialized = () => true
  return get
}

/**
 * 显式惰性单例：第一次调用才执行 factory；结果缓存，后续每次返回同一实例。
 * factory 抛错时不缓存失败结果，下次调用可重试（正常组合根里的构造不依赖 I/O）。
 */
export function createLazy<T>(
  name: string,
  factory: () => T,
): Lazy<T> & {
  readonly name: string
} {
  let initialized = false
  let value: T
  const get = (() => {
    if (!initialized) {
      value = factory()
      initialized = true
    }
    return value
  }) as Lazy<T> & { readonly name: string }
  Object.defineProperties(get, {
    isInitialized: { value: () => initialized },
    name: { value: name },
  })
  return get
}
