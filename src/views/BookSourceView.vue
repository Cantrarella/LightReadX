<script setup lang="ts">
/**
 * 书源搜书页（方案 B · 极简搜索居中 + 搜索后单列结果流 + 右侧滑出书源管理抽屉）。
 *
 * - 搜前：极简居中大搜索框 + 书源状态胶囊，零干扰；
 * - 搜后：顶部收敛搜索条 + 居中单列高可读图文结果流；
 * - 书源管理：右侧滑出抽屉（筛选 / 启停 / 批量检测 / 删除失效 / 导出 / 清空）+ 导入居中弹窗；
 * - 内置繁转简开关（复用项目内置 OpenCC t2cn），自动将繁体书源的书名、目录与正文转为简体。
 */
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue'
import AppModal from '../components/AppModal.vue'
import { useBookSourceStore, parseBookSourceJson } from '../stores/bookSource'
import { searchAllSourcesMerged, checkSource } from '../services/legado/crawler'
import { getTocForEntry, getChapterCached, clearCachedBook } from '../services/legado/reader'
import type { MergedSearchBook, BookSourceEntry, ChapterItem } from '../services/legado/types'
import { loadZhConverter, type Convert } from '../services/zhConvert'
import { toast } from '../services/toast'
import { askConfirm, deleteConfirmOptions } from '../services/confirm'
import { t } from '../i18n'

const store = useBookSourceStore()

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
const view = ref<View>('search')

/** 递增令牌：每次异步操作前取一个，回写前校验是否仍是最新，避免过期请求覆盖新视图。 */
let requestSeq = 0
function nextToken(): number {
  return ++requestSeq
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------
const searchKey = ref('')
const searching = ref(false)
const searchError = ref('')
const hasSearched = ref(false)
const results = ref<MergedSearchBook[]>([])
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

async function doSearch() {
  const key = searchKey.value.trim()
  if (!key) return
  if (store.enabledSources.length === 0) {
    toast(t('bookSource.noSource'), 'info')
    showManageDrawer.value = true
    return
  }
  const token = nextToken()
  searching.value = true
  hasSearched.value = true
  searchError.value = ''
  results.value = []
  try {
    const merged = await searchAllSourcesMerged(store.enabledSources.map(r => r.source), key)
    if (token !== requestSeq) return
    results.value = merged
    if (merged.length === 0) {
      toast(t('bookSource.searchEmpty'), 'info')
    }
  } catch (err) {
    if (token !== requestSeq) return
    searchError.value = String(err)
    toast(t('bookSource.searchError', { msg: String(err) }), 'error')
  } finally {
    if (token === requestSeq) searching.value = false
  }
}

function resetSearchHome() {
  nextToken()
  hasSearched.value = false
  results.value = []
  searchError.value = ''
  view.value = 'search'
}

function openBook(book: MergedSearchBook) {
  nextToken()
  currentBook.value = book
  selectedEntry.value = book.primary
  tocFilter.value = ''
  tocReversed.value = false
  view.value = 'detail'
  loadToc()
}

// ---------------------------------------------------------------------------
// 详情 / 选源 / 目录
// ---------------------------------------------------------------------------
const currentBook = ref<MergedSearchBook | null>(null)
const selectedEntry = ref<BookSourceEntry | null>(null)
const chapters = ref<ChapterItem[]>([])
const loadingToc = ref(false)
const tocFilter = ref('')
const tocReversed = ref(false)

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
  await loadToc()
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
  nextToken()
  view.value = 'search'
}

// ---------------------------------------------------------------------------
// 阅读器
// ---------------------------------------------------------------------------
const readingIndex = ref(-1)
const chapterText = ref('')
const loadingChapter = ref(false)
const fontSize = ref(18)
const showToc = ref(false)

const renderedParagraphs = computed(() => {
  const raw = displayZh(chapterText.value)
  return raw.split(/\n+/).map(p => p.trim()).filter(Boolean)
})

function toggleToc() { showToc.value = !showToc.value }
function closeToc() { showToc.value = false }
function jumpChapter(index: number) { closeToc(); openChapter(index) }
function decFont() { if (fontSize.value > 14) fontSize.value-- }
function incFont() { if (fontSize.value < 28) fontSize.value++ }

async function openChapter(index: number) {
  const entry = selectedEntry.value
  const book = currentBook.value
  if (!entry || !book || index < 0 || index >= chapters.value.length) return
  readingIndex.value = index
  view.value = 'reader'
  const token = nextToken()
  chapterText.value = ''
  loadingChapter.value = true
  try {
    const content = await getChapterCached(
      entry.source,
      book.name,
      book.author,
      chapters.value[index],
    )
    if (token !== requestSeq) return
    chapterText.value = content.text
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
  } catch {
    if (token !== requestSeq) return
    toast(t('bookSource.chapterEmpty'), 'error')
    chapterText.value = ''
  } finally {
    if (token === requestSeq) loadingChapter.value = false
  }
}

function backToToc() {
  nextToken()
  view.value = 'detail'
}

function prevChapter() {
  if (readingIndex.value > 0) openChapter(readingIndex.value - 1)
}

function nextChapter() {
  if (readingIndex.value < chapters.value.length - 1) openChapter(readingIndex.value + 1)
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

function onKeydown(ev: KeyboardEvent) {
  if (ev.key !== 'Escape') return
  if (showImportModal.value) return
  if (showManageDrawer.value) { showManageDrawer.value = false; return }
  if (showToc.value) { showToc.value = false }
}

onMounted(() => {
  store.load()
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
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

async function importFromUrl() {
  const url = importUrl.value.trim()
  if (!url || importingUrl.value) return
  importingUrl.value = true
  try {
    const { fetchRemote } = await import('../services/net')
    const res = await fetchRemote(url, undefined, { headers: { accept: 'application/json, text/plain, */*' } })
    const text = await res.text()
    if (!text.trim()) {
      toast(t('bookSource.importNothing'), 'info')
      return
    }
    if (doImport(text)) {
      importUrl.value = ''
      showImportModal.value = false
    }
  } catch (err) {
    toast(t('bookSource.importUrlFailed', { msg: String(err) }), 'error')
  } finally {
    importingUrl.value = false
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

function importPaste() {
  const text = importText.value.trim()
  if (!text) return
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
  store.clearAll()
  results.value = []
  importText.value = ''
  checkResults.value = {}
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

async function checkOne(id: string) {
  const rec = store.records.find(r => r.id === id)
  if (!rec || checkingId.value) return
  checkingId.value = id
  try {
    const result = await checkSource(rec.source)
    checkResults.value[id] = { ok: result.ok, message: result.message, count: result.count }
  } catch (err) {
    checkResults.value[id] = { ok: false, message: String(err), count: 0 }
  } finally {
    checkingId.value = null
  }
}

async function checkAll() {
  if (checkingAll.value) return
  checkingAll.value = true
  const list = store.records.filter(r => r.enabled)
  let cursor = 0
  const workers = Math.min(4, list.length)
  try {
    await Promise.all(Array.from({ length: workers }, async () => {
      while (cursor < list.length) {
        const rec = list[cursor++]
        try {
          const result = await checkSource(rec.source)
          checkResults.value[rec.id] = { ok: result.ok, message: result.message, count: result.count }
        } catch (err) {
          checkResults.value[rec.id] = { ok: false, message: String(err), count: 0 }
        }
      }
    }))
  } finally {
    checkingAll.value = false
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
  <div class="bs-page">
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
      <section v-if="!hasSearched" class="search-home">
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
          <div v-else class="chapter-grid">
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
      <div class="reader-view">
        <header class="reader-bar">
          <div class="reader-bar-left">
            <button type="button" class="btn btn-sm" @click="backToToc">← {{ t('bookSource.readerBack') }}</button>
            <span class="reader-title" :title="displayZh(chapters[readingIndex]?.name)">
              {{ displayZh(chapters[readingIndex]?.name) }}
            </span>
          </div>
          <div class="reader-bar-right">
            <button
              type="button"
              class="btn btn-sm"
              :class="{ 'is-active-pill': t2sEnabled }"
              @click="t2sEnabled = !t2sEnabled"
            >
              {{ t2sEnabled ? '简' : '原' }}
            </button>
            <button type="button" class="btn btn-sm" @click="toggleToc">{{ t('bookSource.chapters') }}</button>
            <div class="font-step" role="group" :aria-label="t('bookSource.fontSize')">
              <button type="button" class="btn btn-sm font-btn" :disabled="fontSize <= 14" aria-label="A-" @click="decFont">A−</button>
              <span class="font-value" :title="t('bookSource.fontSize')">{{ t('bookSource.fontSizeValue', { size: fontSize }) }}</span>
              <button type="button" class="btn btn-sm font-btn" :disabled="fontSize >= 28" aria-label="A+" @click="incFont">A+</button>
            </div>
          </div>
        </header>

        <div v-if="showToc" class="drawer-mask" @click="closeToc"></div>
        <aside v-if="showToc" class="side-drawer">
          <div class="drawer-head">
            <h3>{{ t('bookSource.chapters') }}（{{ chapters.length }}）</h3>
            <button type="button" class="btn btn-sm btn-ghost" @click="closeToc">×</button>
          </div>
          <div class="drawer-list">
            <button
              v-for="(ch, i) in chapters"
              :key="ch.url + i"
              type="button"
              class="drawer-ch-item"
              :class="{ active: i === readingIndex }"
              @click="jumpChapter(i)"
            >
              <span class="ch-idx">{{ i + 1 }}</span>
              <span class="ch-name">{{ displayZh(ch.name) }}</span>
            </button>
          </div>
        </aside>

        <div v-if="loadingChapter" class="reader-loading">{{ t('bookSource.loadingChapter') }}</div>
        <article v-else-if="renderedParagraphs.length" class="reader-content card" :style="{ fontSize: fontSize + 'px' }">
          <h1 class="reader-chapter-heading">{{ displayZh(chapters[readingIndex]?.name) }}</h1>
          <p v-for="(para, pi) in renderedParagraphs" :key="pi">{{ para }}</p>
        </article>
        <div v-else class="reader-loading">{{ t('bookSource.chapterEmpty') }}</div>

        <footer class="reader-nav">
          <button type="button" class="btn" :disabled="readingIndex <= 0" @click="prevChapter">
            ← {{ t('bookSource.prevChapter') }}
          </button>
          <span class="reader-progress">{{ readingIndex + 1 }} / {{ chapters.length }}</span>
          <button type="button" class="btn" :disabled="readingIndex >= chapters.length - 1" @click="nextChapter">
            {{ t('bookSource.nextChapter') }} →
          </button>
        </footer>
      </div>
    </template>

    <!-- ================= 右侧滑出：书源管理抽屉 ================= -->
    <Teleport to="body">
      <div v-if="showManageDrawer" class="drawer-mask" @click="showManageDrawer = false" />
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
            <button type="button" class="btn btn-sm btn-primary" :disabled="importing || !importText.trim()" @click="importPaste">
              {{ t('bookSource.importPaste') }}
            </button>
          </div>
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
  align-items: center;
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
  align-items: center;
  justify-content: center;
  padding: 40px 0 88px;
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
  border-radius: 16px;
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
  border-radius: 12px;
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
  font-size: var(--fs-xl);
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

/* ---- 阅读器 ---- */
.reader-view {
  width: 100%;
  max-width: 780px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  min-height: calc(100vh - var(--page-bottom) - 20px);
  padding-top: var(--page-top);
}

.reader-bar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: calc(var(--page-top) + 20px) var(--chrome-inset-right, 0px) 10px 0;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  margin-bottom: 18px;
}

.reader-bar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.reader-bar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.reader-title {
  font-weight: var(--fw-semibold);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.font-step {
  display: flex;
  align-items: center;
  gap: 4px;
}

.font-btn {
  min-width: 30px;
  font-weight: var(--fw-semibold);
}

.font-value {
  min-width: 26px;
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}

.reader-loading {
  padding: 64px 0;
  text-align: center;
  color: var(--text-3);
}

.reader-content {
  padding: 28px 34px 40px;
  line-height: 1.95;
  letter-spacing: 0.3px;
}

.reader-chapter-heading {
  margin: 0 0 22px;
  font-size: 1.3em;
  line-height: 1.4;
  font-weight: var(--fw-semibold);
}

.reader-content p {
  margin: 0 0 0.95em;
  text-indent: 2em;
}

.reader-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 0 24px;
  margin-top: auto;
}

.reader-progress {
  font-size: var(--fs-xs);
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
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
  padding: calc(var(--titlebar-h, 0px) + 12px) 16px 14px;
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

  .detail-sub,
  .source-chips {
    justify-content: center;
  }

  .reader-content {
    padding: 20px 18px 32px;
  }
}
</style>
