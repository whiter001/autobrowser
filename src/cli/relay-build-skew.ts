import { compareRelayBuilds, type BuildInfo } from '../core/build-info.js'
import type { CommandResponse } from './client.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * relay 在进程启动时加载旧参数校验表时，会把升级后的新命令拦截成
 * INVALID_COMMAND_ARGS（reason: unsupported command），回执里的通用 help 建议会让
 * 用户误以为命令不存在。这里只在本地 relay 构建错配时改写失败回执：
 * 绝不自动重启共享 relay（会打断其他 workspace 的在途命令），也绝不自动重放命令。
 */
export function annotateRelayBuildMismatch(
  payload: CommandResponse,
  cli: BuildInfo,
  relay: BuildInfo,
): CommandResponse {
  if (payload.ok !== false) {
    return payload
  }
  const error = payload.error
  if (!error || error.code !== 'INVALID_COMMAND_ARGS') {
    return payload
  }

  const skew = compareRelayBuilds(cli, relay)
  if (skew.consistent !== false || !skew.hint) {
    return payload
  }

  const relayLabel = relay.commit ?? relay.version ?? 'unknown'
  const cliLabel = cli.commit ?? cli.version ?? 'unknown'
  return {
    ...payload,
    error: {
      ...error,
      message: `${error.message} [background relay is running a different build (relay ${relayLabel} vs CLI ${cliLabel})]`,
      suggestedAction: skew.hint,
      details: isPlainRecord(error.details)
        ? { ...error.details, relayVersionSkew: skew }
        : { relayVersionSkew: skew },
    },
  }
}
