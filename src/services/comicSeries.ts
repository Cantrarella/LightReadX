/**
 * 本地漫画合集聚合：将同一部漫画源作品下载的多个章节在书架层自动折叠为一部漫画，
 * 底层仍保持「一章一个 CBZ」不动，兼顾续下、单章删除、同步与本地阅读器切话。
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
  /** 系列下全部章节（按自然顺序排列）；单本时长度为 1 */
  chapters: ComicChapterEntry[]
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function normSeriesName(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase()
}

/**
 * 从本地手动导入的漫画标题中尝试提取「作品名 + 章节名」：
 * 1. `作品名 - 第X话` / `作品名 - Vol.2`
 * 2. `作品名 第1话` / `作品名 第2卷` / `作品名 Ch.3` / `作品名 Vol.4`
 */
function splitLocalChapterTitle(title: string): { prefix: string; chapter: string } | null {
  const trimmed = title.trim()
  const dashIdx = trimmed.lastIndexOf(' - ')
  if (dashIdx > 0) {
    const prefix = trimmed.slice(0, dashIdx).trim()
    const chapter = trimmed.slice(dashIdx + 3).trim()
    if (prefix && chapter) return { prefix, chapter }
  }
  const m = trimmed.match(/^(.+?)\s+((?:第\s*\d+\s*[话話卷册冊回章部集]|(?:ch(?:apter)?|vol(?:ume)?|ep(?:isode)?)\.?\s*\d+).*)$/i)
  if (m) {
    const prefix = m[1].trim()
    const chapter = m[2].trim()
    if (prefix && chapter) return { prefix, chapter }
  }
  return null
}

/**
 * 从漫画源下载入库的 description 中提取作品级聚合键。
 * 新版格式: `${uuid} · ${comicId} · ${chapterId}`
 * 旧版格式: `${uuid} · ${comicId}` (且 source === '漫画源下载')
 */
export function parseDownloadSeriesKey(book: Pick<BookMeta, 'description' | 'source'>): string | null {
  const desc = (book.description ?? '').trim()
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
function extractSeriesTitleAndChapters(books: BookMeta[]): { seriesTitle: string; chapters: ComicChapterEntry[] } {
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

  // 若未命中统一 ` - ` 前缀，再尝试本地章节命名规则（如「作品名 第1话」）
  if (!commonPrefix) {
    const splits = books.map(b => splitLocalChapterTitle(b.title))
    if (splits.every(Boolean)) {
      const p0 = normSeriesName(splits[0]!.prefix)
      if (splits.every(s => normSeriesName(s!.prefix) === p0)) {
        commonPrefix = splits[0]!.prefix
      }
    }
  }

  let seriesTitle = commonPrefix || (candidates[0] ?? first)
  const normPrefix = normSeriesName(seriesTitle)
  const rawEntries = books.map(book => {
    const trimmed = book.title.trim()
    let chapterName = trimmed
    if (commonPrefix && trimmed.startsWith(commonPrefix + sep)) {
      chapterName = trimmed.slice(commonPrefix.length + sep.length).trim() || trimmed
    } else {
      const split = splitLocalChapterTitle(trimmed)
      if (split && normSeriesName(split.prefix) === normPrefix) {
        chapterName = split.chapter
      }
    }
    return { book, chapterName }
  })

  // 若提取出的合集名仅为纯数字作品 ID（如禁漫车牌号 1482243），从章节名里提取真正的作品标题
  if (/^\d+$/.test(seriesTitle)) {
    const inferred = inferTitleFromChapterNames(rawEntries.map(e => e.chapterName))
    if (inferred) seriesTitle = inferred
  }

  rawEntries.sort((a, b) =>
    naturalCollator.compare(a.chapterName, b.chapterName)
    || (a.book.addedAt - b.book.addedAt)
    || a.book.id.localeCompare(b.book.id),
  )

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

/**
 * 将本地漫画列表按同源同作品（及本地同名系列章节）聚合为书架展示项：
 * - 单话作品保持原样，点击直接进入阅读器；
 * - ≥2 话的同作品自动折叠为 1 张合集卡片，点击弹出作品详情与章节列表；
 * - 手动本地导入的同作品新章节（如「作品名 - 第7话.zip」或「作品名 第7话.zip」）自动归入同一合集。
 */
export function groupComicShelf(books: BookMeta[]): ComicShelfItem[] {
  const buckets = new Map<string, BookMeta[]>()
  const ungrouped: BookMeta[] = []

  // 第一步：按漫画源 (uuid, comicId) 聚合
  for (const book of books) {
    if (!isComicFormat(book.format)) continue
    const key = parseDownloadSeriesKey(book)
    if (!key) {
      ungrouped.push(book)
      continue
    }
    const list = buckets.get(key)
    if (list) list.push(book)
    else buckets.set(key, [book])
  }

  // 建立已有下载合集的「归一化作品名 → bucket key」索引，便于手动导入的新章节自动归入
  const titleToBucketKey = new Map<string, string>()
  for (const [key, list] of buckets) {
    const { seriesTitle } = extractSeriesTitleAndChapters(list)
    const norm = normSeriesName(seriesTitle)
    if (norm && !titleToBucketKey.has(norm)) titleToBucketKey.set(norm, key)
  }

  // 第二步：处理手动本地导入的漫画（优先归入已有同作品名合集；否则同前缀 ≥2 本自成合集）
  const localGroups = new Map<string, BookMeta[]>()
  const singles: BookMeta[] = []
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

    const { seriesTitle, chapters } = extractSeriesTitleAndChapters(list)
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
