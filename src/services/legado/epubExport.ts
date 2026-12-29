/**
 * 书源书籍打包为标准 EPUB 并导出/入库「藏书」服务：
 * - 复用已缓存章节（getChapterCached），减少重复抓包；
 * - 限速并发（默认 3 并发 + 间隔防 429）且支持 AbortSignal 随时取消；
 * - 单章抓取失败不中断整本打包，保留成功章节并统计失败数；
 * - 使用 fflate 生成符合 EPUB 3 规范的 .epub Blob（含封面、元数据、完整目录）。
 */
import { strToU8, zipSync } from 'fflate'
import type { BookSourceEntry, ChapterItem } from './types'
import { getChapterCached } from './reader'
import { fetchRemote } from '../net'

export interface EpubChapterInput {
  title: string
  text: string
}

export interface BuildBookSourceEpubOptions {
  title: string
  author?: string
  description?: string
  coverBytes?: Uint8Array | null
  coverMime?: string
  chapters: EpubChapterInput[]
}

const escapeXml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

const EPUB_CSS = `body {
  line-height: 1.85;
  margin: 0;
  padding: 0;
}
h1.chapter-title {
  font-size: 1.35em;
  line-height: 1.4;
  margin: 0 0 1.2em;
  font-weight: 600;
}
p {
  text-indent: 2em;
  margin: 0 0 0.9em;
}
`

function textToParagraphsHtml(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  if (!lines.length) return '<p>（本章暂无正文）</p>'
  return lines.map(line => `<p>${escapeXml(line)}</p>`).join('\n  ')
}

function buildChapterXhtml(title: string, text: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <h1 class="chapter-title">${escapeXml(title)}</h1>
  ${textToParagraphsHtml(text)}
</body>
</html>`
}

function inferCoverExt(mime?: string): { ext: string; mediaType: string } {
  const m = (mime ?? '').toLowerCase()
  if (m.includes('png')) return { ext: 'png', mediaType: 'image/png' }
  if (m.includes('webp')) return { ext: 'webp', mediaType: 'image/webp' }
  if (m.includes('gif')) return { ext: 'gif', mediaType: 'image/gif' }
  return { ext: 'jpg', mediaType: 'image/jpeg' }
}

/**
 * 纯函数：将书籍元数据 + 章节正文打包为标准 EPUB 3 Blob。
 */
export function buildBookSourceEpub(opts: BuildBookSourceEpubOptions): Blob {
  const title = opts.title.trim() || '未命名书籍'
  const author = (opts.author ?? '').trim()
  const description = (opts.description ?? '').trim()
  const chapters = opts.chapters.length
    ? opts.chapters
    : [{ title: '正文', text: '（暂无章节内容）' }]

  const hasCover = !!(opts.coverBytes && opts.coverBytes.byteLength > 0)
  const coverInfo = inferCoverExt(opts.coverMime)
  const coverHref = `cover.${coverInfo.ext}`
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')

  const manifestItems = chapters
    .map((_, idx) => {
      const id = `ch${String(idx + 1).padStart(4, '0')}`
      return `<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`
    })
    .join('\n    ')

  const spineItems = chapters
    .map((_, idx) => `<itemref idref="ch${String(idx + 1).padStart(4, '0')}"/>`)
    .join('\n    ')

  const navItems = chapters
    .map((ch, idx) => {
      const href = `ch${String(idx + 1).padStart(4, '0')}.xhtml`
      return `<li><a href="${href}">${escapeXml(ch.title || `第 ${idx + 1} 章`)}</a></li>`
    })
    .join('\n      ')

  const coverMeta = hasCover ? '\n    <meta name="cover" content="cover-image"/>' : ''
  const coverManifest = hasCover
    ? `\n    <item id="cover-image" href="${coverHref}" media-type="${coverInfo.mediaType}" properties="cover-image"/>`
    : ''

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:lightreadx:booksource:${encodeURIComponent(title)}:${Date.now()}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>${author ? `\n    <dc:creator>${escapeXml(author)}</dc:creator>` : ''}${description ? `\n    <dc:description>${escapeXml(description)}</dc:description>` : ''}
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">${modifiedIso}</meta>${coverMeta}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>${coverManifest}
    ${manifestItems}
  </manifest>
  <spine>
    ${spineItems}
  </spine>
</package>`

  const nav = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <title>目录</title>
</head>
<body>
  <nav epub:type="toc">
    <h1>目录</h1>
    <ol>
      ${navItems}
    </ol>
  </nav>
</body>
</html>`

  const container = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`

  // 按 EPUB 规范：mimetype 必须不压缩（level: 0），其余文本文件默认压缩减小体积
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8(container),
    'OEBPS/content.opf': strToU8(opf),
    'OEBPS/nav.xhtml': strToU8(nav),
    'OEBPS/style.css': strToU8(EPUB_CSS),
  }
  if (hasCover && opts.coverBytes) {
    files[`OEBPS/${coverHref}`] = [opts.coverBytes, { level: 0 }]
  }
  chapters.forEach((ch, idx) => {
    const id = `ch${String(idx + 1).padStart(4, '0')}`
    files[`OEBPS/${id}.xhtml`] = strToU8(buildChapterXhtml(ch.title || `第 ${idx + 1} 章`, ch.text))
  })

  const zipped = zipSync(files, { level: 6 })
  return new Blob([zipped.buffer as ArrayBuffer], { type: 'application/epub+zip' })
}

export interface FetchEpubProgress {
  done: number
  total: number
  failed: number
  currentTitle: string
}

export interface FetchEpubResult {
  epub: Blob
  fileName: string
  total: number
  succeeded: number
  failed: number
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || '未命名书籍'
}

/**
 * 限速并发抓取指定区间章节并打包为标准 EPUB。
 * 优先复用已缓存章节，失败单章写入占位提示不中断整体打包，支持 AbortSignal 取消。
 */
export async function buildBookSourceEpubFromRange(params: {
  entry: BookSourceEntry
  bookName: string
  author?: string
  intro?: string
  coverUrl?: string
  chapters: ChapterItem[]
  startIndex: number
  endIndex: number
  concurrency?: number
  transformText?: (s: string) => string
  signal?: AbortSignal
  onProgress?: (progress: FetchEpubProgress) => void
}): Promise<FetchEpubResult> {
  const {
    entry,
    bookName,
    author,
    intro,
    coverUrl,
    chapters,
    concurrency = 3,
    transformText = (s: string) => s,
    signal,
    onProgress,
  } = params

  const start = Math.max(0, Math.min(params.startIndex, chapters.length - 1))
  const end = Math.max(start, Math.min(params.endIndex, chapters.length - 1))
  const slice = chapters.slice(start, end + 1)
  const total = slice.length
  const results: Array<EpubChapterInput | null> = new Array(total).fill(null)

  let cursor = 0
  let done = 0
  let failed = 0

  // 封面异步 best-effort 拉取（失败不影响打包）
  const coverPromise: Promise<{ bytes: Uint8Array; mime: string } | null> = (async () => {
    if (!coverUrl || !/^https?:\/\//i.test(coverUrl)) return null
    try {
      const res = await fetchRemote(coverUrl, undefined, {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000),
      })
      if (!res.ok) return null
      const mime = res.headers.get('content-type') ?? 'image/jpeg'
      if (!mime.startsWith('image/')) return null
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength < 100 || buf.byteLength > 10 * 1024 * 1024) return null
      return { bytes: buf, mime }
    } catch {
      return null
    }
  })()

  const workers = Math.min(Math.max(1, concurrency), total)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < total) {
        if (signal?.aborted) return
        const idx = cursor++
        const ch = slice[idx]
        const title = transformText(ch.name)
        try {
          const content = await getChapterCached(entry.source, bookName, author ?? '', ch, false)
          if (signal?.aborted) return
          results[idx] = { title, text: transformText(content.text) }
        } catch {
          if (signal?.aborted) return
          failed++
          results[idx] = { title, text: '（本章抓取失败，可在书源页单独重抓后重新导出）' }
        } finally {
          if (!signal?.aborted) {
            done++
            onProgress?.({ done, total, failed, currentTitle: title })
          }
        }
      }
    }),
  )

  if (signal?.aborted) {
    const err = new Error('已取消保存到藏书')
    err.name = 'AbortError'
    throw err
  }

  const cover = await coverPromise
  const displayTitle = transformText(bookName)
  const isPartial = start > 0 || end < chapters.length - 1
  const rangeSuffix = isPartial ? ` (${start + 1}-${end + 1}章)` : ''
  const epub = buildBookSourceEpub({
    title: `${displayTitle}${rangeSuffix}`,
    author: author ? transformText(author) : undefined,
    description: intro ? transformText(intro) : undefined,
    coverBytes: cover?.bytes ?? null,
    coverMime: cover?.mime,
    chapters: results.filter((x): x is EpubChapterInput => x !== null),
  })

  return {
    epub,
    fileName: `${sanitizeFileName(displayTitle + rangeSuffix)}.epub`,
    total,
    succeeded: total - failed,
    failed,
  }
}
