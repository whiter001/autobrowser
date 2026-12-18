import {
  mediaCollectBackgroundElements,
  mediaCollectMediaElements,
  mediaElementRegistry,
  mediaHasFetchableSource,
  mediaHighResolutionCandidate,
  mediaIsVisible,
  mediaNearestArticle,
  mediaParseSrcset,
  mediaProbeTargets,
  mediaReadBackgroundUrl,
  mediaReadContainerPermalink,
  mediaReadPermalink,
  mediaReadScopeRoot,
  mediaResolveScope,
  mediaScopedVideos,
  mediaToAbsolute,
  mediaVideoIdentity,
} from '../../extension/background/media-dom-helpers.js'

const target = globalThis as typeof globalThis & {
  __autobrowserPageScriptExports?: Record<string, unknown>
}

target.__autobrowserPageScriptExports = {
  mediaToAbsolute,
  mediaIsVisible,
  mediaParseSrcset,
  mediaResolveScope,
  mediaCollectMediaElements,
  mediaScopedVideos,
  mediaHasFetchableSource,
  mediaProbeTargets,
  mediaElementRegistry,
  mediaVideoIdentity,
  mediaCollectBackgroundElements,
  mediaReadBackgroundUrl,
  mediaNearestArticle,
  mediaReadContainerPermalink,
  mediaReadPermalink,
  mediaReadScopeRoot,
  mediaHighResolutionCandidate,
}
