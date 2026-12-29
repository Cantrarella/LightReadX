/**
 * 章节缓存 + 换源合并 回归（不联网）。
 * 缓存：localStorage 后端（Web 兜底路径）直接测；
 * 换源：searchAllSourcesMerged 用 esbuild stub 掉 net。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from '../node_modules/esbuild/lib/main.js'
import { parseHTML } from 'linkedom'

const root = fileURLToPath(new URL('..', import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightread-reader-'))
const outfile = path.join(tmp, 'reader.mjs')

const mem = new Map()
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k),
  clear: () => mem.clear(),
}
globalThis.__TAURI_INTERNALS__ = undefined // 强制走 Web localStorage 后端

const { document, DOMParser } = parseHTML('<!DOCTYPE html><body></body>')
globalThis.DOMParser = DOMParser
globalThis.document = document

// 测试缓存模块（Web 后端）
import {
  cacheChapter, getCachedChapter, listCachedChapters, clearBookCache, chapterCacheKey,
} from '../src/services/legado/chapterCache.ts'

import test from 'node:test'

test('缓存写入 + 读取 + 列表 + 清空', async () => {
  const key = chapterCacheKey('斗破苍穹', '天蚕土豆', 'https://srca.com')
  await cacheChapter(key, { name: '第一章', url: 'https://x/1.html', text: '正文内容A', cachedAt: Date.now() })
  await cacheChapter(key, { name: '第二章', url: 'https://x/2.html', text: '正文内容B', cachedAt: Date.now() })

  const c1 = await getCachedChapter(key, 'https://x/1.html')
  assert.equal(c1?.text, '正文内容A')

  const list = await listCachedChapters(key)
  assert.equal(list.length, 2)

  await clearBookCache(key)
  assert.equal((await listCachedChapters(key)).length, 0)
})

test('缓存键同时按书源、书名和作者隔离', () => {
  const base = chapterCacheKey('斗破苍穹', '天蚕土豆', 'https://srca.com')
  assert.notEqual(base, chapterCacheKey('斗破苍穹', '别人', 'https://srca.com'))
  assert.notEqual(base, chapterCacheKey('斗破苍穹', '天蚕土豆', 'https://srcb.com'))
})

test('同名同作者同章节 URL 在不同书源下不会串缓存', async () => {
  const keyA = chapterCacheKey('斗破苍穹', '天蚕土豆', 'https://srca.com')
  const keyB = chapterCacheKey('斗破苍穹', '天蚕土豆', 'https://srcb.com')
  const chapterUrl = 'https://shared.example/chapter-1'
  await cacheChapter(keyA, { name: '第一章', url: chapterUrl, text: '源A正文', cachedAt: Date.now() })
  await cacheChapter(keyB, { name: '第一章', url: chapterUrl, text: '源B正文', cachedAt: Date.now() })

  assert.equal((await getCachedChapter(keyA, chapterUrl))?.text, '源A正文')
  assert.equal((await getCachedChapter(keyB, chapterUrl))?.text, '源B正文')
  await clearBookCache(keyA)
  await clearBookCache(keyB)
})

// ---- 换源合并：esbuild stub net ----
const stub = {
  name: 'reader-net-stub',
  setup(b) {
    b.onResolve({ filter: /^\.\.\/net$/ }, () => ({ path: '../net', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `export async function fetchRemote(url, auth, init) {
        return globalThis.__readerNet.fetchRemote(url, auth, init)
      }`,
    }))
  },
}

function mockResponse(status, html) {
  return { status, ok: status < 400, headers: { get: () => 'text/html' }, text: async () => html }
}

// 两个源，返回同一本书（书名|作者相同）+ 一本独有书
globalThis.__readerNet = {
  async fetchRemote(url) {
    const u = String(url)
    if (u.includes('srca.com')) {
      return mockResponse(200, `<html><body>
        <div class="r"><a href="/a/1">斗破苍穹</a><span>天蚕土豆</span></div>
        <div class="r"><a href="/a/2">独有书</a><span>某作者</span></div>
        <div class="r"><a href="/a/3">$.title</a><span>天蚕土豆</span></div>
        <div class="r"><a href="/a/4">{{bookName}}</a><span>某作者</span></div>
        <div class="r"><a href="/a/5">斗破苍穹</a><span>$.author_name</span></div>
      </body></html>`)
    }
    // srcb.com
    return mockResponse(200, `<html><body>
      <div class="r"><a href="/b/9">斗破苍穹</a><span>天蚕土豆</span></div>
    </body></html>`)
  },
}

const built = await build({
  entryPoints: [path.join(root, 'src/services/legado/crawler.ts')],
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  outfile,
  plugins: [stub],
  write: false,
})
const code = built.outputFiles[0].text
const dataUrl = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
const crawler = await import(dataUrl)

test('searchAllSourcesMerged 把同名书合并成多来源', async () => {
  const sources = [
    { bookSourceUrl: 'https://srca.com', bookSourceName: '源A', searchUrl: '/s?key={{key}}',
      ruleSearch: { bookList: '.r', name: 'a@text', author: 'span@text', bookUrl: 'a@href' } },
    { bookSourceUrl: 'https://srcb.com', bookSourceName: '源B', searchUrl: '/s?key={{key}}',
      ruleSearch: { bookList: '.r', name: 'a@text', author: 'span@text', bookUrl: 'a@href' } },
  ]
  const merged = await crawler.searchAllSourcesMerged(sources, '斗破苍穹')

  // 应该有两本：斗破苍穹（2源）+ 独有书（1源）
  assert.equal(merged.length, 2)

  const dp = merged.find(m => m.name === '斗破苍穹')
  assert.ok(dp)
  assert.equal(dp.sources.length, 2) // 两个源都命中
  assert.equal(dp.primary.sourceName, '源A')
  // 换源：切到第二个源
  const switched = dp.sources[1]
  assert.equal(switched.sourceName, '源B')
  assert.equal(switched.bookUrl, 'https://srcb.com/b/9')

  const alone = merged.find(m => m.name === '独有书')
  assert.ok(alone)
  assert.equal(alone.sources.length, 1)

  // 未解析成功的书名/作者模板不得进入结果，也不得污染同名书分组
  assert.equal(merged.some(m => m.name.startsWith('$') || m.name.startsWith('{{')), false)
  assert.equal(dp.sources.some(s => s.sourceName === '源A' && s.bookUrl === 'https://srca.com/a/5'), false)
})

const contentSource = {
  bookSourceUrl: 'https://content.example',
  bookSourceName: '分页源',
  ruleContent: { content: 'id.content@text', nextContentUrl: 'id.next@href' },
}

function contentPage(text, next) {
  return `<html><body><div id="content">${text}</div>${next ? `<a id="next" href="${next}">下一页</a>` : ''}</body></html>`
}

test('完整抓取分页正文并按顺序拼接', async () => {
  const original = globalThis.__readerNet.fetchRemote
  const requested = []
  globalThis.__readerNet.fetchRemote = async url => {
    const u = String(url)
    requested.push(u)
    if (u.endsWith('/1')) return mockResponse(200, contentPage('第一页', '/2'))
    if (u.endsWith('/2')) return mockResponse(200, contentPage('第二页', ''))
    throw new Error(`unexpected URL: ${u}`)
  }
  try {
    const result = await crawler.getFullContent(contentSource, 'https://content.example/1')
    assert.equal(result.text, '第一页\n第二页')
    assert.equal(result.nextUrl, undefined)
    assert.deepEqual(requested, ['https://content.example/1', 'https://content.example/2'])
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

test('分页循环会停止并标记正文未抓完', async () => {
  const original = globalThis.__readerNet.fetchRemote
  let requests = 0
  globalThis.__readerNet.fetchRemote = async url => {
    requests++
    return String(url).endsWith('/1')
      ? mockResponse(200, contentPage('第一页', '/2'))
      : mockResponse(200, contentPage('第二页', '/1'))
  }
  try {
    const result = await crawler.getFullContent(contentSource, 'https://content.example/1')
    assert.equal(result.text, '第一页\n第二页')
    assert.equal(result.nextUrl, 'https://content.example/1')
    assert.equal(requests, 2)
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

test('后续分页失败时保留已抓正文但不伪装成完整章节', async () => {
  const original = globalThis.__readerNet.fetchRemote
  globalThis.__readerNet.fetchRemote = async url => {
    if (String(url).endsWith('/1')) return mockResponse(200, contentPage('第一页', '/2'))
    throw new Error('第二页连接失败')
  }
  try {
    const result = await crawler.getFullContent(contentSource, 'https://content.example/1')
    assert.equal(result.text, '第一页')
    assert.equal(result.nextUrl, 'https://content.example/2')
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

const readerBuilt = await build({
  entryPoints: [path.join(root, 'src/services/legado/reader.ts')],
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  outfile,
  plugins: [stub],
  write: false,
})
const readerCode = readerBuilt.outputFiles[0].text
const readerDataUrl = 'data:text/javascript;base64,' + Buffer.from(readerCode).toString('base64')
const reader = await import(readerDataUrl)

test('阅读器缓存合并后的完整正文，后续离线可读', async () => {
  const original = globalThis.__readerNet.fetchRemote
  const key = chapterCacheKey('分页书', '作者', contentSource.bookSourceUrl)
  const chapter = { name: '第一章', url: 'https://content.example/1' }
  globalThis.__readerNet.fetchRemote = async url => String(url).endsWith('/1')
    ? mockResponse(200, contentPage('第一页', '/2'))
    : mockResponse(200, contentPage('第二页', ''))
  try {
    const first = await reader.getChapterCached(contentSource, '分页书', '作者', chapter)
    assert.equal(first.text, '第一页\n第二页')
    assert.equal((await getCachedChapter(key, chapter.url))?.text, '第一页\n第二页')

    globalThis.__readerNet.fetchRemote = async () => { throw new Error('离线') }
    const cached = await reader.getChapterCached(contentSource, '分页书', '作者', chapter)
    assert.equal(cached.text, '第一页\n第二页')
  } finally {
    await clearBookCache(key)
    globalThis.__readerNet.fetchRemote = original
  }
})

test('阅读器不缓存循环分页造成的残缺正文', async () => {
  const original = globalThis.__readerNet.fetchRemote
  const key = chapterCacheKey('残缺书', '作者', contentSource.bookSourceUrl)
  const chapter = { name: '第一章', url: 'https://content.example/1' }
  globalThis.__readerNet.fetchRemote = async url => String(url).endsWith('/1')
    ? mockResponse(200, contentPage('第一页', '/2'))
    : mockResponse(200, contentPage('第二页', '/1'))
  try {
    const result = await reader.getChapterCached(contentSource, '残缺书', '作者', chapter)
    assert.equal(result.text, '第一页\n第二页')
    assert.equal(result.nextUrl, 'https://content.example/1')
    assert.equal(await getCachedChapter(key, chapter.url), undefined)
  } finally {
    await clearBookCache(key)
    globalThis.__readerNet.fetchRemote = original
  }
})

// ---- 真实书源目录与正文解析回归（twkan.cc / alicesw.cc / alicesw.homes） ----

test('twkan.cc 模式：tocUrl 使用 <js>book.bookUrl</js> 替换路径后正确抓出目录', async () => {
  const original = globalThis.__readerNet.fetchRemote
  globalThis.__readerNet.fetchRemote = async url => {
    const u = String(url)
    if (u === 'https://twkan.cc/book/123.html') {
      return mockResponse(200, '<html><body><h1>测试书</h1></body></html>')
    }
    if (u === 'https://twkan.cc/chapter/123.html') {
      return mockResponse(200, '<html><body><ul class="all"><li><a href="/txt/123/1">第一章</a></li><li><a href="/txt/123/2">第二章</a></li></ul></body></html>')
    }
    throw new Error(`unexpected URL: ${u}`)
  }
  const source = {
    bookSourceUrl: 'https://twkan.cc',
    bookSourceName: '台湾小说',
    ruleBookInfo: { tocUrl: "<js>String(book.bookUrl).replace('/book/','/chapter/')</js>" },
    ruleToc: { chapterList: 'class.all@tag.li@tag.a', chapterName: 'tag.a@text', chapterUrl: 'tag.a@href' },
  }
  try {
    const chapters = await crawler.getBookTocSmart(source, 'https://twkan.cc/book/123.html')
    assert.equal(chapters.length, 2)
    assert.equal(chapters[0].name, '第一章')
    assert.equal(chapters[0].url, 'https://twkan.cc/txt/123/1')
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

test('alicesw.homes 模式：ruleToc.chapterList @js 读取原始 JSON result 返回章节列表', async () => {
  const original = globalThis.__readerNet.fetchRemote
  globalThis.__readerNet.fetchRemote = async url => {
    const u = String(url)
    if (u === 'https://alicesw.homes/api/toc/1') {
      return mockResponse(200, JSON.stringify({
        data: [
          { title: '序章', cid: '101' },
          { title: '第一章', cid: '102' },
        ],
      }))
    }
    throw new Error(`unexpected URL: ${u}`)
  }
  const source = {
    bookSourceUrl: 'https://alicesw.homes',
    bookSourceName: '爱丽丝API',
    ruleToc: {
      chapterList: '@js:var d = JSON.parse(result).data; var arr = []; for (var i = 0; i < d.length; i++) { arr.push({ name: d[i].title, url: "/ch/" + d[i].cid }); } result = arr;',
      chapterName: '$.name',
      chapterUrl: '$.url',
    },
  }
  try {
    const chapters = await crawler.getBookTocSmart(source, 'https://alicesw.homes/api/toc/1')
    assert.equal(chapters.length, 2)
    assert.equal(chapters[0].name, '序章')
    assert.equal(chapters[0].url, 'https://alicesw.homes/ch/101')
    assert.equal(chapters[1].name, '第一章')
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

test('alicesw.cc 模式：text.目录@href 跳转目录页且 @html 正文清洗为纯文本段落', async () => {
  const original = globalThis.__readerNet.fetchRemote
  globalThis.__readerNet.fetchRemote = async url => {
    const u = String(url)
    if (u === 'https://alicesw.cc/novel/88.html') {
      return mockResponse(200, '<html><body><div class="box"><a href="/other/chapters/id/88.html">目录</a></div></body></html>')
    }
    if (u === 'https://alicesw.cc/other/chapters/id/88.html') {
      return mockResponse(200, '<html><body><ul class="mulu_list"><li><a href="/book/88/1.html">第1章</a></li></ul></body></html>')
    }
    if (u === 'https://alicesw.cc/book/88/1.html') {
      return mockResponse(200, '<html><body><div class="read-content"><p>第一段正文。</p><p>第二段<br/>换行正文。</p><script>bad()</script></div></body></html>')
    }
    throw new Error(`unexpected URL: ${u}`)
  }
  const source = {
    bookSourceUrl: 'https://alicesw.cc',
    bookSourceName: '爱丽丝书屋',
    ruleBookInfo: { tocUrl: 'text.目录@href' },
    ruleToc: { chapterList: 'class.mulu_list@tag.li@tag.a', chapterName: 'tag.a@text', chapterUrl: 'tag.a@href' },
    ruleContent: { content: 'class.read-content@html' },
  }
  try {
    const chapters = await crawler.getBookTocSmart(source, 'https://alicesw.cc/novel/88.html')
    assert.equal(chapters.length, 1)
    assert.equal(chapters[0].url, 'https://alicesw.cc/book/88/1.html')

    const content = await crawler.getContent(source, chapters[0].url)
    assert.ok(!content.text.includes('<p>'))
    assert.ok(!content.text.includes('bad()'))
    assert.ok(content.text.includes('第一段正文。'))
    assert.ok(content.text.includes('第二段\n换行正文。'))
  } finally {
    globalThis.__readerNet.fetchRemote = original
  }
})

test('htmlToReadableText 清洗 HTML 标签、孤立残缺尖括号行与实体但不误删小说中的尖括号文本', () => {
  const cleaned = crawler.htmlToReadableText('<p>&ldquo;欢迎&rdquo;</p><p><系统提示> 1 < 2 且 a > b</p>\n  >  \n')
  assert.deepEqual(cleaned.split(/\n+/), ['“欢迎”', '<系统提示> 1 < 2 且 a > b'])
})

test('getChapterCached 支持 forceRefresh 绕过旧缓存重新抓取并更新缓存', async () => {
  const original = globalThis.__readerNet.fetchRemote
  const key = chapterCacheKey('重抓书', '作者', contentSource.bookSourceUrl)
  const chapter = { name: '第一章', url: 'https://content.example/refresh' }
  let version = 1
  globalThis.__readerNet.fetchRemote = async () => mockResponse(200, contentPage(`正文版本${version}`, ''))
  try {
    const first = await reader.getChapterCached(contentSource, '重抓书', '作者', chapter)
    assert.equal(first.text, '正文版本1')
    version = 2
    // 默认命中缓存，仍返回版本1
    const cached = await reader.getChapterCached(contentSource, '重抓书', '作者', chapter)
    assert.equal(cached.text, '正文版本1')
    // 强制重抓：绕过缓存拿到版本2并写回缓存
    const refreshed = await reader.getChapterCached(contentSource, '重抓书', '作者', chapter, true)
    assert.equal(refreshed.text, '正文版本2')
    assert.equal((await getCachedChapter(key, chapter.url))?.text, '正文版本2')
  } finally {
    await clearBookCache(key)
    globalThis.__readerNet.fetchRemote = original
  }
})

test('sortMergedSearchBooks 按书名精准匹配 > 前缀 > 包含 > 作者，同档按多源数量降序', () => {
  const mk = (name, author, sourceCount) => {
    const entries = Array.from({ length: sourceCount }, (_, i) => ({
      sourceName: `源${i}`,
      source: contentSource,
      bookUrl: `https://example.com/${name}/${i}`,
    }))
    return { name, author, sources: entries, primary: entries[0] }
  }
  const sorted = crawler.sortMergedSearchBooks([
    mk('不相关书', '某人', 5),
    mk('包含诡秘的小说', '甲', 1),
    mk('诡秘之主', '爱潜水的乌贼', 1),
    mk('诡秘之主', '盗版作者', 3),
    mk('诡秘', '正版作者', 1),
    mk('作者书', '诡秘', 2),
  ], '诡秘')
  assert.deepEqual(
    sorted.map(b => `${b.name}(${b.sources.length})`),
    [
      '诡秘(1)',
      '诡秘之主(3)',
      '诡秘之主(1)',
      '包含诡秘的小说(1)',
      '作者书(2)',
      '不相关书(5)',
    ],
  )
})
