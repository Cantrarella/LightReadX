<script setup lang="ts">
/**
 * 漫画源唯一入口: 浏览(插件首页 tab / 云收藏) → 搜索 → Breeze 风格详情
 * → 在线阅读 / 章节下载入库。原「发现」页已并入这里的浏览面板。
 * UI 沿用藏书页与漫画页的卡片、按钮、工具栏语言, 不另起一套视觉。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { toast } from '../services/toast'
import { askConfirm } from '../services/confirm'
import { t } from '../i18n'
import {
  chapterRequestId, coverUrl, getPlugin, search, detail,
} from '../services/comicPlugin'
import { clearSourceSession, getSourceSession, saveSourceSession } from '../services/comicPlugin/sourceSession'
import { useComicCovers } from '../composables/useComicCovers'
import { cancel as cancelTask, downloadState, enqueue, findTask, initDownloads, matchesDownloadedBook, resume } from '../services/comicPlugin/downloadCenter'
import type { DetailChip, DetailMetaGroup } from '../services/comicPlugin/normalize'
import ComicDiscoverPanel from '../components/ComicDiscoverPanel.vue'
import { useLibrary } from '../stores/library'
import { readerPath } from '../services/readerRoute'
import type {
  ComicChapter, ComicPaging, ComicSearchItem, ComicInfo,
} from '../services/comicPlugin/types'

const route = useRoute()
const router = useRouter()
const library = useLibrary()
const uuid = computed(() => String(route.params.uuid ?? ''))
const plugin = computed(() => getPlugin(uuid.value))
/** 设置页「查看云端收藏」会带 ?tab=cloudFavorite 落到对应 tab */
const initialTab = computed(() => String(route.query.tab ?? ''))

const view = ref<'browse' | 'search' | 'detail'>('browse')
const sourceRoot = ref<HTMLElement | null>(null)
const discoverPanel = ref<InstanceType<typeof ComicDiscoverPanel> | null>(null)
const detailOrigin = ref<'browse' | 'search'>('browse')
const viewScrollTop: Record<'browse' | 'search', number> = { browse: 0, search: 0 }
const keyword = ref('')
const searchInput = ref<HTMLInputElement>()
const page = ref(1)
const items = ref<ComicSearchItem[]>([])
const paging = ref<ComicPaging | undefined>()
const searching = ref(false)
const searchError = ref('')
const searchLoadMoreFailed = ref(false)
const searchSentinel = ref<HTMLElement | null>(null)
let searchObserver: IntersectionObserver | null = null
const quickDownloadingIds = ref<string[]>([])
const searchCardMenu = ref<{ x: number; y: number; item: ComicSearchItem } | null>(null)

const downloadedComicIds = computed(() => {
  const set = new Set<string>()
  for (const task of downloadState.tasks) {
    if (task.uuid === uuid.value && task.status === 'done') set.add(task.comicId)
  }
  return [...set]
})
const activeComicIds = computed(() => {
  const set = new Set<string>()
  for (const task of downloadState.tasks) {
    if (task.uuid === uuid.value && (task.status === 'queued' || task.status === 'running')) set.add(task.comicId)
  }
  return [...set]
})

const comicId = ref('')
const info = ref<ComicInfo | undefined>()
const chapters = ref<ComicChapter[]>([])
const titleMeta = ref<DetailChip[]>([])
const metadata = ref<DetailMetaGroup[]>([])
const recommend = ref<ComicSearchItem[]>([])
const stats = reactive({ views: 0, likes: 0, comments: 0 })
const loadingDetail = ref(false)
const detailError = ref('')
let detailSeq = 0

const {
  covers,
  fetchOne: fetchCoverOne,
  loadList: loadCoverList,
  cancelPending: cancelCoverPending,
} = useComicCovers(() => uuid.value, {
  prefetchLimit: 12,
  workers: 3,
  maxCached: 180,
  container: () => sourceRoot.value,
})

function loadCovers(list: ComicSearchItem[]) {
  const mapped = list
    .map(item => ({ key: item.id, url: coverUrl(item.cover) }))
    .filter((entry): entry is { key: string; url: string } => !!entry.url)
  return loadCoverList(mapped, '.result-card[data-cover-id]')
}

/** 浏览/搜索与详情共用外层 .main 滚动容器, 切换视图前保存并在返回时恢复位置 */
function getScrollContainer(): HTMLElement | null {
  return (sourceRoot.value?.closest('.main') as HTMLElement | null) ?? (document.scrollingElement as HTMLElement | null)
}

function saveScroll(target: 'browse' | 'search') {
  const el = getScrollContainer()
  if (el) viewScrollTop[target] = el.scrollTop
}

function scrollToTop() {
  void nextTick(() => {
    const el = getScrollContainer()
    if (el) el.scrollTop = 0
  })
}

function restoreScroll(target: 'browse' | 'search') {
  const top = viewScrollTop[target] ?? 0
  const apply = () => {
    const el = getScrollContainer()
    if (el) el.scrollTop = top
  }
  void nextTick(() => {
    apply()
    requestAnimationFrame(apply)
  })
}

async function doSearch(reset = true) {
  const kw = keyword.value.trim()
  if (!kw || searching.value) return
  cancelCoverPending() // 停掉上一批还在跑的封面任务, 别和新结果抢宿主
  if (view.value === 'browse') saveScroll('browse')
  view.value = 'search'
  if (reset) {
    page.value = 1
    items.value = []
    paging.value = undefined
    viewScrollTop.search = 0
    searchLoadMoreFailed.value = false
    scrollToTop()
  }
  searching.value = true
  searchError.value = ''
  searchLoadMoreFailed.value = false
  try {
    const result = await search(uuid.value, kw, page.value)
    if (reset) {
      items.value = result.items
    } else {
      const seen = new Set(items.value.map(i => i.id))
      const merged = [...items.value]
      for (const item of result.items) {
        if (!seen.has(item.id)) { seen.add(item.id); merged.push(item) }
      }
      items.value = merged
    }
    paging.value = result.paging
    void loadCovers(result.items)
  } catch (e: unknown) {
    if (!reset) searchLoadMoreFailed.value = true
    searchError.value = e instanceof Error ? e.message : String(e)
  } finally {
    searching.value = false
  }
}

function loadMore() {
  if (!paging.value || page.value >= paging.value.pages || searching.value) return
  page.value++
  void doSearch(false)
}

function setupSearchObserver() {
  searchObserver?.disconnect()
  searchObserver = null
  if (!searchSentinel.value || view.value !== 'search' || !paging.value || page.value >= paging.value.pages) return
  const root = (sourceRoot.value?.closest('.main') as HTMLElement | null) ?? null
  searchObserver = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting) && !searching.value && !searchLoadMoreFailed.value) {
      loadMore()
    }
  }, { root, rootMargin: '300px 0px' })
  searchObserver.observe(searchSentinel.value)
}

watch([searchSentinel, view, paging, page], () => {
  void nextTick(setupSearchObserver)
})

async function openDetail(item: ComicSearchItem) {
  if (view.value === 'browse' || view.value === 'search') {
    detailOrigin.value = view.value
    saveScroll(view.value)
    if (view.value === 'browse') discoverPanel.value?.saveScroll()
    saveSourceSession(uuid.value, {
      detailOrigin: detailOrigin.value,
      keyword: keyword.value,
      page: page.value,
      items: items.value,
      paging: paging.value,
      viewScrollTop: { ...viewScrollTop },
    })
  }
  view.value = 'detail'
  scrollToTop()
  batchMode.value = false
  batchSelected.value.clear()
  comicId.value = item.id
  const seq = ++detailSeq
  const targetUuid = uuid.value
  // 把当前详情写进地址栏: 切到别的页面再回来(或刷新)能直接复原这一部
  void router.replace({
    path: route.path,
    query: { ...route.query, comicId: item.id, title: item.title || '', keyword: undefined },
  })
  info.value = undefined
  chapters.value = []
  titleMeta.value = []
  metadata.value = []
  recommend.value = []
  stats.views = stats.likes = stats.comments = 0
  detailError.value = ''
  loadingDetail.value = true
  try {
    const result = await detail(targetUuid, item.id)
    if (seq !== detailSeq || targetUuid !== uuid.value) return
    info.value = result.info
    chapters.value = [...result.chapters].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    titleMeta.value = result.titleMeta
    metadata.value = result.metadata
    recommend.value = result.recommend
    stats.views = result.totalViews
    stats.likes = result.totalLikes
    stats.comments = result.totalComments
    // 从列表 / 云收藏点进来时卡片可能没带封面, 详情的 cover.url 才是准的
    const infoCover = coverUrl(result.info?.cover) || coverUrl(item.cover)
    if (infoCover && !covers[item.id]) {
      void fetchCoverOne(item.id, infoCover, 30_000).catch(() => { /* 忽略封面失败 */ })
    }
    if (recommend.value.length) void loadCovers(recommend.value)
  } catch (e: unknown) {
    if (seq === detailSeq) detailError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === detailSeq) loadingDetail.value = false
  }
}

function goBack() {
  if (view.value === 'detail') {
    const target = detailOrigin.value
    view.value = target
    if (route.query.comicId || route.query.title) {
      const nextQuery = { ...route.query }
      delete nextQuery.comicId
      delete nextQuery.title
      void router.replace({ path: route.path, query: nextQuery })
    }
    restoreScroll(target)
    return
  }
  view.value = 'browse'
  // 从设置页 / 外部链接带参数进来时, 返回后清掉 query, 避免刷新又跳回详情或搜索
  if (route.query.comicId || route.query.keyword || route.query.tab) {
    void router.replace({ path: route.path })
  }
  restoreScroll('browse')
}

/** 浏览面板点漫画 → 详情; 点搜索词 / 空态引导 → 搜索视图 */
function onPanelComic(payload: { comicId: string; title?: string }) {
  void openDetail({ id: payload.comicId, title: payload.title ?? '' } as ComicSearchItem)
}
function onPanelSearch(payload: { keyword: string }) {
  if (view.value === 'browse') saveScroll('browse')
  keyword.value = payload.keyword
  view.value = 'search'
  if (payload.keyword.trim()) void doSearch()
  else {
    scrollToTop()
    searchInput.value?.focus()
  }
}
/** 详情里的作者 / 标签 chip 触发站内搜索 (Breeze 的 onTap.openSearch) */
function onChipSearch(chip: DetailChip) {
  if (!chip.keyword) return
  keyword.value = chip.keyword
  void doSearch()
}
function startReading() {
  const first = chapters.value[0]
  if (first) void openReader(first)
}
function goSettings() {
  void router.push(`/comics/settings/${encodeURIComponent(uuid.value)}`)
}

function leaveSource() {
  clearSourceSession(uuid.value)
  void router.push('/comic-sources')
}

const backButtonLabel = computed(() => {
  if (view.value === 'detail') {
    return detailOrigin.value === 'search' ? t('comics.backToSearch') : t('comics.backToBrowse')
  }
  if (view.value === 'search') return t('comics.backToBrowse')
  if (discoverPanel.value?.hasOverlay()) return t('common.back')
  return t('nav.comics')
})

/** 左上角统一逐级返回: 详情 → 搜索/列表 → 首页 → 退出漫画源 */
function handleBack() {
  if (view.value === 'detail' || view.value === 'search') {
    goBack()
    return
  }
  if (discoverPanel.value?.hasOverlay()) {
    discoverPanel.value.closeOverlay()
    return
  }
  leaveSource()
}

function closeSearchCardMenu() {
  searchCardMenu.value = null
}

function openSearchCardMenu(ev: MouseEvent, item: ComicSearchItem) {
  searchCardMenu.value = {
    x: Math.min(ev.clientX, window.innerWidth - 180),
    y: Math.min(ev.clientY, window.innerHeight - 100),
    item,
  }
}

/** 列表卡片单本快捷下载: 后台拉取详情并把未入库章节直接送入全局下载队列 */
async function quickDownloadComic(payload: { comicId: string; title?: string; cover?: string }) {
  const id = payload.comicId
  if (!id || quickDownloadingIds.value.includes(id)) return
  closeSearchCardMenu()
  const targetUuid = uuid.value
  quickDownloadingIds.value = [...quickDownloadingIds.value, id]
  try {
    const result = await detail(targetUuid, id)
    const chapterList = [...result.chapters].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    const comicTitle = result.info?.title || payload.title || id
    if (!chapterList.length) {
      toast(t('comics.noChapters'), 'info')
      return
    }
    const downloadable = chapterList.filter(c => {
      const task = findTask(targetUuid, id, c)
      if (task?.status !== 'done') return true
      if (!task.bookId) return false
      return !library.books.some(b => matchesDownloadedBook(task, b))
    })
    if (!downloadable.length) {
      toast(t('comics.quickDownloadExists', { title: comicTitle }), 'info')
      return
    }
    if (downloadable.length > 30) {
      const ok = await askConfirm(
        t('comics.quickDownloadManyConfirm', { title: comicTitle, count: downloadable.length }),
        { confirmLabel: t('comics.downloadAll') },
      )
      if (!ok) return
    }
    const resolvedCover = coverUrl(result.info?.cover) || coverUrl(payload.cover)
    let queued = 0
    for (const chapter of downloadable) {
      const { skipped } = await enqueue({
        uuid: targetUuid,
        comicId: id,
        chapter,
        comicTitle,
        cover: resolvedCover,
      })
      if (!skipped) queued++
    }
    toast(t('comics.quickDownloadQueued', { title: comicTitle, count: queued }), 'success')
  } catch (e: unknown) {
    toast(e instanceof Error ? e.message : String(e), 'error', 5000)
  } finally {
    quickDownloadingIds.value = quickDownloadingIds.value.filter(x => x !== id)
  }
}

function restoreFromSession() {
  const session = getSourceSession(uuid.value)
  if (!session) return
  detailOrigin.value = session.detailOrigin
  keyword.value = session.keyword
  page.value = session.page
  items.value = session.items
  paging.value = session.paging
  viewScrollTop.browse = session.viewScrollTop.browse
  viewScrollTop.search = session.viewScrollTop.search
  if (session.items.length) void loadCovers(session.items)
}

function initForRoute() {
  if (!plugin.value) return
  restoreFromSession()
  const comicIdParam = String(route.query.comicId ?? '')
  if (comicIdParam) {
    void openDetail({ id: comicIdParam, title: String(route.query.title ?? '') } as ComicSearchItem)
    return
  }
  const keywordParam = String(route.query.keyword ?? '')
  if (keywordParam) {
    keyword.value = keywordParam
    void doSearch()
  } else {
    view.value = 'browse'
  }
}

/** 外部链接可带 comicId 直达详情 / keyword 自动搜索 / tab 定位云端收藏 */
onMounted(() => {
  initDownloads()
  initForRoute()
  window.addEventListener('click', closeSearchCardMenu)
  window.addEventListener('scroll', closeSearchCardMenu, true)
})
onBeforeUnmount(() => {
  searchObserver?.disconnect()
  searchObserver = null
  window.removeEventListener('click', closeSearchCardMenu)
  window.removeEventListener('scroll', closeSearchCardMenu, true)
})

watch(uuid, () => {
  detailSeq++
  cancelCoverPending()
  view.value = 'browse'
  detailOrigin.value = 'browse'
  batchMode.value = false
  batchSelected.value.clear()
  viewScrollTop.browse = 0
  viewScrollTop.search = 0
  keyword.value = ''
  items.value = []
  paging.value = undefined
  initForRoute()
})

function taskOf(chapter: ComicChapter) {
  return findTask(uuid.value, comicId.value, chapter)
}

/** 下载统一交给全局下载中心: 进度不随页面销毁, 侧栏「下载」也能看到 */
async function download(chapter: ComicChapter) {
  const { task, skipped } = await enqueue({
    uuid: uuid.value,
    comicId: comicId.value,
    chapter,
    comicTitle: info.value?.title || comicId.value,
    cover: coverUrl(info.value?.cover),
  })
  // 已入库的章节: 不重复下载, 提示里带「打开」直接读
  if (skipped) {
    toast(t('comics.downloadExists'), 'info', 4000, { label: t('downloads.open'), run: () => { void openDownloaded(chapter) } })
    return
  }
  if (task.status === 'done') toast(t('comics.downloadSuccess'), 'success')
}

// ---- 批量下载 ----
const batchMode = ref(false)
const batchSelected = ref(new Set<string>())
const batchDownloading = ref(false)

function toggleBatchMode() {
  batchMode.value = !batchMode.value
  batchSelected.value.clear()
}

function toggleSelect(chapter: ComicChapter) {
  const id = chapterRequestId(chapter)
  const next = new Set(batchSelected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  batchSelected.value = next
}

/** 全选/取消全选 (只统计「尚未入库」的章节) */
function toggleSelectAll() {
  const downloadable = chapters.value.filter(c => !isDownloaded(c))
  if (!downloadable.length) { toast(t('comics.batchNone'), 'info'); return }
  const allSelected = downloadable.every(c => batchSelected.value.has(chapterRequestId(c)))
  const next = new Set(batchSelected.value)
  if (allSelected) {
    for (const c of downloadable) next.delete(chapterRequestId(c))
  } else {
    for (const c of downloadable) next.add(chapterRequestId(c))
  }
  batchSelected.value = next
}

function isDownloaded(chapter: ComicChapter): boolean {
  const task = taskOf(chapter)
  if (task?.status !== 'done') return false
  if (!task.bookId) return true
  // 若本地漫画已在藏书/漫画页被删除，允许重新入队下载
  return library.books.some(b => matchesDownloadedBook(task, b))
}

/** 批量入队勾选的章节; 已入库的自动跳过 (enqueue 内部查重) */
async function batchDownload() {
  const targets = chapters.value.filter(c => batchSelected.value.has(chapterRequestId(c)))
  if (!targets.length) { toast(t('comics.batchEmpty'), 'info'); return }
  batchDownloading.value = true
  let queued = 0
  let skipped = 0
  for (const chapter of targets) {
    const { skipped: s } = await enqueue({
      uuid: uuid.value,
      comicId: comicId.value,
      chapter,
      comicTitle: info.value?.title || comicId.value,
      cover: coverUrl(info.value?.cover),
    })
    if (s) skipped++
    else queued++
  }
  batchDownloading.value = false
  batchMode.value = false
  batchSelected.value.clear()
  toast(t('comics.batchDone', { queued, skipped }), 'success')
}

/** 一键下载全部未入库章节 */
async function batchDownloadAll() {
  const targets = chapters.value.filter(c => !isDownloaded(c))
  if (!targets.length) { toast(t('comics.batchNone'), 'info'); return }
  batchDownloading.value = true
  let queued = 0
  for (const chapter of targets) {
    const { skipped } = await enqueue({
      uuid: uuid.value,
      comicId: comicId.value,
      chapter,
      comicTitle: info.value?.title || comicId.value,
      cover: coverUrl(info.value?.cover),
    })
    if (!skipped) queued++
  }
  batchDownloading.value = false
  toast(t('comics.batchDone', { queued, skipped: 0 }), 'success')
}

/** 已入库的章节直接打开; 书被从藏书删了就提示, 让用户重新下载 */
async function openDownloaded(chapter: ComicChapter) {
  const task = taskOf(chapter)
  if (!task?.bookId) return
  let book = library.books.find(b => matchesDownloadedBook(task, b))
  if (!book) {
    await library.refresh()
    book = library.books.find(b => matchesDownloadedBook(task, b))
  }
  if (book) { void router.push(readerPath(book)); return }
  await download(chapter)
}

/** 章节行下载按钮: 已入库就直接读, 否则进下载队列 */
function onChapterAction(chapter: ComicChapter) {
  const task = taskOf(chapter)
  if (task?.status === 'done') { void openDownloaded(chapter); return }
  if (task?.status === 'paused') { resume(task.id); return }
  void download(chapter)
}

function cancel(chapter: ComicChapter) {
  const task = taskOf(chapter)
  if (task) cancelTask(task.id)
}

function downloadLabel(chapter: ComicChapter): string {
  const task = taskOf(chapter)
  if (!task) return t('comics.download')
  if (task.status === 'done') return t('downloads.groupDone')
  if (task.status === 'paused') return t('downloads.paused')
  if (task.status === 'failed' || task.status === 'interrupted') return t('downloads.retry')
  if (task.phase === 'images' && task.total) return `${task.loaded}/${task.total}`
  if (task.phase === 'packing' || task.phase === 'importing') return t('comics.packing')
  return t('comics.downloading')
}

// ---- 在线阅读: 跳到独立阅读器页面 (沉浸式外壳, 缩放/章节/进度都在那边) ----
function openReader(chapter: ComicChapter) {
  saveSourceSession(uuid.value, {
    detailOrigin: detailOrigin.value,
    keyword: keyword.value,
    page: page.value,
    items: items.value,
    paging: paging.value,
    viewScrollTop: { ...viewScrollTop },
  })
  void router.push({
    path: `/read/comic/${encodeURIComponent(uuid.value)}/${encodeURIComponent(comicId.value)}/${encodeURIComponent(chapterRequestId(chapter))}`,
    query: {
      title: info.value?.title || comicId.value,
      back: route.fullPath,
    },
  })
}
</script>

<template>
  <div ref="sourceRoot" class="comic-source">
    <header class="toolbar">
      <button class="btn btn-ghost back-btn" @click="handleBack">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m15 18-6-6 6-6"/></svg>
        {{ backButtonLabel }}
      </button>
      <div class="heading">
        <h1>{{ plugin?.name ?? t('comics.sources') }}</h1>
      </div>
      <div class="spacer" />
      <div v-if="view !== 'detail'" class="search-field">
        <svg class="search-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16.5 16.5 4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
        <input ref="searchInput" v-model="keyword" class="search" type="search" :placeholder="t('comics.searchOnline')" @keyup.enter="doSearch()" />
      </div>
      <div class="toolbar-actions">
        <button v-if="view !== 'detail'" class="btn btn-primary" :disabled="searching || !keyword.trim()" @click="doSearch()">{{ t('comics.search') }}</button>
        <button class="btn btn-ghost btn-icon" :title="t('comics.pluginSettings')" :aria-label="t('comics.pluginSettings')" @click="goSettings">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"/></svg>
        </button>
      </div>
    </header>

    <p v-if="!plugin" class="error-text">{{ t('comics.sourceMissing') }}</p>

    <!-- 浏览: 插件首页 tab / 云收藏 / 功能页 (原「发现」页并入, 只留一个入口) -->
    <div v-if="plugin" v-show="view === 'browse'" class="browse-panel">
      <ComicDiscoverPanel
        ref="discoverPanel"
        :uuid="uuid" :initial-tab="initialTab"
        :quick-downloading-ids="quickDownloadingIds"
        :downloaded-comic-ids="downloadedComicIds"
        :active-comic-ids="activeComicIds"
        @open-comic="onPanelComic" @open-search="onPanelSearch" @quick-download="quickDownloadComic"
      />
    </div>

    <!-- 搜索结果: 用 v-show 保留列表 DOM 与图片, 从详情返回搜索时能直接恢复滚动位置 -->
    <div v-if="plugin && (view === 'search' || items.length)" v-show="view === 'search'" class="search-panel">
      <h2 class="section-title">{{ t('comics.searchResults') }}</h2>
      <p v-if="searchError" class="error-text">{{ searchError }}</p>
      <p v-if="searching" class="hint loading-hint">{{ t('comics.searching') }}</p>
      <div v-if="items.length" class="result-grid">
        <div v-for="item in items" :key="item.id" class="result-card-wrap" @contextmenu.prevent.stop="openSearchCardMenu($event, item)">
          <button type="button" class="result-card" :data-cover-id="item.id" @click="openDetail(item)">
            <div class="result-cover">
              <img v-if="covers[item.id]" :src="covers[item.id]" alt="" loading="lazy" />
              <div v-else class="cover-placeholder" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
              </div>
              <span v-if="activeComicIds.includes(item.id)" class="comic-state-pill is-active">{{ t('comics.downloading') }}</span>
              <span v-else-if="downloadedComicIds.includes(item.id)" class="comic-state-pill is-done">{{ t('comics.downloadedBadge') }}</span>
            </div>
            <div class="result-title">{{ item.title }}</div>
            <div class="result-subtitle">{{ item.subtitle || item.updatedAt || '' }}</div>
          </button>
          <button
            type="button"
            class="quick-dl-btn"
            :class="{ busy: quickDownloadingIds.includes(item.id) }"
            :disabled="quickDownloadingIds.includes(item.id)"
            :title="t('comics.quickDownload')"
            @click.stop="quickDownloadComic({ comicId: item.id, title: item.title, cover: coverUrl(item.cover) })"
          >
            <svg v-if="!quickDownloadingIds.includes(item.id)" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/></svg>
            <span v-else class="dl-spin" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div v-else-if="!searching && !searchError" class="empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4" stroke-linecap="round"/></svg>
        </div>
        <p class="empty-title">{{ t('comics.noSearchResult') }}</p>
        <p class="hint">{{ t('comics.searchHint') }}</p>
      </div>
      <div v-if="paging && page < paging.pages" ref="searchSentinel" class="load-more">
        <button class="btn" :disabled="searching" @click="loadMore">
          {{ searching ? t('comics.searching') : searchLoadMoreFailed ? t('comics.readerRetry') : t('comics.loadMore') }}
        </button>
      </div>
    </div>

    <!-- Breeze 风格详情: 封面 / 元信息 / 分组标签 / 章节 / 相关推荐; 不含点赞收藏按钮 -->
    <template v-if="plugin && view === 'detail'">
      <p v-if="detailError" class="error-text">{{ detailError }}</p>
      <p v-if="loadingDetail" class="hint loading-hint">{{ t('comics.loadingDetail') }}</p>
      <div v-if="info" class="detail-head">
        <div class="detail-cover">
          <img v-if="covers[comicId]" :src="covers[comicId]" alt="" />
          <div v-else class="cover-placeholder" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
          </div>
        </div>
        <div class="detail-meta">
          <h2>{{ info.title }}</h2>
          <p v-if="info.creator?.name" class="detail-creator">{{ info.creator.name }}</p>
          <!-- titleMeta: 浏览 / 更新时间 / 章节数 / 总页数 / 车号 -->
          <div v-if="titleMeta.length" class="title-meta">
            <button
              v-for="(chip, i) in titleMeta" :key="`tm-${i}`" type="button"
              class="meta-pill" :class="{ clickable: !!chip.keyword }"
              :disabled="!chip.keyword" @click="onChipSearch(chip)"
            >{{ chip.label }}</button>
          </div>
          <!-- 只展示数字, 不摆点赞 / 评论 / 收藏按钮 -->
          <div class="detail-stats">
            <span v-if="stats.likes">{{ t('comics.totalLikes') }} {{ stats.likes }}</span>
            <span v-if="stats.comments">{{ t('comics.totalComments') }} {{ stats.comments }}</span>
            <span v-if="stats.views">{{ t('comics.totalViews') }} {{ stats.views }}</span>
          </div>
          <p v-if="info.description" class="detail-desc">{{ info.description }}</p>
          <div class="detail-start">
            <button class="btn btn-primary" :disabled="!chapters.length" @click="startReading">{{ t('comics.startReading') }}</button>
            <span class="hint">{{ t('comics.chapterCount', { count: chapters.length }) }}</span>
          </div>
        </div>
      </div>

      <!-- metadata: 作者 / 标签 / 作品 / 角色, chip 可触发站内搜索 -->
      <section v-if="metadata.length" class="meta-groups">
        <div v-for="group in metadata" :key="group.key" class="meta-group">
          <span class="meta-group-name">{{ group.name }}</span>
          <div class="chip-row">
            <button
              v-for="(chip, i) in group.chips" :key="`${group.key}-${i}`" type="button"
              class="chip" :class="{ clickable: !!chip.keyword }"
              :disabled="!chip.keyword" @click="onChipSearch(chip)"
            >{{ chip.label }}</button>
          </div>
        </div>
      </section>

      <h2 class="section-title">
        {{ t('comics.detailChapters') }}
        <span class="section-actions">
          <button v-if="!batchMode" class="btn btn-sm" :disabled="!chapters.length || batchDownloading" @click="toggleBatchMode">{{ t('comics.batchMode') }}</button>
          <button v-else class="btn btn-sm" @click="toggleSelectAll">{{ t('comics.selectAll') }}</button>
          <button v-if="batchMode" class="btn btn-sm btn-primary" :disabled="!batchSelected.size || batchDownloading" @click="batchDownload">{{ t('comics.batchDownload') }}<template v-if="batchSelected.size">（{{ batchSelected.size }}）</template></button>
          <button v-if="batchMode" class="btn btn-sm" @click="toggleBatchMode">{{ t('comics.batchCancel') }}</button>
          <button v-else class="btn btn-sm" :disabled="!chapters.length || batchDownloading" @click="batchDownloadAll">{{ t('comics.downloadAll') }}</button>
        </span>
      </h2>
      <div v-if="chapters.length" class="chapter-list">
        <div v-for="chapter in chapters" :key="chapterRequestId(chapter)" class="chapter-row" :class="{ selectable: batchMode }">
          <label v-if="batchMode" class="chapter-check" :class="{ checked: batchSelected.has(chapterRequestId(chapter)) }">
            <input type="checkbox" :checked="batchSelected.has(chapterRequestId(chapter))" @change="toggleSelect(chapter)" />
          </label>
          <span class="chapter-order">{{ chapter.order ?? '' }}</span>
          <span class="chapter-name" :title="chapter.name">{{ chapter.name }}</span>
          <div class="spacer" />
          <button class="btn" @click="openReader(chapter)">{{ t('comics.readOnline') }}</button>
          <button
            class="btn btn-primary"
            :disabled="taskOf(chapter)?.status === 'queued' || taskOf(chapter)?.status === 'running'"
            @click="onChapterAction(chapter)"
          >
            {{ downloadLabel(chapter) }}
          </button>
          <button
            v-if="taskOf(chapter)?.status === 'queued' || taskOf(chapter)?.status === 'running' || taskOf(chapter)?.status === 'paused'"
            class="btn btn-ghost"
            :title="t('comics.cancel')"
            @click="cancel(chapter)"
          >×</button>
        </div>
      </div>
      <div v-else-if="!loadingDetail && !detailError" class="empty">
        <p class="empty-title">{{ t('comics.noChapters') }}</p>
      </div>

      <template v-if="recommend.length">
        <h2 class="section-title">{{ t('comics.detailRecommend') }}</h2>
        <div class="result-grid">
          <button v-for="item in recommend" :key="item.id" type="button" class="result-card" :data-cover-id="item.id" @click="openDetail(item)">
            <div class="result-cover">
              <img v-if="covers[item.id]" :src="covers[item.id]" alt="" loading="lazy" />
              <div v-else class="cover-placeholder" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
              </div>
            </div>
            <div class="result-title">{{ item.title }}</div>
            <div class="result-subtitle">{{ item.subtitle || item.updatedAt || '' }}</div>
          </button>
        </div>
      </template>
    </template>

    <Teleport to="body">
      <div
        v-if="searchCardMenu"
        class="card-context-menu"
        :style="{ left: `${searchCardMenu.x}px`, top: `${searchCardMenu.y}px` }"
        @click.stop
      >
        <button
          type="button"
          class="card-context-item"
          @click="quickDownloadComic({ comicId: searchCardMenu.item.id, title: searchCardMenu.item.title, cover: coverUrl(searchCardMenu.item.cover) })"
        >
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/></svg>
          {{ t('comics.quickDownloadAll') }}
        </button>
        <button type="button" class="card-context-item" @click="openDetail(searchCardMenu.item); closeSearchCardMenu()">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 10v6M12 7h.01"/></svg>
          {{ t('comics.openDetail') }}
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.comic-source {
  min-height: 100%;
  max-width: calc(var(--page-max) + 2 * var(--page-x));
  margin: 0 auto;
  padding: 0 var(--page-x) calc(var(--page-bottom) + var(--lr-safe-bottom));
  position: relative;
}
.toolbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin: 0 calc(-1 * var(--page-x)) 18px;
  /* 自定义标题栏下多留一段, 避免标题和搜索框贴着窗口上沿 */
  padding: calc(var(--page-top) + 20px) calc(var(--page-x) + var(--chrome-inset-right)) 16px var(--page-x);
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}
@media (prefers-reduced-transparency: reduce) {
  .toolbar { background: var(--bg); }
}
.toolbar-actions { display: flex; align-items: center; gap: 8px; }
.heading { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.toolbar h1 { font-size: var(--page-title); font-weight: 700; letter-spacing: -0.01em; white-space: nowrap; }
.spacer { flex: 1; }
.count { color: var(--text-3); font-size: 13px; white-space: nowrap; }
.back-btn { padding: 0 10px 0 6px; gap: 3px; }
.back-btn svg { display: block; flex-shrink: 0; }
.search-field { position: relative; display: flex; align-items: center; width: 340px; max-width: 100%; }
.search-icon { position: absolute; left: 12px; color: var(--text-3); pointer-events: none; }
/* 输入框和右侧按钮统一用 --control-h, 高度对齐; 原来没给高度, 比按钮矮一截显得不协调 */
.search {
  width: 100%; height: var(--control-h);
  padding: 0 30px 0 34px;
  border-color: transparent; border-radius: var(--radius-pill);
  background: var(--surface-2); font-size: 13px;
}
.search::-webkit-search-cancel-button { -webkit-appearance: none; }
/* 顶栏按钮收一点, 别压过搜索框 */
.toolbar .btn { padding: 0 12px; font-size: 13px; }
.hint { color: var(--text-3); font-size: 13px; line-height: 1.6; margin: 0; }
.loading-hint { padding: 12px 0; }
.section-title { font-size: 15px; font-weight: 600; margin: 4px 0 14px; color: var(--text-2); display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.section-actions { display: flex; align-items: center; gap: 8px; }
.section-actions .btn-sm { padding: 0 10px; font-size: 12px; height: 26px; line-height: 24px; }
.error-text { color: var(--danger, #d9534f); font-size: 13px; padding: 10px 0; }

.result-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 22px 16px; }
.result-card-wrap { position: relative; min-width: 0; }
.result-card {
  display: flex; width: 100%; flex-direction: column; gap: 6px; text-align: left;
  padding: 0; border: 0; background: none; color: inherit; cursor: pointer; min-width: 0;
}
.quick-dl-btn {
  position: absolute; top: 6px; right: 6px;
  width: 28px; height: 28px; border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(15, 23, 42, 0.72); color: #fff;
  display: grid; place-items: center; cursor: pointer;
  opacity: 0; transition: opacity 0.16s ease, transform 0.16s ease;
  backdrop-filter: blur(4px);
}
.result-card-wrap:hover .quick-dl-btn,
.quick-dl-btn:focus-visible,
.quick-dl-btn.busy { opacity: 1; }
.quick-dl-btn:hover:not(:disabled) { transform: scale(1.06); background: rgba(15, 23, 42, 0.9); }
.quick-dl-btn:disabled { cursor: wait; }
.dl-spin {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #fff;
  animation: lr-spin 0.7s linear infinite;
}
@keyframes lr-spin { to { transform: rotate(360deg); } }
.card-context-menu {
  position: fixed; z-index: 999; min-width: 156px;
  background: var(--surface-1); border: 1px solid var(--line);
  border-radius: var(--radius-lg); padding: 5px; box-shadow: var(--shadow-lg);
}
.card-context-item {
  width: 100%; display: flex; align-items: center; gap: 8px;
  border: 0; background: none; color: var(--text);
  font-size: var(--fs-sm); padding: 8px 10px; border-radius: var(--radius-sm);
  cursor: pointer; text-align: left;
}
.card-context-item:hover { background: var(--surface-2); }
.result-cover, .detail-cover {
  position: relative; aspect-ratio: 3 / 4; border-radius: 10px; overflow: hidden;
  background: var(--surface-2); border: 1px solid var(--line);
}
.comic-state-pill {
  position: absolute; top: 6px; left: 6px;
  padding: 2px 7px; border-radius: var(--radius-pill);
  font-size: var(--fs-caption); font-weight: var(--fw-semibold); line-height: 1.2;
  color: var(--on-brand); backdrop-filter: blur(4px);
}
.comic-state-pill.is-done { background: color-mix(in srgb, var(--success) 88%, transparent); }
.comic-state-pill.is-active { background: color-mix(in srgb, var(--brand) 90%, transparent); }
.result-cover img, .detail-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover-placeholder { width: 100%; height: 100%; display: grid; place-items: center; color: var(--text-3); }
.cover-placeholder svg { width: 38%; height: 38%; }
.result-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-subtitle { font-size: 11px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-card:hover .result-title { color: var(--accent, currentColor); }

.empty {
  display: flex; flex-direction: column; align-items: center; text-align: center;
  padding: 40px 16px; border: 1px dashed var(--line);
  border-radius: var(--radius-lg, 14px); background: var(--surface-1);
}
.empty-icon { color: var(--text-3); width: 38px; height: 38px; margin-bottom: 12px; }
.empty-icon svg { width: 100%; height: 100%; }
.empty-title { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
.load-more { display: flex; justify-content: center; padding: 22px 0; }

.browse-panel { margin-top: 4px; }
.detail-head { display: flex; gap: 22px; margin: 8px 0 20px; }
.detail-cover { width: 176px; flex: none; }
.detail-meta { min-width: 0; flex: 1; }
.detail-meta h2 { font-size: 22px; margin: 0 0 8px; }
.detail-creator { font-size: 13px; color: var(--text-3); margin: 0 0 10px; }
.detail-desc { font-size: 13px; line-height: 1.7; color: var(--text-2); margin: 0 0 10px; max-height: 8.5em; overflow: hidden; }
.title-meta { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 10px; }
.meta-pill {
  border: 1px solid var(--line); background: var(--surface-2); color: var(--text-2);
  border-radius: 6px; padding: 3px 9px; font-size: 12px; cursor: default;
}
.meta-pill.clickable { cursor: pointer; }
.meta-pill.clickable:hover { color: var(--text); border-color: var(--accent, currentColor); }
.detail-stats { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-3); margin: 0 0 10px; }
.detail-start { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.meta-groups {
  border: 1px solid var(--line); border-radius: var(--radius-lg, 14px);
  padding: 12px 16px; margin: 0 0 20px; background: var(--surface-1);
}
.meta-group { display: flex; gap: 12px; align-items: flex-start; padding: 6px 0; }
.meta-group-name { flex: none; width: 48px; font-size: 12px; color: var(--text-3); padding-top: 6px; }
.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.chip {
  border: 1px solid var(--line); background: var(--surface-2); color: var(--text-2);
  border-radius: 999px; padding: 5px 12px; font-size: 12px; cursor: default;
}
.chip.clickable { cursor: pointer; }
.chip.clickable:hover { color: var(--text); border-color: var(--accent, currentColor); }
.chapter-list { border: 1px solid var(--line); border-radius: var(--radius-lg, 14px); overflow: hidden; }
.chapter-row {
  display: flex; align-items: center; gap: 10px; padding: 10px 14px;
  border-bottom: 1px solid var(--line); background: var(--surface-1);
}
.chapter-row:last-child { border-bottom: 0; }
.chapter-row.selectable { cursor: pointer; }
.chapter-row.selectable:hover { background: var(--surface-2); }
.chapter-check { display: inline-flex; align-items: center; flex: none; }
.chapter-check input { width: 16px; height: 16px; accent-color: var(--brand, #4f8cff); cursor: pointer; }
.chapter-order { width: 34px; flex: none; color: var(--text-3); font-size: 12px; font-variant-numeric: tabular-nums; }
.chapter-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.chapter-row .btn { flex: none; white-space: nowrap; }

/* ---- 在线阅读 ---- */
</style>
