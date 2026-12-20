/**
 * 可见 feed 列表签名 helper；由 scripts/page-script-entries/feed-signature-helper.ts
 * 经 build:page-scripts 编译，供 collect 的 eval / wait fn 使用。
 *
 * 签名 = 可见节点数 + 前 5 个节点的文本/href/几何信息；读不到时返回 null。
 */

import { toArray, walkDeepDomRoots } from './deep-dom.js'

interface FeedSignatureRect {
  top: number
  left: number
  width: number
  height: number
}

interface FeedSignatureStyle {
  display?: string
  visibility?: string
  opacity?: string | number
}

interface FeedSignatureView {
  getComputedStyle(node: unknown): FeedSignatureStyle | null
}

/** deep-dom 只声明遍历所需的最小节点形状；签名额外需要几何、样式与 href。 */
interface FeedSignatureNode {
  innerText?: string
  textContent?: string | null
  href?: string
  getAttribute?: (name: string) => string | null
  getBoundingClientRect?: () => FeedSignatureRect
  ownerDocument?: { defaultView?: FeedSignatureView | null } | null
}

const SIGNATURE_MAX_NODES = 50_000

/** 读取当前文档中 selector 匹配的可见列表签名；没有可见节点或选择器非法返回 null。 */
export function collectFeedListSignature(selector: string): string | null {
  try {
    const nodes: FeedSignatureNode[] = []
    // 每个 root 只做一次原生 querySelectorAll(selector)，再在深度遍历里用 Set O(1) 判断，
    // 避免 deepQuerySelectorAll 对全页每个元素逐个调用 JS matches。
    walkDeepDomRoots(document as unknown as Parameters<typeof walkDeepDomRoots>[0], 20, {
      stopCheck: () => nodes.length >= SIGNATURE_MAX_NODES,
      prepareRoot: (currentRoot) => new Set(toArray(currentRoot.querySelectorAll(selector))),
      visitNode: (node, _depth, scoped) => {
        if (!scoped.has(node)) return undefined
        nodes.push(node as unknown as FeedSignatureNode)
        return nodes.length >= SIGNATURE_MAX_NODES ? 'stop-all' : undefined
      },
    })
    const visibleNodes: Array<{ node: FeedSignatureNode; rect: FeedSignatureRect }> = []
    for (const node of nodes) {
      if (!node) continue
      const getRect = node.getBoundingClientRect
      if (typeof getRect !== 'function') continue
      const rect = getRect.call(node)
      if (rect.width <= 0 || rect.height <= 0) continue
      // 文档缺省 defaultView 时退回 window 兜底
      const view = node.ownerDocument?.defaultView ?? (window as unknown as FeedSignatureView)
      const style = view.getComputedStyle(node)
      if (!style) continue
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity || '1') === 0
      ) {
        continue
      }
      visibleNodes.push({ node, rect })
    }
    if (visibleNodes.length === 0) {
      return null
    }
    const fingerprint = visibleNodes
      .slice(0, 5)
      .map(({ node, rect }) => {
        const text = String(node.innerText || node.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80)
        const href = typeof node.href === 'string' ? node.href : node.getAttribute?.('href') || ''
        return [
          text,
          href,
          Math.round(rect.top),
          Math.round(rect.left),
          Math.round(rect.width),
          Math.round(rect.height),
        ].join('~')
      })
      .join('|')
    return String(visibleNodes.length) + ':' + fingerprint
  } catch {
    return null
  }
}
