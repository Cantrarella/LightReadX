import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  findLocalComicSeries,
  groupComicShelf,
  parseChineseNumber,
  parseDownloadSeriesKey,
  setChapterOrderTag,
  setManualSeriesTag,
} from '../src/services/comicSeries.ts'
import { chapterDescription, matchesChapterKey } from '../src/services/comicPlugin/normalize.ts'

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

test('explicit [order:N] from source download preserves original chapter order even with unrelated titles', () => {
  const books = [
    makeComic('ch3', '某漫画 - 终章·归途', { description: chapterDescription('jm', '555', 'ch3', 3) }),
    makeComic('ch1', '某漫画 - 启程之日', { description: chapterDescription('jm', '555', 'ch1', 1) }),
    makeComic('ch2', '某漫画 - 暗流涌动', { description: chapterDescription('jm', '555', 'ch2', 2) }),
  ]
  assert.equal(matchesChapterKey(books[0].description, 'jm', '555', 'ch3'), true)
  const items = groupComicShelf(books)
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].chapters.map(c => c.book.id), ['ch1', 'ch2', 'ch3'])
})

test('Chinese numerals and prologue/part/extra words sort in natural reading order', () => {
  assert.equal(parseChineseNumber('一'), 1)
  assert.equal(parseChineseNumber('六'), 6)
  assert.equal(parseChineseNumber('十二'), 12)
  assert.equal(parseChineseNumber('二十三'), 23)

  const books = [
    makeComic('c6', '六章漫画 - 第六章', { description: 'jm · 777 · c6' }),
    makeComic('c2', '六章漫画 - 第二章', { description: 'jm · 777 · c2' }),
    makeComic('c4', '六章漫画 - 第四章', { description: 'jm · 777 · c4' }),
    makeComic('c1', '六章漫画 - 第一章', { description: 'jm · 777 · c1' }),
    makeComic('c5', '六章漫画 - 第五章', { description: 'jm · 777 · c5' }),
    makeComic('c3', '六章漫画 - 第三章', { description: 'jm · 777 · c3' }),
  ]
  const items = groupComicShelf(books)
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].chapters.map(c => c.book.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])

  const parts = [
    makeComic('p4', '短篇集 - 番外篇', { description: 'jm · 778 · p4' }),
    makeComic('p3', '短篇集 - 下篇', { description: 'jm · 778 · p3' }),
    makeComic('p1', '短篇集 - 上篇', { description: 'jm · 778 · p1' }),
    makeComic('p0', '短篇集 - 序章', { description: 'jm · 778 · p0' }),
    makeComic('p2', '短篇集 - 中篇', { description: 'jm · 778 · p2' }),
  ]
  const partItems = groupComicShelf(parts)
  assert.deepEqual(partItems[0].chapters.map(c => c.book.id), ['p0', 'p1', 'p2', 'p3', 'p4'])
})

test('local imported comics with underscore, brackets, and translator suffix auto-group and sort', () => {
  const books = [
    makeComic('u2', '进击的巨人_02 [某汉化]', { source: '本地导入', description: undefined }),
    makeComic('u1', '进击的巨人_01 [某汉化]', { source: '本地导入', description: undefined }),
    makeComic('u10', '进击的巨人_10 [某汉化]', { source: '本地导入', description: undefined }),
    makeComic('b2', '海贼王(2)', { source: '本地导入', description: undefined }),
    makeComic('b1', '海贼王(1)', { source: '本地导入', description: undefined }),
  ]
  const items = groupComicShelf(books)
  assert.equal(items.length, 2)
  const aot = items.find(i => i.cardBook.title === '进击的巨人')
  assert.ok(aot)
  assert.deepEqual(aot.chapters.map(c => c.book.id), ['u1', 'u2', 'u10'])
  const op = items.find(i => i.cardBook.title === '海贼王')
  assert.ok(op)
  assert.deepEqual(op.chapters.map(c => c.book.id), ['b1', 'b2'])
})

test('manual merge, manual reorder, and detach keep download key intact', () => {
  const a = makeComic('a', '毫不相干标题甲', { source: '本地导入', description: undefined })
  const b = makeComic('b', '完全不同名字乙', { source: '本地导入', description: undefined })
  const c = makeComic('c', '第三本丙', { source: '漫画源下载', description: 'jm · 900 · ch9' })

  a.description = setChapterOrderTag(setManualSeriesTag(a.description, '我的合集'), 2)
  b.description = setChapterOrderTag(setManualSeriesTag(b.description, '我的合集'), 1)
  c.description = setChapterOrderTag(setManualSeriesTag(c.description, '我的合集'), 3)

  assert.equal(matchesChapterKey(c.description, 'jm', '900', 'ch9'), true, '手动合集和排序不破坏已下载章节匹配')

  const merged = groupComicShelf([a, b, c])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].cardBook.title, '我的合集')
  assert.deepEqual(merged[0].chapters.map(x => x.book.id), ['b', 'a', 'c'])

  // 移出单章
  c.description = setManualSeriesTag(c.description, null)
  const afterDetach = groupComicShelf([a, b, c])
  assert.equal(afterDetach.length, 2)
  assert.equal(afterDetach.find(i => i.key === 'c')?.isSeries, false)
})

test('parseChineseNumber handles non-leading bare 十 (一百十 / 一千零十)', () => {
  assert.equal(parseChineseNumber('十'), 10)
  assert.equal(parseChineseNumber('一百十'), 110)
  assert.equal(parseChineseNumber('一千零十'), 1010)
})

test('mixed explicitOrder and local sortKey chapters keep strict weak ordering across permutations', () => {
  const a = makeComic('a', '混排作品 - 第10话', {
    description: chapterDescription('jm', '777', 'ch1', 1),
  })
  const b = makeComic('b', '混排作品 - 第5话', {
    source: '本地导入',
    description: setManualSeriesTag(undefined, '混排作品'),
  })
  const c = makeComic('c', '混排作品 - 第1话', {
    description: chapterDescription('jm', '777', 'ch2', 2),
  })
  // 显式指定为同一合集，验证不同输入排列结果完全一致（满足传递性）
  a.description = setManualSeriesTag(a.description, '混排作品')
  c.description = setManualSeriesTag(c.description, '混排作品')

  const p1 = groupComicShelf([a, b, c])[0].chapters.map(x => x.book.id)
  const p2 = groupComicShelf([c, b, a])[0].chapters.map(x => x.book.id)
  const p3 = groupComicShelf([b, c, a])[0].chapters.map(x => x.book.id)
  assert.deepEqual(p1, ['a', 'c', 'b'])
  assert.deepEqual(p2, p1)
  assert.deepEqual(p3, p1)
})
