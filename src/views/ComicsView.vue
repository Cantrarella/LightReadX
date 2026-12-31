<script setup lang="ts">
/**
 * 漫画页: 本地漫画 (CBZ/CBR) 与在线漫画源分开显示。
 * 书籍与漫画共用同一个书库, 只在 UI 层按 format 分流 —— 同步、进度、标注全部沿用。
 */
defineOptions({ name: 'ComicsView' })
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLibrary } from '../stores/library'
import { useSettings } from '../stores/settings'
import { createInteractiveDuplicateHandler, importFiles } from '../services/importer'
import { readerPath } from '../services/readerRoute'
import { isComicFormat } from '../services/comicFormat'
import {
  groupComicShelf,
  setChapterOrderTag,
  setManualSeriesTag,
  suggestSeriesTitle,
  type ComicShelfItem,
} from '../services/comicSeries'
import { toast } from '../services/toast'
import { askConfirm, deleteConfirmOptions } from '../services/confirm'
import { t } from '../i18n'
import { shortAuthor, shortTitle } from '../services/displayTitle'
import { loadDaily, localDay, onReadingLogChange } from '../services/readingLog'
import { weekStartOf } from '../services/readingStats'
import type { BookMeta } from '../storage'
import {
  installFromFile, installFromUrl, listPlugins, removePlugin, setPluginEnabled,
  type InstalledComicPlugin,
} from '../services/comicPlugin'
import { checkUpdates, installStoreEntry, type StoreUpdate } from '../services/comicPlugin/store'
import BookCard from '../components/BookCard.vue'
import AppModal from '../components/AppModal.vue'
import AppSelect from '../components/AppSelect.vue'
import { useShelfColumns, type ShelfDensity } from '../composables/useShelfColumns'
import { MQ, useMediaQuery } from '../composables/useMediaQuery'
import { vAutofocus } from '../directives/autofocus'
import { sendBookToDevices } from '../services/transfer'
import { exportBooksToFolder, exportSingleBook } from '../services/bookExport'

const route = useRoute()
const router = useRouter()
const library = useLibrary()
const settings = useSettings()
const phone = useMediaQuery(MQ.phone)

// ---- 今日 / 本周阅读时长 (与藏书页一致, 并入「最近阅读」卡片) ----
const todaySeconds = ref(0)
const weekSeconds = ref(0)
let stopReadingLog: (() => void) | undefined
async function refreshToday() {
  try {
    const daily = await loadDaily()
    const today = localDay()
    const monday = weekStartOf(today)
    todaySeconds.value = daily[today]?.seconds ?? 0
    weekSeconds.value = Object.entries(daily)
      .filter(([day]) => day >= monday && day <= today)
      .reduce((sum, [, entry]) => sum + (entry?.seconds ?? 0), 0)
  } catch {
    todaySeconds.value = 0
    weekSeconds.value = 0
  }
}
/** 本周: 不足 1 小时按分钟, 否则按小时 (一位小数) */
const weekStat = computed(() => weekSeconds.value < 3570
  ? { value: String(Math.round(weekSeconds.value / 60)), unit: t('library.statMinutes') }
  : { value: (weekSeconds.value / 3600).toFixed(1).replace(/\.0$/, ''), unit: t('library.statHours') })
const todayMinutes = computed(() => Math.round(todaySeconds.value / 60))
const goalMinutes = computed(() => Math.max(0, Math.round(settings.dailyGoalMinutes || 0)))
const todayRatio = computed(() => (goalMinutes.value > 0 ? Math.min(1, todaySeconds.value / (goalMinutes.value * 60)) : 0))
const todayDone = computed(() => goalMinutes.value > 0 && todayRatio.value >= 1)
const keyword = ref('')
const sortBy = ref<'recent' | 'added' | 'title' | 'author'>('recent')
const statusFilter = ref<'all' | 'reading' | 'unread' | 'done'>('all')
const DENSITY_KEY = 'lightread.comics.density.v1'
const savedDensity = localStorage.getItem(DENSITY_KEY)
const shelfDensity = ref<ShelfDensity>(
  savedDensity === 'compact' || savedDensity === 'large' ? savedDensity : 'normal',
)
watch(shelfDensity, val => {
  try { localStorage.setItem(DENSITY_KEY, val) } catch { /* 忽略 */ }
})
const shelfGridRef = ref<HTMLElement | null>(null)
const manageMode = ref(false)
const selectedIds = ref<Set<string>>(new Set())
const tagFilter = ref('')
const showTagModal = ref(false)
const tagDraft = ref('')
const standaloneSection = computed<'local' | 'sources'>(() =>
  route.meta.comicsSection === 'sources' ? 'sources' : 'local',
)
const activeTab = ref<'local' | 'sources'>(standaloneSection.value)
watch(standaloneSection, value => {
  activeTab.value = value
  if (value !== 'local') {
    manageMode.value = false
    selectedIds.value = new Set()
  }
}, { immediate: true })
const importing = ref(false)
const fileInput = ref<HTMLInputElement>()
const pluginFileInput = ref<HTMLInputElement>()

const localComics = computed(() => library.books.filter(b => isComicFormat(b.format)))
const shelfItems = computed(() => groupComicShelf(localComics.value))
const activeSeriesKey = ref<string | null>(null)
const seriesReorderMode = ref(false)
watch(activeSeriesKey, () => { seriesReorderMode.value = false })
const activeSeries = computed<ComicShelfItem | null>(() => {
  if (!activeSeriesKey.value) return null
  return shelfItems.value.find(item => item.key === activeSeriesKey.value && item.isSeries) ?? null
})
watch(activeSeries, val => {
  if (activeSeriesKey.value && !val) activeSeriesKey.value = null
})
const statusCounts = computed(() => {
  let reading = 0
  let unread = 0
  let done = 0
  for (const item of shelfItems.value) {
    const pct = Math.round((item.cardBook.progress ?? 0) * 100)
    if (pct >= 99) done++
    else if (pct > 0) reading++
    else unread++
  }
  return { all: shelfItems.value.length, reading, unread, done }
})
const allTags = computed(() => {
  const set = new Set<string>()
  for (const b of localComics.value) for (const tag of b.tags) set.add(tag)
  return [...set].sort()
})
const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  const list = shelfItems.value.filter(item => {
    const b = item.cardBook
    if (statusFilter.value !== 'all') {
      const pct = Math.round((b.progress ?? 0) * 100)
      if (statusFilter.value === 'done' && pct < 99) return false
      if (statusFilter.value === 'reading' && (pct <= 0 || pct >= 99)) return false
      if (statusFilter.value === 'unread' && pct > 0) return false
    }
    if (tagFilter.value && !b.tags.includes(tagFilter.value)) return false
    if (!kw) return true
    return (
      b.title.toLowerCase().includes(kw)
      || b.author.toLowerCase().includes(kw)
      || b.tags.some(tag => tag.toLowerCase().includes(kw))
      || item.chapters.some(c => c.chapterName.toLowerCase().includes(kw) || c.book.title.toLowerCase().includes(kw))
    )
  })
  return [...list].sort((a, b) => {
    const ba = a.cardBook
    const bb = b.cardBook
    const pa = ba.pinnedAt ?? 0
    const pb = bb.pinnedAt ?? 0
    if (pa !== pb) return pb - pa
    switch (sortBy.value) {
      case 'added': return bb.addedAt - ba.addedAt
      case 'title': return ba.title.localeCompare(bb.title, 'zh')
      case 'author': return ba.author.localeCompare(bb.author, 'zh')
      default: return (bb.lastReadAt ?? bb.addedAt) - (ba.lastReadAt ?? ba.addedAt)
    }
  })
})
const filteredCount = computed(() => filtered.value.length)
const { cols: shelfCols } = useShelfColumns(shelfGridRef, shelfDensity, filteredCount)
const shelfRows = computed(() => {
  const cols = Math.max(1, shelfCols.value)
  const rows: typeof filtered.value[] = []
  for (let i = 0; i < filtered.value.length; i += cols) {
    rows.push(filtered.value.slice(i, i + cols))
  }
  return rows
})

// ---- 最近阅读 (本地漫画里最近打开的一本) ----
const resumeComic = computed(() => {
  if (keyword.value.trim()) return undefined
  let last: BookMeta | undefined
  for (const book of localComics.value) if (book.lastReadAt && (!last || book.lastReadAt > (last.lastReadAt ?? 0))) last = book
  return last
})
const resumePercent = computed(() => Math.min(100, Math.max(0, Math.round((resumeComic.value?.progress ?? 0) * 100))))
function agoText(at: number) {
  const minutes = Math.floor((Date.now() - at) / 60000)
  if (minutes < 1) return t('library.agoJustNow')
  if (minutes < 60) return t('library.agoMinutes', { n: minutes })
  if (minutes < 1440) return t('library.agoHours', { n: Math.floor(minutes / 60) })
  return t('library.agoDays', { n: Math.floor(minutes / 1440) })
}

function openBook(book: BookMeta) {
  activeSeriesKey.value = null
  router.push(readerPath(book))
}

function openShelfItem(item: ComicShelfItem) {
  if (item.isSeries) {
    activeSeriesKey.value = item.key
    return
  }
  openBook(item.resumeBook)
}

function isItemSelected(item: ComicShelfItem): boolean {
  return item.chapters.every(c => selectedIds.value.has(c.book.id))
}

function toggleSelectItem(item: ComicShelfItem) {
  const next = new Set(selectedIds.value)
  const allIn = item.chapters.every(c => next.has(c.book.id))
  for (const c of item.chapters) {
    if (allIn) next.delete(c.book.id)
    else next.add(c.book.id)
  }
  selectedIds.value = next
}

async function removeShelfItem(item: ComicShelfItem) {
  if (!item.isSeries) {
    await removeBook(item.resumeBook)
    return
  }
  const count = item.chapters.length
  const ok = await askConfirm(
    `确定删除《${item.cardBook.title}》下的全部 ${count} 个章节吗？删除后本地文件将一并清除。`,
    deleteConfirmOptions('删除整部漫画'),
  )
  if (!ok) return
  const ids = item.chapters.map(c => c.book.id)
  for (const id of ids) await library.removeBook(id)
  cleanupLocalProgress(ids)
  if (activeSeriesKey.value === item.key) activeSeriesKey.value = null
  if (tagFilter.value && !allTags.value.includes(tagFilter.value)) tagFilter.value = ''
  toast(`已删除整部漫画（共 ${count} 话）`, 'success')
}

async function removeSingleChapter(book: BookMeta, chapterName: string) {
  const ok = await askConfirm(
    `确定删除章节「${chapterName}」吗？`,
    deleteConfirmOptions('删除章节'),
  )
  if (!ok) return
  await removeBook(book)
  toast(`已删除「${chapterName}」`, 'success')
}

async function togglePinItem(item: ComicShelfItem) {
  const storage = await (await import('../storage')).getStorage()
  const pinnedAt = item.cardBook.pinnedAt ? 0 : Date.now()
  for (const ch of item.chapters) {
    await storage.updateBook(ch.book.id, { pinnedAt })
    ch.book.pinnedAt = pinnedAt || undefined
  }
  toast(pinnedAt ? t('library.pinned') : t('library.unpinned'), 'success')
}

async function exportShelfItem(item: ComicShelfItem) {
  if (!item.isSeries) {
    await exportBook(item.resumeBook)
    return
  }
  try {
    const res = await exportBooksToFolder(item.chapters.map(c => c.book))
    if (!res) return
    if (res.failed) {
      toast(t('library.batchExportPartial', { exported: res.exported, failed: res.failed, msg: res.firstError ?? '' }), 'error', 7000)
    } else {
      toast(t('library.batchExportDone', { count: res.exported }), 'success')
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    toast(t('library.exportFailed', { msg }), 'error', 6000)
  }
}

async function setPrivateItem(item: ComicShelfItem, on: boolean) {
  await setPrivate(item.chapters.map(c => c.book.id), on)
}

function seriesDoneCount(item: ComicShelfItem): number {
  return item.chapters.filter(c => Math.round((c.book.progress ?? 0) * 100) >= 99).length
}

function seriesResumeChapterOrder(item: ComicShelfItem): number {
  return item.chapters.find(c => c.book.id === item.resumeBook.id)?.order ?? 1
}

function chapterPercent(book: BookMeta): number {
  return Math.min(100, Math.max(0, Math.round((book.progress ?? 0) * 100)))
}

function cleanupLocalProgress(ids: string[]) {
  try {
    const raw = localStorage.getItem('lightread.comic.reader.v1')
    if (!raw) return
    const map = JSON.parse(raw) as Record<string, unknown>
    let changed = false
    for (const id of ids) {
      const key = `local:${id}`
      if (key in map) {
        delete map[key]
        changed = true
      }
    }
    if (changed) localStorage.setItem('lightread.comic.reader.v1', JSON.stringify(map))
  } catch { /* 忽略 */ }
}

async function removeBook(book: BookMeta) {
  await library.removeBook(book.id)
  cleanupLocalProgress([book.id])
  if (tagFilter.value && !allTags.value.includes(tagFilter.value)) tagFilter.value = ''
}

// ---- 批量管理 (复刻藏书页逻辑) ----
function toggleManage() {
  manageMode.value = !manageMode.value
  selectedIds.value = new Set()
}

const allVisibleSelected = computed(() =>
  filtered.value.length > 0 && filtered.value.every(item => isItemSelected(item)))

function selectAll() {
  selectedIds.value = allVisibleSelected.value
    ? new Set()
    : new Set(filtered.value.flatMap(item => item.chapters.map(c => c.book.id)))
}

watch(filtered, list => {
  if (!selectedIds.value.size) return
  const visible = new Set(list.flatMap(item => item.chapters.map(c => c.book.id)))
  const next = new Set([...selectedIds.value].filter(id => visible.has(id)))
  if (next.size !== selectedIds.value.size) selectedIds.value = next
})

function onLongPressItem(item: ComicShelfItem) {
  manageMode.value = true
  selectedIds.value = new Set(item.chapters.map(c => c.book.id))
}

const selectedComics = computed(() => localComics.value.filter(b => selectedIds.value.has(b.id)))
const allSelectedPinned = computed(() => !!selectedComics.value.length && selectedComics.value.every(b => b.pinnedAt))
const allSelectedPrivate = computed(() => !!selectedComics.value.length && selectedComics.value.every(b => b.noSync))

async function batchDelete() {
  const ids = [...selectedIds.value]
  const count = ids.length
  if (!count || !(await askConfirm(t('library.batchDeleteConfirm', { count }), deleteConfirmOptions(t('library.batchDeleteTitle', { count }))))) return
  let deleted = 0
  const removedIds: string[] = []
  try {
    for (const id of ids) {
      await library.removeBook(id)
      removedIds.push(id)
      deleted += 1
    }
    cleanupLocalProgress(removedIds)
    selectedIds.value = new Set()
    manageMode.value = false
    if (tagFilter.value && !allTags.value.includes(tagFilter.value)) tagFilter.value = ''
    toast(t('library.batchDeleted', { count }), 'success')
  } catch (error: unknown) {
    cleanupLocalProgress(removedIds)
    selectedIds.value = new Set(ids.filter(id => library.books.some(book => book.id === id)))
    const msg = error instanceof Error ? error.message : String(error)
    toast(t('library.batchDeleteFailed', { deleted, msg }), 'error', 7000)
  }
}

const renameTarget = ref<ComicShelfItem | null>(null)
const renameDraft = ref('')
const showMergeModal = ref(false)
const mergeTitleDraft = ref('')

function openMergeModal() {
  if (selectedComics.value.length < 2) return
  mergeTitleDraft.value = suggestSeriesTitle(selectedComics.value)
  showMergeModal.value = true
}

async function confirmMergeSeries() {
  const title = mergeTitleDraft.value.trim()
  const books = selectedComics.value
  if (!title || books.length < 2) return
  const storage = await (await import('../storage')).getStorage()
  for (const book of books) {
    const nextDesc = setManualSeriesTag(book.description, title)
    await storage.updateBook(book.id, { description: nextDesc })
    book.description = nextDesc
  }
  showMergeModal.value = false
  selectedIds.value = new Set()
  manageMode.value = false
  toast(`已将 ${books.length} 本漫画合并为合集《${title}》`, 'success')
}

async function moveSeriesChapter(item: ComicShelfItem, index: number, delta: -1 | 1) {
  const target = index + delta
  if (target < 0 || target >= item.chapters.length) return
  const ordered = item.chapters.map(c => c.book)
  const [moved] = ordered.splice(index, 1)
  ordered.splice(target, 0, moved)
  const storage = await (await import('../storage')).getStorage()
  for (let i = 0; i < ordered.length; i++) {
    const book = ordered[i]
    const nextDesc = setChapterOrderTag(book.description, i + 1)
    if (nextDesc !== (book.description ?? '')) {
      await storage.updateBook(book.id, { description: nextDesc })
      book.description = nextDesc
    }
  }
}

async function resetSeriesChapterOrder(item: ComicShelfItem) {
  const storage = await (await import('../storage')).getStorage()
  for (const ch of item.chapters) {
    const nextDesc = setChapterOrderTag(ch.book.description, null)
    if (nextDesc !== (ch.book.description ?? '')) {
      await storage.updateBook(ch.book.id, { description: nextDesc })
      ch.book.description = nextDesc || undefined
    }
  }
  toast('已按名称重新排序', 'success')
}

async function detachSingleChapter(book: BookMeta, chapterName: string) {
  const storage = await (await import('../storage')).getStorage()
  const nextDesc = setChapterOrderTag(setManualSeriesTag(book.description, null), null)
  await storage.updateBook(book.id, { description: nextDesc })
  book.description = nextDesc
  toast(`已将「${chapterName}」移出合集`, 'success')
}

async function splitWholeSeries(item: ComicShelfItem) {
  if (!item.isSeries) return
  const ok = await askConfirm(
    `确定将《${item.cardBook.title}》拆分为 ${item.chapters.length} 本独立漫画吗？（不会删除文件）`,
    { title: '拆分合集', confirmLabel: '拆分' },
  )
  if (!ok) return
  const storage = await (await import('../storage')).getStorage()
  for (const ch of item.chapters) {
    const nextDesc = setChapterOrderTag(setManualSeriesTag(ch.book.description, null), null)
    await storage.updateBook(ch.book.id, { description: nextDesc })
    ch.book.description = nextDesc
  }
  activeSeriesKey.value = null
  toast(`已拆分为 ${item.chapters.length} 本独立漫画`, 'success')
}

// ---- 合集添加漫画（支持添加散本或一键并入其他合集） ----
const showAddToSeriesModal = ref(false)
const addToSeriesQuery = ref('')
const addToSeriesSelected = ref(new Set<string>())
const addToSeriesBusy = ref(false)

const addToSeriesCandidates = computed(() => {
  const cur = activeSeries.value
  if (!cur) return []
  const q = addToSeriesQuery.value.trim().toLowerCase()
  return shelfItems.value.filter(item => {
    if (item.key === cur.key) return false
    if (!q) return true
    if (item.cardBook.title.toLowerCase().includes(q)) return true
    return item.chapters.some(ch => ch.book.title.toLowerCase().includes(q))
  })
})

const addToSeriesSelectedBookCount = computed(() => {
  let count = 0
  for (const item of shelfItems.value) {
    if (addToSeriesSelected.value.has(item.key)) count += item.chapters.length
  }
  return count
})

function openAddToSeriesModal() {
  if (!activeSeries.value) return
  addToSeriesQuery.value = ''
  addToSeriesSelected.value = new Set()
  showAddToSeriesModal.value = true
  // 为弹窗候选补齐懒加载封面（避免超出首屏 24 本预加载上限时缩略图空白）
  for (const cand of addToSeriesCandidates.value) {
    if (cand.cardBook.hasCover && !library.coverUrls[cand.cardBook.id]) {
      void library.ensureCover(cand.cardBook).catch(() => {})
    }
  }
}

function toggleAddToSeriesItem(key: string) {
  const next = new Set(addToSeriesSelected.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  addToSeriesSelected.value = next
}

async function confirmAddToSeries() {
  const cur = activeSeries.value
  if (!cur || !addToSeriesSelected.value.size || addToSeriesBusy.value) return
  const seriesTitle = cur.cardBook.title.trim()
  if (!seriesTitle) return

  const existingIds = new Set(cur.chapters.map(c => c.book.id))
  const incoming: BookMeta[] = []
  for (const item of shelfItems.value) {
    if (!addToSeriesSelected.value.has(item.key)) continue
    for (const ch of item.chapters) {
      if (!existingIds.has(ch.book.id)) {
        existingIds.add(ch.book.id)
        incoming.push(ch.book)
      }
    }
  }
  if (!incoming.length) {
    showAddToSeriesModal.value = false
    return
  }

  addToSeriesBusy.value = true
  try {
    const storage = await (await import('../storage')).getStorage()
    const isManual = cur.key.startsWith('manual:')
    const nextKey = `manual:${seriesTitle.normalize('NFKC').trim().toLowerCase()}`

    // 先收集所有待写更新并落盘，再一次性同步更新响应式状态，
    // 防止自动合集升格为 manual: 时循环中途触发 activeSeries watch 导致详情页闪退
    const updates: Array<{ book: BookMeta; nextDesc: string }> = []
    for (let i = 0; i < cur.chapters.length; i++) {
      const book = cur.chapters[i].book
      let nextDesc = isManual ? (book.description ?? '') : setManualSeriesTag(book.description, seriesTitle)
      nextDesc = setChapterOrderTag(nextDesc, i + 1)
      if (nextDesc !== (book.description ?? '')) {
        updates.push({ book, nextDesc })
      }
    }

    let order = cur.chapters.length
    for (const book of incoming) {
      order += 1
      const nextDesc = setChapterOrderTag(setManualSeriesTag(book.description, seriesTitle), order)
      updates.push({ book, nextDesc })
    }

    for (const { book, nextDesc } of updates) {
      await storage.updateBook(book.id, { description: nextDesc })
    }
    for (const { book, nextDesc } of updates) {
      book.description = nextDesc
    }

    activeSeriesKey.value = nextKey
    showAddToSeriesModal.value = false
    addToSeriesSelected.value = new Set()
    toast(`已将 ${incoming.length} 本漫画添加到合集《${seriesTitle}》`, 'success')
  } finally {
    addToSeriesBusy.value = false
  }
}

function openRenameItem(item: ComicShelfItem) {
  renameTarget.value = item
  renameDraft.value = item.cardBook.title
}

async function confirmRename() {
  const item = renameTarget.value
  const title = renameDraft.value.trim()
  if (!item || !title) return
  if (title === item.cardBook.title) { renameTarget.value = null; return }
  const storage = await (await import('../storage')).getStorage()
  if (item.isSeries) {
    const isManual = item.key.startsWith('manual:')
    for (const ch of item.chapters) {
      if (isManual) {
        const nextDesc = setManualSeriesTag(ch.book.description, title)
        await storage.updateBook(ch.book.id, { description: nextDesc })
        ch.book.description = nextDesc
      } else {
        const nextTitle = `${title} - ${ch.chapterName}`
        await storage.updateBook(ch.book.id, { title: nextTitle })
        ch.book.title = nextTitle
      }
    }
    if (isManual && activeSeriesKey.value === item.key) {
      activeSeriesKey.value = `manual:${title.normalize('NFKC').trim().toLowerCase()}`
    }
  } else {
    const book = item.resumeBook
    await storage.updateBook(book.id, { title })
    book.title = title
  }
  renameTarget.value = null
  toast(t('book.renamed'), 'success')
}

async function batchPin(pin: boolean) {
  const storage = await (await import('../storage')).getStorage()
  let stamp = Date.now()
  for (const id of selectedIds.value) {
    const book = localComics.value.find(b => b.id === id)
    if (!book) continue
    const pinnedAt = pin ? stamp-- : 0
    await storage.updateBook(id, { pinnedAt })
    book.pinnedAt = pinnedAt || undefined
  }
  toast(pin ? t('library.pinned') : t('library.unpinned'), 'success')
}

/** 设为 / 取消私密 (与藏书页一致: noSync 标记, 同步时跳过) */
async function setPrivate(ids: string[], on: boolean) {
  const storage = await (await import('../storage')).getStorage()
  for (const id of ids) {
    const book = localComics.value.find(b => b.id === id)
    if (!book) continue
    await storage.updateBook(id, { noSync: on })
    book.noSync = on || undefined
  }
  toast(on ? t('library.privateOn') : t('library.privateOff'), 'success')
}

async function batchPrivate(on: boolean) {
  await setPrivate([...selectedIds.value], on)
}

async function exportBook(book: BookMeta) {
  try {
    const ok = await exportSingleBook(book)
    if (ok) toast(t('library.exportDone'), 'success')
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    toast(t('library.exportFailed', { msg }), 'error', 6000)
  }
}

async function batchExport() {
  const targets = selectedComics.value
  if (!targets.length) return
  try {
    const res = await exportBooksToFolder(targets)
    if (!res) return
    if (res.failed) {
      toast(t('library.batchExportPartial', { exported: res.exported, failed: res.failed, msg: res.firstError ?? '' }), 'error', 7000)
    } else {
      toast(t('library.batchExportDone', { count: res.exported }), 'success')
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    toast(t('library.exportFailed', { msg }), 'error', 6000)
  }
}

async function batchTag() {
  const tags = tagDraft.value.split(/[,，、]/).map(item => item.trim()).filter(Boolean)
  if (!tags.length) return
  const storage = await (await import('../storage')).getStorage()
  for (const id of selectedIds.value) {
    const book = localComics.value.find(b => b.id === id)
    if (!book) continue
    const merged = [...new Set([...book.tags, ...tags])]
    await storage.updateBook(id, { tags: merged })
    book.tags = merged
  }
  showTagModal.value = false
  tagDraft.value = ''
  toast(t('library.tagsAdded', { count: selectedIds.value.size }), 'success')
}

async function batchClearTags() {
  const storage = await (await import('../storage')).getStorage()
  for (const id of selectedIds.value) {
    const book = localComics.value.find(b => b.id === id)
    if (!book || !book.tags.length) continue
    await storage.updateBook(id, { tags: [] })
    book.tags = []
  }
  if (tagFilter.value && !allTags.value.includes(tagFilter.value)) tagFilter.value = ''
  showTagModal.value = false
  tagDraft.value = ''
  toast(t('library.tagsCleared', { count: selectedIds.value.size }), 'success')
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  if (showAddToSeriesModal.value) return
  if (activeSeriesKey.value) {
    activeSeriesKey.value = null
    return
  }
  if (showInstall.value || showTagModal.value) return
  if (manageMode.value) {
    manageMode.value = false
    selectedIds.value = new Set()
  }
}

async function onFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  importing.value = true
  try {
    const results = await importFiles(files, '本地导入', undefined, undefined, {
      onDuplicate: createInteractiveDuplicateHandler(files.length),
    })
    await library.refresh()
    const added = results.filter(r => r.ok && !r.replaced && !r.skipped).length
    const replaced = results.filter(r => r.ok && r.replaced).length
    const skipped = results.filter(r => r.ok && r.skipped).length
    if (added && replaced) toast(`已导入 ${added} 部，覆盖替换 ${replaced} 部`, 'success')
    else if (replaced) toast(`已覆盖替换 ${replaced} 部漫画`, 'success')
    else if (added) toast(t('comics.importSuccess', { count: added }), 'success')
    else if (skipped) toast(`已跳过 ${skipped} 部重复漫画`, 'info')
    for (const f of results.filter(r => !r.ok)) toast(`${f.fileName}: ${f.error}`, 'error', 5000)
  } catch (e: any) {
    toast(e?.message ?? t('common.unknownError'), 'error', 6000)
  } finally {
    importing.value = false
  }
}

// ---- 漫画源管理 ----
const plugins = ref<InstalledComicPlugin[]>([])
const showInstall = ref(false)
const installMode = ref<'file' | 'url'>('file')
const installUrl = ref('')
const installing = ref(false)

function activateComicsListeners() {
  if (!stopReadingLog) stopReadingLog = onReadingLogChange(() => void refreshToday())
  window.addEventListener('keydown', onKeyDown)
}
function deactivateComicsListeners() {
  stopReadingLog?.()
  stopReadingLog = undefined
  window.removeEventListener('keydown', onKeyDown)
}

onMounted(() => {
  if (!library.loaded) void library.refresh()
  plugins.value = listPlugins()
  void refreshToday()
  activateComicsListeners()
})
onActivated(() => {
  plugins.value = listPlugins()
  void refreshToday()
  activateComicsListeners()
})
onDeactivated(deactivateComicsListeners)
onBeforeUnmount(deactivateComicsListeners)
function refreshPlugins() { plugins.value = listPlugins() }

async function onPluginFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  installing.value = true
  try {
    let ok = 0
    for (const file of files) {
      try { await installFromFile(file); ok++ }
      catch (e: any) { toast(`${file.name}: ${e?.message ?? e}`, 'error', 6000) }
    }
    refreshPlugins()
    if (ok) {
      toast(t('comics.installSuccess', { count: ok }), 'success')
      showInstall.value = false
    }
  } finally {
    installing.value = false
  }
}

async function onInstallUrl() {
  const url = installUrl.value.trim()
  if (!url) return
  installing.value = true
  try {
    await installFromUrl(url)
    refreshPlugins()
    installUrl.value = ''
    showInstall.value = false
    toast(t('comics.installSuccess', { count: 1 }), 'success')
  } catch (e: any) {
    toast(e?.message ?? t('common.unknownError'), 'error', 6000)
  } finally {
    installing.value = false
  }
}

function togglePlugin(plugin: InstalledComicPlugin) {
  setPluginEnabled(plugin.uuid, !plugin.enabled)
  refreshPlugins()
}

async function uninstall(plugin: InstalledComicPlugin) {
  const ok = await askConfirm(
    t('comics.uninstallConfirm', { name: plugin.name }),
    deleteConfirmOptions(t('comics.uninstall')),
  )
  if (!ok) return
  removePlugin(plugin.uuid)
  refreshPlugins()
  toast(t('comics.uninstalled'), 'success')
}

function openSource(plugin: InstalledComicPlugin) {
  router.push(`/comics/source/${encodeURIComponent(plugin.uuid)}`)
}

function openSettings(plugin: InstalledComicPlugin) {
  router.push(`/comics/settings/${encodeURIComponent(plugin.uuid)}`)
}

function openStore() {
  router.push('/comics/store')
}

// ---- 插件更新检测 ----
const checkingUpdates = ref(false)
const updatingUuid = ref('')
const updatingAll = ref(false)
/** 有更新的插件, 按 uuid / storeUuid 建索引 */
const updates = ref<Map<string, StoreUpdate>>(new Map())
const updatableCount = computed(() => plugins.value.filter(p => !!updateFor(p)).length)

function updateFor(plugin: InstalledComicPlugin): StoreUpdate | undefined {
  return updates.value.get(plugin.uuid) ?? updates.value.get(plugin.storeUuid ?? '')
}

async function checkForUpdates() {
  if (checkingUpdates.value) return
  checkingUpdates.value = true
  try {
    const list = await checkUpdates()
    const map = new Map<string, StoreUpdate>()
    for (const item of list) {
      map.set(item.installed.uuid, item)
      if (item.installed.storeUuid) map.set(item.installed.storeUuid, item)
    }
    updates.value = map
    if (list.length) {
      toast(t('comics.updatesFound', { count: list.length }), 'success')
    } else {
      toast(t('comics.noUpdates'), 'info')
    }
  } catch (e: any) {
    toast(e?.message ?? t('common.unknownError'), 'error', 6000)
  } finally {
    checkingUpdates.value = false
  }
}

async function updatePlugin(plugin: InstalledComicPlugin) {
  const item = updateFor(plugin)
  if (!item || updatingUuid.value) return
  updatingUuid.value = plugin.uuid
  try {
    await installStoreEntry(item.entry)
    updates.value = new Map([...updates.value].filter(([k]) => k !== plugin.uuid && k !== (plugin.storeUuid ?? '')))
    refreshPlugins()
    toast(t('comics.updateSuccess', { name: plugin.name }), 'success')
  } catch (e: any) {
    toast(e?.message ?? t('common.unknownError'), 'error', 6000)
  } finally {
    updatingUuid.value = ''
  }
}

async function updateAllPlugins() {
  if (updatingAll.value || updatingUuid.value) return
  const targets = plugins.value.filter(p => !!updateFor(p))
  if (!targets.length) return
  updatingAll.value = true
  let okCount = 0
  let failCount = 0
  for (const plugin of targets) {
    const item = updateFor(plugin)
    if (!item) continue
    updatingUuid.value = plugin.uuid
    try {
      await installStoreEntry(item.entry)
      updates.value = new Map([...updates.value].filter(([k]) => k !== plugin.uuid && k !== (plugin.storeUuid ?? '')))
      okCount++
    } catch {
      failCount++
    }
  }
  updatingUuid.value = ''
  updatingAll.value = false
  refreshPlugins()
  if (failCount) toast(t('comics.updateAllPartial', { ok: okCount, fail: failCount }), 'info', 6000)
  else toast(t('comics.updateAllDone', { count: okCount }), 'success')
}
</script>

<template>
  <div class="comics">
    <header class="toolbar">
      <div class="heading">
        <h1>{{ activeTab === 'sources' ? t('nav.comicSources') : t('comics.local') }}</h1>
        <span v-if="activeTab === 'local' && shelfItems.length" class="count">{{ t('comics.totalCount', { count: shelfItems.length }) }}</span>
      </div>
      <div class="spacer" />
      <div v-if="activeTab === 'local'" class="search-field">
        <svg class="search-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16.5 16.5 4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        <input v-model="keyword" class="input search" type="search" :placeholder="t('comics.searchLocal')" :aria-label="t('comics.searchLocal')" />
      </div>
      <button v-if="activeTab === 'sources'" class="btn" @click="openStore">
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 6h16v12H4zM4 10h16M9 6v12"/></svg>
        {{ t('comics.store') }}
      </button>
      <template v-if="activeTab === 'local'">
        <button class="btn btn-primary" :disabled="importing" @click="fileInput?.click()">
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M12 5v14M5 12h14"/></svg>
          {{ t('comics.import') }}
        </button>
      </template>
      <input ref="fileInput" type="file" accept=".cbz,.cbr,.zip,application/x-cbz,application/x-cbr,application/zip" multiple hidden @change="onFiles" />
    </header>

    <!-- 最近阅读 Hero: 封面同源氛围柔光 + 立体叠页书封 + 今日/本周/藏漫统计 -->
    <section v-if="activeTab === 'local' && resumeComic" class="resume hero-resume card" role="button" tabindex="0" :aria-label="`${t('library.continueReading')}: ${resumeComic.title}`" @click="openBook(resumeComic)" @keydown.enter.prevent="openBook(resumeComic)">
      <div class="hero-ambient" aria-hidden="true">
        <img v-if="library.coverUrls[resumeComic.id]" :src="library.coverUrls[resumeComic.id]" class="hero-ambient-img" alt="" decoding="async" />
      </div>
      <div class="hero-cover-wrap" aria-hidden="true">
        <div class="resume-cover">
          <img v-if="library.coverUrls[resumeComic.id]" :src="library.coverUrls[resumeComic.id]" alt="" decoding="async" />
          <span v-else class="resume-cover-title">{{ shortTitle(resumeComic.title) }}</span>
        </div>
      </div>
      <div class="resume-info">
        <span class="resume-eyebrow"><span class="hero-dot" aria-hidden="true" />{{ t('library.continueReadingAgo', { time: agoText(resumeComic.lastReadAt!) }) }}</span>
        <span class="resume-title">{{ shortTitle(resumeComic.title) }}</span>
        <span class="resume-author">{{ shortAuthor(resumeComic.author) || t('common.anonymous') }}</span>
        <span class="resume-foot">
          <span class="resume-track" aria-hidden="true"><span class="resume-fill" :style="{ width: `${Math.max(resumePercent, 2)}%` }" /></span>
          <span class="resume-pct">{{ resumePercent }}%</span>
          <span class="resume-go" aria-hidden="true">{{ t('library.continue') }}</span>
        </span>
      </div>
      <div v-if="!phone" class="resume-stats">
        <div class="resume-stat" :title="t('stats.libraryTodayTitle', { m: todayMinutes })">
          <b>{{ todayMinutes }}<small>{{ goalMinutes > 0 ? t('library.statGoalMinutes', { goal: goalMinutes }) : t('library.statMinutes') }}</small></b>
          <span :class="{ done: todayDone }">{{ t('library.statToday') }}</span>
        </div>
        <div class="resume-stat">
          <b>{{ weekStat.value }}<small>{{ weekStat.unit }}</small></b>
          <span>{{ t('library.statWeek') }}</span>
        </div>
        <div class="resume-stat">
          <b>{{ shelfItems.length }}<small>{{ t('comics.unitVolume') }}</small></b>
          <span>{{ t('comics.local') }}</span>
        </div>
      </div>
    </section>

    <!-- 本地漫画与漫画源已拆分为独立一级导航 -->

    <section v-if="activeTab === 'local'" class="comic-section">
      <!-- 状态分段筛选 + 标签 + 封面密度切换 -->
      <div v-if="localComics.length" class="shelf-filter-bar">
        <div class="shelf-filter-left">
          <div class="status-pills" role="tablist">
            <button type="button" role="tab" class="status-pill" :class="{ active: statusFilter === 'all' }" :aria-selected="statusFilter === 'all'" @click="statusFilter = 'all'">{{ t('library.filterAll') }} {{ statusCounts.all }}</button>
            <button type="button" role="tab" class="status-pill" :class="{ active: statusFilter === 'reading' }" :aria-selected="statusFilter === 'reading'" @click="statusFilter = 'reading'">{{ t('comics.statusReading') }} {{ statusCounts.reading }}</button>
            <button type="button" role="tab" class="status-pill" :class="{ active: statusFilter === 'unread' }" :aria-selected="statusFilter === 'unread'" @click="statusFilter = 'unread'">{{ t('comics.statusUnread') }} {{ statusCounts.unread }}</button>
            <button type="button" role="tab" class="status-pill" :class="{ active: statusFilter === 'done' }" :aria-selected="statusFilter === 'done'" @click="statusFilter = 'done'">{{ t('comics.statusDone') }} {{ statusCounts.done }}</button>
          </div>
          <template v-if="allTags.length">
            <button
              v-for="tag in allTags"
              :key="tag"
              class="tag-chip"
              :class="{ active: tagFilter === tag }"
              :aria-pressed="tagFilter === tag"
              @click="tagFilter = tagFilter === tag ? '' : tag"
            >{{ tag }}</button>
          </template>
        </div>
        <div class="shelf-filter-right">
          <div class="status-pills density-pills" role="group" :aria-label="t('comics.coverDensity')">
            <button type="button" class="status-pill" :class="{ active: shelfDensity === 'compact' }" @click="shelfDensity = 'compact'">{{ t('comics.densityCompact') }}</button>
            <button type="button" class="status-pill" :class="{ active: shelfDensity === 'normal' }" @click="shelfDensity = 'normal'">{{ t('comics.densityNormal') }}</button>
            <button type="button" class="status-pill" :class="{ active: shelfDensity === 'large' }" @click="shelfDensity = 'large'">{{ t('comics.densityLarge') }}</button>
          </div>
          <AppSelect v-model="sortBy" class="input sort-select" :aria-label="t('common.sortBy')">
            <option value="recent">{{ t('library.sortRecent') }}</option>
            <option value="added">{{ t('library.sortAdded') }}</option>
            <option value="title">{{ t('library.sortTitle') }}</option>
            <option value="author">{{ t('library.sortAuthor') }}</option>
          </AppSelect>
          <button
            class="btn"
            :class="manageMode ? 'btn-primary' : 'btn-ghost'"
            :aria-pressed="manageMode"
            @click="toggleManage"
          >
            {{ manageMode ? t('common.done') : t('library.manage') }}
          </button>
        </div>
      </div>

      <div
        v-if="filtered.length && phone"
        class="grid"
      >
        <BookCard
          v-for="item in filtered"
          :key="item.key"
          :book="item.cardBook"
          :cover-url="library.coverUrls[item.coverBookId]"
          :series-count="item.isSeries ? item.chapters.length : undefined"
          compact
          :selectable="manageMode"
          :selected="isItemSelected(item)"
          :sendable="settings.features.transfer && !item.isSeries"
          @open="openShelfItem(item)"
          @remove="removeShelfItem(item)"
          @long-press="onLongPressItem(item)"
          @toggle-select="toggleSelectItem(item)"
          @toggle-pin="togglePinItem(item)"
          @rename="openRenameItem(item)"
          @export="exportShelfItem(item)"
          @send="sendBookToDevices(item.resumeBook.id)"
          @toggle-private="setPrivateItem(item, !item.cardBook.noSync)"
        />
      </div>
      <div
        v-else-if="filtered.length"
        ref="shelfGridRef"
        class="shelf-rows"
        :class="[`density-${shelfDensity}`]"
      >
        <div v-for="(row, rowIdx) in shelfRows" :key="rowIdx" class="shelf-row">
          <div class="shelf-row-grid" :style="{ '--shelf-cols': shelfCols }">
            <BookCard
              v-for="item in row"
              :key="item.key"
              :book="item.cardBook"
              :cover-url="library.coverUrls[item.coverBookId]"
              :series-count="item.isSeries ? item.chapters.length : undefined"
              glass-shelf
              :selectable="manageMode"
              :selected="isItemSelected(item)"
              :sendable="settings.features.transfer && !item.isSeries"
              @open="openShelfItem(item)"
              @remove="removeShelfItem(item)"
              @long-press="onLongPressItem(item)"
              @toggle-select="toggleSelectItem(item)"
              @toggle-pin="togglePinItem(item)"
              @rename="openRenameItem(item)"
              @export="exportShelfItem(item)"
              @send="sendBookToDevices(item.resumeBook.id)"
              @toggle-private="setPrivateItem(item, !item.cardBook.noSync)"
            />
          </div>
          <div class="gallery-shelf" aria-hidden="true">
            <div class="gallery-shelf-top" />
            <div class="gallery-shelf-front" />
            <div class="gallery-shelf-glow" />
          </div>
        </div>
      </div>
      <div v-else class="empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="10" rx="1"/><rect x="13" y="3" width="8" height="6" rx="1"/><rect x="3" y="15" width="8" height="6" rx="1"/><rect x="13" y="11" width="8" height="10" rx="1"/></svg>
        </div>
        <p class="empty-title">{{ keyword || tagFilter || statusFilter !== 'all' ? t('comics.noMatch') : t('comics.localEmptyTitle') }}</p>
        <p class="hint">{{ t('comics.localEmptyHint') }}</p>
        <div class="empty-actions">
          <button class="btn btn-primary" @click="fileInput?.click()">{{ t('comics.import') }}</button>
        </div>
      </div>

      <!-- 桌面批量操作栏 -->
      <div v-if="manageMode" class="batch-bar card" role="toolbar" :aria-label="t('library.manage')">
        <span class="batch-count">{{ t('library.selectedCount', { count: selectedIds.size }) }}</span>
        <button class="btn btn-sm" @click="selectAll">
          {{ allVisibleSelected ? t('library.deselectAll') : t('library.selectAll') }}
        </button>
        <button class="btn btn-sm" :disabled="selectedComics.length < 2" @click="openMergeModal">合并为合集</button>
        <button class="btn btn-sm" :disabled="!selectedIds.size" @click="batchPin(!allSelectedPinned)">{{ allSelectedPinned ? t('library.unpin') : t('library.pin') }}</button>
        <button class="btn btn-sm" :disabled="!selectedIds.size" @click="batchPrivate(!allSelectedPrivate)">{{ allSelectedPrivate ? t('library.unsetPrivate') : t('library.setPrivate') }}</button>
        <button class="btn btn-sm" :disabled="!selectedIds.size" @click="showTagModal = true">{{ t('library.setTags') }}</button>
        <button class="btn btn-sm" :disabled="!selectedIds.size" @click="batchExport">{{ t('library.batchExport') }}</button>
        <button class="btn btn-sm btn-danger" :disabled="!selectedIds.size" @click="batchDelete">{{ t('common.delete') }}</button>
        <button class="btn btn-sm" @click="toggleManage">{{ t('common.done') }}</button>
      </div>
    </section>

    <section v-else class="comic-section">
      <div class="section-head">
        <span v-if="plugins.length" class="count">{{ t('comics.sourceCount', { count: plugins.length }) }}</span>
        <div class="spacer" />
        <button v-if="updatableCount > 0" class="btn btn-update" :disabled="updatingAll || !!updatingUuid" @click="updateAllPlugins">
          {{ updatingAll ? t('comics.updating') : t('comics.updateAll', { count: updatableCount }) }}
        </button>
        <button class="btn" :disabled="checkingUpdates || !plugins.length" @click="checkForUpdates">
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></svg>
          {{ checkingUpdates ? t('comics.checkingUpdates') : t('comics.checkUpdates') }}
        </button>
        <button class="btn" @click="showInstall = true">
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M11 13H5a1 1 0 1 1 0-2h6V5a1 1 0 1 1 2 0v6h6a1 1 0 1 1 0 2h-6v6a1 1 0 1 1-2 0v-6z"/></svg>
          {{ t('comics.installSource') }}
        </button>
      </div>

      <div v-if="plugins.length" class="source-grid">
        <article v-for="plugin in plugins" :key="plugin.uuid" class="source-card" :class="{ 'is-disabled': !plugin.enabled }">
          <div class="source-top">
            <img v-if="plugin.iconUrl" :src="plugin.iconUrl" class="source-icon" alt="" referrerpolicy="no-referrer" />
            <div v-else class="source-icon source-icon-fallback" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9S14.5 18.3 12 21c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/></svg>
            </div>
            <div class="source-meta">
              <div class="source-name">
                {{ plugin.name }}
                <span v-if="plugin.version" class="source-version">v{{ plugin.version }}</span>
                <span v-if="!plugin.enabled" class="source-badge">{{ t('comics.disabled') }}</span>
                <span v-if="updateFor(plugin)" class="source-badge source-update-badge">{{ t('comics.hasUpdate') }}</span>
              </div>
              <p class="source-desc">{{ plugin.describe || plugin.origin }}</p>
            </div>
          </div>
          <div class="source-actions">
            <button class="btn btn-primary" :disabled="!plugin.enabled" @click="openSource(plugin)">{{ t('comics.openSource') }}</button>
            <button v-if="updateFor(plugin)" class="btn btn-update" :disabled="updatingUuid === plugin.uuid" @click="updatePlugin(plugin)">
              {{ updatingUuid === plugin.uuid ? t('comics.updating') : t('comics.updateTo', { version: updateFor(plugin)!.entry.version }) }}
            </button>
            <button class="btn" @click="openSettings(plugin)">{{ t('comics.pluginSettings') }}</button>
            <button class="btn" @click="togglePlugin(plugin)">{{ plugin.enabled ? t('comics.disable') : t('comics.enable') }}</button>
            <button class="btn btn-ghost" @click="uninstall(plugin)">{{ t('comics.uninstall') }}</button>
          </div>
        </article>
      </div>
      <div v-else class="empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9S14.5 18.3 12 21c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/></svg>
        </div>
        <p class="empty-title">{{ t('comics.sourcesEmptyTitle') }}</p>
        <p class="hint">{{ t('comics.sourcesEmptyHint') }}</p>
        <div class="empty-actions">
          <button class="btn btn-primary" @click="showInstall = true">{{ t('comics.installSource') }}</button>
        </div>
      </div>
    </section>

    <AppModal v-if="showInstall" :title="t('comics.installSource')" :description="t('comics.installHint')" @close="showInstall = false">
      <div class="install-dialog">
        <div class="install-tabs" role="tablist">
          <button type="button" :class="{ active: installMode === 'file' }" role="tab" :aria-selected="installMode === 'file'" @click="installMode = 'file'">{{ t('comics.installFromFile') }}</button>
          <button type="button" :class="{ active: installMode === 'url' }" role="tab" :aria-selected="installMode === 'url'" @click="installMode = 'url'">{{ t('comics.installFromUrl') }}</button>
        </div>
        <div v-if="installMode === 'file'" class="install-body">
          <button class="btn btn-primary" :disabled="installing" @click="pluginFileInput?.click()">{{ t('comics.choosePluginFile') }}</button>
          <input ref="pluginFileInput" type="file" accept=".js,.cjs,.mjs,text/javascript,application/javascript" multiple hidden @change="onPluginFiles" />
          <p class="hint">{{ t('comics.pluginFileHint') }}</p>
        </div>
        <div v-else class="install-body">
          <input v-model="installUrl" class="search install-input" type="url" :placeholder="t('comics.sourceUrlPlaceholder')" @keyup.enter="onInstallUrl" />
          <button class="btn btn-primary" :disabled="installing || !installUrl.trim()" @click="onInstallUrl">{{ t('comics.install') }}</button>
          <p class="hint">{{ t('comics.urlHint') }}</p>
        </div>
      </div>
    </AppModal>

    <!-- 合并为合集弹窗 -->
    <AppModal v-if="showMergeModal" :title="`合并 ${selectedComics.length} 本漫画为合集`" description="将选中的漫画归入同一部合集，底层文件保持不变，随时可在合集内调整顺序或拆分。" @close="showMergeModal = false">
      <div class="tag-dialog">
        <input v-model="mergeTitleDraft" v-autofocus class="input full" placeholder="输入合集名称" aria-label="合集名称" @keyup.enter="confirmMergeSeries" />
        <div class="form-actions">
          <span class="spacer" />
          <button class="btn btn-sm" @click="showMergeModal = false">{{ t('common.cancel') }}</button>
          <button class="btn btn-sm btn-primary" :disabled="!mergeTitleDraft.trim()" @click="confirmMergeSeries">合并</button>
        </div>
      </div>
    </AppModal>
    <!-- 批量标签弹窗 -->
    <AppModal v-if="showTagModal" :title="t('library.tagModalTitle', { count: selectedIds.size })" @close="showTagModal = false">
      <div class="tag-dialog">
        <input v-model="tagDraft" v-autofocus class="input full" :placeholder="t('library.tagPlaceholder')" :aria-label="t('library.setTags')" @keyup.enter="batchTag" />
        <div class="form-actions">
          <button class="btn btn-sm" @click="batchClearTags">{{ t('library.clearTags') }}</button>
          <span class="spacer" />
          <button class="btn btn-sm" @click="showTagModal = false">{{ t('common.cancel') }}</button>
          <button class="btn btn-sm btn-primary" :disabled="!tagDraft.trim()" @click="batchTag">{{ t('common.add') }}</button>
        </div>
      </div>
    </AppModal>
    <!-- 重命名弹窗 -->
    <AppModal v-if="renameTarget" :title="t('book.renameTitle')" :description="t('book.renameHint')" @close="renameTarget = null">
      <div class="tag-dialog">
        <input v-model="renameDraft" v-autofocus class="input full" :placeholder="t('book.renamePlaceholder')" :aria-label="t('book.rename')" @keyup.enter="confirmRename" />
        <div class="form-actions">
          <span class="spacer" />
          <button class="btn btn-sm" @click="renameTarget = null">{{ t('common.cancel') }}</button>
          <button class="btn btn-sm btn-primary" :disabled="!renameDraft.trim()" @click="confirmRename">{{ t('common.save') }}</button>
        </div>
      </div>
    </AppModal>

    <!-- 添加漫画到当前合集弹窗 (z-index 1300 高于合集弹窗 1050) -->
    <AppModal
      v-if="showAddToSeriesModal && activeSeries"
      wide
      title="添加漫画到合集"
      :description="`目标合集：《${activeSeries.cardBook.title}》`"
      @close="showAddToSeriesModal = false"
    >
      <div class="add-series-dialog">
        <input
          v-model="addToSeriesQuery"
          v-autofocus
          class="input full"
          placeholder="搜索本地漫画或合集名称…"
          aria-label="搜索本地漫画"
        />
        <div v-if="addToSeriesCandidates.length" class="add-series-list">
          <label
            v-for="cand in addToSeriesCandidates"
            :key="cand.key"
            class="add-series-row"
            :class="{ selected: addToSeriesSelected.has(cand.key) }"
          >
            <input
              type="checkbox"
              :checked="addToSeriesSelected.has(cand.key)"
              @change="toggleAddToSeriesItem(cand.key)"
            />
            <div class="add-series-thumb">
              <img v-if="library.coverUrls[cand.coverBookId]" :src="library.coverUrls[cand.coverBookId]" alt="" decoding="async" />
              <span v-else>{{ shortTitle(cand.cardBook.title) }}</span>
            </div>
            <div class="add-series-info">
              <span class="add-series-title">{{ cand.cardBook.title }}</span>
              <span v-if="cand.isSeries" class="add-series-sub">合集 · {{ cand.chapters.length }} 话</span>
            </div>
          </label>
        </div>
        <p v-else class="add-series-empty">没有可添加的其他本地漫画</p>
      </div>
      <template #footer>
        <div class="add-series-footer">
          <span class="add-series-count">已选 {{ addToSeriesSelectedBookCount }} 本</span>
          <span class="spacer" />
          <button class="btn btn-sm" @click="showAddToSeriesModal = false">{{ t('common.cancel') }}</button>
          <button
            class="btn btn-sm btn-primary"
            :disabled="!addToSeriesSelected.size || addToSeriesBusy"
            @click="confirmAddToSeries"
          >确认添加</button>
        </div>
      </template>
    </AppModal>

    <!-- 方案 C：本地多话漫画居中 Liquid Glass 作品详情弹窗（每章展示独立缩略封面） -->
    <Teleport to="body">
      <div v-if="activeSeries" class="series-mask" @click.self="activeSeriesKey = null">
        <section class="series-modal" role="dialog" aria-modal="true" :aria-label="activeSeries.cardBook.title">
          <div class="series-hero">
            <div v-if="library.coverUrls[activeSeries.coverBookId]" class="series-hero-ambient" aria-hidden="true">
              <img :src="library.coverUrls[activeSeries.coverBookId]" alt="" decoding="async" />
            </div>
            <div class="series-hero-cover">
              <img v-if="library.coverUrls[activeSeries.coverBookId]" :src="library.coverUrls[activeSeries.coverBookId]" alt="" decoding="async" />
              <span v-else class="series-hero-fallback">{{ shortTitle(activeSeries.cardBook.title) }}</span>
            </div>
            <div class="series-hero-meta">
              <div class="series-hero-top">
                <h2 class="series-hero-title">{{ activeSeries.cardBook.title }}</h2>
                <button type="button" class="btn btn-ghost series-close" :aria-label="t('common.close')" @click="activeSeriesKey = null">
                  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
                </button>
              </div>
              <div class="series-hero-stats">
                <span v-if="activeSeries.cardBook.author">{{ activeSeries.cardBook.author }}</span>
                <span>共 {{ activeSeries.chapters.length }} 话</span>
                <span>已读完 {{ seriesDoneCount(activeSeries) }} / {{ activeSeries.chapters.length }} 话</span>
              </div>
              <div class="series-hero-actions">
                <button type="button" class="btn btn-primary" @click="openBook(activeSeries.resumeBook)">
                  继续阅读 · 第 {{ seriesResumeChapterOrder(activeSeries) }} 话
                </button>
                <button type="button" class="btn" @click="exportShelfItem(activeSeries)">整部导出</button>
                <button type="button" class="btn" @click="openAddToSeriesModal">添加漫画</button>
                <button type="button" class="btn" @click="splitWholeSeries(activeSeries)">拆分合集</button>
                <button type="button" class="btn btn-danger" @click="removeShelfItem(activeSeries)">删除整部</button>
              </div>
            </div>
          </div>
          <div class="series-chapters">
            <div class="series-chapters-head">
              <span>本地章节目录（阅读器内支持上一话 / 下一话连续切换）</span>
              <div class="series-chapters-tools">
                <button
                  v-if="seriesReorderMode"
                  type="button"
                  class="btn btn-sm btn-ghost"
                  @click="resetSeriesChapterOrder(activeSeries)"
                >按名称重排</button>
                <button
                  type="button"
                  class="btn btn-sm"
                  :class="{ 'btn-primary': seriesReorderMode }"
                  @click="seriesReorderMode = !seriesReorderMode"
                >{{ seriesReorderMode ? '完成排序' : '调整顺序' }}</button>
                <span>{{ activeSeries.chapters.length }} 话</span>
              </div>
            </div>
            <div class="series-chapter-grid">
              <div
                v-for="(ch, idx) in activeSeries.chapters"
                :key="ch.book.id"
                class="series-ch-card"
                :class="{ 'is-current': ch.book.id === activeSeries.resumeBook.id, 'is-reordering': seriesReorderMode }"
                role="button"
                tabindex="0"
                @click="!seriesReorderMode && openBook(ch.book)"
                @keydown.enter.prevent="!seriesReorderMode && openBook(ch.book)"
              >
                <div class="series-ch-thumb">
                  <img
                    v-if="library.coverUrls[ch.book.id] || library.coverUrls[activeSeries.coverBookId]"
                    :src="library.coverUrls[ch.book.id] || library.coverUrls[activeSeries.coverBookId]"
                    alt=""
                    loading="lazy"
                    decoding="async"
                  />
                  <span v-else class="series-ch-thumb-num">{{ ch.order }}</span>
                  <span
                    v-if="library.coverUrls[ch.book.id] || library.coverUrls[activeSeries.coverBookId]"
                    class="series-ch-badge"
                  >{{ ch.order }}</span>
                </div>
                <div class="series-ch-info">
                  <div class="series-ch-name" :title="ch.chapterName">{{ ch.chapterName }}</div>
                  <div class="series-ch-meta">
                    <span :class="{ 'is-done': chapterPercent(ch.book) >= 99 }">
                      {{ chapterPercent(ch.book) >= 99 ? t('library.finished') : chapterPercent(ch.book) > 0 ? `${chapterPercent(ch.book)}%` : t('library.unread') }}
                    </span>
                    <span class="series-ch-bar" :class="{ 'is-done': chapterPercent(ch.book) >= 99 }">
                      <i :style="{ width: `${chapterPercent(ch.book)}%` }" />
                    </span>
                  </div>
                </div>
                <div v-if="seriesReorderMode" class="series-ch-order-btns" @click.stop>
                  <button
                    type="button"
                    class="series-ch-op"
                    title="上移"
                    aria-label="上移"
                    :disabled="idx === 0"
                    @click="moveSeriesChapter(activeSeries, idx, -1)"
                  >↑</button>
                  <button
                    type="button"
                    class="series-ch-op"
                    title="下移"
                    aria-label="下移"
                    :disabled="idx === activeSeries.chapters.length - 1"
                    @click="moveSeriesChapter(activeSeries, idx, 1)"
                  >↓</button>
                  <button
                    type="button"
                    class="series-ch-op"
                    title="移出合集"
                    aria-label="移出合集"
                    @click="detachSingleChapter(ch.book, ch.chapterName)"
                  >↗</button>
                </div>
                <button
                  v-else
                  type="button"
                  class="series-ch-del"
                  :title="t('common.delete')"
                  :aria-label="t('common.delete')"
                  @click.stop="removeSingleChapter(ch.book, ch.chapterName)"
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.comics {
  min-height: 100%;
  max-width: calc(var(--page-max) + 2 * var(--page-x));
  margin: 0 auto;
  padding: 0 var(--page-x) calc(var(--page-bottom) + var(--lr-safe-bottom));
  position: relative;
}
.toolbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 calc(-1 * var(--page-x)) 18px;
  padding: calc(var(--page-top) + 20px) calc(var(--page-x) + var(--chrome-inset-right)) 12px var(--page-x);
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}
@media (prefers-reduced-transparency: reduce) {
  .toolbar { background: var(--bg); }
}
.heading { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.toolbar h1 { font-size: var(--page-title); font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; }
.count { color: var(--text-3); font-size: 13px; white-space: nowrap; }
.spacer { flex: 1; }
.search-field { position: relative; display: flex; align-items: center; width: 320px; max-width: 100%; }
.search-icon { position: absolute; left: 12px; color: var(--text-3); pointer-events: none; }
/* 搜索框跟按钮同高同字号, 否则一排控件高矮不齐 */
.search { width: 100%; height: var(--control-h); padding: 0 30px 0 34px; font-size: 13px; border-color: transparent; border-radius: var(--radius-pill); background: var(--surface-2); }
.toolbar .btn { padding: 0 12px; font-size: var(--fs-sm); }
.comic-section { margin-top: 12px; }

/* 最近阅读 Hero（封面同源氛围柔光 + 立体叠页书封） */
.resume {
  position: relative; overflow: hidden;
  display: flex; gap: 18px; max-width: none; margin: 4px 0 22px;
  padding: 18px 22px; border: 1px solid color-mix(in srgb, var(--border-strong) 55%, transparent);
  border-radius: var(--radius-xl);
  box-shadow: none; cursor: pointer;
  transition: transform var(--dur) var(--ease-fluid);
}
.resume:hover { transform: translateY(-2px); }
.resume:active { transform: scale(0.99); transition-duration: 90ms; }
.resume:active { transform: none; }
.resume:focus-visible { outline: none; box-shadow: var(--ring); }
.hero-ambient {
  position: absolute; inset: 0; pointer-events: none; z-index: 0; overflow: hidden; contain: strict;
  background: radial-gradient(520px 240px at 12% 50%, color-mix(in srgb, var(--brand) 14%, transparent), transparent 70%);
}
.hero-ambient-img {
  width: 100%; height: 100%; object-fit: cover;
  filter: blur(24px) saturate(1.35);
  transform: scale(1.18);
  opacity: var(--hero-ambient-opacity);
}
.hero-cover-wrap {
  position: relative; z-index: 1; flex-shrink: 0; padding-right: 6px;
  transform: perspective(640px) rotateY(-8deg); transform-origin: left center;
  transition: transform var(--dur-slow) var(--ease);
}
.resume:hover .hero-cover-wrap { transform: perspective(640px) rotateY(-12deg) translateY(-2px); }
.hero-cover-wrap::before {
  content: ''; position: absolute; top: 4px; right: 2px; bottom: 4px; left: 8px;
  border-radius: var(--radius-sm); z-index: 0;
  background: color-mix(in srgb, var(--card) 92%, var(--border));
  border: 1px solid color-mix(in srgb, var(--border-strong) 70%, transparent);
}
.resume-cover {
  position: relative; z-index: 1; flex-shrink: 0; width: 78px; aspect-ratio: 3 / 4;
  border-radius: var(--radius-sm); overflow: hidden;
  background: var(--cover-paper-0); color: var(--cover-ink-0); box-shadow: var(--shadow-md);
}
.resume-cover::after {
  content: ''; position: absolute; inset: 0; border-radius: inherit;
  box-shadow: inset 0 0 0 1px var(--cover-edge);
  background: linear-gradient(90deg, rgba(255, 255, 255, 0.22) 0, rgba(0, 0, 0, 0.16) 4%, rgba(255, 255, 255, 0.12) 6.5%, transparent 12%);
}
.resume-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.resume-cover-title {
  display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden;
  padding: 10px 8px; font-family: 'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'STSong', serif;
  font-size: var(--fs-xs); font-weight: 600; line-height: 1.4;
}
.resume-info { position: relative; z-index: 1; flex: 1; min-width: 0; display: flex; flex-direction: column; }
.resume-eyebrow { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-caption); font-weight: var(--fw-semibold); color: var(--brand); }
.hero-dot { width: 6px; height: 6px; border-radius: var(--radius-pill); background: var(--brand); }
.resume-title {
  margin-top: 4px; font-size: var(--fs-subtitle); font-weight: 600; line-height: 1.35;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.resume-author { margin-top: 2px; font-size: 13px; color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.resume-foot { margin-top: auto; padding-top: 10px; display: flex; align-items: center; gap: 10px; }
.resume-track { flex: 1; height: 5px; border-radius: var(--radius-pill); background: color-mix(in srgb, var(--text) 10%, transparent); overflow: hidden; }
.resume-fill { display: block; height: 100%; border-radius: var(--radius-pill); background: var(--brand); }
.resume-pct { font-size: 12px; color: var(--text-2); font-weight: var(--fw-semibold); font-variant-numeric: tabular-nums; }
.resume-go {
  flex-shrink: 0; height: var(--control-h-sm); padding: 0 12px; border-radius: var(--radius);
  display: inline-flex; align-items: center; background: var(--brand); color: var(--on-brand); font-size: var(--fs-caption); font-weight: var(--fw-medium);
}
.resume-stats { position: relative; z-index: 1; }

/* 状态筛选胶囊 + 封面密度切换 */
.shelf-filter-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  margin-bottom: 20px;
}
.shelf-filter-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.shelf-filter-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.status-pills {
  display: inline-flex; padding: 3px; border-radius: var(--radius-pill);
  background: var(--surface-2); gap: 2px;
}
.status-pill {
  border: 0; background: transparent; color: var(--text-2);
  font-size: var(--fs-caption); font-weight: var(--fw-medium);
  padding: 4px 11px; border-radius: var(--radius-pill);
  cursor: pointer; transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.status-pill:hover { color: var(--text); }
.status-pill.active {
  background: var(--card); color: var(--text); font-weight: var(--fw-semibold);
  box-shadow: var(--shadow-sm);
}

.comic-tabs { display: flex; gap: 4px; margin: 4px 0 0; border-bottom: 1px solid var(--border); }
.comic-tab {
  display: inline-flex; align-items: center; gap: 8px;
  border: 0; background: none; color: var(--text-3);
  padding: 10px 16px 12px; font-size: var(--fs-base); cursor: pointer;
  border-bottom: 2px solid transparent; margin-bottom: -1px;
}
.comic-tab:hover { color: var(--text); }
.comic-tab.active { color: var(--text); border-bottom-color: var(--brand); font-weight: 600; }
.tab-count { font-size: var(--fs-xs); color: var(--text-3); background: var(--surface-2); border-radius: 999px; padding: 1px 7px; }
.section-title { font-size: var(--fs-md); font-weight: 600; margin: 18px 0 14px; color: var(--text-2); }
.section-head { display: flex; align-items: center; gap: 10px; }
.section-head .section-title { margin-right: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 22px 16px; }
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 40px 16px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-lg, 14px);
  background: var(--card);
}
.empty-icon { color: var(--text-3); width: 38px; height: 38px; margin-bottom: 12px; }
.empty-icon svg { width: 100%; height: 100%; }
.empty-title { font-size: var(--fs-md); font-weight: 600; margin: 0 0 6px; }
.hint { color: var(--text-3); font-size: var(--fs-sm); line-height: 1.6; margin: 0; }
.empty-actions { margin-top: 16px; }

/* ---- 漫画源卡片 (沿用藏书页卡片语言) ---- */
.source-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 14px; }
.source-card {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px; border: 1px solid var(--border); border-radius: var(--radius-lg, 14px);
  background: var(--card);
}
.source-card.is-disabled { opacity: 0.6; }
.source-top { display: flex; gap: 12px; align-items: flex-start; min-width: 0; }
.source-icon { width: 36px; height: 36px; border-radius: 9px; object-fit: contain; background: var(--surface-2); flex: none; }
.source-icon-fallback { display: grid; place-items: center; color: var(--text-3); padding: 7px; }
.source-icon-fallback svg { width: 100%; height: 100%; }
.source-meta { min-width: 0; }
.source-name { font-size: var(--fs-base); font-weight: 600; display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; }
.source-version { font-size: var(--fs-xs); font-weight: 400; color: var(--text-3); }
.source-badge { font-size: var(--fs-xs); font-weight: 500; color: var(--text-3); border: 1px solid var(--border); border-radius: 999px; padding: 1px 7px; }
.source-update-badge { color: var(--brand); border-color: var(--brand); }
.btn-update { color: var(--brand); }
.source-desc { margin: 5px 0 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text-3); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.source-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.source-actions .btn { flex: 1; white-space: nowrap; }

/* ---- 安装弹窗: AppModal 的 body 没有内边距, 这里自己留白避免按钮贴边 ---- */
.install-dialog { padding: 16px 20px 20px; }
.install-tabs { display: flex; gap: 6px; margin-bottom: 18px; border-bottom: 1px solid var(--border); }
.install-tabs button { border: 0; background: none; color: var(--text-3); padding: 8px 14px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent; }
.install-tabs button.active { color: var(--text); border-bottom-color: var(--brand); font-weight: 600; }
.install-body { display: flex; flex-direction: column; gap: 12px; align-items: flex-start; }
.install-body .btn { width: 100%; }
.install-input { padding-left: 12px; }

/* ---- 批量管理 / 标签 / 排序 (复刻藏书页) ---- */
.sort-select { width: auto; height: 32px; min-height: 32px; padding: 0 10px; border-color: transparent; background: none; font-size: var(--fs-small); border-radius: var(--radius-sm); }
.sort-select:hover { background: var(--surface-2); }
.tag-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
.tag-chip {
  height: 28px; padding: 0 12px; border: 1px solid var(--border); border-radius: 14px;
  background: var(--card); color: var(--text-2); font-size: 12px; font-weight: 500;
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.tag-chip:hover { border-color: var(--border-strong); color: var(--text); }
.tag-chip:focus-visible { outline: none; box-shadow: var(--ring); }
.tag-chip.active { background: var(--brand-light); border-color: var(--brand); color: var(--brand); }
.batch-bar {
  position: sticky; bottom: calc(16px + var(--lr-safe-bottom)); margin-top: 20px;
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 14px;
  box-shadow: var(--shadow-lg); z-index: 10; animation: menu-in var(--dur) var(--ease);
}
.batch-count { font-size: 13px; font-weight: 600; color: var(--text); min-width: 70px; font-variant-numeric: tabular-nums; }
.tag-dialog { padding: 16px 20px 20px; display: flex; flex-direction: column; gap: 14px; }
.tag-dialog .full { width: 100%; }
.form-actions { display: flex; align-items: center; gap: 8px; }

/* ---- 桌面端 (≥721px): 最近阅读卡片对齐藏书页继续阅读 ---- */
@media (min-width: 721px) {
  .resume {
    max-width: none;
    align-items: center;
    gap: var(--space-6);
    margin: 0 0 var(--space-8);
    padding: var(--space-6);
    border-radius: var(--radius-lg);
  }
  .resume-cover { width: 88px; }
  .resume-cover-title { padding: 12px 10px; font-size: var(--fs-small); }
  .resume-eyebrow { font-size: var(--fs-caption); }
  .resume-title {
    margin-top: var(--space-1);
    font-size: var(--fs-title);
    font-weight: var(--fw-semibold);
    -webkit-line-clamp: 1;
  }
  .resume-author { font-size: var(--fs-small); }
  .resume-foot {
    max-width: 480px;
    margin-top: var(--space-4);
    padding-top: 0;
    gap: var(--space-3);
  }
  .resume-pct { font-size: var(--fs-small); }
  .resume-go {
    height: 32px;
    padding: 0 var(--space-4);
    border-radius: var(--radius-sm);
    font-size: var(--fs-small);
    font-weight: var(--fw-medium);
  }
  .resume-stats {
    flex-shrink: 0;
    display: flex;
    gap: var(--space-8);
    padding: 0 var(--space-4) 0 var(--space-8);
    border-left: 1px solid var(--border);
  }
  .resume-stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    border-radius: var(--radius-sm);
    color: var(--text);
    text-decoration: none;
  }
  .resume-stat b {
    font-size: var(--fs-display);
    font-weight: var(--fw-semibold);
    line-height: 1.15;
    font-variant-numeric: tabular-nums;
    transition: color var(--dur-fast) var(--ease);
  }
  .resume-stat small {
    font-size: var(--fs-small);
    font-weight: var(--fw-regular);
    color: var(--text-3);
  }
  .resume-stat > span { font-size: var(--fs-small); color: var(--text-3); }
  .resume-stat > span.done { color: var(--success); }
  .resume-stat:hover b { color: var(--brand); }
  .resume-stat:focus-visible { outline: none; box-shadow: var(--ring); }
}

/* ---- 方案 C：本地多话漫画作品详情 Liquid Glass 居中弹窗 ---- */
.series-mask {
  position: fixed;
  inset: 0;
  z-index: 1050;
  background: var(--overlay);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
  display: grid;
  place-items: center;
  padding: 20px;
}
.add-series-dialog {
  display: flex; flex-direction: column; gap: 14px;
  padding: 16px 20px;
}
.add-series-list {
  display: flex; flex-direction: column; gap: 8px;
  max-height: 360px; overflow-y: auto; padding-right: 4px;
}
.add-series-row {
  display: flex; align-items: center; gap: 12px;
  padding: 10px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--border); background: var(--surface-2);
  cursor: pointer; transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}
.add-series-row.selected { border-color: var(--brand); background: var(--brand-soft); }
.add-series-row input { flex: none; accent-color: var(--brand); cursor: pointer; }
.add-series-thumb {
  flex: none; width: 38px; height: 50px; border-radius: var(--radius-xs);
  overflow: hidden; background: var(--card); display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-caption); color: var(--text-3);
}
.add-series-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.add-series-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.add-series-title {
  font-size: var(--fs-small); color: var(--text); font-weight: var(--fw-medium);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.add-series-sub { font-size: var(--fs-caption); color: var(--text-3); }
.add-series-empty { margin: 20px 0; text-align: center; font-size: var(--fs-small); color: var(--text-3); }
.add-series-footer { display: flex; align-items: center; gap: 10px; }
.add-series-count { font-size: var(--fs-caption); color: var(--text-2); }
.series-modal {
  width: min(760px, calc(100vw - 36px));
  max-height: min(620px, calc(100vh - 56px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--card) 86%, transparent);
  -webkit-backdrop-filter: blur(28px) saturate(1.55);
  backdrop-filter: blur(28px) saturate(1.55);
  border: 1px solid color-mix(in srgb, var(--border-strong) 70%, transparent);
  box-shadow: var(--shadow-lg);
  color: var(--text);
}
@media (prefers-reduced-transparency: reduce) {
  .series-modal { background: var(--card); }
}
.series-hero {
  position: relative;
  display: flex;
  gap: 18px;
  padding: 20px 22px;
  border-bottom: 1px solid var(--border);
  overflow: hidden;
  flex-shrink: 0;
}
.series-hero-ambient {
  position: absolute;
  inset: -24px;
  pointer-events: none;
  contain: strict;
  opacity: var(--hero-ambient-opacity);
  filter: blur(24px) saturate(1.35);
}
.series-hero-ambient img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.series-hero-cover {
  position: relative;
  z-index: 1;
  width: 84px;
  height: 118px;
  flex: none;
  border-radius: var(--radius);
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-md);
  display: grid;
  place-items: center;
}
.series-hero-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.series-hero-fallback {
  padding: 6px;
  font-size: var(--fs-xs);
  color: var(--text-2);
  text-align: center;
}
.series-hero-meta {
  position: relative;
  z-index: 1;
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
}
.series-hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.series-hero-title {
  margin: 0;
  font-size: var(--fs-title);
  font-weight: var(--fw-semibold);
  line-height: 1.35;
  color: var(--text);
}
.series-close {
  width: var(--control-h-sm);
  height: var(--control-h-sm);
  padding: 0;
  flex: none;
}
.series-hero-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: var(--fs-xs);
  color: var(--text-2);
}
.series-hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.series-chapters {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 22px 20px;
}
.series-chapters-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: var(--fs-xs);
  color: var(--text-3);
  margin-bottom: 12px;
}
.series-chapter-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(215px, 1fr));
  gap: 10px;
}
.series-ch-card {
  position: relative;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 8px 10px;
  border-radius: var(--radius);
  background: var(--surface-2);
  border: 1px solid var(--border);
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.series-ch-card:hover {
  border-color: var(--brand);
  transform: translateY(-1px);
  box-shadow: var(--shadow-sm);
}
.series-ch-card.is-current {
  border-color: var(--brand);
  background: var(--brand-soft);
}
.series-ch-thumb {
  position: relative;
  width: 44px;
  height: 60px;
  flex: none;
  border-radius: var(--radius-xs);
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: grid;
  place-items: center;
}
.series-ch-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.series-ch-thumb-num {
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
  color: var(--text-3);
}
.series-ch-badge {
  position: absolute;
  top: 2px;
  left: 2px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--radius-pill);
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  font-size: 10px;
  font-weight: var(--fw-semibold);
  display: grid;
  place-items: center;
}
.series-ch-card.is-current .series-ch-badge {
  background: var(--brand);
  color: var(--on-brand);
}
.series-ch-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.series-ch-name {
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  color: var(--text);
  line-height: 1.35;
  padding-right: 18px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.series-ch-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-xs);
  color: var(--text-3);
}
.series-ch-meta .is-done {
  color: var(--success);
}
.series-ch-bar {
  flex: 1;
  max-width: 56px;
  height: 4px;
  border-radius: var(--radius-pill);
  background: var(--surface-3);
  overflow: hidden;
}
.series-ch-bar > i {
  display: block;
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--brand);
}
.series-ch-bar.is-done > i {
  background: var(--success);
}
.series-ch-del {
  position: absolute;
  top: 6px;
  right: 6px;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--card);
  color: var(--text-3);
  display: grid;
  place-items: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.series-ch-card:hover .series-ch-del,
.series-ch-del:focus-visible {
  opacity: 1;
}
.series-ch-del:hover {
  color: var(--danger);
}
.series-chapters-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.series-ch-card.is-reordering {
  cursor: default;
}
.series-ch-order-btns {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.series-ch-op {
  width: 24px;
  height: 24px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1;
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: border-color var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}
.series-ch-op:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
  background: var(--brand-soft);
}
.series-ch-op:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
</style>
