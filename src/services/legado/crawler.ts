/**
 * 书源抓取层：搜索 / 详情 / 目录 / 正文 / 健康检测。
 *
 * 复用 fetchRemote（桌面 Tauri 走 Rust 原生 HTTP，无跨域限制）抓取 HTML/JSON，
 * 完整支持 Legado 扩展请求语法（GET/POST、body、headers、GBK/UTF-8 编码）、
 * 多级 `@` CSS 列表选择、倒序 `-` 前缀、XPath 列表、管道 `@js:` 与 `ruleBookInfo.init`。
 */
import type { BookSource, SearchResultBook, BookInfo, ChapterItem, ChapterContent, MergedSearchBook, BookSourceEntry } from './types'
import {
  evaluateRule,
  parseHtml,
  queryElementsByCssRule,
  queryElementsByXPath,
  replaceVariables,
  runJsRule,
  splitTrailingJs,
  warmupLegadoSandbox,
} from './parser.ts'
import {
  decodeResponseBytes,
  parseLegadoRequestUrl,
  resolveUrl,
  sourceHeaders,
  strVal,
  urlHost,
} from './url.ts'
import { fetchRemote } from '../net'

/** 单次书源请求超时（毫秒）。失效源请求挂起会拖垮多源并发搜索，超时即放弃该源 */
const SOURCE_TIMEOUT_MS = 12_000

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 规则解析失败时会留下 `$...` / `{{...}}` 模板原文，不能当作真实书籍字段。 */
function isResolvedSearchValue(value: string): boolean {
  const text = value.trim()
  return Boolean(text) && !text.startsWith('$') && !text.startsWith('{{')
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase()
  return Object.keys(headers).some(k => k.toLowerCase() === target)
}

/** 解析 searchUrl / 任意可能带 `@js:` 的 URL 表达式 */
function resolveSearchUrlSpec(source: BookSource, key: string, page: number): string {
  const host = urlHost(source.bookSourceUrl)
  let raw = (source.searchUrl ?? '').trim()
  if (!raw) return ''

  // 处理纯 @js: / <js>...</js> 的 searchUrl
  if (raw.startsWith('@js:') || raw.startsWith('js:') || raw.startsWith('<js>')) {
    const out = runJsRule(raw, {
      result: '',
      baseUrl: source.bookSourceUrl,
      vars: { key, page, ho: host },
      bookSource: source,
    })
    raw = strVal(out)
  } else {
    const pipe = splitTrailingJs(raw)
    if (pipe) {
      const pre = replaceVariables(pipe.prefix, { key, page, vars: { ho: host, key, page } })
      raw = strVal(runJsRule(pipe.js, {
        result: pre,
        baseUrl: source.bookSourceUrl,
        vars: { key, page, ho: host },
        bookSource: source,
      }))
    }
  }

  // 先拆分 URL 与 ,{...} 选项，避免把 body 里的 {{key}} 错误套用 URL 规则或漏编码
  const parsed = parseLegadoRequestUrl(raw)
  const encodedKey = encodeURIComponent(key)
  const urlWithVars = replaceVariables(parsed.url, { key: encodedKey, page, vars: { ho: host, key: encodedKey, page } })
  const absUrl = resolveUrl(source.bookSourceUrl, urlWithVars)

  if (parsed.method === 'POST' || parsed.body != null || Object.keys(parsed.headers).length > 0 || parsed.charset) {
    const bodyWithVars = parsed.body != null
      ? replaceVariables(parsed.body, { key: encodedKey, page, vars: { ho: host, key: encodedKey, page } })
      : undefined
    const opts: Record<string, unknown> = { method: parsed.method }
    if (bodyWithVars !== undefined) opts.body = bodyWithVars
    if (Object.keys(parsed.headers).length > 0) opts.headers = parsed.headers
    if (parsed.charset) opts.charset = parsed.charset
    if (parsed.webView) opts.webView = true
    return `${absUrl},${JSON.stringify(opts)}`
  }
  return absUrl
}

/** 抓取并解析为 HTML Document 或 JSON 对象（支持 GET/POST、自定义 headers 与 GBK/UTF-8 解码） */
async function fetchSource(
  source: BookSource,
  rawUrl: string,
): Promise<{ doc: Document | null; json: unknown; text: string; baseUrl: string; status: number }> {
  const req = parseLegadoRequestUrl(rawUrl)
  const absUrl = resolveUrl(source.bookSourceUrl, req.url)
  const headers: Record<string, string> = {
    ...sourceHeaders(source),
    ...req.headers,
  }
  if (!hasHeaderCaseInsensitive(headers, 'user-agent')) {
    headers['User-Agent'] = DEFAULT_UA
  }
  if (req.method === 'POST' && req.body != null && !hasHeaderCaseInsensitive(headers, 'content-type')) {
    const trimmedBody = req.body.trim()
    headers['Content-Type'] = (trimmedBody.startsWith('{') || trimmedBody.startsWith('['))
      ? 'application/json; charset=UTF-8'
      : 'application/x-www-form-urlencoded; charset=UTF-8'
  }

  const res = await fetchRemote(absUrl, undefined, {
    method: req.method,
    headers,
    body: req.method === 'POST' ? (req.body ?? '') : undefined,
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  })

  if (res.status >= 400) {
    throw new Error(`HTTP ${res.status}`)
  }

  const contentType = res.headers?.get('content-type') ?? ''
  const text = typeof res.arrayBuffer === 'function'
    ? decodeResponseBytes(new Uint8Array(await res.arrayBuffer()), contentType, req.charset)
    : await res.text()
  const baseUrl = res.url || absUrl

  let doc: Document | null = null
  let json: unknown = null
  const trimmed = text.trim()
  if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      json = JSON.parse(text)
    } catch {
      doc = parseHtml(text)
    }
  } else {
    doc = parseHtml(text)
  }

  return { doc, json, text, baseUrl, status: res.status }
}

/**
 * 搜索书籍（单源）。
 * @returns 搜索结果列表
 */
export async function searchSource(
  source: BookSource,
  key: string,
  page = 1,
): Promise<SearchResultBook[]> {
  if (!source.searchUrl || !source.ruleSearch?.bookList) return []
  await warmupLegadoSandbox()

  const host = urlHost(source.bookSourceUrl)
  const fullSpec = resolveSearchUrlSpec(source, key, page)
  if (!fullSpec) return []

  const { doc, json, baseUrl } = await fetchSource(source, fullSpec)
  const rule = source.ruleSearch
  const ctx = {
    key,
    page,
    vars: { ho: host, key, page },
    baseUrl,
    bookSource: source,
  }

  // 1. 定位结果列表元素
  const listElements = queryList(doc, json, rule.bookList!, ctx)

  const results: SearchResultBook[] = []
  for (const el of listElements) {
    const itemCtx = { ...ctx, result: el }
    const name = strVal(evaluateRule(rule.name, doc, json, itemCtx)).trim()
    const author = strVal(evaluateRule(rule.author, doc, json, itemCtx)).trim()
    const bookUrlRaw = strVal(evaluateRule(rule.bookUrl, doc, json, itemCtx)).trim()
    const bookUrl = resolveUrl(baseUrl, bookUrlRaw)
    if (!isResolvedSearchValue(name) || (author && !isResolvedSearchValue(author))) continue
    if (!isResolvedSearchValue(bookUrlRaw) || !bookUrl) continue

    results.push({
      name,
      author,
      bookUrl,
      coverUrl: rule.coverUrl ? resolveUrl(baseUrl, strVal(evaluateRule(rule.coverUrl, doc, json, itemCtx))) : undefined,
      intro: rule.intro ? strVal(evaluateRule(rule.intro, doc, json, itemCtx)) : undefined,
      kind: rule.kind ? strVal(evaluateRule(rule.kind, doc, json, itemCtx)) : undefined,
      lastChapter: rule.lastChapter ? strVal(evaluateRule(rule.lastChapter, doc, json, itemCtx)) : undefined,
      wordCount: rule.wordCount ? strVal(evaluateRule(rule.wordCount, doc, json, itemCtx)) : undefined,
      origin: source.bookSourceName,
      source,
    })
  }

  // 2. 兜底：部分小说站精确搜书时会直接 302 跳转到书籍详情页（bookList 为空但 ruleBookInfo 命中）
  if (results.length === 0 && source.ruleBookInfo?.name) {
    const infoName = strVal(evaluateRule(source.ruleBookInfo.name, doc, json, ctx)).trim()
    if (isResolvedSearchValue(infoName)) {
      const infoAuthor = source.ruleBookInfo.author
        ? strVal(evaluateRule(source.ruleBookInfo.author, doc, json, ctx)).trim()
        : ''
      results.push({
        name: infoName,
        author: isResolvedSearchValue(infoAuthor) ? infoAuthor : '',
        bookUrl: baseUrl,
        coverUrl: source.ruleBookInfo.coverUrl
          ? resolveUrl(baseUrl, strVal(evaluateRule(source.ruleBookInfo.coverUrl, doc, json, ctx)))
          : undefined,
        intro: source.ruleBookInfo.intro
          ? strVal(evaluateRule(source.ruleBookInfo.intro, doc, json, ctx))
          : undefined,
        lastChapter: source.ruleBookInfo.lastChapter
          ? strVal(evaluateRule(source.ruleBookInfo.lastChapter, doc, json, ctx))
          : undefined,
        origin: source.bookSourceName,
        source,
      })
    }
  }

  return results
}

/** 从 doc 或 json 中按 bookList / chapterList 规则取出元素列表（完整支持多级 @、倒序 -、XPath、JSONPath、@js:） */
function queryList(
  doc: Document | null,
  json: unknown,
  listRule: string,
  ctx: Record<string, unknown>,
): any[] {
  let rule = listRule.trim()
  if (!rule) return []

  let reverse = false
  if (rule.startsWith('-') && !rule.startsWith('--')) {
    reverse = true
    rule = rule.slice(1).trim()
  }

  const finalize = (items: any[]) => (reverse ? [...items].reverse() : items)

  // 纯 JS 规则返回数组
  if (rule.startsWith('js:') || rule.startsWith('@js:') || rule.startsWith('<js>')) {
    const v = evaluateRule(rule, doc, json, ctx)
    return finalize(Array.isArray(v) ? v : v != null ? [v] : [])
  }

  // 尾部管道 @js:
  const pipe = splitTrailingJs(rule)
  if (pipe) {
    const baseItems = pipe.prefix ? queryList(doc, json, pipe.prefix, ctx) : []
    const v = runJsRule(pipe.js, {
      result: baseItems,
      baseUrl: typeof ctx.baseUrl === 'string' ? ctx.baseUrl : '',
      vars: (ctx.vars as Record<string, unknown>) ?? {},
      bookSource: ctx.bookSource,
    })
    return finalize(Array.isArray(v) ? v : v != null ? [v] : [])
  }

  // JSON 书源：JSONPath
  if (rule.startsWith('@json:') || rule.startsWith('@JSON:') || rule.startsWith('$')) {
    const v = evaluateRule(rule, doc, json, ctx)
    return finalize(Array.isArray(v) ? v : v != null ? [v] : [])
  }

  // XPath 列表
  if (rule.startsWith('@xpath:') || rule.startsWith('@XPath:') || rule.startsWith('@XPATH:') || rule.startsWith('//') || rule.startsWith('.//')) {
    if (!doc) return []
    const xp = rule.replace(/^@xpath:/i, '')
    return finalize(queryElementsByXPath(doc, xp))
  }

  // HTML 书源：完整多级 Legado CSS（支持 id.list@tag.dd!0、class.grid@tag.tr!0、&&、||）
  if (!doc) return []
  return finalize(queryElementsByCssRule(doc, rule))
}

/**
 * 获取书籍详情。
 */
export async function getBookInfo(
  source: BookSource,
  bookUrl: string,
): Promise<BookInfo> {
  await warmupLegadoSandbox()
  const host = urlHost(source.bookSourceUrl)
  const { doc, json, text, baseUrl } = await fetchSource(source, bookUrl)
  const rule = source.ruleBookInfo
  const ctx: Record<string, unknown> = { vars: { ho: host }, baseUrl, bookSource: source, result: json ?? text }

  // 支持 ruleBookInfo.init（部分书源先用 init 提取 JSON 对象或子 DOM 容器）
  let infoDoc = doc
  let infoJson = json
  if (rule?.init) {
    const initVal = evaluateRule(rule.init, doc, json, ctx)
    if (initVal && typeof initVal === 'object') {
      ctx.result = initVal
      if (!(typeof (initVal as any).querySelectorAll === 'function')) {
        infoJson = initVal
      }
    } else if (typeof initVal === 'string' && initVal.trim()) {
      ctx.result = initVal
      const t = initVal.trim()
      if (t.startsWith('{') || t.startsWith('[')) {
        try { infoJson = JSON.parse(t) } catch { infoDoc = parseHtml(t) }
      } else {
        infoDoc = parseHtml(t)
      }
    }
  }

  const name = rule?.name ? strVal(evaluateRule(rule.name, infoDoc, infoJson, ctx)) : ''
  const author = rule?.author ? strVal(evaluateRule(rule.author, infoDoc, infoJson, ctx)) : ''
  const intro = rule?.intro ? strVal(evaluateRule(rule.intro, infoDoc, infoJson, ctx)) : ''
  const coverUrl = rule?.coverUrl ? resolveUrl(baseUrl, strVal(evaluateRule(rule.coverUrl, infoDoc, infoJson, ctx))) : ''
  const tocUrlRaw = rule?.tocUrl ? strVal(evaluateRule(rule.tocUrl, infoDoc, infoJson, ctx)) : ''
  const tocUrl = tocUrlRaw ? resolveUrl(baseUrl, tocUrlRaw) : baseUrl

  return {
    name: name || '',
    author: author || '',
    intro: intro || undefined,
    coverUrl: coverUrl || undefined,
    tocUrl,
    kind: rule?.kind ? strVal(evaluateRule(rule.kind, infoDoc, infoJson, ctx)) : undefined,
    lastChapter: rule?.lastChapter ? strVal(evaluateRule(rule.lastChapter, infoDoc, infoJson, ctx)) : undefined,
    wordCount: rule?.wordCount ? strVal(evaluateRule(rule.wordCount, infoDoc, infoJson, ctx)) : undefined,
  }
}

/**
 * 把 @html 规则抓出的 HTML 正文（或旧缓存残留 HTML）清洗成带段落换行的纯文本。
 * 仅剥离合法 HTML 标签名与注释，避免误删小说正文中的 `<系统提示>` 或 `1 < 2`。
 */
export function htmlToReadableText(raw: string): string {
  if (!raw) return ''
  const hasHtmlTag = /<\/?(?:p|br|div|span|script|style|h[1-6]|li|section|article|blockquote|em|strong|b|i|a|font|center|img)\b/i.test(raw)
    || /<!--[\s\S]*?-->/.test(raw)
  const hasEntity = /&(?:nbsp|amp|lt|gt|quot|apos|ldquo|rdquo|lsquo|rsquo|hellip|mdash|ndash|#\d+|#x[0-9a-f]+);/i.test(raw)
  if (!hasHtmlTag && !hasEntity) return raw.trim()

  let text = raw
  if (hasHtmlTag) {
    text = text
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|blockquote|section|article|tr)>/gi, '\n')
      .replace(/<(?:p|div|h[1-6]|li|blockquote|section|article)\b[^>]*>/gi, '\n')
      .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g, '')
  }

  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&hellip;/gi, '……')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    // 清除残缺 HTML 标签遗留的整行孤立 `>` / `<`（不误伤正常正文里的 `<系统提示>` 或 `1 < 2`）
    .replace(/^[ \t]*[<>]+[ \t]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 从已抓取的页面文档/JSON 直接解析目录（供 getToc 与 getTocForEntry 复用，避免重复请求同一 URL） */
export function parseTocFromPage(
  source: BookSource,
  doc: Document | null,
  json: unknown,
  baseUrl: string,
  rawText = '',
): ChapterItem[] {
  const host = urlHost(source.bookSourceUrl)
  const rule = source.ruleToc
  if (!rule?.chapterList) return []

  // 传入 rawText 作为 result，供 `@js: var d = JSON.parse(result).data ...` 类目录脚本直接消费响应原文
  const ctx = { vars: { ho: host }, baseUrl, bookSource: source, result: rawText || (json != null ? JSON.stringify(json) : '') }
  const listElements = queryList(doc, json, rule.chapterList, ctx)

  const chapters: ChapterItem[] = []
  for (const el of listElements) {
    const itemCtx = { ...ctx, result: el }
    const name = strVal(evaluateRule(rule.chapterName, doc, json, itemCtx))
    const urlRaw = strVal(evaluateRule(rule.chapterUrl, doc, json, itemCtx))
    const url = resolveUrl(baseUrl, urlRaw)
    if (!isResolvedSearchValue(name) || !isResolvedSearchValue(urlRaw) || !url) continue
    chapters.push({
      name,
      url,
      volume: rule.isVolume ? strVal(evaluateRule(rule.isVolume, doc, json, itemCtx)) : undefined,
      isVip: rule.isVip ? strVal(evaluateRule(rule.isVip, doc, json, itemCtx)) === 'true' : undefined,
      isPay: rule.isPay ? strVal(evaluateRule(rule.isPay, doc, json, itemCtx)) === 'true' : undefined,
    })
  }
  return chapters
}

/**
 * 获取目录。
 */
export async function getToc(
  source: BookSource,
  tocUrl: string,
): Promise<ChapterItem[]> {
  await warmupLegadoSandbox()
  const { doc, json, text, baseUrl } = await fetchSource(source, tocUrl)
  return parseTocFromPage(source, doc, json, baseUrl, text)
}

/**
 * 一步获取书籍目录：先抓详情页，若 tocUrl 与详情页相同则直接复用已抓页面解析目录（避免二次请求触发 429 限流）；
 * 若 tocUrl 不同且抓目录为空，则再尝试直接从详情页解析目录兜底。
 */
export async function getBookTocSmart(
  source: BookSource,
  bookUrl: string,
): Promise<ChapterItem[]> {
  await warmupLegadoSandbox()
  const host = urlHost(source.bookSourceUrl)
  const { doc, json, text, baseUrl } = await fetchSource(source, bookUrl)
  const rule = source.ruleBookInfo
  // result 优先传原文 text，确保 @js: String(result).indexOf('bookId') 等脚本拿到完整 HTML/JSON 文本
  const ctx: Record<string, unknown> = { vars: { ho: host }, baseUrl, bookSource: source, result: text }

  let infoDoc = doc
  let infoJson = json
  if (rule?.init) {
    const initVal = evaluateRule(rule.init, doc, json, ctx)
    if (initVal && typeof initVal === 'object') {
      ctx.result = initVal
      if (!(typeof (initVal as any).querySelectorAll === 'function')) infoJson = initVal
    } else if (typeof initVal === 'string' && initVal.trim()) {
      ctx.result = initVal
      const t = initVal.trim()
      if (t.startsWith('{') || t.startsWith('[')) {
        try { infoJson = JSON.parse(t) } catch { infoDoc = parseHtml(t) }
      } else {
        infoDoc = parseHtml(t)
      }
    }
  }

  const tocUrlRaw = rule?.tocUrl ? strVal(evaluateRule(rule.tocUrl, infoDoc, infoJson, ctx)) : ''
  const tocUrl = tocUrlRaw ? resolveUrl(baseUrl, tocUrlRaw) : ''

  // 若详情页未指定独立 tocUrl 或与当前页相同，直接复用本次抓取结果解析目录
  if (!tocUrl || tocUrl === baseUrl || tocUrl === bookUrl) {
    return parseTocFromPage(source, infoDoc, infoJson, baseUrl, text)
  }

  try {
    const chapters = await getToc(source, tocUrl)
    if (chapters.length > 0) return chapters
  } catch (err) {
    console.warn('[book-source] 独立目录页抓取失败，回退尝试详情页解析目录', err)
  }
  return parseTocFromPage(source, infoDoc, infoJson, baseUrl, text)
}

/**
 * 获取正文。
 */
export async function getContent(
  source: BookSource,
  chapterUrl: string,
): Promise<ChapterContent> {
  await warmupLegadoSandbox()
  const host = urlHost(source.bookSourceUrl)
  const { doc, json, text: rawPageText, baseUrl } = await fetchSource(source, chapterUrl)
  const rule = source.ruleContent
  if (!rule?.content) return { text: '' }

  const ctx = { vars: { ho: host }, baseUrl, bookSource: source, result: rawPageText }
  const rawContent = strVal(evaluateRule(rule.content, doc, json, ctx))
  const text = htmlToReadableText(rawContent)

  // 下一章 URL（多页正文）
  let nextUrl: string | undefined
  if (rule.nextContentUrl) {
    const n = strVal(evaluateRule(rule.nextContentUrl, doc, json, ctx))
    if (n) nextUrl = resolveUrl(baseUrl, n)
  }

  return { text, nextUrl }
}

/** 单章最多抓取的分页数，避免异常书源造成无限请求。 */
const MAX_CONTENT_PAGES = 30

/**
 * 抓取一章的完整分页正文。
 *
 * 返回的 nextUrl 表示「尚未抓取的下一页」：循环、超过页数上限或后续页失败时保留，
 * 调用方因此可以展示已抓内容，但不会把残缺正文写入缓存。
 */
export async function getFullContent(
  source: BookSource,
  chapterUrl: string,
  maxPages = MAX_CONTENT_PAGES,
): Promise<ChapterContent> {
  const texts: string[] = []
  const visited = new Set<string>()
  let currentUrl = chapterUrl
  let nextUrl: string | undefined = chapterUrl

  for (let page = 0; page < Math.max(1, maxPages); page++) {
    if (visited.has(currentUrl)) break
    visited.add(currentUrl)

    let content: ChapterContent
    try {
      content = await getContent(source, currentUrl)
    } catch (err) {
      if (texts.length === 0) throw err
      console.warn('[book-source] 后续正文页抓取失败，保留已抓内容', err)
      return { text: texts.join('\n'), nextUrl: currentUrl }
    }

    if (content.text) texts.push(content.text)
    nextUrl = content.nextUrl
    if (!nextUrl || nextUrl === currentUrl) return { text: texts.join('\n') }
    if (visited.has(nextUrl)) break
    currentUrl = nextUrl
  }

  return { text: texts.join('\n'), nextUrl }
}

/**
 * 多源并行搜索，按书名+作者合并结果。
 */
export async function searchAllSources(
  sources: BookSource[],
  key: string,
): Promise<SearchResultBook[]> {
  const enabled = sources.filter(s => s.enabled !== false)
  const tasks = enabled.map(async source => {
    try {
      return await searchSource(source, key)
    } catch (err) {
      console.warn(`[book-source] 搜索 ${source.bookSourceName} 失败`, err)
      return []
    }
  })

  const all = await Promise.all(tasks)
  const flat = all.flat()

  const seen = new Map<string, SearchResultBook>()
  for (const book of flat) {
    const k = `${book.name}|${book.author}`
    if (!seen.has(k)) seen.set(k, book)
  }
  return Array.from(seen.values())
}

/**
 * 多源搜索并合并成「一本书 + 多个来源」（换源）。
 * 同一本书（书名|作者相同）在不同书源的入口归并到一起，供详情页选源。
 */
export async function searchAllSourcesMerged(
  sources: BookSource[],
  key: string,
): Promise<MergedSearchBook[]> {
  const enabled = sources.filter(s => s.enabled !== false)
  // 限制并发数，避免导入大量书源时同时打爆连接池或触发目标站 429 限流
  const MAX_CONCURRENCY = 6
  const flat: SearchResultBook[] = []
  let cursor = 0
  const workerCount = Math.min(MAX_CONCURRENCY, enabled.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < enabled.length) {
      const source = enabled[cursor++]
      try {
        const list = await searchSource(source, key)
        flat.push(...list)
      } catch (err) {
        console.warn(`[book-source] 搜索 ${source.bookSourceName} 失败`, err)
      }
    }
  }))

  const grouped = new Map<string, SearchResultBook[]>()
  for (const book of flat) {
    const k = `${book.name}|${book.author}`
    const arr = grouped.get(k) ?? []
    arr.push(book)
    grouped.set(k, arr)
  }

  const merged: MergedSearchBook[] = []
  for (const [, books] of grouped) {
    const first = books[0]
    const entries: BookSourceEntry[] = books.map(b => ({
      sourceName: b.origin,
      source: b.source!,
      bookUrl: b.bookUrl,
      intro: b.intro,
      coverUrl: b.coverUrl,
      lastChapter: b.lastChapter,
    }))
    merged.push({
      name: first.name,
      author: first.author,
      sources: entries,
      primary: entries[0],
    })
  }
  return sortMergedSearchBooks(merged, key)
}

/**
 * 搜索结果相关性排序（对齐 Legado 逻辑）：
 * 1. 书名精准匹配 > 书名前缀匹配 > 书名包含 > 作者匹配 > 其他；
 * 2. 同档内按命中书源数量降序（多源命中更热门、换源更稳）；
 * 3. 元信息完整度（封面/简介/最新章）与书名自然序稳定兜底。
 */
export function sortMergedSearchBooks(
  books: MergedSearchBook[],
  key: string,
): MergedSearchBook[] {
  const q = key.trim().toLowerCase()
  const score = (b: MergedSearchBook): number => {
    const name = b.name.trim().toLowerCase()
    const author = (b.author ?? '').trim().toLowerCase()
    let s = 0
    if (q) {
      if (name === q) s += 1000
      else if (name.startsWith(q)) s += 600
      else if (name.includes(q)) s += 350
      else if (author === q) s += 200
      else if (author.includes(q)) s += 120
    }
    s += Math.min(b.sources.length, 20) * 30
    if (b.primary.coverUrl) s += 10
    if (b.primary.intro) s += 5
    if (b.primary.lastChapter) s += 5
    return s
  }
  return [...books].sort((a, b) => {
    const diff = score(b) - score(a)
    if (diff !== 0) return diff
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
}

/** 单个书源的健康检测结果 */
export interface SourceCheckResult {
  /** 源是否可用 */
  ok: boolean
  /** 结果说明（成功/失败原因） */
  message: string
  /** 检测返回的结果条数（成功时 > 0） */
  count: number
  /** 耗时（毫秒） */
  elapsedMs: number
}

/** 提取书源自带的测试关键词（Legado `checkKeyWord` 格式常为 `书名` 或 `书名##预期结果`） */
function extractCheckKeywords(source: BookSource, fallbackKey?: string): string[] {
  const list: string[] = []
  const raw = source.ruleSearch?.checkKeyWord?.trim()
  if (raw) {
    const first = raw.split('##')[0].trim()
    if (first) list.push(first)
  }
  if (fallbackKey?.trim()) list.push(fallbackKey.trim())
  // 兜底常用词：兼容男频/女频/轻小说/综合站，避免单测「斗破苍穹」误杀其他垂类书源
  for (const k of ['斗破苍穹', '诡秘', '我']) {
    if (!list.includes(k)) list.push(k)
  }
  return list.slice(0, 3)
}

/**
 * 书源健康检测：优先使用书源自带 checkKeyWord，无结果时用备用通用词补测，减少垂类书源误判。
 */
export async function checkSource(
  source: BookSource,
  key?: string,
): Promise<SourceCheckResult> {
  const started = Date.now()
  const done = (ok: boolean, message: string, count = 0): SourceCheckResult => ({
    ok,
    message,
    count,
    elapsedMs: Date.now() - started,
  })

  if (source.bookSourceType === 1) {
    return done(false, '音频/听书源（仅支持文字书源）')
  }
  if (source.bookSourceType === 2) {
    return done(false, '图片/漫画源（仅支持文字书源）')
  }
  if (!source.searchUrl || !source.ruleSearch?.bookList) {
    return done(false, '规则不完整（缺搜索 URL 或 bookList，可能为纯发现源）')
  }

  const parsedReq = parseLegadoRequestUrl(source.searchUrl)
  if (parsedReq.webView) {
    return done(false, '该源需 WebView 渲染（暂不支持）')
  }

  const keywords = extractCheckKeywords(source, key)
  let lastErr: unknown = null

  for (const kw of keywords) {
    try {
      const results = await searchSource(source, kw)
      if (results.length > 0) {
        return done(true, '可用', results.length)
      }
    } catch (err) {
      lastErr = err
      const msg = String(err)
      // 网络/HTTP/限流明确错误立刻停止，不再连续请求加重限流
      if (/HTTP \d{3}|429|403|503|timeout|abort|频繁/i.test(msg)) break
    }
  }

  if (lastErr) {
    const msg = String(lastErr)
    if (/429|频繁/i.test(msg)) return done(false, '目标站限流（429），请稍后再试')
    if (/timeout|abort/i.test(msg)) return done(false, '请求超时（源响应过慢或需代理）')
    if (/HTTP 403|HTTP 503|403|503/i.test(msg)) return done(false, `被目标站拦截（${msg.match(/\b(403|503)\b/)?.[0] ?? '403'}）`)
    return done(false, `请求失败：${msg.slice(0, 80)}`)
  }

  return done(false, '搜索无结果（可能需 JS 加密或规则已失效）', 0)
}
