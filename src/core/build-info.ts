export interface BuildInfo {
  version: string | null
  commit: string | null
  buildTime: string | null
}

export interface VersionSkew {
  /** true 一致 / false 错配 / null 无从判断（没有扩展或缺少版本字段） */
  consistent: boolean | null
  /** 错配维度：版本号不同或同版本不同 commit；一致或无从判断时为 null */
  reason: 'version' | 'commit' | null
  cli: string | null
  extension: string | null
  hint: string | null
}

export interface RelayVersionSkew {
  /** true 一致 / false 错配 / null 无从判断（旧 relay 没有 buildInfo 或缺少版本字段） */
  consistent: boolean | null
  /** 错配维度：版本号不同或同版本不同 commit；一致或无从判断时为 null */
  reason: 'version' | 'commit' | null
  cli: string | null
  relay: string | null
  hint: string | null
}

function emptyBuildInfo(): BuildInfo {
  return { version: null, commit: null, buildTime: null }
}

/**
 * 把磁盘/扩展返回的原始对象收敛成诊断用构建信息。任何字段类型或格式不对都退化为 null：
 * 这些值只用于提示错配，不能因为旧构建写了脏数据让命令失败。
 */
export function normalizeBuildInfo(raw: unknown): BuildInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyBuildInfo()
  }
  const { version, commit, buildTime } = raw as Record<string, unknown>
  return {
    version: typeof version === 'string' && version ? version : null,
    commit: typeof commit === 'string' && /^[a-f\d]{4,64}$/i.test(commit) ? commit : null,
    buildTime:
      typeof buildTime === 'string' &&
      Number.isFinite(Date.parse(buildTime)) &&
      new Date(buildTime).toISOString() === buildTime
        ? buildTime
        : null,
  }
}

const REBUILD_ADVICE =
  "Rebuild and reload the extension ('bun run build:chrome' then 'extension reload'), or upgrade the CLI, before trusting version-specific behavior."

/**
 * CLI 与扩展是否来自同一次构建。版本号同源（package.json → manifest），版本不同说明
 * 一侧没升级；同版本但 commit 不同说明只重建/重载了其中一侧，行为差异同样无法解释。
 * buildTime 只体现"什么时候构建"，两次构建时间必然不同，绝不能参与相等判断。
 */
export function compareBuilds(cli: BuildInfo, extension: BuildInfo): VersionSkew {
  if (!cli.version || !extension.version) {
    return {
      consistent: null,
      reason: null,
      cli: cli.version,
      extension: extension.version,
      hint: null,
    }
  }
  if (cli.version !== extension.version) {
    return {
      consistent: false,
      reason: 'version',
      cli: cli.version,
      extension: extension.version,
      hint: `CLI is ${cli.version} but the loaded extension is ${extension.version}. ${REBUILD_ADVICE}`,
    }
  }
  // 只有两侧都拿到了 commit 才能下结论；旧构建缺 commit 时只能认为版本一致。
  if (cli.commit && extension.commit && cli.commit !== extension.commit) {
    return {
      consistent: false,
      reason: 'commit',
      cli: cli.version,
      extension: extension.version,
      hint:
        `CLI and extension are both ${cli.version} but built from different commits ` +
        `(CLI ${cli.commit}, extension ${extension.commit}). ${REBUILD_ADVICE}`,
    }
  }
  return {
    consistent: true,
    reason: null,
    cli: cli.version,
    extension: extension.version,
    hint: null,
  }
}

// relay 在进程启动时就把代码与参数校验表加载进内存，不重启就不会用上新构建；
// 但共享 relay 不能自动重启（会打断其他 workspace 的在途命令），这里只引导用户显式重启。
const RELAY_RESTART_ADVICE =
  "The background relay loads its code at startup, so a relay from an older build can reject new commands as 'unsupported command'. Run 'autobrowser server restart' to load the current build; 'extension reload' alone does not restart the background relay."

/**
 * CLI 与正在运行的后台 relay 是否来自同一次构建。判定规则与 CLI↔扩展一致：
 * buildTime 不参与比较；只有双方都拿到 commit 时才判断 commit 错配；任一版本缺失则无从判断。
 */
export function compareRelayBuilds(cli: BuildInfo, relay: BuildInfo): RelayVersionSkew {
  if (!cli.version || !relay.version) {
    return {
      consistent: null,
      reason: null,
      cli: cli.version,
      relay: relay.version,
      hint: null,
    }
  }
  const cliLabel = cli.commit ? `${cli.version} (${cli.commit})` : cli.version
  const relayLabel = relay.commit ? `${relay.version} (${relay.commit})` : relay.version
  if (cli.version !== relay.version) {
    return {
      consistent: false,
      reason: 'version',
      cli: cli.version,
      relay: relay.version,
      hint: `CLI is ${cliLabel} but the background relay is ${relayLabel}. ${RELAY_RESTART_ADVICE}`,
    }
  }
  // 旧 relay 没有 commit 时只能认为版本一致，避免凭空误报错配。
  if (cli.commit && relay.commit && cli.commit !== relay.commit) {
    return {
      consistent: false,
      reason: 'commit',
      cli: cli.version,
      relay: relay.version,
      hint:
        `CLI and background relay are both ${cli.version} but built from different commits ` +
        `(CLI ${cli.commit}, relay ${relay.commit}). ${RELAY_RESTART_ADVICE}`,
    }
  }
  return {
    consistent: true,
    reason: null,
    cli: cli.version,
    relay: relay.version,
    hint: null,
  }
}
