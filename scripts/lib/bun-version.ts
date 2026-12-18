/**
 * `bun build --compile --aot` 从 Bun 1.5 起才可用。Bun 1.4.x 不认识 `--aot`，
 * 但不会报错——它静默忽略这个 flag，产出一个没有走 AOT 的启动器（体积约翻倍、
 * 启动更慢），调用方却以为拿到的是 AOT 产物。所以构建前必须显式拦一道。
 */
const MINIMUM_AOT_BUN_VERSION = { major: 1, minor: 5 } as const

/** 判断某个 Bun 版本是否支持 `bun build --aot`。 */
export function bunSupportsAot(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major !== MINIMUM_AOT_BUN_VERSION.major) return major > MINIMUM_AOT_BUN_VERSION.major
  return minor >= MINIMUM_AOT_BUN_VERSION.minor
}

/** 当前运行中的 Bun 版本，取不到时返回空串。 */
export function currentBunVersion(): string {
  return process.versions.bun ?? ''
}

/**
 * 在需要 AOT 构建时校验 Bun 版本。低于 1.5 时给出明确报错而不是让构建静默降级。
 */
export function assertBunSupportsAot(version: string = currentBunVersion()): void {
  if (bunSupportsAot(version)) return
  throw new Error(
    `Bun ${version || '(unknown)'} does not support "bun build --aot"; it requires Bun >= 1.5. ` +
      'Older Bun silently ignores --aot and would produce a launcher without AOT. ' +
      'Upgrade Bun to 1.5+ (see scripts/upgrade-bun-canary.ps1), ' +
      'or use the Go fallback: bun run link:bun -- --go',
  )
}
