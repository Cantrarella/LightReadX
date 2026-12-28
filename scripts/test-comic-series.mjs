import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findLocalComicSeries, groupComicShelf, parseDownloadSeriesKey } from '../src/services/comicSeries.ts'

const makeComic = (id, title, overrides = {}) => ({
  id,
  title,
  author: '灰同 (灰司)',
  format: 'cbz',
  fileName: `${title}.cbz`,
  tags: [],
  addedAt: 1000,
  hasCover: true,
  source: '漫画源下载',
  description: 'jm-uuid · 12345 · ' + id,
  ...overrides,
})

test('parseDownloadSeriesKey extracts series key for new and legacy downloaded comics', () => {
  assert.equal(
    parseDownloadSeriesKey({ description: 'jm-uuid · 12345 · ch1', source: '漫画源下载' }),
    'source:jm-uuid:12345',
  )
  assert.equal(
    parseDownloadSeriesKey({ description: 'jm-uuid · 12345', source: '漫画源下载' }),
    'source:jm-uuid:12345',
  )
  assert.equal(
    parseDownloadSeriesKey({ description: '普通简介', source: '本地导入' }),
    null,
  )
})

test('groupComicShelf aggregates multi-chapter comic into one series in natural chapter order', () => {
  const books = [
    makeComic('c10', '白薔薇伯母さん - 第10話 完结', { progress: 0 }),
    makeComic('c2', '白薔薇伯母さん - 第2話 续篇', { progress: 0.5, lastReadAt: 5000, tags: ['精选'] }),
    makeComic('c1', '白薔薇伯母さん - 第1話 开篇', { progress: 1, lastReadAt: 3000 }),
    makeComic('solo', '单话漫画 - 第1话', { description: 'jm-uuid · 99999 · solo' }),
    makeComic('local1', '手动导入漫画', { source: '本地导入', description: undefined }),
  ]

  const items = groupComicShelf(books)
  assert.equal(items.length, 3, '6/3话合集 + 单话 + 手动导入 = 3 张卡片')

  const series = items.find(i => i.isSeries)
  assert.ok(series)
  assert.equal(series.cardBook.title, '白薔薇伯母さん')
  assert.deepEqual(series.chapters.map(c => c.chapterName), ['第1話 开篇', '第2話 续篇', '第10話 完结'])
  assert.equal(series.resumeBook.id, 'c2', '应记住最近阅读的第 2 话')
  assert.equal(series.coverBookId, 'c1', '合集封面默认取第 1 话')
  assert.equal(series.cardBook.progress, 0.5, '三话进度 (1 + 0.5 + 0) / 3 = 0.5')
  assert.deepEqual(series.cardBook.tags, ['精选'])

  const solo = items.find(i => i.key === 'solo')
  assert.equal(solo?.isSeries, false, '只有 1 话时不套合集外壳')
})

test('findLocalComicSeries returns sorted siblings for local reader switching', () => {
  const books = [
    makeComic('c2', '作品A - 第2话'),
    makeComic('c1', '作品A - 第1话'),
    makeComic('other', '作品B - 第1话', { description: 'jm-uuid · 888 · o1' }),
  ]
  const found = findLocalComicSeries(books, 'c2')
  assert.ok(found)
  assert.equal(found.seriesTitle, '作品A')
  assert.deepEqual(found.chapters.map(c => c.book.id), ['c1', 'c2'])
  assert.equal(findLocalComicSeries(books, 'other'), null)
})

test('manually imported chapter joins existing series and local multi-volume comics auto-group', () => {
  const books = [
    makeComic('d1', '白薔薇伯母さん - 第1話'),
    makeComic('d2', '白薔薇伯母さん - 第2話'),
    makeComic('imp7', '白薔薇伯母さん - 第7話', { source: '本地导入', description: undefined }),
    makeComic('v1', '电锯人 第1卷', { source: '本地导入', description: undefined }),
    makeComic('v2', '电锯人 第2卷', { source: '本地导入', description: undefined }),
  ]
  const items = groupComicShelf(books)
  assert.equal(items.length, 2)
  const rose = items.find(i => i.cardBook.title === '白薔薇伯母さん')
  assert.deepEqual(rose.chapters.map(c => c.book.id), ['d1', 'd2', 'imp7'])
  const csm = items.find(i => i.cardBook.title === '电锯人')
  assert.deepEqual(csm.chapters.map(c => c.chapterName), ['第1卷', '第2卷'])
})

test('numeric-only series title falls back to real title inferred from chapter names', () => {
  const books = [
    makeComic('j1', '1482243 - [xixi避難所] [灰同(灰司)] 白薔薇伯母さんの秘め事 第1話', { description: 'jm · 1482243 · j1' }),
    makeComic('j2', '1482243 - [xixi避難所] [灰同(灰司)] 白薔薇伯母さんの秘め事 第2話', { description: 'jm · 1482243 · j2' }),
  ]
  const items = groupComicShelf(books)
  assert.equal(items.length, 1)
  assert.equal(items[0].cardBook.title, '[xixi避難所] [灰同(灰司)] 白薔薇伯母さんの秘め事')
})
