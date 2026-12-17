/**
 * feed 适配层与字段提取共享的最小 DOM 结构类型。
 *
 * 这些类型只描述适配器/字段提取实际读取的 DOM 表面，方便页面注入脚本的类型检查，
 * 不依赖完整 DOM 声明。
 */
export interface FeedDomNode {
  tagName?: string
  innerText?: string
  textContent?: string | null
  href?: string
  src?: string
  currentSrc?: string
  dateTime?: string
  parentElement?: FeedDomNode | null
  nextSibling?: { textContent?: string | null } | null
  querySelector?(selector: string): FeedDomNode | null
  querySelectorAll?(selector: string): ArrayLike<FeedDomNode> | null
  getAttribute?(name: string): string | null
  closest?(selector: string): FeedDomNode | null
}

/** 适配器 matches(document) 使用的最小文档表面。 */
export interface FeedDomDocument {
  querySelector?(selector: string): FeedDomNode | null
  querySelectorAll?(selector: string): ArrayLike<FeedDomNode> | null
}

/** 必选 getAttribute 的节点表面，保证直接调用 getAttribute 时的运行时不变量。 */
export type FeedDomElement = Omit<FeedDomNode, 'getAttribute'> & {
  getAttribute(name: string): string | null
}

/** 必选 querySelector 的节点表面，用于直接调用 querySelector 的字段提取函数。 */
export type FeedDomQueryNode = Omit<FeedDomNode, 'querySelector'> & {
  querySelector(selector: string): FeedDomElement | null
}

/** 必选 querySelector / querySelectorAll 的节点表面。 */
export type FeedDomSelectorNode = Omit<FeedDomNode, 'querySelector' | 'querySelectorAll'> & {
  querySelector(selector: string): FeedDomNode | null
  querySelectorAll(selector: string): ArrayLike<FeedDomNode>
}

export interface FeedSiteAdapter {
  /** 适配器 id；出现在 FeedCollectionItem.adapter，未启用时为 null。 */
  id: string
  /** 站点主域名（同时匹配其子域）；host 命中才会作为候选注入页面。 */
  hosts: string[]
  /** DOM 特征判定；host 与 DOM 都命中才启用。 */
  matches(document: FeedDomDocument): boolean
  /** 站点专属作者名；提供时优先于通用 author 逻辑。 */
  readAuthor?(node: FeedDomNode): string | null
  /** 站点专属 handle；提供时优先于通用 handle 逻辑。 */
  readHandle?(node: FeedDomNode): string | null
  /** 站点专属发布时间；提供时以它为准（通用逻辑会从整段描述里猜日期）。 */
  readTime?(node: FeedDomNode): string | null
  /** 站点专属条目链接；提供时以它为准（广告跟踪链接不能当条目身份）。 */
  readUrl?(node: FeedDomNode): string | null
  /** 作者主页地址；没有作者主页语义时返回 null。 */
  readAuthorUrl?(node: FeedDomNode): string | null
  /** 广告跟踪链接；与条目链接分开上报。 */
  readTrackingUrl?(node: FeedDomNode): string | null
  /** 是否是广告推广条目。 */
  readPromoted?(node: FeedDomNode): boolean
  /** 站点专属头像判定；与通用 isFeedAvatarImage 取并集。 */
  isAvatar?(image: FeedDomNode): boolean
}
