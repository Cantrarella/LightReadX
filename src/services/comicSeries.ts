/**
 * 本地漫画合集聚合：将同一部漫画源作品下载的多个章节、本地命名相近的多话漫画、
 * 或用户手动合并的多个本地漫画，在书架层折叠为一部漫画合集；
 * 底层仍保持「一章一个 CBZ」不动，兼顾续下、单章删除、同步与本地阅读器切话。
 *
 * 元标记持久化在 BookMeta.description 尾部（不污染 tags、不改数据库结构、天然支持同步）：
 *   - `[series:<encodeURIComponent(name)>]`：显式归入指定手动合集；`[series:]` 表示显式独立不自动聚合
 *   - `[order:<num>]`：显式章节序号（下载时保存原站 chapter.order，或由用户手动调序写入）
 *
 * 纯函数（无 DOM / Tauri 依赖），单测见 scripts/test-comic-series.mjs。
 */
import type { BookMeta } from '../storage/types'
import { isComicFormat } from './comicFormat.ts'

export interface ComicChapterEntry {
  book: BookMeta
  /** 去掉作品名前缀后的干净章节名 */
  chapterName: string
  /** 1-based 显示序号 */
  order: number
}

export interface ComicShelfItem {
  /** 唯一展示键：单本为 book.id，合集为 seriesKey */
  key: string
  isSeries: boolean
  /** 用于书架卡片展示的虚拟/实体元数据（标题、聚合进度、最近阅读时间等） */
  cardBook: BookMeta
  /** 封面所取的实体书 ID（优先最近阅读话或第 1 话有封面的章节） */
  coverBookId: string
  /** 点击「继续阅读」打开的章节 */
  resumeBook: BookMeta
  /** 系列下全部章节（按原站/手动/语义自然顺序排列）；单本时长度为 1 */
  chapters: ComicChapterEntry[]
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const SERIES_TAG_RE = /\[series:([^\]]*)\]/
const ORDER_TAG_RE = /\[order:(\d+(?:\.\d+)?)\]/
const ALL_META_TAGS_RE = /\s*\[(?:series:[^\]]*|order:\d+(?:\.\d+)?)\]/g

function normSeriesName(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase()
}

/** 剥离 description 中的 [series:...] 与 [order:...] 元标记 */
export function stripSeriesMetaTags(description?: string): string {
  if (!description) return ''
  return description.replace(ALL_META_TAGS_RE, '').trim()
}

/**
 * 读取手动合集标记：
 * - `undefined`：未手工设置，走自动聚合规则
 * - `null`：用户显式移出合集（`[series:]`），强制保持单本
 * - 非空字符串：显式归入该手动合集名
 */
export function parseManualSeriesName(description?: string): string | null | undefined {
  if (!description) return undefined
  const m = SERIES_TAG_RE.exec(description)
  if (!m) return undefined
  const raw = m[1].trim()
  if (!raw) return null
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded || null
  } catch {
    return raw
  }
}

/** 读取显式章节序号（下载原站 order 或手动调序写入的 `[order:N]`） */
export function parseExplicitChapterOrder(description?: string): number | null {
  if (!description) return null
  const m = ORDER_TAG_RE.exec(description)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

function buildDescriptionWithTags(
  base: string,
  manualSeries: string | null | undefined,
  explicitOrder: number | null,
): string {
  const parts: string[] = []
  if (base) parts.push(base)
  if (manualSeries === null) {
    parts.push('[series:]')
  } else if (typeof manualSeries === 'string' && manualSeries.trim()) {
    parts.push(`[series:${encodeURIComponent(manualSeries.trim())}]`)
  }
  if (explicitOrder !== null && Number.isFinite(explicitOrder) && explicitOrder >= 0) {
    parts.push(`[order:${explicitOrder}]`)
  }
  return parts.join(' ')
}

/** 写入或清除手动合集标记（保留原有简介与 [order:N]） */
export function setManualSeriesTag(
  description: string | undefined,
  seriesName: string | null | undefined,
): string {
  const base = stripSeriesMetaTags(description)
  const order = parseExplicitChapterOrder(description)
  return buildDescriptionWithTags(base, seriesName, order)
}

/** 写入或清除显式章节序号（保留原有简介与 [series:...]） */
export function setChapterOrderTag(
  description: string | undefined,
  order: number | null,
): string {
  const base = stripSeriesMetaTags(description)
  const series = parseManualSeriesName(description)
  return buildDescriptionWithTags(base, series, order)
}

// ---- 中文数字与章节语义排序 ----

const CN_DIGITS: Record<string, number> = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '兩': 2,
  '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
}
const CN_UNITS: Record<string, number> = { '十': 10, '百': 100, '千': 1000 }

/** 解析常见中文章节数字（一 ~ 九千九百九十九） */
export function parseChineseNumber(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  let total = 0
  let current = 0
  let seen = false
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      current = CN_DIGITS[ch]
      seen = true
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch]
      total += (current || (unit === 10 && !seen ? 1 : 0)) * unit
      current = 0
      seen = true
    } else {
      return null
    }
  }
  if (!seen) return null
  return total + current
}

interface ChapterSortKey {
  /** 0 = 序章/楔子，1 = 正篇，2 = 番外/后记 */
  group: number
  num: number
}

const PROLOGUE_RE = /(?:^|[\s\-_·:：(（[【])(?:序[章幕话話回]?|楔子|引子|前言|prologue|intro)(?:$|[\s\-_·:：)）\]】])/i
const EXTRA_RE = /(?:^|[\s\-_·:：(（[【])(?:番外(?:[篇话話回章卷])?|外[传傳](?:[篇话話回章卷])?|特[别別]篇|特典|附[赠贈]|后[记記]|後[记記]|尾[声聲]|extra|omake|special|bonus)(?:$|[\s\-_·:：)）\]】\d])/i
const EXPLICIT_CHAPTER_NUM_RE = /(?:第\s*([0-9]+(?:\.[0-9]+)?|[零〇一二两兩三四五六七八九十百千]+)\s*[话話卷册冊回章部集篇幕节節]?|(?:ch(?:apter)?|vol(?:ume)?|ep(?:isode)?|part|pt|no)\.?\s*([0-9]+(?:\.[0-9]+)?)|#\s*([0-9]+(?:\.[0-9]+)?))/i
const PART_WORD_RE = /(?:^|[\s\-_·:：(（[【])(上[篇册冊卷部集话話]?|前[篇话話回]?|中[篇册冊卷部集话話]?|下[篇册冊卷部集话話]?|后[篇话話回]?|後[篇话話回]?|完结篇|完結篇)(?:$|[\s\-_·:：)）\]】])/
const PURE_CN_NUM_RE = /^([零〇一二两兩三四五六七八九十百千]+)[话話卷册冊回章部集篇]?$/
const ANY_NUM_RE = /(\d+(?:\.\d+)?)/

function extractNumberFromText(text: string): number | null {
  const m = EXPLICIT_CHAPTER_NUM_RE.exec(text)
  if (m) {
    if (m[1]) {
      const asNum = Number(m[1])
      if (Number.isFinite(asNum)) return asNum
      return parseChineseNumber(m[1])
    }
    const n = Number(m[2] ?? m[3])
    if (Number.isFinite(n)) return n
  }
  const pureCn = PURE_CN_NUM_RE.exec(text.trim())
  if (pureCn) return parseChineseNumber(pureCn[1])
  const part = PART_WORD_RE.exec(text)
  if (part) {
    const w = part[1]
    if (w.startsWith('上') || w.startsWith('前')) return 1
    if (w.startsWith('中')) return 2
    if (w.startsWith('下') || w.startsWith('后') || w.startsWith('後') || w.startsWith('完')) return 3
  }
  const anyNum = ANY_NUM_RE.exec(text)
  if (anyNum) {
    const n = Number(anyNum[1])
    if (Number.isFinite(n)) return n
  }
  return null
}

function extractChapterSortKey(chapterName: string): ChapterSortKey | null {
  const text = chapterName.normalize('NFKC').trim()
  if (!text) return null
  if (PROLOGUE_RE.test(text)) {
    return { group: 0, num: extractNumberFromText(text) ?? 0 }
  }
  if (EXTRA_RE.test(text)) {
    return { group: 2, num: extractNumberFromText(text) ?? 0 }
  }
  const num = extractNumberFromText(text)
  if (num !== null) return { group: 1, num }
  return null
}

function compareChapterEntries(
  a: { book: BookMeta; chapterName: string; explicitOrder: number | null; sortKey: ChapterSortKey | null },
  b: { book: BookMeta; chapterName: string; explicitOrder: number | null; sortKey: ChapterSortKey | null },
): number {
  // 1. 两者都有显式序号（原站 chapter.order 或用户手动排序）时严格按显式序号排
  if (a.explicitOrder !== null && b.explicitOrder !== null) {
    if (a.explicitOrder !== b.explicitOrder) return a.explicitOrder - b.explicitOrder
  }
  // 2. 语义序词 + 中文数字 / 阿拉伯数字排序
  if (a.sortKey && b.sortKey) {
    if (a.sortKey.group !== b.sortKey.group) return a.sortKey.group - b.sortKey.group
    if (a.sortKey.num !== b.sortKey.num) return a.sortKey.num - b.sortKey.num
  } else if (a.explicitOrder !== null && b.sortKey && b.sortKey.group === 1) {
    if (a.explicitOrder !== b.sortKey.num) return a.explicitOrder - b.sortKey.num
  } else if (b.explicitOrder !== null && a.sortKey && a.sortKey.group === 1) {
    if (a.sortKey.num !== b.explicitOrder) return a.sortKey.num - b.explicitOrder
  }
  // 3. 字符串自然排序 + 入库时间 + ID 兜底
  return naturalCollator.compare(a.chapterName, b.chapterName)
    || (a.book.addedAt - b.book.addedAt)
    || a.book.id.localeCompare(b.book.id)
}

/**
 * 从本地手动导入的漫画标题中尝试提取「作品名 + 章节名」：
 * 1. `作品名 - 第X话` / `作品名 - Vol.2`
 * 2. `作品名 第1话` / `作品名 第一章` / `作品名 Vol.4` / `作品名 上` / `作品名 番外`
 * 3. `作品名_01` / `作品名-01` / `作品名 01` / `作品名(1)` / `作品名[01]` / `作品名#2`
 *    （同时容忍末尾附带 `[汉化组]` / `(扫图)` 等非编号括号标签）
 */
export function splitLocalChapterTitle(title: string): { prefix: string; chapter: string } | null {
  const trimmed = title.trim()
  if (!trimmed) return null

  const dashIdx = trimmed.lastIndexOf(' - ')
  if (dashIdx > 0) {
    const prefix = trimmed.slice(0, dashIdx).trim()
    const chapter = trimmed.slice(dashIdx + 3).trim()
    if (prefix && chapter) return { prefix, chapter }
  }

  // 去掉末尾常见的非纯编号方括号/圆括号标签（如 `[某汉化组]`），以便匹配前面的话号
  const trailTagMatch = trimmed.match(/^(.*?)(\s*(?:[\[【][^\]】]*[^\d\s\]】][^\]】]*[\]】]|\([^)]*[^\d\s)][^)]*\)|（[^）]*[^\d\s）][^）]*）))+$/u)
  const core = trailTagMatch && trailTagMatch[1].trim() ? trailTagMatch[1].trim() : trimmed
  const trail = trailTagMatch && trailTagMatch[1].trim() ? trailTagMatch[2] : ''

  // 规则 2：显式章节词（支持阿拉伯数字、中文数字、英文 Ch/Vol/Ep/Part、序/上中下/前后篇/番外）
  const namedMatch = core.match(
    /^(.+?)[\s_\-·]+((?:第\s*(?:\d+(?:\.\d+)?|[零〇一二两兩三四五六七八九十百千]+)\s*[话話卷册冊回章部集篇幕节節]|(?:ch(?:apter)?|vol(?:ume)?|ep(?:isode)?|part|pt|no)\.?\s*\d+(?:\.\d+)?|序[章幕话話]?|楔子|番外.*|外[传傳].*|特别篇.*|特別篇.*|上[篇册冊卷部集话話]?|中[篇册冊卷部集话話]?|下[篇册冊卷部集话話]?|前[篇话話]?|[后後][篇话話]?|完[结結]篇).*)$/i,
  )
  if (namedMatch) {
    const prefix = namedMatch[1].replace(/[\s_\-·]+$/, '').trim()
    const chapter = (namedMatch[2] + trail).trim()
    if (prefix && chapter) return { prefix, chapter }
  }

  // 规则 3：括号/分隔符包裹的数字或中文数字编号：`作品名_01`、`作品名-02`、`作品名 03`、`作品名(1)`、`作品名[01]`、`作品名#2`
  const sepNumMatch = core.match(
    /^(.+?)(?:[\s_\-#]+(\d+(?:\.\d+)?|[零〇一二两兩三四五六七八九十]+)|[\s]*([(\[（【]\s*(?:\d+(?:\.\d+)?|[零〇一二两兩三四五六七八九十]+)\s*[)\]）】]))$/,
  )
  if (sepNumMatch) {
    const prefix = sepNumMatch[1].replace(/[\s_\-·]+$/, '').trim()
    const token = (sepNumMatch[2] ?? sepNumMatch[3] ?? '').trim()
    // 排除 4 位年份（如 2024）以免误把带年份的单本作品拆开
    const isLikelyYear = /^\d{4}$/.test(token) && Number(token) >= 1900 && Number(token) <= 2100
    if (prefix.length >= 2 && token && !isLikelyYear) {
      return { prefix, chapter: (token + trail).trim() }
    }
  }

  return null
}

/**
 * 从漫画源下载入库的 description 中提取作品级聚合键。
 * 新版格式: `${uuid} · ${comicId} · ${chapterId}`（末尾可附 `[order:N]` / `[series:...]`）
 * 旧版格式: `${uuid} · ${comicId}` (且 source === '漫画源下载')
 */
export function parseDownloadSeriesKey(book: Pick<BookMeta, 'description' | 'source'>): string | null {
  const desc = stripSeriesMetaTags(book.description)
  if (!desc) return null
  const parts = desc.split(' · ').map(s => s.trim()).filter(Boolean)
  if (parts.length >= 3) return `source:${parts[0]}:${parts[1]}`
  if (parts.length === 2 && book.source === '漫画源下载') return `source:${parts[0]}:${parts[1]}`
  return null
}

/**
 * 从同系列多章标题中提取公共作品名（下载标题形如 `${comicTitle} - ${chapterName}`），
 * 并还原每章去掉作品名前缀后的干净章节名。
 */
function extractSeriesTitleAndChapters(
  books: BookMeta[],
  forcedSeriesTitle?: string,
): { seriesTitle: string; chapters: ComicChapterEntry[] } {
  const first = books[0].title.trim()
  let commonPrefix = ''

  // 收集第一本标题中所有 ` - ` 切分点，从长到短找所有章节共享的前缀
  const sep = ' - '
  const candidates: string[] = []
  let idx = first.indexOf(sep)
  while (idx > 0) {
    candidates.push(first.slice(0, idx).trim())
    idx = first.indexOf(sep, idx + sep.length)
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const prefix = candidates[i]
    if (prefix && books.every(b => b.title.trim().startsWith(prefix + sep))) {
      commonPrefix = prefix
      break
    }
  }

  // 若未命中统一 ` - ` 前缀，再尝试本地章节命名规则（如「作品名 第1话」「作品名_01」）
  if (!commonPrefix) {
    const splits = books.map(b => splitLocalChapterTitle(b.title))
    if (splits.every(Boolean)) {
      const p0 = normSeriesName(splits[0]!.prefix)
      if (splits.every(s => normSeriesName(s!.prefix) === p0)) {
        commonPrefix = splits[0]!.prefix
      }
    }
  }

  let seriesTitle = forcedSeriesTitle?.trim() || commonPrefix || (candidates[0] ?? first)
  const normPrefix = normSeriesName(commonPrefix || seriesTitle)
  const rawEntries = books.map(book => {
    const trimmed = book.title.trim()
    let chapterName = trimmed
    if (commonPrefix && trimmed.startsWith(commonPrefix + sep)) {
      chapterName = trimmed.slice(commonPrefix.length + sep.length).trim() || trimmed
    } else if (forcedSeriesTitle && trimmed.startsWith(forcedSeriesTitle.trim() + sep)) {
      chapterName = trimmed.slice(forcedSeriesTitle.trim().length + sep.length).trim() || trimmed
    } else {
      const split = splitLocalChapterTitle(trimmed)
      if (split && normSeriesName(split.prefix) === normPrefix) {
        chapterName = split.chapter
      }
    }
    const explicitOrder = parseExplicitChapterOrder(book.description)
    const sortKey = extractChapterSortKey(chapterName)
    return { book, chapterName, explicitOrder, sortKey }
  })

  // 若提取出的合集名仅为纯数字作品 ID（如禁漫车牌号 1482243），从章节名里提取真正的作品标题
  if (!forcedSeriesTitle && /^\d+$/.test(seriesTitle)) {
    const inferred = inferTitleFromChapterNames(rawEntries.map(e => e.chapterName))
    if (inferred) seriesTitle = inferred
  }

  rawEntries.sort(compareChapterEntries)

  const chapters: ComicChapterEntry[] = rawEntries.map((item, i) => ({
    book: item.book,
    chapterName: item.chapterName,
    order: i + 1,
  }))
  return { seriesTitle, chapters }
}

/** 从一组章节名里还原公共作品名（用于兜底纯数字 comicId 标题，例如 1482243） */
function inferTitleFromChapterNames(names: string[]): string {
  const cleaned = names
    .map(n => n.replace(/^第\s*\d+\s*[话話卷册冊回章部集]\s*/, '').replace(/^[《「『【]\s*/, '').trim())
    .filter(Boolean)
  if (!cleaned.length) return ''
  // 取全部章节的最长公共前缀
  let prefix = cleaned[0]
  for (let i = 1; i < cleaned.length; i++) {
    let k = 0
    const cur = cleaned[i]
    while (k < prefix.length && k < cur.length && prefix[k] === cur[k]) k++
    prefix = prefix.slice(0, k)
  }
  const trimmedPrefix = prefix
    .replace(/[\s\-_·:：,，(（[【《「『]+$/, '')
    .replace(/\s*第\s*\d*$/, '')
    .trim()
  if (trimmedPrefix.length >= 4 && !/^\d+$/.test(trimmedPrefix)) return trimmedPrefix
  // 回退到第一章去掉末尾话号后的标题
  const fallback = cleaned[0]
    .replace(/\s*(?:第\s*\d+\s*[话話卷册冊回章部集]|(?:ch(?:apter)?|vol(?:ume)?|ep)\.?\s*\d+|\(\d+\)|#\d+)\s*$/i, '')
    .trim()
  return fallback && !/^\d+$/.test(fallback) ? fallback : ''
}

/** 为手动合并的一批漫画推荐默认合集名 */
export function suggestSeriesTitle(books: BookMeta[]): string {
  if (!books.length) return ''
  const { seriesTitle } = extractSeriesTitleAndChapters(books)
  return seriesTitle
}

/**
 * 将本地漫画列表按「手动合集 → 同源同作品 → 本地同名系列章节」聚合为书架展示项：
 * - 单话作品保持原样，点击直接进入阅读器；
 * - ≥2 话的同作品自动折叠为 1 张合集卡片，点击弹出作品详情与章节列表；
 * - 手动本地导入的同作品新章节（如「作品名 - 第7话.zip」「作品名_07.zip」「作品名 第七章.zip」）自动归入同一合集；
 * - 用户在管理模式下手动合并的任意漫画按 `[series:...]` 归入同一合集。
 */
export function groupComicShelf(books: BookMeta[]): ComicShelfItem[] {
  const buckets = new Map<string, BookMeta[]>()
  const manualTitles = new Map<string, string>()
  const ungrouped: BookMeta[] = []
  const singles: BookMeta[] = []

  // 第一步：优先处理手动合集标记（[series:name] 归入手动桶；[series:] 显式独立），其余按漫画源 (uuid, comicId) 聚合
  for (const book of books) {
    if (!isComicFormat(book.format)) continue
    const manual = parseManualSeriesName(book.description)
    if (manual === null) {
      singles.push(book)
      continue
    }
    if (typeof manual === 'string') {
      const key = `manual:${normSeriesName(manual)}`
      if (!manualTitles.has(key)) manualTitles.set(key, manual)
      const list = buckets.get(key)
      if (list) list.push(book)
      else buckets.set(key, [book])
      continue
    }

    const key = parseDownloadSeriesKey(book)
    if (!key) {
      ungrouped.push(book)
      continue
    }
    const list = buckets.get(key)
    if (list) list.push(book)
    else buckets.set(key, [book])
  }

  // 建立已有下载/手动合集的「归一化作品名 → bucket key」索引，便于手动导入的新章节自动归入
  const titleToBucketKey = new Map<string, string>()
  for (const [key, list] of buckets) {
    const forced = manualTitles.get(key)
    const { seriesTitle } = extractSeriesTitleAndChapters(list, forced)
    const norm = normSeriesName(seriesTitle)
    if (norm && !titleToBucketKey.has(norm)) titleToBucketKey.set(norm, key)
  }

  // 第二步：处理未标记的手动本地导入漫画（优先归入已有同作品名合集；否则同前缀 ≥2 本自成合集）
  const localGroups = new Map<string, BookMeta[]>()
  for (const book of ungrouped) {
    const split = splitLocalChapterTitle(book.title)
    if (!split) {
      singles.push(book)
      continue
    }
    const norm = normSeriesName(split.prefix)
    const existingKey = titleToBucketKey.get(norm)
    if (existingKey) {
      buckets.get(existingKey)!.push(book)
      continue
    }
    const localKey = `local:${norm}`
    const list = localGroups.get(localKey)
    if (list) list.push(book)
    else localGroups.set(localKey, [book])
  }
  for (const [localKey, list] of localGroups) {
    if (list.length >= 2) buckets.set(localKey, list)
    else singles.push(...list)
  }

  const items: ComicShelfItem[] = singles.map(book => ({
    key: book.id,
    isSeries: false,
    cardBook: book,
    coverBookId: book.id,
    resumeBook: book,
    chapters: [{ book, chapterName: book.title, order: 1 }],
  }))

  for (const [seriesKey, list] of buckets) {
    if (list.length === 1) {
      const book = list[0]
      items.push({
        key: book.id,
        isSeries: false,
        cardBook: book,
        coverBookId: book.id,
        resumeBook: book,
        chapters: [{ book, chapterName: book.title, order: 1 }],
      })
      continue
    }

    const { seriesTitle, chapters } = extractSeriesTitleAndChapters(list, manualTitles.get(seriesKey))
    // 最近阅读的一话（都未读则取第 1 话）
    let resumeBook = chapters[0].book
    let latestReadAt = 0
    for (const ch of chapters) {
      if ((ch.book.lastReadAt ?? 0) > latestReadAt) {
        latestReadAt = ch.book.lastReadAt ?? 0
        resumeBook = ch.book
      }
    }
    const coverBook = chapters[0].book.hasCover
      ? chapters[0].book
      : (chapters.find(c => c.book.hasCover)?.book ?? resumeBook)

    const avgProgress = chapters.reduce((sum, c) => sum + Math.min(1, Math.max(0, c.book.progress ?? 0)), 0) / chapters.length
    const latestAddedAt = Math.max(...chapters.map(c => c.book.addedAt))
    const maxPinnedAt = Math.max(0, ...chapters.map(c => c.book.pinnedAt ?? 0))
    const totalSeconds = chapters.reduce((sum, c) => sum + (c.book.readingSeconds ?? 0), 0)
    const mergedTags = [...new Set(chapters.flatMap(c => c.book.tags))]
    const allPrivate = chapters.every(c => c.book.noSync)
    const author = chapters.find(c => c.book.author?.trim())?.book.author ?? ''

    const cardBook: BookMeta = {
      ...chapters[0].book,
      title: seriesTitle,
      author,
      tags: mergedTags,
      addedAt: latestAddedAt,
      lastReadAt: latestReadAt || undefined,
      progress: avgProgress > 0 ? avgProgress : undefined,
      readingSeconds: totalSeconds || undefined,
      pinnedAt: maxPinnedAt || undefined,
      noSync: allPrivate || undefined,
      hasCover: coverBook.hasCover,
    }

    items.push({
      key: seriesKey,
      isSeries: true,
      cardBook,
      coverBookId: coverBook.id,
      resumeBook,
      chapters,
    })
  }

  return items
}

/**
 * 为本地漫画阅读器查找当前章节所属的同作品全部本地章节（≥2 话时返回，用于目录与上下话切换）。
 */
export function findLocalComicSeries(
  books: BookMeta[],
  currentBookId: string,
): { seriesTitle: string; chapters: ComicChapterEntry[] } | null {
  const items = groupComicShelf(books)
  const hit = items.find(item => item.isSeries && item.chapters.some(c => c.book.id === currentBookId))
  if (!hit) return null
  return { seriesTitle: hit.cardBook.title, chapters: hit.chapters }
}
