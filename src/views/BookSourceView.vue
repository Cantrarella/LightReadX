<script lang="ts">
import { ref as vueRef } from 'vue'
import type { MergedSearchBook, BookSourceEntry, ChapterItem } from '../services/legado/types'

/**
 * 模块级会话态：切到藏书/漫画/设置再切回「书源」页时保留当前搜书状态（含在途搜索不中断）、
 * 目录与正在读的章节，同时让组件正常卸载清理键盘/滚动监听，避免跨页误触发快捷键。
 */
const sharedSearchKey = vueRef('')
const sharedSearching = vueRef(false)
const sharedSearchError = vueRef('')
const sharedHasSearched = vueRef(false)
const sharedResults = vueRef<MergedSearchBook[]>([])
let sharedSearchSeq = 0

interface BookSourceSession {
  view: 'search' | 'detail' | 'reader'
  currentBook: MergedSearchBook | null
  selectedEntry: BookSourceEntry | null
  chapters: ChapterItem[]
  tocFilter: string
  tocReversed: boolean
  readingIndex: number
  readerTocReversed: boolean
  searchScrollTop: number
}

const savedSession: BookSourceSession = {
  view: 'search',
  currentBook: null,
  selectedEntry: null,
  chapters: [],
  tocFilter: '',
  tocReversed: false,
  readingIndex: -1,
  readerTocReversed: false,
  searchScrollTop: 0,
}
</script>

<script setup lang="ts">
/**
 * 书源搜书页（方案 B · 极简搜索居中 + 搜索后单列结果流 + 右侧滑出书源管理抽屉）。
 *
 * - 搜前：极简居中大搜索框 + 书源状态胶囊，零干扰；
 * - 搜后：顶部收敛搜索条 + 居中单列高可读图文结果流；
 * - 书源管理：右侧滑出抽屉（筛选 / 启停 / 批量检测 / 删除失效 / 导出 / 清空）+ 导入居中弹窗；
 * - 内置繁转简开关（复用项目内置 OpenCC t2cn），自动将繁体书源的书名、目录与正文转为简体。
 */
import { computed, nextTick, ref, onMounted, onBeforeUnmount, watch } from 'vue'
import AppModal from '../components/AppModal.vue'
import { useBookSourceStore, parseBookSourceJson } from '../stores/bookSource'
import { useBookSourceShelfStore, makeShelfBookId, type BookSourceShelfItem } from '../stores/bookSourceShelf'
import { useLibrary } from '../stores/library'
import { searchAllSourcesMerged, checkSource, htmlToReadableText } from '../services/legado/crawler'
import { getTocForEntry, getChapterCached, clearCachedBook } from '../services/legado/reader'
import { buildBookSourceEpubFromRange, type FetchEpubProgress } from '../services/legado/epubExport'
import { createInteractiveDuplicateHandler, importFiles } from '../services/importer'
import { loadZhConverter, type Convert } from '../services/zhConvert'
import { setImmersiveChrome } from '../services/windowChrome'
import { toast } from '../services/toast'
import { askConfirm, deleteConfirmOptions } from '../services/confirm'
import { t } from '../i18n'

const store = useBookSourceStore()
const shelfStore = useBookSourceShelfStore()
const library = useLibrary()

// ---------------------------------------------------------------------------
// 繁转简开关（持久化在 localStorage，默认开启，方便阅读繁体书源）
// ---------------------------------------------------------------------------
const T2S_KEY = 'lightread.bookSource.t2s.v1'
const t2sEnabled = ref<boolean>((() => {
  try {
    const saved = localStorage.getItem(T2S_KEY)
    return saved === null ? true : saved === '1'
  } catch {
    return true
  }
})())
const t2sConverter = ref<Convert | null>(null)

async function ensureT2sLoaded() {
  if (!t2sEnabled.value || t2sConverter.value) return
  try {
    t2sConverter.value = await loadZhConverter('t2s')
  } catch {
    /* 按需加载失败时保持原文显示 */
  }
}

watch(t2sEnabled, val => {
  try { localStorage.setItem(T2S_KEY, val ? '1' : '0') } catch { /* 忽略存储不可用 */ }
  if (val) void ensureT2sLoaded()
}, { immediate: true })

function displayZh(text?: string): string {
  if (!text) return ''
  if (!t2sEnabled.value || !t2sConverter.value) return text
  return t2sConverter.value(text)
}

// ---------------------------------------------------------------------------
// 视图状态：search → detail（选源/目录）→ reader（正文阅读 + 缓存）
// ---------------------------------------------------------------------------
type View = 'search' | 'detail' | 'reader'
const view = ref<View>(savedSession.view)

/** 递增令牌：每次异步操作前取一个，回写前校验是否仍是最新，避免过期请求覆盖新视图。 */
let requestSeq = 0
function nextToken(): number {
  return ++requestSeq
}

// ---------------------------------------------------------------------------
// 搜索（挂在模块级响应式状态上，切到其他页面再切回不会中断在途搜书）
// ---------------------------------------------------------------------------
const searchKey = sharedSearchKey
const searching = sharedSearching
const searchError = sharedSearchError
const hasSearched = sharedHasSearched
const results = sharedResults
const brokenCovers = ref<Set<string>>(new Set())

function markBrokenCover(url?: string) {
  if (!url) return
  const next = new Set(brokenCovers.value)
  next.add(url)
  brokenCovers.value = next
}

function validCover(url?: string): string {
  if (!url || brokenCovers.value.has(url)) return ''
  return url
}

function shortCoverTitle(name: string): string {
  const s = displayZh(name).trim()
  return s.length <= 10 ? s : s.slice(0, 10) + '…'
}

function cancelSearch() {
  sharedSearchSeq++
  searching.value = false
}

async function doSearch() {
  const key = searchKey.value.trim()
  if (!key) return
  if (store.enabledSources.length === 0) {
    toast(t('bookSource.noSource'), 'info')
    showManageDrawer.value = true
    return
  }
  const token = ++sharedSearchSeq
  searching.value = true
  hasSearched.value = true
  searchError.value = ''
  results.value = []
  savedSession.searchScrollTop = 0
  try {
    const merged = await searchAllSourcesMerged(store.enabledSources.map(r => r.source), key)
    if (token !== sharedSearchSeq) return
    results.value = merged
    if (merged.length === 0) {
      toast(t('bookSource.searchEmpty'), 'info')
    }
  } catch (err) {
    if (token !== sharedSearchSeq) return
    searchError.value = String(err)
    toast(t('bookSource.searchError', { msg: String(err) }), 'error')
  } finally {
    if (token === sharedSearchSeq) searching.value = false
  }
}

function cancelInFlight() {
  nextToken()
  loadingToc.value = false
  loadingChapter.value = false
}

function resetSearchHome() {
  cancelSearch()
  cancelInFlight()
  hasSearched.value = false
  results.value = []
  searchError.value = ''
  readingIndex.value = -1
  chapterText.value = ''
  savedSession.searchScrollTop = 0
  view.value = 'search'
}

function openBookSourceShelf() {
  cancelInFlight()
  hasSearched.value = false
  readingIndex.value = -1
  chapterText.value = ''
  view.value = 'search'
  void nextTick(() => {
    const shelfEl = pageEl.value?.querySelector('.bs-shelf') as HTMLElement | null
    if (shelfEl) shelfEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
    else scrollReaderToTop()
  })
}

function openBook(book: MergedSearchBook) {
  // 记录离开搜索结果时的滚动位置，返回搜索列表时精确恢复
  if (view.value === 'search' && hasSearched.value) {
    const host = getScrollHost()
    savedSession.searchScrollTop = host ? host.scrollTop : window.scrollY
  }
  cancelInFlight()
  currentBook.value = book
  selectedEntry.value = book.primary
  tocFilter.value = ''
  tocReversed.value = false
  readingIndex.value = -1
  chapterText.value = ''
  readerTocFilter.value = ''
  readerTocReversed.value = false
  view.value = 'detail'
  void nextTick(() => scrollReaderToTop())
  loadToc()
}

// ---------------------------------------------------------------------------
// 详情 / 选源 / 目录
// ---------------------------------------------------------------------------
const currentBook = ref<MergedSearchBook | null>(savedSession.currentBook)
const selectedEntry = ref<BookSourceEntry | null>(savedSession.selectedEntry)
const chapters = ref<ChapterItem[]>(savedSession.chapters)
const detailTocGridEl = ref<HTMLElement | null>(null)
const loadingToc = ref(false)
const tocFilter = ref(savedSession.tocFilter)
const tocReversed = ref(savedSession.tocReversed)

const displayedChapters = computed(() => {
  const indexed = chapters.value.map((ch, index) => ({ ch, index }))
  const kw = tocFilter.value.trim().toLowerCase()
  const filtered = kw
    ? indexed.filter(item =>
      item.ch.name.toLowerCase().includes(kw) || displayZh(item.ch.name).toLowerCase().includes(kw),
    )
    : indexed
  return tocReversed.value ? [...filtered].reverse() : filtered
})

async function loadToc() {
  const entry = selectedEntry.value
  if (!entry) return
  const token = nextToken()
  loadingToc.value = true
  chapters.value = []
  try {
    const list = await getTocForEntry(entry)
    if (token !== requestSeq) return
    chapters.value = list
    void nextTick(() => {
      detailTocGridEl.value?.scrollTo({ top: 0 })
    })
    if (list.length === 0) {
      toast(t('bookSource.tocEmpty'), 'info')
    }
  } catch {
    if (token !== requestSeq) return
    toast(t('bookSource.tocEmpty'), 'error')
  } finally {
    if (token === requestSeq) loadingToc.value = false
  }
}

async function selectEntry(entry: BookSourceEntry) {
  selectedEntry.value = entry
  readingIndex.value = -1
  chapterText.value = ''
  if (currentBook.value && shelfStore.has(currentBook.value.name, currentBook.value.author)) {
    shelfStore.addOrUpdate({
      name: currentBook.value.name,
      author: currentBook.value.author,
      coverUrl: entry.coverUrl || currentBook.value.primary.coverUrl,
      intro: entry.intro || currentBook.value.primary.intro,
      lastChapter: entry.lastChapter || currentBook.value.primary.lastChapter,
      sourceUrl: entry.source.bookSourceUrl,
      sourceName: entry.sourceName,
      bookUrl: entry.bookUrl,
    })
  }
  await loadToc()
}

// ---------------------------------------------------------------------------
// 书源追更书架（秒加入 / 自动续读 / 刷新目录）+ 打包 EPUB 保存到「藏书」
// ---------------------------------------------------------------------------
const currentShelfItem = computed(() =>
  currentBook.value ? shelfStore.findById(makeShelfBookId(currentBook.value.name, currentBook.value.author)) : undefined,
)
const isInShelf = computed(() => !!currentShelfItem.value)

function toggleCurrentShelf() {
  const book = currentBook.value
  const entry = selectedEntry.value
  if (!book || !entry) return
  if (isInShelf.value && currentShelfItem.value) {
    shelfStore.remove(currentShelfItem.value.id)
    toast('已移出追更书架', 'info')
    return
  }
  const idx = readingIndex.value >= 0 ? readingIndex.value : 0
  shelfStore.addOrUpdate({
    name: book.name,
    author: book.author,
    coverUrl: entry.coverUrl || book.primary.coverUrl,
    intro: entry.intro || book.primary.intro,
    lastChapter: entry.lastChapter || book.primary.lastChapter,
    sourceUrl: entry.source.bookSourceUrl,
    sourceName: entry.sourceName,
    bookUrl: entry.bookUrl,
    readingIndex: idx,
    readingChapterName: chapters.value[idx]?.name,
    totalChapters: chapters.value.length || undefined,
  })
  toast('已加入追更书架', 'success')
}

function openShelfBook(item: BookSourceShelfItem) {
  const rec = store.records.find(r => r.source.bookSourceUrl === item.sourceUrl)
    ?? store.records.find(r => r.source.bookSourceName === item.sourceName)
  if (!rec) {
    toast(`未找到对应书源「${item.sourceName}」，请先在书源管理中导入`, 'error')
    return
  }
  const entry: BookSourceEntry = {
    sourceName: rec.source.bookSourceName,
    source: rec.source,
    bookUrl: item.bookUrl,
    intro: item.intro,
    coverUrl: item.coverUrl,
    lastChapter: item.lastChapter,
  }
  const merged: MergedSearchBook = {
    name: item.name,
    author: item.author,
    sources: [entry],
    primary: entry,
  }
  cancelInFlight()
  currentBook.value = merged
  selectedEntry.value = entry
  tocFilter.value = ''
  tocReversed.value = false
  readingIndex.value = item.readingIndex
  chapterText.value = ''
  readerTocFilter.value = ''
  readerTocReversed.value = false
  view.value = 'detail'
  void loadToc()
}

function removeShelfBook(item: BookSourceShelfItem) {
  shelfStore.remove(item.id)
  toast('已移出追更书架', 'info')
}

function startOrContinueReading() {
  if (!chapters.value.length) return
  const savedIdx = currentShelfItem.value?.readingIndex ?? readingIndex.value
  const target = savedIdx >= 0 && savedIdx < chapters.value.length ? savedIdx : 0
  void openChapter(target)
}

const showSaveEpubModal = ref(false)
const saveRangeMode = ref<'all' | 'custom'>('all')
const saveStartChapter = ref(1)
const saveEndChapter = ref(1)
const savingEpub = ref(false)
const saveProgress = ref<FetchEpubProgress>({ done: 0, total: 0, failed: 0, currentTitle: '' })
let saveAbortCtrl: AbortController | null = null

function openSaveEpubModal() {
  if (!chapters.value.length) {
    toast('目录尚未加载，请稍候', 'info')
    return
  }
  saveRangeMode.value = 'all'
  saveStartChapter.value = 1
  saveEndChapter.value = chapters.value.length
  saveProgress.value = { done: 0, total: chapters.value.length, failed: 0, currentTitle: '' }
  showSaveEpubModal.value = true
}

function closeSaveEpubModal() {
  if (savingEpub.value) {
    saveAbortCtrl?.abort()
  }
  showSaveEpubModal.value = false
}

async function startSaveToLibrary() {
  const book = currentBook.value
  const entry = selectedEntry.value
  if (!book || !entry || !chapters.value.length || savingEpub.value) return

  const maxIdx = chapters.value.length
  const start = saveRangeMode.value === 'all'
    ? 0
    : Math.max(0, Math.min((Math.floor(saveStartChapter.value) || 1) - 1, maxIdx - 1))
  const end = saveRangeMode.value === 'all'
    ? maxIdx - 1
    : Math.max(start, Math.min((Math.floor(saveEndChapter.value) || maxIdx) - 1, maxIdx - 1))

  const ctrl = new AbortController()
  saveAbortCtrl = ctrl
  savingEpub.value = true
  saveProgress.value = { done: 0, total: end - start + 1, failed: 0, currentTitle: '' }

  try {
    const res = await buildBookSourceEpubFromRange({
      entry,
      bookName: book.name,
      author: book.author,
      intro: entry.intro || book.primary.intro,
      coverUrl: entry.coverUrl || book.primary.coverUrl,
      chapters: chapters.value,
      startIndex: start,
      endIndex: end,
      concurrency: 3,
      transformText: displayZh,
      signal: ctrl.signal,
      onProgress: p => { saveProgress.value = p },
    })

    const file = new File([res.epub], res.fileName, { type: 'application/epub+zip' })
    const importResults = await importFiles(
      [file],
      `书源 · ${entry.sourceName}`,
      undefined,
      undefined,
      { onDuplicate: createInteractiveDuplicateHandler(1) },
    )
    const first = importResults[0]
    if (!first?.ok) {
      toast(first?.error || '保存到藏书失败', 'error')
      return
    }
    await library.refresh()
    showSaveEpubModal.value = false
    const msg = res.failed > 0
      ? `已保存到藏书（成功 ${res.succeeded}/${res.total} 章，${res.failed} 章抓取失败）`
      : `已保存到藏书（共 ${res.total} 章）`
    toast(msg, 'success')
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      toast('已取消保存', 'info')
    } else {
      toast(`保存失败：${err?.message ?? String(err)}`, 'error')
    }
  } finally {
    savingEpub.value = false
    if (saveAbortCtrl === ctrl) saveAbortCtrl = null
  }
}

const clearingCache = ref(false)

async function clearCurrentBookCache() {
  const entry = selectedEntry.value
  const book = currentBook.value
  if (!entry || !book || clearingCache.value) return
  const confirmed = await askConfirm(
    t('bookSource.clearBookCacheConfirm', { name: displayZh(book.name), source: entry.sourceName }),
    deleteConfirmOptions(t('bookSource.clearBookCache')),
  )
  if (!confirmed) return

  clearingCache.value = true
  try {
    await clearCachedBook(entry.source, book.name, book.author)
    toast(t('bookSource.bookCacheCleared'), 'success')
  } catch (err) {
    toast(t('bookSource.bookCacheClearFailed', { msg: String(err) }), 'error')
  } finally {
    clearingCache.value = false
  }
}

function backToSearch() {
  cancelInFlight()
  view.value = 'search'
  if (hasSearched.value && savedSession.searchScrollTop > 0) {
    const top = savedSession.searchScrollTop
    void nextTick(() => {
      const host = getScrollHost()
      if (host) host.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
      else window.scrollTo({ top, behavior: 'instant' as ScrollBehavior })
    })
  }
}

// ---------------------------------------------------------------------------
// 阅读器（主题 / 字体 / 字号 / 行距 / 版心 + 真实滚动容器进度 + 目录搜索 + 重抓）
// ---------------------------------------------------------------------------
type ReaderTheme = 'paper' | 'warm' | 'sepia' | 'night'
type ReaderFont = 'sans' | 'serif' | 'kai'
type ReaderWidth = 'narrow' | 'medium' | 'wide'

interface ReaderPrefs {
  theme: ReaderTheme
  font: ReaderFont
  fontSize: number
  lineHeight: number
  width: ReaderWidth
}

const READER_PREFS_KEY = 'lightread.bookSource.readerPrefs.v1'
const DEFAULT_READER_PREFS: ReaderPrefs = {
  theme: 'paper',
  font: 'sans',
  fontSize: 18,
  lineHeight: 1.9,
  width: 'medium',
}

function loadReaderPrefs(): ReaderPrefs {
  try {
    const raw = localStorage.getItem(READER_PREFS_KEY)
    if (!raw) return { ...DEFAULT_READER_PREFS }
    const p = JSON.parse(raw) as Partial<ReaderPrefs>
    const theme: ReaderTheme = p.theme === 'paper' || p.theme === 'warm' || p.theme === 'sepia' || p.theme === 'night'
      ? p.theme : DEFAULT_READER_PREFS.theme
    const font: ReaderFont = p.font === 'sans' || p.font === 'serif' || p.font === 'kai'
      ? p.font : DEFAULT_READER_PREFS.font
    const width: ReaderWidth = p.width === 'narrow' || p.width === 'medium' || p.width === 'wide'
      ? p.width : DEFAULT_READER_PREFS.width
    const fontSize = typeof p.fontSize === 'number' && p.fontSize >= 14 && p.fontSize <= 28
      ? Math.round(p.fontSize) : DEFAULT_READER_PREFS.fontSize
    const lineHeight = typeof p.lineHeight === 'number' && p.lineHeight >= 1.5 && p.lineHeight <= 2.4
      ? Math.round(p.lineHeight * 10) / 10 : DEFAULT_READER_PREFS.lineHeight
    return { theme, font, fontSize, lineHeight, width }
  } catch {
    return { ...DEFAULT_READER_PREFS }
  }
}

const pageEl = ref<HTMLElement | null>(null)
const readerTocListEl = ref<HTMLElement | null>(null)
const readingIndex = ref(savedSession.readingIndex)
const chapterText = ref('')
const loadingChapter = ref(false)
const showToc = ref(false)
const showAppearance = ref(false)
const readerTocFilter = ref('')
const readerTocReversed = ref(savedSession.readerTocReversed)
const readProgress = ref(0)
const readerPrefs = ref<ReaderPrefs>(loadReaderPrefs())
let progressTimer: ReturnType<typeof setTimeout> | null = null

watch(readerPrefs, val => {
  try { localStorage.setItem(READER_PREFS_KEY, JSON.stringify(val)) } catch { /* 忽略存储不可用 */ }
}, { deep: true })

const READER_THEMES: Array<{ id: ReaderTheme; label: string; swatch: string; ink: string }> = [
  { id: 'paper', label: '纯白', swatch: '#ffffff', ink: '#1d1f23' },
  { id: 'warm', label: '护眼', swatch: '#f7f3ea', ink: '#2c261f' },
  { id: 'sepia', label: '羊皮', swatch: '#efe4cd', ink: '#382b1a' },
  { id: 'night', label: '夜间', swatch: '#181a1f', ink: '#d7dbe2' },
]

/** 阅读态同步沉浸壳（收起左侧亮白侧栏 + 顶部 Windows 标题栏与当前纸色无缝融合） */
function syncImmersiveChrome() {
  if (view.value === 'reader') {
    const th = READER_THEMES.find(item => item.id === readerPrefs.value.theme) ?? READER_THEMES[0]
    setImmersiveChrome(true, th.swatch, th.ink)
  } else {
    setImmersiveChrome(false)
  }
}

watch([view, () => readerPrefs.value.theme], syncImmersiveChrome, { immediate: true })

const READER_FONTS: Array<{ id: ReaderFont; label: string; stack: string }> = [
  { id: 'sans', label: '黑体', stack: 'var(--font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif)' },
  { id: 'serif', label: '宋体', stack: '"Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", "SimSun", Georgia, serif' },
  { id: 'kai', label: '楷体', stack: '"Kaiti SC", "STKaiti", "KaiTi", "FangSong", serif' },
]

const READER_WIDTHS: Array<{ id: ReaderWidth; label: string; px: string }> = [
  { id: 'narrow', label: '窄版', px: '680px' },
  { id: 'medium', label: '适中', px: '800px' },
  { id: 'wide', label: '宽版', px: '960px' },
]

const readerArticleStyle = computed(() => {
  const fontStack = READER_FONTS.find(f => f.id === readerPrefs.value.font)?.stack ?? READER_FONTS[0].stack
  const maxWidth = READER_WIDTHS.find(w => w.id === readerPrefs.value.width)?.px ?? '800px'
  return {
    fontSize: `${readerPrefs.value.fontSize}px`,
    lineHeight: String(readerPrefs.value.lineHeight),
    fontFamily: fontStack,
    '--reader-max-w': maxWidth,
  } as Record<string, string>
})

const renderedParagraphs = computed(() => {
  // 渲染层再兜底清洗一次 HTML 标签，确保旧版缓存里的 <p></p> 也能干净分段
  const cleaned = htmlToReadableText(chapterText.value)
  const raw = displayZh(cleaned)
  return raw.split(/\n+/).map(p => p.trim()).filter(Boolean)
})

const readerDisplayedChapters = computed(() => {
  const indexed = chapters.value.map((ch, index) => ({ ch, index }))
  const ordered = readerTocReversed.value ? [...indexed].reverse() : indexed
  const kw = readerTocFilter.value.trim().toLowerCase()
  if (!kw) return ordered
  return ordered.filter(item =>
    item.ch.name.toLowerCase().includes(kw) || displayZh(item.ch.name).toLowerCase().includes(kw),
  )
})

function getScrollHost(): HTMLElement | null {
  return (pageEl.value?.closest('.main') as HTMLElement | null) ?? null
}

function scrollReaderToTop() {
  const host = getScrollHost()
  if (host) {
    host.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  } else {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  }
  readProgress.value = 0
}

function updateReadProgress() {
  if (view.value !== 'reader') return
  const host = getScrollHost()
  if (host) {
    const max = host.scrollHeight - host.clientHeight
    readProgress.value = max <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((host.scrollTop / max) * 100)))
  } else {
    const docEl = document.documentElement
    const max = docEl.scrollHeight - window.innerHeight
    readProgress.value = max <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((window.scrollY / max) * 100)))
  }
}

let boundScrollHost: HTMLElement | Window | null = null
function bindScrollListener() {
  unbindScrollListener()
  const target: HTMLElement | Window = getScrollHost() ?? window
  target.addEventListener('scroll', updateReadProgress, { passive: true })
  boundScrollHost = target
}
function unbindScrollListener() {
  if (!boundScrollHost) return
  boundScrollHost.removeEventListener('scroll', updateReadProgress)
  boundScrollHost = null
}

function toggleToc() {
  showAppearance.value = false
  showToc.value = !showToc.value
  if (showToc.value) {
    void nextTick(() => {
      const active = readerTocListEl.value?.querySelector('.drawer-ch-item.active') as HTMLElement | null
      active?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
    })
  }
}
function closeToc() { showToc.value = false }
function toggleAppearance() {
  showToc.value = false
  showAppearance.value = !showAppearance.value
}
function closeAppearance() { showAppearance.value = false }
function jumpChapter(index: number) { closeToc(); void openChapter(index) }
function decFont() { if (readerPrefs.value.fontSize > 14) readerPrefs.value.fontSize-- }
function incFont() { if (readerPrefs.value.fontSize < 28) readerPrefs.value.fontSize++ }
function decLineHeight() {
  if (readerPrefs.value.lineHeight > 1.5) {
    readerPrefs.value.lineHeight = Math.round((readerPrefs.value.lineHeight - 0.1) * 10) / 10
  }
}
function incLineHeight() {
  if (readerPrefs.value.lineHeight < 2.4) {
    readerPrefs.value.lineHeight = Math.round((readerPrefs.value.lineHeight + 0.1) * 10) / 10
  }
}
function resetReaderPrefs() { readerPrefs.value = { ...DEFAULT_READER_PREFS } }

/** 后台静默预缓存下 2 章正文，消除翻章等待（串行节流、去重、切章/退出自动中止） */
const PREFETCH_AHEAD = 2
const PREFETCH_DELAY_MS = 350
const prefetchingUrls = new Set<string>()

async function prefetchUpcomingChapters(
  token: number,
  source: BookSourceEntry['source'],
  bookName: string,
  bookAuthor: string,
  currentIndex: number,
) {
  for (let offset = 1; offset <= PREFETCH_AHEAD; offset++) {
    const nextIdx = currentIndex + offset
    if (nextIdx >= chapters.value.length) break
    await new Promise<void>(resolve => setTimeout(resolve, PREFETCH_DELAY_MS))
    if (token !== requestSeq || view.value !== 'reader') return

    const chapter = chapters.value[nextIdx]
    if (!chapter?.url || prefetchingUrls.has(chapter.url)) continue
    prefetchingUrls.add(chapter.url)
    try {
      await getChapterCached(source, bookName, bookAuthor, chapter, false)
    } catch {
      // 预缓存失败静默忽略，不打扰当前阅读体验
    } finally {
      prefetchingUrls.delete(chapter.url)
    }
  }
}

async function openChapter(index: number, forceRefresh = false, preserveScroll = false) {
  const entry = selectedEntry.value
  const book = currentBook.value
  if (!entry || !book || index < 0 || index >= chapters.value.length) return
  readingIndex.value = index
  view.value = 'reader'
  showAppearance.value = false
  const token = nextToken()
  chapterText.value = ''
  loadingChapter.value = true
  try {
    const content = await getChapterCached(
      entry.source,
      book.name,
      book.author,
      chapters.value[index],
      forceRefresh,
    )
    if (token !== requestSeq) return
    chapterText.value = content.text
    shelfStore.updateProgress(book.name, book.author, index, chapters.value[index]?.name, chapters.value.length)
    void nextTick(() => {
      if (!preserveScroll) scrollReaderToTop()
      updateReadProgress()
    })
    if (forceRefresh) toast('已重新抓取本章', 'success')
    // 当前章就绪后，在后台静默预缓存后 2 章
    void prefetchUpcomingChapters(token, entry.source, book.name, book.author, index)
  } catch {
    if (token !== requestSeq) return
    toast(t('bookSource.chapterEmpty'), 'error')
    chapterText.value = ''
  } finally {
    if (token === requestSeq) loadingChapter.value = false
  }
}

function reloadCurrentChapter() {
  if (readingIndex.value < 0 || loadingChapter.value) return
  void openChapter(readingIndex.value, true)
}

function backToToc() {
  cancelInFlight()
  showToc.value = false
  showAppearance.value = false
  chapterText.value = ''
  view.value = 'detail'
}

function prevChapter() {
  if (readingIndex.value > 0) void openChapter(readingIndex.value - 1)
}

function nextChapter() {
  if (readingIndex.value < chapters.value.length - 1) void openChapter(readingIndex.value + 1)
}

// ---------------------------------------------------------------------------
// 书源管理抽屉 + 导入弹窗
// ---------------------------------------------------------------------------
const showManageDrawer = ref(false)
const showImportModal = ref(false)
const importMode = ref<'file' | 'url' | 'paste'>('file')
const importDragging = ref(false)
const importing = ref(false)

async function onDropImportFile(ev: DragEvent) {
  importDragging.value = false
  const file = ev.dataTransfer?.files?.[0]
  if (!file || importing.value) return
  importing.value = true
  try {
    const text = await file.text()
    if (text && doImport(text)) showImportModal.value = false
  } catch (err) {
    toast(t('bookSource.importFailed', { msg: String(err) }), 'error')
  } finally {
    importing.value = false
  }
}
const importText = ref('')
const importUrl = ref('')
const importingUrl = ref(false)
const sourceFilter = ref('')

/** 每个书源的检测结果，key 为书源 id */
const checkResults = ref<Record<string, { ok: boolean; message: string; count: number }>>({})
const checkingId = ref<string | null>(null)
const checkingAll = ref(false)

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function onKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Escape') {
    if (showImportModal.value) return
    if (showAppearance.value) { showAppearance.value = false; return }
    if (showManageDrawer.value) { showManageDrawer.value = false; return }
    if (showToc.value) { showToc.value = false }
    return
  }
  if (
    view.value === 'reader'
    && !showToc.value
    && !showAppearance.value
    && !showManageDrawer.value
    && !showImportModal.value
    && !isEditableTarget(ev.target)
    && !ev.ctrlKey && !ev.metaKey && !ev.altKey
  ) {
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault()
      prevChapter()
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault()
      nextChapter()
    }
  }
}

function saveSessionState() {
  savedSession.view = view.value
  savedSession.currentBook = currentBook.value
  savedSession.selectedEntry = selectedEntry.value
  savedSession.chapters = chapters.value
  savedSession.tocFilter = tocFilter.value
  savedSession.tocReversed = tocReversed.value
  savedSession.readingIndex = readingIndex.value
  savedSession.readerTocReversed = readerTocReversed.value
}

onMounted(() => {
  store.load()
  shelfStore.load()
  window.addEventListener('keydown', onKeydown)
  bindScrollListener()
  // 从其他页面切回阅读器时：从本地缓存秒恢复正文并保留 App.vue 还原的滚动位置，不常驻大文本在内存
  if (view.value === 'reader' && readingIndex.value >= 0 && currentBook.value && selectedEntry.value) {
    void openChapter(readingIndex.value, false, true)
    progressTimer = setTimeout(() => {
      progressTimer = null
      updateReadProgress()
    }, 320)
  }
})

onBeforeUnmount(() => {
  saveSessionState()
  setImmersiveChrome(false)
  // 取消在途异步回写、检测任务、保存任务、定时器、全局监听与正文大字符串引用，确保组件卸载后干净释放内存
  cancelInFlight()
  checkSeq++
  saveAbortCtrl?.abort()
  saveAbortCtrl = null
  if (progressTimer !== null) {
    clearTimeout(progressTimer)
    progressTimer = null
  }
  chapterText.value = ''
  window.removeEventListener('keydown', onKeydown)
  unbindScrollListener()
})

const hasSources = computed(() => store.count > 0)

const filteredSources = computed(() => {
  const kw = sourceFilter.value.trim().toLowerCase()
  if (!kw) return store.records
  return store.records.filter(r =>
    r.source.bookSourceName.toLowerCase().includes(kw)
    || r.source.bookSourceUrl.toLowerCase().includes(kw)
    || (r.source.bookSourceGroup ?? '').toLowerCase().includes(kw),
  )
})

function openImportModal(mode: 'file' | 'url' | 'paste' = 'file') {
  importMode.value = mode
  showImportModal.value = true
}

/** 解析直接链接或 Legado/阅读深链（如 legado://import/bookSource?src=https://...）中的真实书源 URL */
function extractSourceImportUrl(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/^https?:\/\/\S+$/i.test(s)) return s
  if (/^(?:legado|yuedu):\/\//i.test(s)) {
    try {
      const u = new URL(s)
      const src = u.searchParams.get('src')?.trim()
      if (src && /^https?:\/\//i.test(src)) return src
    } catch {
      const m = s.match(/[?&]src=([^&\s]+)/i)
      if (m) {
        try {
          const decoded = decodeURIComponent(m[1])
          if (/^https?:\/\//i.test(decoded)) return decoded
        } catch { /* 忽略 */ }
      }
    }
  }
  return null
}

async function fetchAndImportUrl(rawUrl: string): Promise<boolean> {
  const url = extractSourceImportUrl(rawUrl)
  if (!url) {
    toast(t('bookSource.importUrlFailed', { msg: '请输入有效的 http(s) 或 legado:// 书源链接' }), 'error')
    return false
  }
  if (importingUrl.value) return false
  importingUrl.value = true
  try {
    const { fetchRemote } = await import('../services/net')
    const res = await fetchRemote(url, undefined, { headers: { accept: 'application/json, text/plain, */*' } })
    const text = await res.text()
    if (!text.trim()) {
      toast(t('bookSource.importNothing'), 'info')
      return false
    }
    return doImport(text)
  } catch (err) {
    toast(t('bookSource.importUrlFailed', { msg: String(err) }), 'error')
    return false
  } finally {
    importingUrl.value = false
  }
}

async function importFromUrl() {
  const raw = importUrl.value.trim()
  if (!raw) return
  if (await fetchAndImportUrl(raw)) {
    importUrl.value = ''
    showImportModal.value = false
  }
}

async function importFile() {
  importing.value = true
  try {
    let text = ''
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      const { open } = await import('@tauri-apps/plugin-dialog')
      const selected = await open({ multiple: false, filters: [{ name: 'JSON', extensions: ['json', 'txt'] }] })
      if (!selected) return
      const { readTextFile } = await import('@tauri-apps/plugin-fs')
      text = await readTextFile(selected as string)
    } else {
      text = await new Promise<string>((resolve, reject) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.json,.txt,application/json'
        let settled = false
        const finish = (value: string) => {
          if (settled) return
          settled = true
          window.removeEventListener('focus', onFocus)
          resolve(value)
        }
        const onFocus = () => {
          setTimeout(() => {
            if (!input.files?.length) finish('')
          }, 300)
        }
        input.oncancel = () => finish('')
        input.onchange = () => {
          const file = input.files?.[0]
          if (!file) { finish(''); return }
          const reader = new FileReader()
          reader.onload = () => {
            settled = true
            window.removeEventListener('focus', onFocus)
            resolve(String(reader.result ?? ''))
          }
          reader.onerror = () => {
            settled = true
            window.removeEventListener('focus', onFocus)
            reject(new Error('读取文件失败'))
          }
          reader.readAsText(file)
        }
        window.addEventListener('focus', onFocus, { once: true })
        input.click()
      })
    }
    if (text && doImport(text)) {
      showImportModal.value = false
    }
  } catch (err) {
    toast(t('bookSource.importFailed', { msg: String(err) }), 'error')
  } finally {
    importing.value = false
  }
}

async function importPaste() {
  const text = importText.value.trim()
  if (!text) return
  // 若用户直接粘贴了 legado:// 导链或 http(s) 书源地址，自动转为网络拉取导入
  if (extractSourceImportUrl(text)) {
    if (await fetchAndImportUrl(text)) {
      importText.value = ''
      showImportModal.value = false
    }
    return
  }
  if (doImport(text)) {
    showImportModal.value = false
  }
}

async function clearSources() {
  if (!store.count) return
  const ok = await askConfirm(
    `确定清空全部 ${store.count} 个书源吗？清空后需重新导入。`,
    deleteConfirmOptions(t('bookSource.clearSources')),
  )
  if (!ok) return
  cancelSearch()
  cancelInFlight()
  checkSeq++
  checkingId.value = null
  checkingAll.value = false
  store.clearAll()
  results.value = []
  currentBook.value = null
  selectedEntry.value = null
  chapters.value = []
  readingIndex.value = -1
  chapterText.value = ''
  hasSearched.value = false
  savedSession.searchScrollTop = 0
  view.value = 'search'
  importText.value = ''
  checkResults.value = {}
  saveSessionState()
  toast(t('bookSource.cleared'), 'success')
}

function toggleSource(id: string) {
  store.toggleEnabled(id)
}

async function removeSource(id: string) {
  const rec = store.records.find(r => r.id === id)
  if (!rec) return
  const confirmed = await askConfirm(
    t('bookSource.deleteConfirm', { name: rec.source.bookSourceName }),
    deleteConfirmOptions(t('common.delete')),
  )
  if (!confirmed) return
  store.removeSource(id)
  delete checkResults.value[id]
  toast(t('bookSource.deleted'), 'success')
}

let checkSeq = 0

async function checkOne(id: string) {
  const rec = store.records.find(r => r.id === id)
  if (!rec || checkingId.value || checkingAll.value) return
  const seq = ++checkSeq
  checkingId.value = id
  try {
    const result = await checkSource(rec.source)
    if (seq !== checkSeq || !store.records.some(r => r.id === id)) return
    checkResults.value[id] = { ok: result.ok, message: result.message, count: result.count }
  } catch (err) {
    if (seq !== checkSeq || !store.records.some(r => r.id === id)) return
    checkResults.value[id] = { ok: false, message: String(err), count: 0 }
  } finally {
    if (seq === checkSeq) checkingId.value = null
  }
}

async function checkAll() {
  if (checkingAll.value || checkingId.value) return
  const seq = ++checkSeq
  checkingAll.value = true
  const list = store.records.filter(r => r.enabled)
  let cursor = 0
  const workers = Math.min(4, list.length)
  try {
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < list.length && seq === checkSeq) {
        const rec = list[cursor++]
        try {
          const result = await checkSource(rec.source)
          if (seq !== checkSeq || !store.records.some(r => r.id === rec.id)) continue
          checkResults.value[rec.id] = { ok: result.ok, message: result.message, count: result.count }
        } catch (err) {
          if (seq !== checkSeq || !store.records.some(r => r.id === rec.id)) continue
          checkResults.value[rec.id] = { ok: false, message: String(err), count: 0 }
        }
      }
    }))
  } finally {
    if (seq === checkSeq) checkingAll.value = false
  }
}

const failedSourceIds = computed(() =>
  store.records.filter(r => checkResults.value[r.id] && !checkResults.value[r.id].ok).map(r => r.id))

async function removeFailedSources() {
  const ids = failedSourceIds.value
  if (ids.length === 0) {
    toast(t('bookSource.noFailedSources'), 'info')
    return
  }
  const confirmed = await askConfirm(
    t('bookSource.deleteFailedConfirm', { count: ids.length }),
    deleteConfirmOptions(t('common.delete')),
  )
  if (!confirmed) return
  const removed = store.removeSources(ids)
  for (const id of ids) delete checkResults.value[id]
  toast(t('bookSource.deleteFailedDone', { count: removed }), 'success')
}

async function exportSources() {
  const list = store.records
  if (list.length === 0) {
    toast(t('bookSource.sourceListEmpty'), 'info')
    return
  }
  const json = store.exportSources()
  const blob = new Blob([json], { type: 'application/json' })
  const filename = `book-sources-${new Date().toISOString().slice(0, 10)}.json`

  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog')
      const { writeTextFile } = await import('@tauri-apps/plugin-fs')
      const path = await save({ defaultPath: filename, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (!path) return
      await writeTextFile(path, json)
      toast(t('bookSource.exported', { count: list.length }), 'success')
    } catch (err) {
      toast(t('bookSource.exportFailed', { msg: String(err) }), 'error')
    }
    return
  }

  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
  toast(t('bookSource.exported', { count: list.length }), 'success')
}

function doImport(text: string): boolean {
  try {
    const parsed = parseBookSourceJson(text)
    const n = store.importSources(parsed)
    if (n > 0) {
      toast(t('bookSource.imported', { count: n }), 'success')
      importText.value = ''
      return true
    } else {
      toast(t('bookSource.importNothing'), 'info')
      return false
    }
  } catch (err) {
    toast(t('bookSource.importInvalid', { msg: String(err) }), 'error')
    return false
  }
}
</script>

<template>
  <div
    ref="pageEl"
    class="bs-page"
    :class="{ 'is-reader': view === 'reader' }"
    :data-reader-theme="view === 'reader' ? readerPrefs.theme : undefined"
  >
    <!-- ================= 顶部吸顶栏（位置、字号、右侧窗口按钮留白与藏书/漫画页完全一致） ================= -->
    <header v-if="view !== 'reader'" class="toolbar">
      <div class="heading">
        <button v-if="view === 'detail'" type="button" class="btn btn-sm" @click="backToSearch">
          ← {{ t('bookSource.backToSearch') }}
        </button>
        <h1 v-else-if="!hasSearched">{{ t('bookSource.title') }}</h1>
        <h1 v-else class="heading-clickable" @click="resetSearchHome">{{ t('bookSource.title') }}</h1>
      </div>
      <div class="spacer" />
      <div class="toolbar-actions">
        <button
          v-if="shelfStore.sortedItems.length"
          type="button"
          class="btn"
          :class="{ 'is-active-pill': view === 'search' && !hasSearched }"
          @click="openBookSourceShelf"
        >
          追更书架
          <span class="count-chip">{{ shelfStore.sortedItems.length }}</span>
        </button>
        <button
          type="button"
          class="btn"
          :class="{ 'is-active-pill': t2sEnabled }"
          title="将繁体书源的书名、目录与正文自动转为简体"
          @click="t2sEnabled = !t2sEnabled"
        >
          繁→简 {{ t2sEnabled ? '开' : '关' }}
        </button>
        <button type="button" class="btn" @click="showManageDrawer = true">
          {{ t('bookSource.manageSources') }}
          <span v-if="store.count" class="count-chip">{{ store.enabledSources.length }}/{{ store.count }}</span>
        </button>
      </div>
    </header>

    <!-- ================= 视图 1：搜书 ================= -->
    <template v-if="view === 'search'">
      <!-- 搜前：极简居中搜索引擎首页 -->
      <section v-if="!hasSearched" class="search-home" :class="{ 'has-shelf': shelfStore.sortedItems.length > 0 }">
        <div class="search-home-inner">
          <h1 class="home-title">全源聚合搜书</h1>
          <p class="home-subtitle">{{ t('bookSource.searchHint') }}</p>

          <div class="home-search-box card">
            <svg class="search-ico" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path fill="currentColor" d="M10.5 3a7.5 7.5 0 1 0 4.55 13.46l3.75 3.75a1 1 0 0 0 1.4-1.42l-3.74-3.74A7.5 7.5 0 0 0 10.5 3zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z" />
            </svg>
            <input
              v-model="searchKey"
              type="search"
              class="home-search-input"
              :placeholder="t('bookSource.searchPlaceholder')"
              :aria-label="t('bookSource.searchPlaceholder')"
              @keyup.enter="doSearch"
            />
            <button
              type="button"
              class="btn btn-primary home-search-btn"
              :disabled="searching || !searchKey.trim()"
              @click="doSearch"
            >
              {{ searching ? t('bookSource.searching') : t('bookSource.searchBtn') }}
            </button>
          </div>

          <div class="home-pills">
            <button type="button" class="pill-btn" @click="showManageDrawer = true">
              {{ hasSources ? `已启用 ${store.enabledSources.length} / 共 ${store.count} 个书源` : t('bookSource.sourceBarNone') }}
            </button>
            <button type="button" class="pill-btn pill-primary" @click="openImportModal('file')">
              + 导入书源
            </button>
          </div>
        </div>

        <!-- 追更书架：独立宽容器（920px），避免被 620px 搜索栏锁死为双列 -->
        <div v-if="shelfStore.sortedItems.length" class="bs-shelf">
            <div class="bs-shelf-head">
              <span class="bs-shelf-title">追更书架</span>
              <span class="count-chip">{{ shelfStore.sortedItems.length }}</span>
            </div>
            <div class="bs-shelf-grid">
              <div
                v-for="item in shelfStore.sortedItems"
                :key="item.id"
                class="bs-shelf-card card"
                role="button"
                tabindex="0"
                @click="openShelfBook(item)"
                @keydown.enter="openShelfBook(item)"
              >
                <div class="bs-shelf-cover">
                  <img
                    v-if="validCover(item.coverUrl)"
                    :src="item.coverUrl"
                    alt=""
                    loading="lazy"
                    decoding="async"
                    referrerpolicy="no-referrer"
                    @error="markBrokenCover(item.coverUrl)"
                  />
                  <span v-else class="book-cover-fallback">{{ shortCoverTitle(item.name) }}</span>
                </div>
                <div class="bs-shelf-info">
                  <div class="bs-shelf-name" :title="displayZh(item.name)">{{ displayZh(item.name) }}</div>
                  <div class="bs-shelf-meta">
                    {{ displayZh(item.author) || '未知作者' }} · {{ item.sourceName }}
                  </div>
                  <div class="bs-shelf-progress">
                    {{ item.readingChapterName ? `读至：${displayZh(item.readingChapterName)}` : `第 ${item.readingIndex + 1} 章` }}
                  </div>
                </div>
                <button
                  type="button"
                  class="bs-shelf-del"
                  title="移出追更书架"
                  aria-label="移出追更书架"
                  @click.stop="removeShelfBook(item)"
                >
                  ×
                </button>
              </div>
            </div>
          </div>
      </section>

      <!-- 搜后：顶部收敛搜索条 + 居中单列高可读结果流 -->
      <section v-else class="search-stream">
        <div class="stream-search-bar card">
          <svg class="search-ico" viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
            <path fill="currentColor" d="M10.5 3a7.5 7.5 0 1 0 4.55 13.46l3.75 3.75a1 1 0 0 0 1.4-1.42l-3.74-3.74A7.5 7.5 0 0 0 10.5 3zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11z" />
          </svg>
          <input
            v-model="searchKey"
            type="search"
            class="stream-search-input"
            :placeholder="t('bookSource.searchPlaceholder')"
            :aria-label="t('bookSource.searchPlaceholder')"
            @keyup.enter="doSearch"
          />
          <button
            type="button"
            class="btn btn-primary btn-sm"
            :disabled="searching || !searchKey.trim()"
            @click="doSearch"
          >
            {{ searching ? t('bookSource.searching') : t('bookSource.searchBtn') }}
          </button>
        </div>

        <div v-if="searchError" class="empty-card card is-error">
          <p class="empty-title">{{ searchError }}</p>
        </div>

        <div v-else-if="searching" class="empty-card card">
          <p class="empty-title">{{ t('bookSource.searching') }}</p>
          <p class="empty-desc">正在并发检索 {{ store.enabledSources.length }} 个已启用书源…</p>
        </div>

        <div v-else-if="results.length" class="result-list">
          <div class="result-summary">
            找到 <strong>{{ results.length }}</strong> 本匹配作品（点击查看简介、换源与目录）
          </div>
          <button
            v-for="(book, i) in results"
            :key="book.name + '|' + book.author + '|' + i"
            type="button"
            class="result-card card"
            @click="openBook(book)"
          >
            <div class="book-cover">
              <img
                v-if="validCover(book.primary.coverUrl)"
                :src="book.primary.coverUrl"
                alt=""
                loading="lazy"
                decoding="async"
                referrerpolicy="no-referrer"
                @error="markBrokenCover(book.primary.coverUrl)"
              />
              <span v-else class="book-cover-fallback">{{ shortCoverTitle(book.name) }}</span>
            </div>
            <div class="book-meta">
              <div class="book-head">
                <span class="book-name" :title="displayZh(book.name)">{{ displayZh(book.name) }}</span>
                <span class="src-badge">{{ t('bookSource.sourceBadge', { count: book.sources.length }) }}</span>
              </div>
              <div class="book-sub">
                <span>{{ displayZh(book.author) || '未知作者' }}</span>
                <span v-if="book.primary.lastChapter" class="book-last" :title="displayZh(book.primary.lastChapter)">
                  · 最新：{{ displayZh(book.primary.lastChapter) }}
                </span>
              </div>
              <p v-if="book.primary.intro" class="book-intro">{{ displayZh(book.primary.intro) }}</p>
            </div>
          </button>
        </div>

        <div v-else class="empty-card card">
          <p class="empty-title">{{ t('bookSource.searchEmpty') }}</p>
          <p class="empty-desc">试试换个关键词，或在右侧「书源管理」中检测并启用更多书源。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-sm" @click="showManageDrawer = true">打开书源管理</button>
          </div>
        </div>
      </section>
    </template>

    <!-- ================= 视图 2：详情 / 换源 / 目录 ================= -->
    <template v-else-if="view === 'detail' && currentBook">
      <div class="detail-wrap">
        <section class="detail-hero card">
          <div class="detail-cover">
            <img
              v-if="validCover(selectedEntry?.coverUrl || currentBook.primary.coverUrl)"
              :src="selectedEntry?.coverUrl || currentBook.primary.coverUrl"
              alt=""
              decoding="async"
              referrerpolicy="no-referrer"
              @error="markBrokenCover(selectedEntry?.coverUrl || currentBook.primary.coverUrl)"
            />
            <span v-else class="book-cover-fallback">{{ shortCoverTitle(currentBook.name) }}</span>
          </div>
          <div class="detail-info">
            <h1 class="detail-title">{{ displayZh(currentBook.name) }}</h1>
            <div class="detail-sub">
              <span>{{ displayZh(currentBook.author) || '未知作者' }}</span>
              <span v-if="selectedEntry">· 当前源：{{ selectedEntry.sourceName }}</span>
              <span v-if="chapters.length">· {{ t('bookSource.chapterCount', { count: chapters.length }) }}</span>
            </div>
            <p v-if="selectedEntry?.intro || currentBook.primary.intro" class="detail-intro">
              {{ displayZh(selectedEntry?.intro || currentBook.primary.intro) }}
            </p>
            <div class="detail-actions">
              <button
                type="button"
                class="btn btn-sm btn-primary"
                :disabled="!chapters.length"
                @click="startOrContinueReading"
              >
                {{ (currentShelfItem && currentShelfItem.readingIndex > 0) || readingIndex > 0 ? '继续阅读' : '开始阅读' }}
              </button>
              <button
                type="button"
                class="btn btn-sm"
                :class="{ 'is-active-pill': isInShelf }"
                @click="toggleCurrentShelf"
              >
                {{ isInShelf ? '已在追更书架' : '+ 加入追更书架' }}
              </button>
              <button
                type="button"
                class="btn btn-sm"
                :disabled="!chapters.length || loadingToc"
                @click="openSaveEpubModal"
              >
                保存 EPUB 到藏书
              </button>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                :disabled="loadingToc"
                @click="loadToc"
              >
                {{ loadingToc ? '刷新中…' : '刷新目录' }}
              </button>
            </div>
            <div v-if="currentBook.sources.length > 1" class="detail-sources">
              <span class="detail-sources-label">{{ t('bookSource.selectSource') }}</span>
              <div class="source-chips">
                <button
                  v-for="(s, i) in currentBook.sources"
                  :key="s.sourceName + i"
                  type="button"
                  class="chip"
                  :class="{ active: selectedEntry === s }"
                  @click="selectEntry(s)"
                >
                  {{ s.sourceName }}
                </button>
              </div>
            </div>
          </div>
        </section>

        <section class="toc-card card">
          <div class="toc-head">
            <h2 class="card-title">
              {{ t('bookSource.chapters') }}
              <span v-if="chapters.length" class="count-chip">{{ chapters.length }}</span>
            </h2>
            <div class="toc-tools">
              <input
                v-if="chapters.length > 10"
                v-model="tocFilter"
                type="search"
                class="toc-filter-input"
                placeholder="筛选章节名"
                aria-label="筛选章节名"
              />
              <button
                v-if="chapters.length > 1"
                type="button"
                class="btn btn-sm"
                @click="tocReversed = !tocReversed"
              >
                {{ tocReversed ? '正序' : '倒序' }}
              </button>
              <button type="button" class="btn btn-sm" :disabled="clearingCache" @click="clearCurrentBookCache">
                {{ clearingCache ? t('bookSource.clearingBookCache') : t('bookSource.clearBookCache') }}
              </button>
            </div>
          </div>

          <div v-if="loadingToc" class="empty-inline">{{ t('bookSource.loadingToc') }}</div>
          <div v-else-if="!chapters.length" class="empty-inline">{{ t('bookSource.tocEmpty') }}</div>
          <div v-else-if="!displayedChapters.length" class="empty-inline">没有匹配的章节</div>
          <div v-else ref="detailTocGridEl" class="chapter-grid">
            <button
              v-for="item in displayedChapters"
              :key="item.ch.url + item.index"
              type="button"
              class="chapter-item"
              :class="{ active: item.index === readingIndex }"
              @click="openChapter(item.index)"
            >
              <span class="ch-idx">{{ item.index + 1 }}</span>
              <span class="ch-name" :title="displayZh(item.ch.name)">{{ displayZh(item.ch.name) }}</span>
            </button>
          </div>
        </section>
      </div>
    </template>

    <!-- ================= 视图 3：在线阅读器 ================= -->
    <template v-else-if="view === 'reader' && currentBook && readingIndex >= 0">
      <div class="reader-shell" :style="readerArticleStyle">
        <header class="reader-bar">
          <div class="reader-bar-left">
            <button type="button" class="reader-btn" @click="backToToc">← {{ t('bookSource.readerBack') }}</button>
            <div class="reader-meta">
              <span class="reader-book-name" :title="displayZh(currentBook.name)">{{ displayZh(currentBook.name) }}</span>
              <span class="reader-title" :title="displayZh(chapters[readingIndex]?.name)">
                {{ displayZh(chapters[readingIndex]?.name) }}
              </span>
            </div>
          </div>
          <div class="reader-bar-right">
            <button
              type="button"
              class="reader-btn"
              :class="{ 'is-on': t2sEnabled }"
              title="切换繁体转简体"
              @click="t2sEnabled = !t2sEnabled"
            >
              {{ t2sEnabled ? '简' : '原' }}
            </button>
            <button
              type="button"
              class="reader-btn"
              :disabled="loadingChapter"
              title="绕过缓存重新抓取本章正文"
              @click="reloadCurrentChapter"
            >
              重抓
            </button>
            <button
              type="button"
              class="reader-btn"
              :class="{ 'is-on': showAppearance }"
              @click="toggleAppearance"
            >
              外观
            </button>
            <button
              type="button"
              class="reader-btn"
              :class="{ 'is-on': showToc }"
              @click="toggleToc"
            >
              {{ t('bookSource.chapters') }}
            </button>
          </div>
          <div class="reader-progress-track" aria-hidden="true">
            <div class="reader-progress-fill" :style="{ width: readProgress + '%' }" />
          </div>
        </header>

        <main class="reader-body">
          <div v-if="loadingChapter" class="reader-state">
            <div class="reader-spinner" aria-hidden="true" />
            <span>{{ t('bookSource.loadingChapter') }}</span>
          </div>

          <article v-else-if="renderedParagraphs.length" class="reader-paper">
            <header class="reader-paper-head">
              <div class="reader-paper-kicker">
                <span>{{ displayZh(currentBook.name) }}</span>
                <span v-if="selectedEntry">· {{ selectedEntry.sourceName }}</span>
                <span>· 第 {{ readingIndex + 1 }} / {{ chapters.length }} 章</span>
              </div>
              <h1 class="reader-chapter-heading">{{ displayZh(chapters[readingIndex]?.name) }}</h1>
            </header>
            <div class="reader-paragraphs">
              <p v-for="(para, pi) in renderedParagraphs" :key="pi">{{ para }}</p>
            </div>
          </article>

          <div v-else class="reader-state">
            <p>{{ t('bookSource.chapterEmpty') }}</p>
            <button type="button" class="reader-btn" @click="reloadCurrentChapter">重新抓取本章</button>
          </div>

          <footer class="reader-nav">
            <button
              type="button"
              class="reader-nav-btn"
              :disabled="readingIndex <= 0"
              @click="prevChapter"
            >
              <span class="nav-dir">← {{ t('bookSource.prevChapter') }}</span>
              <span v-if="readingIndex > 0" class="nav-ch-title">{{ displayZh(chapters[readingIndex - 1]?.name) }}</span>
            </button>
            <span class="reader-progress-label">{{ readingIndex + 1 }} / {{ chapters.length }} · {{ readProgress }}%</span>
            <button
              type="button"
              class="reader-nav-btn is-next"
              :disabled="readingIndex >= chapters.length - 1"
              @click="nextChapter"
            >
              <span class="nav-dir">{{ t('bookSource.nextChapter') }} →</span>
              <span v-if="readingIndex < chapters.length - 1" class="nav-ch-title">{{ displayZh(chapters[readingIndex + 1]?.name) }}</span>
            </button>
          </footer>
        </main>
      </div>

      <!-- 阅读器外观弹出面板（Teleport 到 body，对称进退场动画 + 零遮挡） -->
      <Teleport to="body">
        <Transition name="fade-mask">
          <div v-if="showAppearance" class="popover-mask" @click="closeAppearance" />
        </Transition>
        <Transition name="pop-panel">
          <section
            v-if="showAppearance"
            class="appearance-popover"
            :data-reader-theme="readerPrefs.theme"
            role="dialog"
            aria-label="阅读外观设置"
          >
          <div class="ap-head">
            <span>阅读外观</span>
            <button type="button" class="ap-reset" @click="resetReaderPrefs">恢复默认</button>
          </div>

          <div class="ap-group">
            <span class="ap-label">纸张主题</span>
            <div class="ap-themes">
              <button
                v-for="th in READER_THEMES"
                :key="th.id"
                type="button"
                class="ap-theme-btn"
                :class="{ active: readerPrefs.theme === th.id }"
                :style="{ background: th.swatch, color: th.ink }"
                @click="readerPrefs.theme = th.id"
              >
                {{ th.label }}
              </button>
            </div>
          </div>

          <div class="ap-group">
            <span class="ap-label">字体</span>
            <div class="ap-seg">
              <button
                v-for="f in READER_FONTS"
                :key="f.id"
                type="button"
                :class="{ active: readerPrefs.font === f.id }"
                @click="readerPrefs.font = f.id"
              >
                {{ f.label }}
              </button>
            </div>
          </div>

          <div class="ap-group ap-row">
            <span class="ap-label">字号</span>
            <div class="ap-stepper">
              <button type="button" :disabled="readerPrefs.fontSize <= 14" @click="decFont">A−</button>
              <span>{{ readerPrefs.fontSize }}px</span>
              <button type="button" :disabled="readerPrefs.fontSize >= 28" @click="incFont">A+</button>
            </div>
          </div>

          <div class="ap-group ap-row">
            <span class="ap-label">行距</span>
            <div class="ap-stepper">
              <button type="button" :disabled="readerPrefs.lineHeight <= 1.5" @click="decLineHeight">−</button>
              <span>{{ readerPrefs.lineHeight.toFixed(1) }}</span>
              <button type="button" :disabled="readerPrefs.lineHeight >= 2.4" @click="incLineHeight">+</button>
            </div>
          </div>

          <div class="ap-group">
            <span class="ap-label">版心宽度</span>
            <div class="ap-seg">
              <button
                v-for="w in READER_WIDTHS"
                :key="w.id"
                type="button"
                :class="{ active: readerPrefs.width === w.id }"
                @click="readerPrefs.width = w.id"
              >
                {{ w.label }}
              </button>
            </div>
          </div>
        </section>
        </Transition>
      </Teleport>

      <!-- 阅读器目录抽屉（Teleport 到 body，对称右侧滑入滑出） -->
      <Teleport to="body">
        <Transition name="fade-mask">
          <div v-if="showToc" class="drawer-mask" @click="closeToc" />
        </Transition>
        <Transition name="drawer-right">
          <aside
            v-if="showToc"
            class="side-drawer reader-toc-drawer"
            :data-reader-theme="readerPrefs.theme"
            role="dialog"
            aria-modal="true"
            :aria-label="t('bookSource.chapters')"
          >
          <div class="drawer-head">
            <div class="drawer-head-title">
              <h3>{{ t('bookSource.chapters') }}</h3>
              <span class="drawer-head-sub">共 {{ chapters.length }} 章</span>
            </div>
            <button type="button" class="btn btn-sm btn-ghost" @click="closeToc">关闭</button>
          </div>
          <div class="drawer-toolbar">
            <div class="reader-toc-tools">
              <input
                v-model="readerTocFilter"
                type="search"
                class="drawer-filter-input"
                placeholder="筛选章节名"
                aria-label="筛选章节名"
              />
              <button
                v-if="chapters.length > 1"
                type="button"
                class="btn btn-sm"
                @click="readerTocReversed = !readerTocReversed"
              >
                {{ readerTocReversed ? '正序' : '倒序' }}
              </button>
            </div>
          </div>
          <div ref="readerTocListEl" class="drawer-list">
            <div v-if="!readerDisplayedChapters.length" class="empty-inline">没有匹配的章节</div>
            <button
              v-for="item in readerDisplayedChapters"
              :key="item.ch.url + item.index"
              type="button"
              class="drawer-ch-item"
              :class="{ active: item.index === readingIndex }"
              @click="jumpChapter(item.index)"
            >
              <span class="ch-idx">{{ item.index + 1 }}</span>
              <span class="ch-name">{{ displayZh(item.ch.name) }}</span>
            </button>
          </div>
        </aside>
        </Transition>
      </Teleport>
    </template>

    <!-- ================= 右侧滑出：书源管理抽屉 ================= -->
    <Teleport to="body">
      <Transition name="fade-mask">
        <div v-if="showManageDrawer" class="drawer-mask" @click="showManageDrawer = false" />
      </Transition>
      <Transition name="drawer-right">
        <aside v-if="showManageDrawer" class="side-drawer manage-drawer" role="dialog" aria-modal="true" :aria-label="t('bookSource.manageSources')">
        <div class="drawer-head">
          <div class="drawer-head-title">
            <h3>{{ t('bookSource.manageSources') }}</h3>
            <span class="drawer-head-sub">启用 {{ store.enabledSources.length }} / 共 {{ store.count }}</span>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" @click="showManageDrawer = false">关闭</button>
        </div>

        <div class="drawer-toolbar">
          <div class="drawer-actions-row">
            <button type="button" class="btn btn-sm btn-primary" @click="openImportModal('file')">+ 导入书源</button>
            <button type="button" class="btn btn-sm" :disabled="checkingAll || !store.enabledSources.length" @click="checkAll">
              {{ checkingAll ? t('bookSource.checkingAll') : t('bookSource.checkAll') }}
            </button>
            <button v-if="failedSourceIds.length" type="button" class="btn btn-sm btn-danger" @click="removeFailedSources">
              {{ t('bookSource.deleteFailed', { count: failedSourceIds.length }) }}
            </button>
            <button v-if="hasSources" type="button" class="btn btn-sm" @click="exportSources">{{ t('bookSource.export') }}</button>
            <button v-if="hasSources" type="button" class="btn btn-sm btn-ghost" @click="clearSources">{{ t('bookSource.clearSources') }}</button>
          </div>
          <input
            v-if="hasSources"
            v-model="sourceFilter"
            type="search"
            class="drawer-filter-input"
            placeholder="筛选书源名称 / 分组 / 网址"
            aria-label="筛选书源"
          />
        </div>

        <div class="drawer-list">
          <div v-if="!hasSources" class="empty-inline">{{ t('bookSource.sourceListEmpty') }}</div>
          <div v-else-if="!filteredSources.length" class="empty-inline">没有匹配「{{ sourceFilter }}」的书源</div>
          <div
            v-for="rec in filteredSources"
            :key="rec.id"
            class="source-row"
            :class="{ 'is-disabled': !rec.enabled }"
          >
            <div class="source-row-top">
              <span class="source-row-name" :title="rec.source.bookSourceName">{{ rec.source.bookSourceName }}</span>
              <span v-if="rec.source.bookSourceGroup" class="group-tag">{{ rec.source.bookSourceGroup }}</span>
              <span class="state-pill" :class="{ on: rec.enabled }">
                {{ rec.enabled ? t('bookSource.enabled') : t('bookSource.disabled') }}
              </span>
            </div>
            <div class="source-row-url" :title="rec.source.bookSourceUrl">{{ rec.source.bookSourceUrl }}</div>
            <div
              v-if="checkResults[rec.id]"
              class="source-row-check"
              :class="checkResults[rec.id].ok ? 'is-ok' : 'is-fail'"
            >
              {{ checkResults[rec.id].ok
                ? t('bookSource.checkOk', { count: checkResults[rec.id].count })
                : t('bookSource.checkFail', { msg: checkResults[rec.id].message }) }}
            </div>
            <div class="source-row-actions">
              <button type="button" class="btn btn-sm" @click="toggleSource(rec.id)">
                {{ rec.enabled ? t('bookSource.disable') : t('bookSource.enable') }}
              </button>
              <button type="button" class="btn btn-sm" :disabled="checkingId === rec.id" @click="checkOne(rec.id)">
                {{ checkingId === rec.id ? t('bookSource.checking') : t('bookSource.check') }}
              </button>
              <button type="button" class="btn btn-sm btn-ghost" @click="removeSource(rec.id)">
                {{ t('bookSource.delete') }}
              </button>
            </div>
          </div>
        </div>
      </aside>
      </Transition>
    </Teleport>

    <!-- ================= 导入书源居中弹窗 ================= -->
    <AppModal
      v-if="showImportModal"
      title="导入书源"
      description="支持 Legado（阅读 3.0）标准 JSON 书源（单个对象或数组）"
      @close="showImportModal = false"
    >
      <div class="import-dialog">
        <div class="import-tabs" role="tablist">
          <button type="button" role="tab" :aria-selected="importMode === 'file'" :class="{ active: importMode === 'file' }" @click="importMode = 'file'">
            本地文件
          </button>
          <button type="button" role="tab" :aria-selected="importMode === 'url'" :class="{ active: importMode === 'url' }" @click="importMode = 'url'">
            网络链接
          </button>
          <button type="button" role="tab" :aria-selected="importMode === 'paste'" :class="{ active: importMode === 'paste' }" @click="importMode = 'paste'">
            粘贴 JSON
          </button>
        </div>

        <div v-if="importMode === 'file'" class="import-body">
          <button
            type="button"
            class="import-dropzone"
            :class="{ 'is-drag': importDragging }"
            :disabled="importing"
            @click="importFile"
            @dragover.prevent="importDragging = true"
            @dragleave.prevent="importDragging = false"
            @drop.prevent="onDropImportFile"
          >
            <span class="import-drop-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 16V4m0 0-4 4m4-4 4 4" />
                <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
            </span>
            <span class="import-drop-title">{{ importing ? '正在读取并导入…' : '点击选择或拖拽书源文件到此处' }}</span>
            <span class="import-drop-sub">支持 .json、.txt 格式，自动识别并去重合并</span>
          </button>
        </div>

        <div v-else-if="importMode === 'url'" class="import-body">
          <label class="import-label" for="bs-import-url">书源订阅链接</label>
          <input
            id="bs-import-url"
            v-model="importUrl"
            type="url"
            class="import-field"
            :placeholder="t('bookSource.importUrlPlaceholder')"
            @keyup.enter="importFromUrl"
          />
          <p class="import-hint">粘贴指向 Legado JSON 书源的直链地址（支持单个或合集）。</p>
          <div class="import-footer">
            <button type="button" class="btn btn-sm" @click="showImportModal = false">{{ t('common.cancel') }}</button>
            <button type="button" class="btn btn-sm btn-primary" :disabled="importingUrl || !importUrl.trim()" @click="importFromUrl">
              {{ importingUrl ? t('bookSource.importingUrl') : '立即导入' }}
            </button>
          </div>
        </div>

        <div v-else class="import-body">
          <label class="import-label" for="bs-import-json">书源 JSON 内容</label>
          <textarea
            id="bs-import-json"
            v-model="importText"
            class="import-field import-textarea"
            :placeholder="t('bookSource.pastePlaceholder')"
            rows="6"
          />
          <div class="import-footer">
            <button type="button" class="btn btn-sm" @click="showImportModal = false">{{ t('common.cancel') }}</button>
            <button type="button" class="btn btn-sm btn-primary" :disabled="importing || importingUrl || !importText.trim()" @click="importPaste">
              {{ importingUrl ? t('bookSource.importingUrl') : t('bookSource.importPaste') }}
            </button>
          </div>
        </div>
      </div>
    </AppModal>

    <!-- ================= 居中弹窗：保存 EPUB 到藏书 ================= -->
    <AppModal
      v-if="showSaveEpubModal && currentBook"
      title="保存 EPUB 到藏书"
      :description="`${displayZh(currentBook.name)} · 共 ${chapters.length} 章`"
      @close="closeSaveEpubModal"
    >
      <div class="save-epub-dialog">
        <div class="import-tabs save-epub-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="saveRangeMode === 'all'"
            :class="{ active: saveRangeMode === 'all' }"
            :disabled="savingEpub"
            @click="saveRangeMode = 'all'"
          >
            全部章节（1–{{ chapters.length }}）
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="saveRangeMode === 'custom'"
            :class="{ active: saveRangeMode === 'custom' }"
            :disabled="savingEpub"
            @click="saveRangeMode = 'custom'"
          >
            指定区间
          </button>
        </div>

        <div v-if="saveRangeMode === 'custom'" class="save-range-row">
          <label class="save-range-field">
            <span>起始章</span>
            <input
              v-model.number="saveStartChapter"
              type="number"
              class="import-field"
              min="1"
              :max="chapters.length"
              :disabled="savingEpub"
            />
          </label>
          <span class="save-range-sep">至</span>
          <label class="save-range-field">
            <span>结束章</span>
            <input
              v-model.number="saveEndChapter"
              type="number"
              class="import-field"
              min="1"
              :max="chapters.length"
              :disabled="savingEpub"
            />
          </label>
        </div>

        <p class="import-hint">
          已缓存的章节直接复用，未缓存章节限速抓取后打包为标准 EPUB 自动加入「藏书」（支持离线阅读、划线笔记、听书与 WebDAV 同步）。{{ t2sEnabled ? '当前已开启繁→简，导出正文将自动转为简体。' : '' }}
        </p>

        <div v-if="savingEpub" class="save-progress">
          <div class="save-progress-head">
            <span>正在抓取 {{ saveProgress.done }} / {{ saveProgress.total }} 章</span>
            <span v-if="saveProgress.failed > 0" class="save-progress-fail">失败 {{ saveProgress.failed }} 章</span>
          </div>
          <div class="save-progress-track">
            <div
              class="save-progress-fill"
              :style="{ width: saveProgress.total ? `${Math.round((saveProgress.done / saveProgress.total) * 100)}%` : '0%' }"
            />
          </div>
          <div v-if="saveProgress.currentTitle" class="save-progress-cur">
            {{ saveProgress.currentTitle }}
          </div>
        </div>

        <div class="import-footer">
          <button type="button" class="btn btn-sm" @click="closeSaveEpubModal">
            {{ savingEpub ? '取消抓取' : t('common.cancel') }}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="savingEpub"
            @click="startSaveToLibrary"
          >
            {{ savingEpub ? '打包中…' : '开始保存到藏书' }}
          </button>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.bs-page {
  min-height: 100%;
  max-width: calc(var(--page-max) + 2 * var(--page-x));
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  padding: 0 var(--page-x) calc(var(--page-bottom) + var(--lr-safe-bottom));
}

.bs-page.is-reader {
  max-width: none;
  padding: 0;
  background: var(--r-bg);
  color: var(--r-text);
  transition: background-color 0.2s var(--ease), color 0.2s var(--ease);
}

/* ---- 阅读器 4 套一体化纸张主题色板（整页通体一色，无卡片外框） ---- */
[data-reader-theme="paper"] {
  --r-bg: #ffffff;
  --r-paper: #ffffff;
  --r-bar: rgba(255, 255, 255, 0.84);
  --r-text: #1d1f23;
  --r-muted: #6e7480;
  --r-border: rgba(15, 23, 42, 0.08);
  --r-btn-bg: rgba(15, 23, 42, 0.05);
  --r-btn-hover: rgba(15, 23, 42, 0.09);
  --r-accent: #0066cf;
  --r-accent-soft: rgba(0, 102, 207, 0.12);
}

[data-reader-theme="warm"] {
  --r-bg: #f7f3ea;
  --r-paper: #f7f3ea;
  --r-bar: rgba(247, 243, 234, 0.86);
  --r-text: #2c261f;
  --r-muted: #7b7060;
  --r-border: rgba(92, 74, 48, 0.11);
  --r-btn-bg: rgba(92, 74, 48, 0.06);
  --r-btn-hover: rgba(92, 74, 48, 0.12);
  --r-accent: #9a5b13;
  --r-accent-soft: rgba(154, 91, 19, 0.13);
}

[data-reader-theme="sepia"] {
  --r-bg: #efe4cd;
  --r-paper: #efe4cd;
  --r-bar: rgba(239, 228, 205, 0.88);
  --r-text: #382b1a;
  --r-muted: #7c684d;
  --r-border: rgba(90, 66, 36, 0.14);
  --r-btn-bg: rgba(90, 66, 36, 0.07);
  --r-btn-hover: rgba(90, 66, 36, 0.14);
  --r-accent: #8b4a10;
  --r-accent-soft: rgba(139, 74, 16, 0.15);
}

[data-reader-theme="night"] {
  --r-bg: #181a1f;
  --r-paper: #181a1f;
  --r-bar: rgba(24, 26, 31, 0.86);
  --r-text: #d7dbe2;
  --r-muted: #8a919e;
  --r-border: rgba(255, 255, 255, 0.08);
  --r-btn-bg: rgba(255, 255, 255, 0.07);
  --r-btn-hover: rgba(255, 255, 255, 0.13);
  --r-accent: #60a5fa;
  --r-accent-soft: rgba(96, 165, 250, 0.18);
}

/* ---- 顶部吸顶栏（对齐藏书页 / 漫画页） ---- */
.toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 calc(-1 * var(--page-x)) 18px;
  padding: calc(var(--page-top) + 20px) calc(var(--page-x) + var(--chrome-inset-right, 0px)) 12px var(--page-x);
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}

@media (prefers-reduced-transparency: reduce) {
  .toolbar {
    background: var(--bg);
  }
}

.heading {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.toolbar h1 {
  margin: 0;
  font-size: var(--page-title);
  font-weight: 700;
  letter-spacing: -0.01em;
  white-space: nowrap;
  color: var(--text);
}

.heading-clickable {
  cursor: pointer;
}

.heading-clickable:hover {
  color: var(--brand);
}

.spacer {
  flex: 1;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toolbar .btn {
  padding: 0 12px;
  font-size: var(--fs-sm);
}

.count-chip {
  display: inline-block;
  margin-left: 4px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.is-active-pill {
  border-color: var(--brand);
  color: var(--brand);
  background: var(--brand-soft);
}

/* ---- 搜前：极简居中搜索引擎首页 ---- */
.search-home {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px 0 88px;
}

.search-home.has-shelf {
  justify-content: flex-start;
  padding: 28px 0 48px;
}

.search-home-inner {
  width: 100%;
  max-width: 620px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}

.home-title {
  margin: 0;
  font-size: 28px;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.02em;
  color: var(--text);
}

.home-subtitle {
  margin: 0 0 8px;
  font-size: var(--fs-sm);
  color: var(--text-3);
}

.home-search-box {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 6px 6px 16px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
  transition: border-color var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}

.home-search-box:focus-within {
  border-color: var(--brand);
  box-shadow: var(--ring);
}

.search-ico {
  color: var(--text-3);
  flex-shrink: 0;
}

.home-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: var(--fs-md);
  padding: 8px 0;
  outline: none;
}

.home-search-btn {
  height: 38px;
  padding: 0 22px;
  border-radius: var(--radius);
  flex-shrink: 0;
}

.home-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}

.pill-btn {
  padding: 6px 14px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text-2);
  font-size: var(--fs-xs);
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}

.pill-btn:hover {
  border-color: var(--brand);
  color: var(--text);
}

.pill-primary {
  color: var(--brand);
  border-color: color-mix(in srgb, var(--brand) 35%, var(--border));
  background: var(--brand-soft);
}

/* ---- 搜后：居中单列高可读结果流 ---- */
.search-stream {
  width: 100%;
  max-width: 780px;
  margin: 6px auto 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.stream-search-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px 6px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border);
}

.stream-search-bar:focus-within {
  border-color: var(--brand);
  box-shadow: var(--ring);
}

.stream-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: var(--fs-base);
  padding: 6px 0;
  outline: none;
}

.result-summary {
  font-size: var(--fs-xs);
  color: var(--text-3);
  padding: 0 4px;
}

.result-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.result-card {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  padding: 16px;
  text-align: left;
  cursor: pointer;
  border: 1px solid var(--border);
  transition: border-color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}

.result-card:hover {
  border-color: var(--brand);
  transform: translateY(-1px);
  box-shadow: var(--shadow-sm);
}

.book-cover {
  width: 60px;
  height: 84px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  flex-shrink: 0;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
}

.book-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.book-cover-fallback {
  padding: 6px;
  font-size: 11px;
  line-height: 1.35;
  font-weight: var(--fw-semibold);
  color: var(--text-2);
  text-align: center;
  word-break: break-all;
}

.book-meta {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.book-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.book-name {
  font-size: var(--fs-md);
  font-weight: var(--fw-semibold);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.src-badge {
  flex-shrink: 0;
  font-size: var(--fs-xs);
  color: var(--brand);
  background: var(--brand-soft);
  border-radius: var(--radius-pill);
  padding: 1px 9px;
  white-space: nowrap;
}

.book-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fs-xs);
  color: var(--text-2);
  min-width: 0;
}

.book-last {
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.book-intro {
  margin: 2px 0 0;
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--text-3);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* ---- 空态 ---- */
.empty-card {
  padding: 44px 24px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.empty-card.is-error .empty-title {
  color: var(--danger);
}

.empty-title {
  margin: 0;
  font-size: var(--fs-md);
  font-weight: var(--fw-semibold);
  color: var(--text);
}

.empty-desc {
  margin: 0;
  font-size: var(--fs-sm);
  color: var(--text-3);
}

.empty-actions {
  margin-top: 8px;
}

.empty-inline {
  padding: 32px 12px;
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--text-3);
}

/* ---- 详情与 2 列目录 ---- */
.detail-wrap {
  width: 100%;
  max-width: 820px;
  margin: 4px auto 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.detail-hero {
  display: flex;
  gap: 20px;
  padding: 20px;
}

.detail-cover {
  width: 88px;
  height: 122px;
  border-radius: var(--radius);
  overflow: hidden;
  flex-shrink: 0;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
}

.detail-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.detail-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.detail-title {
  margin: 0;
  font-size: var(--fs-title);
  font-weight: var(--fw-semibold);
  color: var(--text);
}

.detail-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.detail-intro {
  margin: 2px 0 0;
  font-size: var(--fs-sm);
  line-height: 1.65;
  color: var(--text-2);
}

.detail-sources {
  margin-top: 4px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.detail-sources-label {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.source-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  padding: 4px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  font-size: var(--fs-xs);
  background: var(--bg);
  color: var(--text-2);
  cursor: pointer;
}

.chip.active {
  border-color: var(--brand);
  color: var(--brand);
  background: var(--brand-soft);
  font-weight: var(--fw-semibold);
}

.toc-card {
  padding: 18px 20px;
}

.toc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.card-title {
  margin: 0;
  font-size: var(--fs-md);
  font-weight: var(--fw-semibold);
  display: flex;
  align-items: center;
  gap: 6px;
}

.toc-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.toc-filter-input {
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: var(--fs-xs);
  width: 160px;
}

.chapter-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  max-height: 62vh;
  overflow-y: auto;
  padding-right: 4px;
}

.chapter-item {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: var(--fs-sm);
  cursor: pointer;
  min-width: 0;
}

.chapter-item:hover {
  background: var(--surface-2);
  border-color: var(--border);
}

.chapter-item.active {
  background: var(--brand-soft);
  border-color: var(--brand);
  color: var(--brand);
  font-weight: var(--fw-semibold);
}

.ch-idx {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-3);
  min-width: 24px;
  font-variant-numeric: tabular-nums;
}

.ch-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---- 在线阅读器（全沉浸无卡片一体化纸面 + 无边框毛玻璃轻顶栏） ---- */
.reader-shell {
  width: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.reader-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: calc(10px + var(--lr-safe-top)) calc(24px + var(--lr-safe-right)) 10px calc(24px + var(--lr-safe-left));
  background: var(--r-bar);
  -webkit-backdrop-filter: blur(24px) saturate(1.5);
  backdrop-filter: blur(24px) saturate(1.5);
  border-bottom: 1px solid var(--r-border);
}

.reader-bar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}

.reader-meta {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
}

.reader-book-name {
  flex-shrink: 0;
  max-width: 180px;
  font-size: var(--fs-xs);
  color: var(--r-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reader-title {
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  color: var(--r-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reader-bar-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.reader-btn {
  height: 30px;
  padding: 0 11px;
  border-radius: var(--radius);
  border: 0;
  background: transparent;
  color: var(--r-muted);
  font-size: var(--fs-xs);
  font-weight: var(--fw-medium);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 0.14s var(--ease), color 0.14s var(--ease), transform 100ms ease-out;
}

.reader-btn:hover:not(:disabled) {
  background: var(--r-btn-bg);
  color: var(--r-text);
}

.reader-btn:active:not(:disabled) {
  background: var(--r-btn-hover);
  transform: scale(0.97);
}

.reader-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.reader-btn.is-on {
  background: var(--r-accent-soft);
  color: var(--r-accent);
}

.reader-progress-track {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 1.5px;
  background: transparent;
  pointer-events: none;
}

.reader-progress-fill {
  height: 100%;
  background: var(--r-accent);
  opacity: 0.72;
  transition: width 0.12s linear;
}

.reader-body {
  flex: 1;
  width: 100%;
  max-width: calc(var(--reader-max-w, 800px) + 64px);
  margin: 0 auto;
  padding: 36px 32px calc(var(--page-bottom) + var(--lr-safe-bottom) + 32px);
  display: flex;
  flex-direction: column;
  gap: 32px;
  box-sizing: border-box;
}

.reader-state {
  min-height: 46vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--r-muted);
  font-size: var(--fs-sm);
}

.reader-spinner {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2px solid var(--r-border);
  border-top-color: var(--r-accent);
  animation: bs-spin 0.8s linear infinite;
}

@keyframes bs-spin {
  to { transform: rotate(360deg); }
}

/* 无卡片一体化纸面正文 */
.reader-paper {
  width: 100%;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  box-sizing: border-box;
}

.reader-paper-head {
  margin-bottom: 30px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--r-border);
}

.reader-paper-kicker {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
  font-family: var(--font-sans);
  font-size: 12px;
  line-height: 1.4;
  color: var(--r-muted);
}

.reader-chapter-heading {
  margin: 0;
  font-size: 1.42em;
  line-height: 1.38;
  font-weight: var(--fw-semibold);
  color: var(--r-text);
  letter-spacing: -0.015em;
}

.reader-paragraphs p {
  margin: 0 0 1em;
  text-indent: 2em;
  letter-spacing: 0.015em;
  color: var(--r-text);
  word-break: break-word;
}

.reader-paragraphs p:last-child {
  margin-bottom: 0;
}

/* 极简无卡片底栏章节导航 */
.reader-nav {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 16px;
  margin-top: auto;
  padding-top: 22px;
  border-top: 1px solid var(--r-border);
}

.reader-nav-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: var(--radius);
  border: 0;
  background: transparent;
  color: var(--r-text);
  cursor: pointer;
  text-align: left;
  transition: background-color 0.14s var(--ease), transform 100ms ease-out;
}

.reader-nav-btn.is-next {
  align-items: flex-end;
  text-align: right;
}

.reader-nav-btn:hover:not(:disabled) {
  background: var(--r-btn-bg);
}

.reader-nav-btn:active:not(:disabled) {
  background: var(--r-btn-hover);
  transform: scale(0.98);
}

.reader-nav-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.nav-dir {
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  color: var(--r-text);
}

.nav-ch-title {
  max-width: 100%;
  font-size: var(--fs-xs);
  color: var(--r-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.reader-progress-label {
  font-size: var(--fs-xs);
  color: var(--r-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* ---- 外观设置弹出面板（Teleport 到 body，位于标题栏+阅读顶栏下方，零遮挡） ---- */
.popover-mask {
  position: fixed;
  inset: 0;
  z-index: 1100;
  background: transparent;
}

.appearance-popover {
  position: fixed;
  top: calc(var(--titlebar-h, 32px) + 58px);
  right: 20px;
  width: min(320px, calc(100vw - 32px));
  max-height: calc(100vh - var(--titlebar-h, 32px) - 78px);
  overflow-y: auto;
  z-index: 1102;
  padding: 16px;
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--r-paper) 92%, transparent);
  -webkit-backdrop-filter: blur(28px) saturate(1.5);
  backdrop-filter: blur(28px) saturate(1.5);
  color: var(--r-text);
  border: 1px solid var(--r-border);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-sizing: border-box;
}

.ap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
}

.ap-reset {
  border: 0;
  background: transparent;
  color: var(--r-muted);
  font-size: var(--fs-xs);
  cursor: pointer;
  padding: 2px 4px;
}

.ap-reset:hover {
  color: var(--r-accent);
}

.ap-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ap-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.ap-label {
  font-size: var(--fs-xs);
  color: var(--r-muted);
}

.ap-themes {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 8px;
}

.ap-theme-btn {
  height: 34px;
  border-radius: var(--radius);
  border: 1.5px solid var(--r-border);
  font-size: var(--fs-xs);
  font-weight: var(--fw-medium);
  cursor: pointer;
  transition: border-color 0.15s var(--ease), transform 0.12s var(--ease);
}

.ap-theme-btn.active {
  border-color: var(--r-accent);
  outline: 2px solid var(--r-accent-soft);
}

.ap-seg {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 3px;
  border-radius: var(--radius);
  background: var(--r-btn-bg);
}

.ap-seg > button {
  height: 30px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--r-muted);
  font-size: var(--fs-xs);
  cursor: pointer;
}

.ap-seg > button.active {
  background: var(--r-paper);
  color: var(--r-text);
  font-weight: var(--fw-semibold);
  box-shadow: var(--shadow-sm);
}

.ap-stepper {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ap-stepper > button {
  width: 34px;
  height: 28px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--r-border);
  background: var(--r-btn-bg);
  color: var(--r-text);
  font-size: var(--fs-xs);
  font-weight: var(--fw-semibold);
  cursor: pointer;
}

.ap-stepper > button:hover:not(:disabled) {
  background: var(--r-btn-hover);
}

.ap-stepper > button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.ap-stepper > span {
  min-width: 42px;
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--r-text);
  font-variant-numeric: tabular-nums;
}

.side-drawer.reader-toc-drawer {
  background: var(--r-paper);
  color: var(--r-text);
  border-left-color: var(--r-border);
}

.side-drawer.reader-toc-drawer .drawer-head,
.side-drawer.reader-toc-drawer .drawer-toolbar {
  border-bottom-color: var(--r-border);
}

.side-drawer.reader-toc-drawer .drawer-head h3 {
  color: var(--r-text);
}

.side-drawer.reader-toc-drawer .drawer-head-sub,
.side-drawer.reader-toc-drawer .ch-idx {
  color: var(--r-muted);
}

.side-drawer.reader-toc-drawer .btn {
  background: var(--r-btn-bg);
  border-color: var(--r-border);
  color: var(--r-text);
  box-shadow: none;
}

.side-drawer.reader-toc-drawer .btn:hover:not(:disabled) {
  background: var(--r-btn-hover);
  border-color: var(--r-border);
  color: var(--r-text);
}

.side-drawer.reader-toc-drawer .btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--r-muted);
}

.side-drawer.reader-toc-drawer .btn-ghost:hover:not(:disabled) {
  background: var(--r-btn-bg);
  color: var(--r-text);
}

.side-drawer.reader-toc-drawer .drawer-filter-input {
  background: var(--r-bg);
  color: var(--r-text);
  border-color: var(--r-border);
}

.side-drawer.reader-toc-drawer .drawer-filter-input::placeholder {
  color: var(--r-muted);
}

.side-drawer.reader-toc-drawer .empty-inline {
  color: var(--r-muted);
}

.side-drawer.reader-toc-drawer .drawer-ch-item {
  color: var(--r-text);
}

.side-drawer.reader-toc-drawer .drawer-ch-item:hover {
  background: var(--r-btn-bg);
}

.side-drawer.reader-toc-drawer .drawer-ch-item.active {
  background: var(--r-accent-soft);
  color: var(--r-accent);
}

.reader-toc-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.reader-toc-tools .drawer-filter-input {
  flex: 1;
  min-width: 0;
}

/* ---- 对称进退场动效（遮罩 / 外观面板 / 右侧抽屉，退场禁点击不锁交互） ---- */
.fade-mask-enter-active,
.fade-mask-leave-active {
  transition: opacity 180ms var(--ease-fluid);
}
.fade-mask-leave-active {
  pointer-events: none;
}
.fade-mask-enter-from,
.fade-mask-leave-to {
  opacity: 0;
}

.pop-panel-enter-active {
  transform-origin: top right;
  transition: opacity 180ms var(--ease-fluid), transform 180ms var(--ease-fluid);
}
.pop-panel-leave-active {
  transform-origin: top right;
  pointer-events: none;
  transition: opacity 140ms var(--ease-fluid), transform 140ms var(--ease-fluid);
}
.pop-panel-enter-from,
.pop-panel-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.96);
}

.drawer-right-enter-active {
  transition: transform 220ms var(--ease-fluid);
}
.drawer-right-leave-active {
  pointer-events: none;
  transition: transform 170ms var(--ease-fluid);
}
.drawer-right-enter-from,
.drawer-right-leave-to {
  transform: translateX(100%);
}

@media (prefers-reduced-motion: reduce) {
  .pop-panel-enter-from,
  .pop-panel-leave-to,
  .drawer-right-enter-from,
  .drawer-right-leave-to {
    transform: none;
  }
}

/* ---- 通用侧滑抽屉（书源管理 & 阅读目录） ---- */
.drawer-mask {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  z-index: 1100;
}

.side-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(420px, 90vw);
  background: var(--card);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
  z-index: 1101;
  display: flex;
  flex-direction: column;
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: calc(14px + var(--lr-safe-top)) 16px 14px;
  border-bottom: 1px solid var(--border);
}

.drawer-head h3 {
  margin: 0;
  font-size: var(--fs-base);
  font-weight: var(--fw-semibold);
}

.drawer-head-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.drawer-head-sub {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.drawer-toolbar {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.drawer-actions-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.drawer-filter-input {
  width: 100%;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: var(--fs-xs);
}

.drawer-list {
  flex: 1;
  overflow-y: auto;
  padding: 10px 12px 20px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.drawer-ch-item {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  padding: 9px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: var(--fs-sm);
  cursor: pointer;
}

.drawer-ch-item:hover {
  background: var(--surface-2);
}

.drawer-ch-item.active {
  background: var(--brand-soft);
  color: var(--brand);
  font-weight: var(--fw-semibold);
}

.source-row {
  padding: 12px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.source-row.is-disabled {
  opacity: 0.68;
}

.source-row-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.source-row-name {
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-tag {
  flex-shrink: 0;
  font-size: 11px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  color: var(--text-2);
}

.state-pill {
  flex-shrink: 0;
  margin-left: auto;
  font-size: 11px;
  padding: 0 7px;
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  color: var(--text-3);
}

.state-pill.on {
  background: var(--brand-soft);
  color: var(--brand);
}

.source-row-url {
  font-size: var(--fs-xs);
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-row-check {
  font-size: var(--fs-xs);
}

.source-row-check.is-ok {
  color: var(--success);
}

.source-row-check.is-fail {
  color: var(--danger);
}

.source-row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 4px;
}

/* ---- 导入弹窗 ---- */
.import-dialog {
  padding: 16px 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.import-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 4px;
  border-radius: var(--radius);
  background: var(--surface-2);
}

.import-tabs > button {
  padding: 7px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}

.import-tabs > button:hover {
  color: var(--text);
}

.import-tabs > button.active {
  background: var(--card);
  color: var(--text);
  font-weight: var(--fw-semibold);
  box-shadow: var(--shadow-sm);
}

.import-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.import-dropzone {
  width: 100%;
  padding: 28px 18px;
  border: 1.5px dashed var(--border-strong, var(--border));
  border-radius: var(--radius-lg);
  background: var(--bg);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}

.import-dropzone:hover,
.import-dropzone.is-drag {
  border-color: var(--brand);
  background: var(--brand-soft);
}

.import-drop-icon {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--brand-soft);
  color: var(--brand);
  display: grid;
  place-items: center;
}

.import-drop-title {
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
  color: var(--text);
}

.import-drop-sub {
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.import-label {
  font-size: var(--fs-xs);
  font-weight: var(--fw-medium);
  color: var(--text-2);
}

.import-field {
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  color: var(--text);
  font-size: var(--fs-sm);
  outline: none;
  box-sizing: border-box;
}

.import-field:focus {
  border-color: var(--brand);
  box-shadow: var(--ring);
}

.import-hint {
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.import-textarea {
  resize: vertical;
  min-height: 120px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--fs-xs);
  line-height: 1.55;
}

.import-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

@media (max-width: 680px) {
  .chapter-grid {
    grid-template-columns: 1fr;
  }

  .detail-hero {
    flex-direction: column;
    align-items: center;
    text-align: center;
  }

  .detail-info {
    width: 100%;
  }

  .detail-sub,
  .detail-actions,
  .source-chips {
    justify-content: center;
  }

  .reader-paper {
    padding: 24px 20px 32px;
  }

  .reader-book-name {
    display: none;
  }

  .reader-nav {
    grid-template-columns: 1fr 1fr;
  }

  .reader-progress-label {
    grid-column: 1 / -1;
    order: 3;
    text-align: center;
  }
}

/* ---- 追更书架（书源页首页） & 详情操作行 & 保存 EPUB 弹窗 ---- */
.bs-shelf {
  width: 100%;
  max-width: 920px;
  margin-top: 32px;
  text-align: left;
}

.bs-shelf-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.bs-shelf-title {
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
  color: var(--text-2);
}

.bs-shelf-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 10px;
}

.bs-shelf-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 30px 10px 10px;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
}

.bs-shelf-card:hover {
  border-color: var(--brand);
  transform: translateY(-1px);
}

.bs-shelf-cover {
  width: 44px;
  height: 60px;
  flex-shrink: 0;
  border-radius: var(--radius-xs);
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
}

.bs-shelf-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.bs-shelf-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.bs-shelf-name {
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bs-shelf-meta,
.bs-shelf-progress {
  font-size: var(--fs-xs);
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bs-shelf-progress {
  color: var(--text-2);
}

.bs-shelf-del {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-3);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  display: grid;
  place-items: center;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}

.bs-shelf-card:hover .bs-shelf-del,
.bs-shelf-del:focus-visible {
  opacity: 1;
}

@media (hover: none) {
  .bs-shelf-del {
    opacity: 1;
  }
}

.bs-shelf-del:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}

.save-epub-dialog {
  padding: 16px 20px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.save-epub-tabs {
  grid-template-columns: repeat(2, 1fr);
}

.save-range-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}

.save-range-field {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}

.save-range-sep {
  padding-bottom: 8px;
  font-size: var(--fs-xs);
  color: var(--text-3);
}

.save-progress {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--surface-2);
  border: 1px solid var(--border);
}

.save-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--fs-xs);
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.save-progress-fail {
  color: var(--danger);
}

.save-progress-track {
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--surface-3);
  overflow: hidden;
}

.save-progress-fill {
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--brand);
  transition: width 160ms var(--ease);
}

.save-progress-cur {
  font-size: var(--fs-xs);
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
