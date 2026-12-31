/**
 * 把不同插件的返回结构收敛成 UI 用的统一形状。
 * Breeze 生态里 items / eps / pages 有的挂根节点、有的挂 data 节点, 这里都兼容。
 */
import type {
  ComicChapter,
  ComicChapterResult,
  ComicDetailResult,
  ComicInfo,
  ComicPage,
  ComicPaging,
  ComicSearchItem,
  ComicSearchResult,
} from './types'

export interface NormalizedSearch {
  items: ComicSearchItem[]
  paging?: ComicPaging
}

/** 详情页可直接渲染的一枚 chip; 带 keyword 时点击触发站内搜索 */
export interface DetailChip {
  label: string
  keyword?: string
}

/** metadata 的一个分组 (作者 / 标签 / 作品 / 角色 …), 组名由插件给 */
export interface DetailMetaGroup {
  key: string
  name: string
  chips: DetailChip[]
}

export interface NormalizedDetail {
  info?: ComicInfo
  chapters: ComicChapter[]
  allowDownload: boolean
  /** 漫画在云端源中的收藏状态 (依赖插件详情接口返回) */
  favorited: boolean
  /** 当前插件是否实现了 Breeze 云收藏写入协议 */
  supportsFavorite?: boolean
  recommend: ComicSearchItem[]
  totalViews: number
  totalLikes: number
  totalComments: number
  /** comicInfo.titleMeta: 浏览 / 更新时间 / 章节数 / 总页数 / 车号 */
  titleMeta: DetailChip[]
  /** comicInfo.metadata: 作者 / 标签 / 作品 / 角色 分组 chips */
  metadata: DetailMetaGroup[]
}

export interface NormalizedChapter {
  title: string
  chapterName: string
  pages: ComicPage[]
  chapters: ComicChapter[]
}

export function normalizeSearch(result: ComicSearchResult | null | undefined): NormalizedSearch {
  return {
    items: result?.data?.items ?? result?.items ?? [],
    paging: result?.data?.paging ?? result?.paging,
  }
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim()
}
function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}
function bool(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    return s === 'true' || s === '1'
  }
  return false
}

/** ISO 时间戳直接摆在 chips 里很难看 (插件给的是 2026-11-12T02:33:48.000Z), 转成本地简短格式 */
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g

export function humanizeIsoText(text: string): string {
  if (!ISO_RE.test(text)) return text
  ISO_RE.lastIndex = 0
  return text.replace(ISO_RE, iso => {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  })
}

/** 有些插件把 updatedAt 直接给成 unix 秒/毫秒字符串 (禁漫: "1794534613"), 摆在卡片下面很难看 */
export function humanizeTimestamp(text: string): string {
  const raw = text.trim()
  if (!/^\d{10}$|^\d{13}$/.test(raw)) return text
  const n = Number(raw)
  const d = new Date(raw.length === 13 ? n : n * 1000)
  const t = d.getTime()
  // 只认 2000~2100 之间的时间戳, 免得把普通数字串误伤
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > Date.UTC(2100, 0, 1)) return text
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Breeze 的 titleMeta / metadata.value 都是 {name, onTap:{type:'openSearch',payload:{keyword}}} */
export function detailChip(raw: unknown): DetailChip | null {
  if (typeof raw === 'string') {
    const label = humanizeIsoText(raw.trim())
    return label ? { label } : null
  }
  const item = obj(raw)
  const label = humanizeIsoText(str(item.name))
  if (!label) return null
  const keyword = str(obj(obj(item.onTap).payload).keyword)
  return keyword ? { label, keyword } : { label }
}

export function normalizeDetail(result: ComicDetailResult | null | undefined): NormalizedDetail {
  const normal = result?.data?.normal
  const data = obj(result?.data)
  const raw = obj(data.raw)
  const info = (normal?.comicInfo ?? result?.data?.comicInfo ?? result?.comicInfo) as ComicInfo | undefined
  const infoObj = obj(info)
  const normalObj = obj(normal)
  const rootObj = obj(result)
  const favorited = [
    normalObj.isFavorite, normalObj.is_favorite, normalObj.favorited,
    normalObj.isFavourite, normalObj.is_favourite, normalObj.favourited,
    infoObj.isFavorite, infoObj.is_favorite, infoObj.favorited,
    infoObj.isFavourite, infoObj.is_favourite, infoObj.favourited,
    data.isFavorite, data.is_favorite, data.favorited,
    data.isFavourite, data.is_favourite, data.favourited,
    raw.isFavorite, raw.is_favorite, raw.favorited,
    raw.isFavourite, raw.is_favourite, raw.favourited,
    rootObj.isFavorite, rootObj.is_favorite, rootObj.favorited,
    rootObj.isFavourite, rootObj.is_favourite, rootObj.favourited,
  ].some(bool)
  const titleMeta = arr(info?.titleMeta).map(detailChip)
    .filter((chip): chip is DetailChip => !!chip)
  const metadata = arr(info?.metadata).map((group, index) => {
    const g = obj(group)
    const chips = arr(g.value).map(detailChip).filter((chip): chip is DetailChip => !!chip)
    return { key: str(g.type) || `group-${index}`, name: str(g.name), chips }
  }).filter(group => group.chips.length)
  return {
    info,
    chapters: normal?.eps ?? result?.data?.eps ?? result?.eps ?? [],
    allowDownload: normal?.allowDownload ?? true,
    favorited,
    recommend: arr(normal?.recommend ?? result?.data?.recommend) as ComicSearchItem[],
    totalViews: num(normal?.totalViews ?? result?.data?.totalViews),
    totalLikes: num(normal?.totalLikes ?? result?.data?.totalLikes),
    totalComments: num(normal?.totalComments ?? result?.data?.totalComments),
    titleMeta,
    metadata,
  }
}

export function normalizeChapter(result: ComicChapterResult | null | undefined): NormalizedChapter {
  const data = result?.data
  return {
    title: data?.comic?.title ?? '',
    chapterName: data?.chapter?.name ?? '',
    pages: data?.chapter?.pages ?? data?.pages ?? result?.pages ?? [],
    chapters: data?.chapters ?? [],
  }
}

/** 章节 id 优先用 requestId (Breeze 里请求章节内容用的 key), 没有才退回 id */
export function chapterRequestId(chapter: ComicChapter): string {
  return chapter.requestId ?? chapter.storageChapterId ?? chapter.id
}

/** 剥离附在 BookMeta.description 尾部的合集/排序元标记，保留原始章节键或简介 */
export function stripSeriesMetaTags(description?: string): string {
  if (!description) return ''
  return description
    .replace(/\s*\[(?:series:[^\]]*|order:\d+(?:\.\d+)?)\]/g, '')
    .trim()
}

/**
 * 章节在藏书里的唯一键, 下载入库时写进 BookMeta.description。
 * 用来识别「这一章已经下过了」——只靠任务表去重不够, 用户清掉下载记录后照样会再入一本。
 * 放在 normalize (不依赖 download / downloadCenter), 避免两边互相 import 成环。
 */
export function chapterKey(uuid: string, comicId: string, chapterId: string): string {
  return `${uuid} · ${comicId} · ${chapterId}`
}

/** 生成带原站章节序号的入库 description，同时保持与 chapterKey 前缀兼容 */
export function chapterDescription(
  uuid: string,
  comicId: string,
  chapterId: string,
  order?: number,
): string {
  const base = chapterKey(uuid, comicId, chapterId)
  if (typeof order === 'number' && Number.isFinite(order) && order >= 0) {
    return `${base} [order:${order}]`
  }
  return base
}

/** 判断某本藏书的 description 是否匹配指定漫画源章节键（兼容附带 [series:...] / [order:...] 元标记） */
const AI_COLOR_TAG_RE = /\[ai-color:([^\]]+)\]/i

/** 从书本 description 中解析已下载的 AI 全彩风格，无标记表示原图 */
export function parseAiColorTag(description?: string): string {
  if (!description) return ''
  const m = AI_COLOR_TAG_RE.exec(description)
  return m?.[1]?.trim() ?? ''
}

export function matchesChapterKey(
  description: string | undefined,
  uuid: string,
  comicId: string,
  chapterId: string,
): boolean {
  const cleaned = stripSeriesMetaTags(description).replace(/\s*\[ai-color:[^\]]*\]/gi, '').trim()
  return cleaned === chapterKey(uuid, comicId, chapterId)
}

/** 搜索结果封面 URL (Breeze 的 cover 是对象, 个别插件直接给字符串) */
export function coverUrl(cover: unknown): string {
  if (typeof cover === 'string') return cover
  const url = (cover as { url?: unknown } | null)?.url
  return typeof url === 'string' ? url : ''
}

/** 章节页图片地址: 按自然数补零命名, 打包 CBZ 时保证阅读顺序 */
export function pageFileName(page: ComicPage, index: number, total: number): string {
  const ext = (() => {
    const raw = (page.name || page.url || '').split('?')[0]
    const m = /\.(jpe?g|png|webp|gif|avif|bmp)(?:$|\?)/i.exec(raw)
    return m ? (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : 'jpg'
  })()
  const width = Math.max(3, String(total).length)
  return String(index + 1).padStart(width, '0') + '.' + ext
}
