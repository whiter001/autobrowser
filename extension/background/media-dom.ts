/**
 * 媒体发现的页面内脚本构造与常量。
 *
 * 页面内 DOM helper 定义在 media-dom-helpers.ts，由构建期编译后从这里注入模板。
 */

import { getMediaDomHelpersSource } from './page-script-sources.js'

export {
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
} from './media-dom-helpers.js'
export type { MediaScope, MediaScopeRoot } from './media-dom-helpers.js'

/** 播放探测脚本的标记，测试用它识别"是否触发了播放" */
export const MEDIA_PLAY_PROBE_MARKER = 'autobrowser:media-resolve-play'

/** 播放探测里每个视频的最长播放时长（毫秒） */
const MEDIA_PLAY_PROBE_MS = 600

/**
 * 播放启动超时（毫秒）。
 * MSE 视频的 play() Promise 可能长期 pending（不 reject 也不 resolve），
 * 没有上限时探测会一直挂住，因此给一个有限的启动预算。
 */
export const MEDIA_PLAY_START_TIMEOUT_MS = 2000

/**
 * 播放探测脚本：
 * - 已经在播放（!paused）：不再调用 play()，直接视为播放成功，也不 pause/resume 或改写 muted，
 *   只让上层短暂观察网络。MSE 视频重复 play() 可能长期 pending。
 * - 原本暂停：静音短播 → 等待 → pause → 还原 muted。
 * play() 的启动有有限超时，超时按失败上报，避免探测无限等待。
 * 只调用 play/pause，不做任何导航、跳转或刷新；只播放 token 验证的作用域内原元素。
 */
export function buildMediaPlayProbeScript(options: {
  selector: string | null
  probeKey?: string
  /** 播放启动超时（毫秒）；仅测试注入，生产使用 MEDIA_PLAY_START_TIMEOUT_MS */
  startTimeoutMs?: number
}): string {
  const startTimeoutMs =
    typeof options.startTimeoutMs === 'number' && Number.isFinite(options.startTimeoutMs)
      ? Math.max(0, Math.floor(options.startTimeoutMs))
      : MEDIA_PLAY_START_TIMEOUT_MS
  return `/* ${MEDIA_PLAY_PROBE_MARKER} */
(async () => {
${getMediaDomHelpersSource()}

  const scope = mediaResolveScope(document, ${JSON.stringify(options.selector)});
  const targets = mediaProbeTargets(document, window, scope.roots, scope.scope.mode);
  const expectedIdentity = ${JSON.stringify(options.probeKey ?? '')};
  const video = mediaElementRegistry(document).elements.get(expectedIdentity);
  if (!expectedIdentity || !video || !video.isConnected || video.ownerDocument !== document || !targets.includes(video)) {
    return {
      attempted: false,
      played: false,
      error: 'the probe target video changed since the media list was collected'
    };
  }
  const errors = [];
  let played = false;
  let timedOut = false;
  const previousMuted = video.muted;
  const wasPlaying = !video.paused;
  try {
    if (wasPlaying) {
      // 已经在播放：不调用 play/pause，也不改写 muted，只让上层观察已有流量。
      played = true;
    } else {
      video.muted = true;
      const promise = video.play();
      if (promise && typeof promise.then === 'function') {
        // 迟到的成功会真的开始播放，探测结束后必须立刻 pause，避免留下播放副作用。
        promise.then(
          () => {
            if (!timedOut) return;
            try { video.muted = true; } catch (error) { /* ignore */ }
            try { video.pause(); } catch (error) { /* ignore */ }
            try { video.muted = previousMuted; } catch (error) { /* ignore */ }
          },
          () => { /* ignore */ }
        );
        let settled = false;
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            timedOut = true;
            resolve(null);
          }, ${startTimeoutMs});
          promise.then(
            (value) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve(value);
            },
            (error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              reject(error);
            }
          );
        });
      }
      if (!timedOut) {
        played = true;
      }
    }
  } catch (error) {
    errors.push(error && error.message ? String(error.message) : String(error));
  }
  if (played && !wasPlaying) {
    try {
      await new Promise((resolve) => setTimeout(resolve, ${MEDIA_PLAY_PROBE_MS}));
    } catch (error) { /* ignore */ }
    try { video.pause(); } catch (error) { /* ignore */ }
  }
  if (!wasPlaying) {
    try { video.muted = previousMuted; } catch (error) { /* ignore */ }
  }
  return {
    attempted: true,
    played: played,
    error: played
      ? null
      : timedOut
        ? 'playback start timed out'
        : errors.length > 0
          ? errors.join('; ')
          : 'the browser refused to start playback'
  };
})()`
}

/** 页面内采集脚本：只读 DOM 属性，不读 body 文本 */
export function buildMediaCollectScript(options: {
  selector: string | null
  includeBackground: boolean
}): string {
  return `(() => {
${getMediaDomHelpersSource()}

  const scope = mediaResolveScope(document, ${JSON.stringify(options.selector)});
  const roots = scope.roots;
  const nodes = mediaCollectMediaElements(document, window, roots, scope.scope.mode);
  const probeTargets = mediaProbeTargets(document, window, roots, scope.scope.mode);
  const probeIndex = new Map();
  probeTargets.forEach((video, index) => probeIndex.set(video, index));
  const baseURI = document.baseURI;
  const items = nodes.map((node, index) => {
    const permalink = mediaReadPermalink(node, baseURI);
    const scopeRoot = mediaReadScopeRoot(node, roots, baseURI);
    if (node.tagName === 'IMG') {
      const candidates = [];
      const push = (value) => {
        const url = mediaToAbsolute(value, baseURI);
        if (url && candidates.indexOf(url) === -1) candidates.push(url);
      };
      push(node.currentSrc);
      push(node.getAttribute('src'));
      for (const candidate of mediaParseSrcset(node.getAttribute('srcset'))) push(candidate);
      const highResolutionCandidates = candidates
        .map((candidate) => mediaHighResolutionCandidate(candidate, baseURI))
        .filter((candidate, position, all) => candidate && all.indexOf(candidate) === position);
      return {
        index: index,
        type: 'image',
        url: candidates.length > 0 ? candidates[0] : null,
        currentSrc: node.currentSrc ? mediaToAbsolute(node.currentSrc, baseURI) : null,
        candidates: candidates,
        highResolutionCandidates: highResolutionCandidates,
        poster: null,
        duration: null,
        sources: [],
        permalink: permalink,
        scopeRoot: scopeRoot,
        background: false,
        probeIndex: null
      };
    }
    const sources = [];
    for (const source of Array.from(node.querySelectorAll('source'))) {
      const src = source.getAttribute('src');
      if (!src) continue;
      sources.push({ url: mediaToAbsolute(src, baseURI), contentType: source.getAttribute('type') || null });
    }
    const currentSrc = node.currentSrc ? mediaToAbsolute(node.currentSrc, baseURI) : null;
    const posterAttribute = node.getAttribute('poster');
    const duration = typeof node.duration === 'number' && isFinite(node.duration) ? node.duration : null;
    return {
      index: index,
      type: 'video',
      url: currentSrc || (sources.length > 0 ? sources[0].url : null),
      currentSrc: currentSrc,
      candidates: currentSrc ? [currentSrc] : [],
      highResolutionCandidates: [],
      poster: posterAttribute ? mediaToAbsolute(posterAttribute, baseURI) : null,
      duration: duration,
      sources: sources,
      permalink: permalink,
      scopeRoot: scopeRoot,
      background: false,
      probeIndex: probeIndex.has(node) ? probeIndex.get(node) : null,
      probeKey: mediaVideoIdentity(node)
    };
  });

  if (${options.includeBackground ? 'true' : 'false'}) {
    const seen = new Set(items.map((item) => item.url).filter(Boolean));
    for (const element of mediaCollectBackgroundElements(document, roots, scope.scope.mode)) {
      const url = mediaReadBackgroundUrl(element, window, baseURI);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const highResolutionCandidate = mediaHighResolutionCandidate(url, baseURI);
      items.push({
        index: items.length,
        type: 'image',
        url: url,
        currentSrc: null,
        candidates: [url],
        highResolutionCandidates: highResolutionCandidate ? [highResolutionCandidate] : [],
        poster: null,
        duration: null,
        sources: [],
        permalink: mediaReadPermalink(element, baseURI),
        scopeRoot: mediaReadScopeRoot(element, roots, baseURI),
        background: true,
        probeIndex: null
      });
    }
  }

  return { items: items, scope: scope.scope, pageUrl: location.href };
})()`
}
