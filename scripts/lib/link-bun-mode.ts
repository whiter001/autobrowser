export type LinkBunMode = 'js' | 'aot' | 'go' | 'launcher'

export const LINK_BUN_USAGE = 'Usage: bun run link:bun [-- --aot | --go]'

export function resolveLinkBunMode(
  args: string[],
  platform: NodeJS.Platform = process.platform,
): LinkBunMode {
  if (args.includes('--aot') && args.includes('--go')) {
    throw new Error(`--aot and --go are mutually exclusive. ${LINK_BUN_USAGE}`)
  }
  const unknown = args.find((arg) => arg !== '--aot' && arg !== '--go')
  if (unknown !== undefined) {
    throw new Error(`Unknown link:bun option: ${unknown}. ${LINK_BUN_USAGE}`)
  }
  if (args.includes('--aot')) return 'aot'
  if (args.includes('--go')) return 'go'
  return platform === 'win32' ? 'launcher' : 'js'
}
