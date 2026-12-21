import type { FeedDomNode, FeedDomQueryNode, FeedDomSelectorNode } from './feed-types.js'

import type { FeedDedupeStrategy } from '../../src/core/feed.js'
export type { FeedDedupeStrategy } from '../../src/core/feed.js'

/**
 * 按策略生成 feed 条目去重键：none 不去重，url 缺失时回落到作者+正文。
 */
export function feedItemDedupeKey(
  strategy: FeedDedupeStrategy,
  item: { url: string | null; author: string | null; handle: string | null; text: string },
): string | null {
  if (strategy === 'none') return null
  if (strategy === 'url' && item.url?.trim()) return item.url.trim()
  return [item.author || '', item.handle || '', item.text].join('|').trim()
}

/** 从 "作者 @handle" 形式的文本里拆出作者名与 handle。 */
export function parseFeedAuthorHandle(value: string): {
  author: string | null
  handle: string | null
} {
  const raw = (value || '').replace(/\s+/g, ' ').trim()
  if (!raw) return { author: null, handle: null }

  const handleMatch = raw.match(/@[A-Za-z0-9_]+/)
  if (!handleMatch) return { author: raw, handle: null }

  const author = raw
    .slice(0, handleMatch.index)
    .replace(/[\s·•|-–—]+$/, '')
    .trim()
  return { author: author || null, handle: handleMatch[0] }
}

export function readFeedItemUrl(node: FeedDomSelectorNode): string | null {
  const preferred =
    node.querySelector("a[href*='/status/']") ||
    node.querySelector('h1 a[href], h2 a[href], h3 a[href]')
  const links = preferred ? [preferred] : Array.from(node.querySelectorAll('a[href]'))

  for (const link of links) {
    const href = typeof link.href === 'string' ? link.href : ''
    if (!/^https?:\/\//.test(href)) continue
    const text = (link.innerText || link.textContent || '').replace(/\s+/g, ' ').trim()
    // 通用回退跳过头像等空链接，避免把作者主页误当成正文链接。
    if (!preferred && !text) continue
    return href
  }
  return null
}

export function readFeedItemAuthor(node: FeedDomSelectorNode): string {
  const explicitSelector =
    "[data-testid='User-Name'], [itemprop='author'], [rel='author'], [class*='author' i]"

  // 一个卡片里可能有多个 author 语义节点（头像图标容器、作者链接、其它装饰），
  // 只看第一个会把空图标当成作者，所以要按顺序遍历到第一个真正有文本的节点。
  const candidates: FeedDomNode[] = []
  const seen = new Set<FeedDomNode>()
  const push = (candidate: FeedDomNode | null | undefined): void => {
    if (!candidate || seen.has(candidate)) return
    seen.add(candidate)
    candidates.push(candidate)
  }
  push(node.querySelector?.(explicitSelector))
  for (const candidate of Array.from(node.querySelectorAll?.(explicitSelector) || [])) {
    push(candidate)
  }

  for (const candidate of candidates) {
    // SVG 图标和脚本样式永远不是作者名。
    const tag = String(candidate.tagName || '').toUpperCase()
    if (tag === 'SVG' || tag === 'SCRIPT' || tag === 'STYLE') continue
    const text = (candidate.innerText || candidate.textContent || '').replace(/\s+/g, ' ').trim()
    if (text) return text
  }

  // 部分搜索卡片没有作者链接，只用“粗体作者名 + 冒号”分隔正文。
  const boldAuthor = Array.from(node.querySelectorAll('b')).find((candidate) => {
    const name = (candidate.innerText || candidate.textContent || '').trim()
    return name && name.length <= 80 && /^[：:]/.test(candidate.nextSibling?.textContent || '')
  })
  return (boldAuthor?.innerText || boldAuthor?.textContent || '').trim()
}

export function readFeedItemTime(node: FeedDomQueryNode): string | null {
  const normalize = (value: string) => (value || '').replace(/\s+/g, ' ').trim()
  const timeNode = node.querySelector(
    "time, [itemprop='datePublished'], [datetime], [class*='date' i], [class*='time' i]",
  )
  const explicit = normalize(
    timeNode?.dateTime || timeNode?.getAttribute('datetime') || timeNode?.innerText || '',
  )
  if (explicit) return explicit

  const text = normalize(node.innerText || node.textContent || '')
  const matches = text.match(
    /\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|(?<!\d)\d{1,2}-\d{1,2}(?!\d)/g,
  )
  return matches?.[matches.length - 1] || null
}

/**
 * 归一化时间线上下文文本；空白内容视为没有上下文。
 */
export function normalizeFeedTimelineContext(value: string): string | null {
  const normalized = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized || null
}

/**
 * 头像 URL 判定：X 的头像固定走 /profile_images/ 路径，是最明确的头像信号。
 */
export function isFeedAvatarUrl(url: string): boolean {
  return /\/profile_images\//i.test(String(url || ''))
}

/**
 * 头像语义判定：类名、id、data-testid、alt 里出现 avatar 或 profile 图片语义时算头像容器。
 *
 * 只认 "profile + 图片名词" 的组合，"profile-card" 这类容器名不算头像语义，
 * 否则整张卡片会被误判成头像。
 */
export function isFeedAvatarMarker(value: string): boolean {
  return /avatar|profile[-_ ]?(?:pic|picture|img|image|photo|headshot)/i.test(String(value || ''))
}

/**
 * 判断一张图片是否属于头像：URL 特征 → 图片自身语义 → 祖先容器语义。
 */
export function isFeedAvatarImage(image: FeedDomNode): boolean {
  const source = String(image?.currentSrc || image?.src || image?.getAttribute?.('src') || '')
  if (isFeedAvatarUrl(source)) {
    return true
  }

  const own = [
    image?.getAttribute?.('class'),
    image?.getAttribute?.('id'),
    image?.getAttribute?.('data-testid'),
    image?.getAttribute?.('alt'),
  ]
    .filter(Boolean)
    .join(' ')
  if (isFeedAvatarMarker(own)) {
    return true
  }

  let ancestor = image?.parentElement
  for (let depth = 0; ancestor && depth < 4; depth += 1) {
    const marker = [
      ancestor.getAttribute?.('class'),
      ancestor.getAttribute?.('id'),
      ancestor.getAttribute?.('data-testid'),
    ]
      .filter(Boolean)
      .join(' ')
    if (isFeedAvatarMarker(marker)) {
      return true
    }
    ancestor = ancestor.parentElement
  }

  return false
}

/**
 * 读取卡片里的正文媒体与头像。
 *
 * mediaUrls 只保留正文图片/视频，头像单独进 avatarUrls；没有头像语义的普通站点图片
 * 一律回退为正文媒体，不能因为识别不出头像就整张丢弃。
 *
 * isAvatarImage 是站点适配层可选的头像判定；不传时行为与之前完全一致。
 */
export function readFeedItemMedia(
  node: FeedDomNode,
  isAvatarImage?: (image: FeedDomNode) => boolean,
): { mediaUrls: string[]; avatarUrls: string[] } {
  const mediaUrls: string[] = []
  const avatarUrls: string[] = []

  const push = (list: string[], value: unknown): void => {
    // 本函数会被编译注入页面执行，必须自包含：
    // 与原来的 `String(value || '')` 保持同样的假值语义，对象按空值处理
    const text = value
      ? typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : ''
      : ''
    const url = text.replace(/\s+/g, ' ').trim()
    if (url && !list.includes(url)) {
      list.push(url)
    }
  }

  const images = Array.from(node.querySelectorAll?.('img[src]') || [])
  for (const image of images) {
    const source = image.currentSrc || image.src || image.getAttribute?.('src')
    if ((isAvatarImage && isAvatarImage(image)) || isFeedAvatarImage(image)) {
      push(avatarUrls, source)
      continue
    }
    push(mediaUrls, source)
  }

  const videos = Array.from(node.querySelectorAll?.('video[src]') || [])
  for (const video of videos) {
    push(mediaUrls, video.currentSrc || video.src || video.getAttribute?.('src'))
  }

  const sources = Array.from(node.querySelectorAll?.('video source[src]') || [])
  for (const source of sources) {
    push(mediaUrls, source.currentSrc || source.src || source.getAttribute?.('src'))
  }

  return { mediaUrls, avatarUrls }
}

/**
 * 读取时间线上下文（如 "Hongbo Zhang 已转帖"）。
 *
 * 优先读 X 的 [data-testid='socialContext']；没有时回退到常见 social-context / repost
 * 语义容器，但绝不读整张卡片，避免把正文当成上下文。
 */
export function readFeedItemTimelineContext(node: FeedDomNode): string | null {
  const explicit = node.querySelector?.("[data-testid='socialContext']")
  const explicitText = normalizeFeedTimelineContext(
    explicit?.innerText || explicit?.textContent || '',
  )
  if (explicitText) {
    return explicitText
  }

  const fallbackSelector = [
    "[data-testid*='socialContext' i]",
    "[data-testid*='social-context' i]",
    "[class*='social-context' i]",
    "[class*='socialContext' i]",
    "[class*='repost' i]",
    "[class*='retweet' i]",
  ].join(', ')

  const cardText = normalizeFeedTimelineContext(node.innerText || node.textContent || '') || ''
  const candidates = Array.from(node.querySelectorAll?.(fallbackSelector) || [])
  for (const candidate of candidates) {
    // 普通帖子的操作按钮及其包装操作区都不是时间线上下文。
    if (
      candidate.tagName === 'BUTTON' ||
      candidate.getAttribute?.('role') === 'button' ||
      candidate.closest?.('button, [role="button"]') ||
      candidate.querySelector?.('button, [role="button"]')
    ) {
      continue
    }
    const text = normalizeFeedTimelineContext(candidate.innerText || candidate.textContent || '')
    if (!text || text.length > 200) {
      continue
    }
    // 文本长度和整卡一样，说明抓到的是整张卡片而不是上下文。
    if (cardText && text.length >= cardText.length) {
      continue
    }
    return text
  }

  return null
}

/**
 * 从时间线上下文里提取转帖人。
 *
 * 支持 "Hongbo Zhang 已转帖" 与 "Hongbo Zhang reposted"；不是转帖上下文或识别不出人名时返回 null。
 * 作者字段不受影响，转帖人不会顶替作者。
 */
export function parseFeedRepostBy(context: string | null): string | null {
  const normalized = normalizeFeedTimelineContext(context || '')
  if (!normalized) {
    return null
  }

  const chineseMarkers = ['已转帖', '已转发', '转帖了', '转发了', '转帖', '转发']
  // 先排除纯标记，再按完整标记切分，兼容没有空格的单字人名。
  if (chineseMarkers.some((marker) => normalized.startsWith(marker))) {
    return null
  }

  let name: string | null = null
  for (const marker of chineseMarkers) {
    const index = normalized.indexOf(marker)
    if (index > 0) {
      name = normalized.slice(0, index)
      break
    }
  }
  if (name === null) {
    const english = normalized.match(/^(.+?)\s+(?:reposted|retweeted|shared)\b/i)
    name = english?.[1] || null
  }
  if (name === null) {
    return null
  }

  name = name.replace(/[\s·•|]+$/, '').trim()
  if (!name || /^\d+\s*次$/.test(name)) {
    return null
  }
  // "Reposted by Hongbo Zhang" 这类模板句式提取不出人名，不要把标记词当成名字。
  if (/repost|retweet|shared|转帖|转发/i.test(name)) {
    return null
  }
  return name
}
