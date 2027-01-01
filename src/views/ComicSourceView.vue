<script setup lang="ts">
/**
 * 漫画源唯一入口: 浏览(插件首页 tab / 云收藏) → 搜索 → Breeze 风格详情
 * → 在线阅读 / 章节下载入库。原「发现」页已并入这里的浏览面板。
 * UI 沿用藏书页与漫画页的卡片、按钮、工具栏语言, 不另起一套视觉。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'

defineOptions({ name: 'ComicSourceView' })
import { toast } from '../services/toast'
import { askConfirm } from '../services/confirm'
import { t } from '../i18n'
import {
  chapterRequestId, coverUrl, getPlugin, search, detail,
  isUnauthorizedError, startFavoriteWorkflow, supportsFavorite,
  type FavoriteWorkflowSession,
} from '../services/comicPlugin'
import { clearSourceSession, getSourceSession, saveSourceSession } from '../services/comicPlugin/sourceSession'
import { syncCloudFavoriteIds } from '../services/comicPlugin/discover'
import { useComicCovers } from '../composables/useComicCovers'
import { cancel as cancelTask, downloadState, enqueue, findTask, initDownloads, matchesDownloadedBook, resume } from '../services/comicPlugin/downloadCenter'
import { isWnacgPlugin, probeWnacgAiStatus, resolveWnacgAid, type WnacgAiStatus } from '../services/comicPlugin/wnacgAi'
import { parseAiColorTag, type DetailChip, type DetailMetaGroup } from '../services/comicPlugin/normalize'
import AppModal from '../components/AppModal.vue'
import ComicDiscoverPanel from '../components/ComicDiscoverPanel.vue'
import ComicSourceCard from '../components/ComicSourceCard.vue'
import { useLibrary } from '../stores/library'
import { readerPath } from '../services/readerRoute'
import type {
  ComicChapter, ComicPaging, ComicSearchItem, ComicInfo,
  FavoriteActionType, FavoriteWorkflowInput, FavoriteWorkflowResult,
} from '../services/comicPlugin/types'

const route = useRoute()
const router = useRouter()
const library = useLibrary()
/** KeepAlive 缓存期间切去其他路由时 route.params.uuid 会变空，保持当前源 uuid 不变，避免后台误清空并重载 */
const uuid = ref(String(route.params.uuid ?? ''))
watch(() => route.params.uuid, next => {
  const s = String(next ?? '')
  if (s && s !== uuid.value) uuid.value = s
})
const plugin = computed(() => getPlugin(uuid.value))
/** 设置页「查看云端收藏」会带 ?tab=cloudFavorite 落到对应 tab */
const initialTab = computed(() => (route.path.startsWith('/comics/source/') ? String(route.query.tab ?? '') : ''))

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
const showBackTop = ref(false)
let scrollListenerTarget: HTMLElement | null = null

function updateBackTop() {
  const el = getScrollContainer()
  showBackTop.value = (el?.scrollTop ?? 0) > 480
}

function bindScrollTopWatcher() {
  unbindScrollTopWatcher()
  const el = getScrollContainer()
  if (!el) return
  scrollListenerTarget = el
  el.addEventListener('scroll', updateBackTop, { passive: true })
  updateBackTop()
}

function unbindScrollTopWatcher() {
  if (scrollListenerTarget) {
    scrollListenerTarget.removeEventListener('scroll', updateBackTop)
    scrollListenerTarget = null
  }
}

function scrollBackToTop() {
  const el = getScrollContainer()
  if (!el) return
  el.scrollTo({ top: 0, behavior: 'smooth' })
}
const quickDownloadingIds = ref<string[]>([])
const searchCardMenu = ref<{ x: number; y: number; item: ComicSearchItem } | null>(null)
const sourceSupportsFavorite = ref(false)
const detailSupportsFavorite = ref(false)
const detailFavorited = ref(false)
const favoritedComicIds = ref<string[]>([])
const favLocalMutations = new Map<string, boolean>()
const favoriteBusy = ref(false)
const favoritingComicId = ref('')
let activeFavoriteSession: FavoriteWorkflowSession | null = null
const favoriteModal = ref<{
  comicId: string
  title: string
  action: FavoriteActionType
  input: FavoriteWorkflowInput
  selected: string | null
  newFolder: string
  submitting: boolean
} | null>(null)

const FAVORITE_CACHE_PREFIX = 'lightread.comicFavorites.v1.'
function readCachedFavorites(targetUuid: string): string[] {
  if (!targetUuid) return []
  try {
    const raw = JSON.parse(localStorage.getItem(FAVORITE_CACHE_PREFIX + targetUuid) ?? '[]')
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && !!x) : []
  } catch {
    return []
  }
}
function writeCachedFavorites(targetUuid: string, ids: string[]) {
  if (!targetUuid) return
  try { localStorage.setItem(FAVORITE_CACHE_PREFIX + targetUuid, JSON.stringify(ids)) } catch { /* 忽略 */ }
}

const canFavorite = computed(() => detailSupportsFavorite.value || sourceSupportsFavorite.value)
const isDetailDownloaded = computed(() => {
  if (!comicId.value) return false
  return downloadedComicIds.value.includes(comicId.value) || chapters.value.some(c => isDownloaded(c))
})

function markComicFavorited(id: string, value: boolean) {
  if (!id) return
  favLocalMutations.set(id, value)
  const set = new Set(favoritedComicIds.value)
  if (value) set.add(id)
  else set.delete(id)
  favoritedComicIds.value = [...set]
  writeCachedFavorites(uuid.value, favoritedComicIds.value)
  if (id === comicId.value) detailFavorited.value = value
}

function mergeFavoritedIds(ids: string[]) {
  if (!ids.length) return
  const set = new Set(favoritedComicIds.value)
  let changed = false
  for (const id of ids) {
    if (id && !set.has(id) && favLocalMutations.get(id) !== false) { set.add(id); changed = true }
  }
  if (changed) {
    favoritedComicIds.value = [...set]
    writeCachedFavorites(uuid.value, favoritedComicIds.value)
    if (comicId.value && set.has(comicId.value)) detailFavorited.value = true
  }
}

async function probeFavoriteSupport(targetUuid: string) {
  if (!targetUuid) { sourceSupportsFavorite.value = false; return }
  favLocalMutations.clear()
  // 先读本地缓存让封面角标瞬时显示，再在后台静默向漫画源同步云收藏 ID
  const cached = readCachedFavorites(targetUuid)
  if (cached.length && targetUuid === uuid.value) {
    favoritedComicIds.value = cached
  }
  const ok = await supportsFavorite(targetUuid)
  if (targetUuid !== uuid.value) return
  sourceSupportsFavorite.value = ok
  if (!ok) return
  const remoteIds = await syncCloudFavoriteIds(targetUuid)
  if (targetUuid !== uuid.value) return
  if (remoteIds.length) {
    // 合并前 6 页远端结果与本地历史缓存，再覆盖探测期间用户的手动收藏/取消操作
    const merged = new Set([...favoritedComicIds.value, ...remoteIds])
    for (const [id, fav] of favLocalMutations) {
      if (fav) merged.add(id)
      else merged.delete(id)
    }
    favoritedComicIds.value = [...merged]
    writeCachedFavorites(targetUuid, favoritedComicIds.value)
    if (comicId.value) detailFavorited.value = merged.has(comicId.value)
  }
}

function closeFavoriteModal(notifyCancel = true, force = false) {
  if (!force && favoriteModal.value?.submitting) return
  const session = activeFavoriteSession
  activeFavoriteSession = null
  favoriteModal.value = null
  if (session) {
    if (notifyCancel) void session.continueWith({ cancelled: true }).catch(() => {}).finally(() => session.dispose())
    else session.dispose()
  }
}

function applyFavoriteOutcome(targetComicId: string, action: FavoriteActionType, res: FavoriteWorkflowResult, title?: string) {
  if (res.status === 'completed') {
    const nextFav = typeof res.favorited === 'boolean'
      ? res.favorited
      : (action === 'add' || action === 'move')
    markComicFavorited(targetComicId, nextFav)
    discoverPanel.value?.invalidateCloudFavorite()
    const fallbackKey = action === 'move'
      ? 'comics.favoriteMoved'
      : nextFav
        ? 'comics.favoriteAdded'
        : 'comics.favoriteRemoved'
    const label = title ? `「${title}」` : ''
    toast(res.message || t(fallbackKey, { title: label }), 'success')
    return
  }
  if (res.status === 'cancelled') {
    if (res.message) toast(res.message, 'info')
    return
  }
  toast(res.message || t('comics.favoriteFailed'), 'error', 5000)
}

async function runFavoriteAction(targetComicId: string, action: FavoriteActionType, title?: string) {
  if (!targetComicId || favoriteBusy.value || favoriteModal.value?.submitting) return
  closeSearchCardMenu()
  closeFavoriteModal(false)
  favoriteBusy.value = true
  favoritingComicId.value = targetComicId
  try {
    const session = await startFavoriteWorkflow(uuid.value, { comicId: targetComicId, action })
    const res = session.result
    if (res.status === 'awaitingInput' && res.input) {
      activeFavoriteSession = session
      const firstOpt = res.input.options?.length ? res.input.options[0].id : null
      favoriteModal.value = {
        comicId: targetComicId,
        title: title || info.value?.title || targetComicId,
        action,
        input: res.input,
        selected: firstOpt,
        newFolder: '',
        submitting: false,
      }
      return
    }
    session.dispose()
    applyFavoriteOutcome(targetComicId, action, res, title)
  } catch (e: unknown) {
    if (isUnauthorizedError(e)) {
      toast(t('comics.favoriteLoginRequired'), 'error', 6000, { label: t('comics.goLogin'), run: goSettings })
    } else {
      const msg = e instanceof Error ? e.message : String(e)
      toast(msg || t('comics.favoriteFailed'), 'error', 5000)
    }
  } finally {
    favoriteBusy.value = false
    favoritingComicId.value = ''
  }
}

async function submitFavoriteModal(createNew = false) {
  const modal = favoriteModal.value
  const session = activeFavoriteSession
  if (!modal || !session || modal.submitting) return
  if (createNew) {
    const folderName = modal.newFolder.trim()
    if (!folderName) {
      toast(t('comics.favoritePickRequired'), 'info')
      return
    }
    modal.submitting = true
    try {
      // Breeze 协议 (如 JM) 的 created 字段传新收藏夹名称字符串
      const res = await session.continueWith({ created: folderName, value: folderName })
      if (res.status === 'awaitingInput' && res.input) {
        modal.input = res.input
        modal.selected = res.input.options?.length ? res.input.options[0].id : null
        modal.newFolder = ''
        modal.submitting = false
        return
      }
      if (activeFavoriteSession === session) {
        activeFavoriteSession = null
        favoriteModal.value = null
      }
      session.dispose()
      applyFavoriteOutcome(modal.comicId, modal.action, res, modal.title)
    } catch (e: unknown) {
      if (activeFavoriteSession === session) {
        activeFavoriteSession = null
        favoriteModal.value = null
      }
      session.dispose()
      if (isUnauthorizedError(e)) {
        toast(t('comics.favoriteLoginRequired'), 'error', 6000, { label: t('comics.goLogin'), run: goSettings })
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        toast(msg || t('comics.favoriteFailed'), 'error', 5000)
      }
    }
    return
  }
  // 默认收藏夹的 id 可能是空字符串 ""，不能用 !modal.selected 判空
  if (modal.selected === null) {
    toast(t('comics.favoritePickRequired'), 'info')
    return
  }
  modal.submitting = true
  try {
    const res = await session.continueWith({ value: modal.selected })
    if (res.status === 'awaitingInput' && res.input) {
      modal.input = res.input
      modal.selected = res.input.options?.length ? res.input.options[0].id : null
      modal.newFolder = ''
      modal.submitting = false
      return
    }
    activeFavoriteSession = null
    favoriteModal.value = null
    session.dispose()
    applyFavoriteOutcome(modal.comicId, modal.action, res, modal.title)
  } catch (e: unknown) {
    activeFavoriteSession = null
    favoriteModal.value = null
    session.dispose()
    if (isUnauthorizedError(e)) {
      toast(t('comics.favoriteLoginRequired'), 'error', 6000, { label: t('comics.goLogin'), run: goSettings })
    } else {
      const msg = e instanceof Error ? e.message : String(e)
      toast(msg || t('comics.favoriteFailed'), 'error', 5000)
    }
  }
}

function toggleDetailFavorite() {
  if (!comicId.value) return
  const action: FavoriteActionType = detailFavorited.value ? 'removeAll' : 'add'
  void runFavoriteAction(comicId.value, action, info.value?.title)
}

function moveDetailFavorite() {
  if (!comicId.value) return
  void runFavoriteAction(comicId.value, 'move', info.value?.title)
}

function onQuickFavorite(payload: { comicId: string; title?: string; favorited: boolean }) {
  const action: FavoriteActionType = payload.favorited ? 'removeAll' : 'add'
  void runFavoriteAction(payload.comicId, action, payload.title)
}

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
  return loadCoverList(mapped, '[data-cover-id]')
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
  detailFavorited.value = favoritedComicIds.value.includes(item.id)
  detailSupportsFavorite.value = sourceSupportsFavorite.value
  detailAiStatus.value = null
  dlAiColor.value = false
  detailError.value = ''
  loadingDetail.value = true
  try {
    const result = await detail(targetUuid, item.id)
    if (seq !== detailSeq || targetUuid !== uuid.value) return
    info.value = result.info
    chapters.value = [...result.chapters]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((c, idx) => ({ ...c, order: c.order ?? (idx + 1) }))
    if (isWnacgPlugin(targetUuid)) {
      const firstChId = chapters.value[0] ? chapterRequestId(chapters.value[0]) : ''
      const aid = resolveWnacgAid(item.id, firstChId)
      if (aid) {
        void probeWnacgAiStatus(targetUuid, aid).then(st => {
          if (seq !== detailSeq || targetUuid !== uuid.value) return
          detailAiStatus.value = st
          if (st.colorStyles.length && !st.colorStyles.some(s => s.key === dlAiColorStyle.value)) {
            dlAiColorStyle.value = st.colorStyles[0].key
          }
        })
      }
    }
    titleMeta.value = result.titleMeta
    metadata.value = result.metadata
    recommend.value = result.recommend
    stats.views = result.totalViews
    stats.likes = result.totalLikes
    stats.comments = result.totalComments
    detailFavorited.value = result.favorited || favoritedComicIds.value.includes(item.id)
    if (typeof result.supportsFavorite === 'boolean') {
      detailSupportsFavorite.value = result.supportsFavorite
      sourceSupportsFavorite.value = result.supportsFavorite
    }
    if (result.favorited) markComicFavorited(item.id, true)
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
function saveCurrentSession() {
  if (view.value === 'browse' || view.value === 'search') saveScroll(view.value)
  if (view.value === 'browse') discoverPanel.value?.saveScroll()
  saveSourceSession(uuid.value, {
    activeView: view.value === 'search' ? 'search' : 'browse',
    detailOrigin: detailOrigin.value,
    keyword: keyword.value,
    page: page.value,
    items: items.value,
    paging: paging.value,
    viewScrollTop: { ...viewScrollTop },
  })
}

function goSettings() {
  saveCurrentSession()
  void router.push(`/comics/settings/${encodeURIComponent(uuid.value)}`)
}

let leavingExplicitly = false
function leaveSource() {
  leavingExplicitly = true
  clearSourceSession(uuid.value)
  void router.push('/comic-sources')
}

const backButtonLabel = computed(() => {
  if (view.value === 'detail') {
    return detailOrigin.value === 'search' ? t('comics.backToSearch') : t('comics.backToBrowse')
  }
  if (view.value === 'search') return t('comics.backToBrowse')
  if (discoverPanel.value?.hasOverlay()) return t('common.back')
  return t('nav.comicSources')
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

// ---- 绅士漫画 AI 下载选项（详情页单行条 + 列表快捷下载版本确认弹窗） ----
const detailAiStatus = ref<WnacgAiStatus | null>(null)
const dlAiTranslation = ref(true)
const dlAiColor = ref(false)
const dlAiColorStyle = ref('default')
const currentDlColorLabel = computed(() => {
  const found = detailAiStatus.value?.colorStyles.find(s => s.key === dlAiColorStyle.value)
  return found?.label || detailAiStatus.value?.colorStyles[0]?.label || '厚涂'
})
function activeDetailAiOptions() {
  const st = detailAiStatus.value
  if (!st || !isWnacgPlugin(uuid.value)) return {}
  const aiTranslation = st.hasTranslation ? dlAiTranslation.value : undefined
  const aiColorStyle = st.hasColor && dlAiColor.value ? dlAiColorStyle.value : undefined
  const aiColorLabel = aiColorStyle ? currentDlColorLabel.value : undefined
  return { aiTranslation, aiColorStyle, aiColorLabel }
}

interface QuickDlVersionChoice {
  useColor: boolean
  colorStyle: string
  colorLabel: string
}
const quickDlModal = ref<{
  comicTitle: string
  status: WnacgAiStatus
  selectedStyle: string
  resolve: (choice: QuickDlVersionChoice | null) => void
} | null>(null)

function pickQuickDownloadVersion(comicTitle: string, status: WnacgAiStatus): Promise<QuickDlVersionChoice | null> {
  // 若已有未决弹窗先释放前一个 Promise，避免并发点击导致 quickDownloadingIds 永久锁死
  if (quickDlModal.value) finishQuickDlModal(null)
  return new Promise(resolve => {
    quickDlModal.value = {
      comicTitle,
      status,
      selectedStyle: status.colorStyles[0]?.key || 'default',
      resolve,
    }
  })
}

function finishQuickDlModal(useColor: boolean | null) {
  const modal = quickDlModal.value
  if (!modal) return
  quickDlModal.value = null
  if (useColor === null) {
    modal.resolve(null)
    return
  }
  const styleObj = modal.status.colorStyles.find(s => s.key === modal.selectedStyle) ?? modal.status.colorStyles[0]
  modal.resolve({
    useColor,
    colorStyle: useColor ? (styleObj?.key || 'default') : '',
    colorLabel: useColor ? (styleObj?.label || '厚涂') : '',
  })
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
    const chapterList = [...result.chapters]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((c, idx) => ({ ...c, order: c.order ?? (idx + 1) }))
    const comicTitle = result.info?.title || payload.title || id
    if (!chapterList.length) {
      toast(t('comics.noChapters'), 'info')
      return
    }
    // 绅士漫画: 静默探测 AI 成品; 有全彩成品时弹居中 AppModal 让用户确认下原图还是全彩，避免下错
    let aiTranslation: boolean | undefined
    let aiColorStyle: string | undefined
    let aiColorLabel: string | undefined
    if (isWnacgPlugin(targetUuid)) {
      const aid = resolveWnacgAid(id, chapterRequestId(chapterList[0]))
      if (aid) {
        const aiStatus = await probeWnacgAiStatus(targetUuid, aid)
        if (aiStatus.hasTranslation) aiTranslation = true
        if (aiStatus.hasColor) {
          const picked = await pickQuickDownloadVersion(comicTitle, aiStatus)
          if (!picked) return
          if (picked.useColor) {
            aiColorStyle = picked.colorStyle
            aiColorLabel = picked.colorLabel
          }
        }
      }
    }
    const wantColor = (aiColorStyle ?? '').trim()
    const downloadable = chapterList.filter(c => {
      const task = findTask(targetUuid, id, c)
      if (task?.status !== 'done') return true
      if (!task.bookId) return false
      const matched = library.books.find(b => matchesDownloadedBook(task, b))
      if (!matched) return true
      // 允许下载不同版本（如已下原图但此次选择了全彩）
      return parseAiColorTag(matched.description) !== wantColor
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
        aiTranslation,
        aiColorStyle,
        aiColorLabel,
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
  const session = getSourceSession(uuid.value)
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
    return
  }
  if (!route.query.tab && session?.activeView === 'search' && items.value.length) {
    view.value = 'search'
    restoreScroll('search')
  } else {
    view.value = 'browse'
  }
}

/** 外部链接可带 comicId 直达详情 / keyword 自动搜索 / tab 定位云端收藏 */
onMounted(() => {
  initDownloads()
  initForRoute()
  void probeFavoriteSupport(uuid.value)
  bindScrollTopWatcher()
  window.addEventListener('click', closeSearchCardMenu)
  window.addEventListener('scroll', closeSearchCardMenu, true)
})
onActivated(() => {
  leavingExplicitly = false
  bindScrollTopWatcher()
  // KeepAlive 切回时: 若主动退出或插件设置页改了线路/登录态清空了 session，则重置并重新加载并同步云收藏
  if (!getSourceSession(uuid.value)) {
    view.value = 'browse'
    discoverPanel.value?.reloadFromScratch()
    void probeFavoriteSupport(uuid.value)
    return
  }
  if (view.value === 'browse' || view.value === 'search') {
    restoreScroll(view.value)
  }
})
onDeactivated(() => {
  finishQuickDlModal(null)
  unbindScrollTopWatcher()
  showBackTop.value = false
})
onBeforeRouteLeave(() => {
  // 在 router.afterEach 重置 .main 滚动条之前精确保存滚动位置与会话
  if (!leavingExplicitly && plugin.value) saveCurrentSession()
})
onBeforeUnmount(() => {
  if (!leavingExplicitly && plugin.value) saveCurrentSession()
  closeFavoriteModal(false)
  finishQuickDlModal(null)
  unbindScrollTopWatcher()
  searchObserver?.disconnect()
  searchObserver = null
  window.removeEventListener('click', closeSearchCardMenu)
  window.removeEventListener('scroll', closeSearchCardMenu, true)
})

watch(uuid, () => {
  detailSeq++
  cancelCoverPending()
  closeFavoriteModal(false)
  finishQuickDlModal(null)
  view.value = 'browse'
  detailOrigin.value = 'browse'
  batchMode.value = false
  batchSelected.value.clear()
  viewScrollTop.browse = 0
  viewScrollTop.search = 0
  keyword.value = ''
  items.value = []
  paging.value = undefined
  favoritedComicIds.value = []
  detailFavorited.value = false
  detailSupportsFavorite.value = false
  sourceSupportsFavorite.value = false
  initForRoute()
  void probeFavoriteSupport(uuid.value)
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
    ...activeDetailAiOptions(),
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
  // 若本地漫画已在藏书/漫画页被删除，或用户切换了 AI 全彩版本，允许重新入队下载
  const matched = library.books.find(b => matchesDownloadedBook(task, b))
  if (!matched) return false
  const wantColor = (activeDetailAiOptions().aiColorStyle ?? '').trim()
  return parseAiColorTag(matched.description) === wantColor
}

/** 批量入队勾选的章节; 已入库的自动跳过 (enqueue 内部查重) */
async function batchDownload() {
  const targets = chapters.value.filter(c => batchSelected.value.has(chapterRequestId(c)))
  if (!targets.length) { toast(t('comics.batchEmpty'), 'info'); return }
  batchDownloading.value = true
  const aiOpts = activeDetailAiOptions()
  let queued = 0
  let skipped = 0
  for (const chapter of targets) {
    const { skipped: s } = await enqueue({
      uuid: uuid.value,
      comicId: comicId.value,
      chapter,
      comicTitle: info.value?.title || comicId.value,
      cover: coverUrl(info.value?.cover),
      ...aiOpts,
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
  const aiOpts = activeDetailAiOptions()
  let queued = 0
  for (const chapter of targets) {
    const { skipped } = await enqueue({
      uuid: uuid.value,
      comicId: comicId.value,
      chapter,
      comicTitle: info.value?.title || comicId.value,
      cover: coverUrl(info.value?.cover),
      ...aiOpts,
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

/** 章节行下载按钮: 已入库且与当前所选版本一致就直接读, 否则进下载队列 */
function onChapterAction(chapter: ComicChapter) {
  const task = taskOf(chapter)
  if (task?.status === 'done' && isDownloaded(chapter)) { void openDownloaded(chapter); return }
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
  if (task.status === 'done') return isDownloaded(chapter) ? t('downloads.groupDone') : t('comics.download')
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
        :favoriting-comic-id="favoritingComicId"
        :downloaded-comic-ids="downloadedComicIds"
        :active-comic-ids="activeComicIds"
        :favorited-comic-ids="favoritedComicIds"
        :supports-favorite="sourceSupportsFavorite"
        @open-comic="onPanelComic" @open-search="onPanelSearch" @quick-download="quickDownloadComic"
        @quick-favorite="onQuickFavorite" @sync-favorites="mergeFavoritedIds"
      />
    </div>

    <!-- 搜索结果: 用 v-show 保留列表 DOM 与图片, 从详情返回搜索时能直接恢复滚动位置 -->
    <div v-if="plugin && (view === 'search' || items.length)" v-show="view === 'search'" class="search-panel">
      <h2 class="section-title">{{ t('comics.searchResults') }}</h2>
      <p v-if="searchError" class="error-text">{{ searchError }}</p>
      <p v-if="searching" class="hint loading-hint">{{ t('comics.searching') }}</p>
      <div v-if="items.length" class="result-grid">
        <ComicSourceCard
          v-for="item in items"
          :key="item.id"
          :cover-id="item.id"
          :cover-src="covers[item.id]"
          :title="item.title"
          :subtitle="item.subtitle || item.updatedAt || ''"
          show-quick-download
          :show-quick-favorite="sourceSupportsFavorite"
          :downloading="quickDownloadingIds.includes(item.id)"
          :favoriting="favoritingComicId === item.id"
          :is-active="activeComicIds.includes(item.id)"
          :is-done="downloadedComicIds.includes(item.id)"
          :is-favorited="favoritedComicIds.includes(item.id)"
          @open="openDetail(item)"
          @quick-download="quickDownloadComic({ comicId: item.id, title: item.title, cover: coverUrl(item.cover) })"
          @quick-favorite="onQuickFavorite({ comicId: item.id, title: item.title, favorited: favoritedComicIds.includes(item.id) })"
          @contextmenu="openSearchCardMenu($event, item)"
        />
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
          <div class="detail-title-row">
            <h2>{{ info.title }}</h2>
            <div v-if="isDetailDownloaded || detailFavorited" class="detail-status-badges">
              <span v-if="isDetailDownloaded" class="detail-badge is-downloaded">
                <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7.5"/></svg>
                {{ t('comics.downloadedBadge') }}
              </span>
              <span v-if="detailFavorited" class="detail-badge is-favorited">
                <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3 6.2 20.4l1.1-6.5-4.7-4.6 6.5-.9L12 2.5z"/></svg>
                {{ t('comics.favoritedBadge') }}
              </span>
            </div>
          </div>
          <p v-if="info.creator?.name" class="detail-creator">{{ info.creator.name }}</p>
          <!-- titleMeta: 浏览 / 更新时间 / 章节数 / 总页数 / 车号 -->
          <div v-if="titleMeta.length" class="title-meta">
            <button
              v-for="(chip, i) in titleMeta" :key="`tm-${i}`" type="button"
              class="meta-pill" :class="{ clickable: !!chip.keyword }"
              :disabled="!chip.keyword" @click="onChipSearch(chip)"
            >{{ chip.label }}</button>
          </div>
          <div class="detail-stats">
            <span v-if="stats.likes">{{ t('comics.totalLikes') }} {{ stats.likes }}</span>
            <span v-if="stats.comments">{{ t('comics.totalComments') }} {{ stats.comments }}</span>
            <span v-if="stats.views">{{ t('comics.totalViews') }} {{ stats.views }}</span>
          </div>
          <p v-if="info.description" class="detail-desc">{{ info.description }}</p>
          <div class="detail-start">
            <button class="btn btn-primary" :disabled="!chapters.length" @click="startReading">{{ t('comics.startReading') }}</button>
            <button
              v-if="canFavorite"
              type="button"
              class="btn btn-fav"
              :class="{ 'is-favorited': detailFavorited }"
              :disabled="favoriteBusy"
              @click="toggleDetailFavorite"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path :fill="detailFavorited ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9 6.6 19.8l1-6.1-4.4-4.3 6.1-.9L12 3z"/></svg>
              {{ detailFavorited ? t('comics.favoritedBadge') : t('comics.favoriteCloud') }}
            </button>
            <button
              v-if="canFavorite && detailFavorited"
              type="button"
              class="btn btn-ghost"
              :disabled="favoriteBusy"
              @click="moveDetailFavorite"
            >{{ t('comics.favoriteMoveFolder') }}</button>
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

      <!-- 绅士漫画 AI 下载选项条 (仅当该作品存在 AI 翻译或全彩成品时显示) -->
      <div v-if="detailAiStatus && (detailAiStatus.hasTranslation || detailAiStatus.hasColor)" class="ai-dl-bar">
        <span class="ai-dl-label">AI 下载</span>
        <label v-if="detailAiStatus.hasTranslation" class="ai-dl-opt">
          <input type="checkbox" v-model="dlAiTranslation" />
          <span>附带翻译</span>
        </label>
        <label v-if="detailAiStatus.hasColor" class="ai-dl-opt">
          <input type="checkbox" v-model="dlAiColor" />
          <span>下载全彩版（{{ currentDlColorLabel }}）</span>
        </label>
        <div v-if="detailAiStatus.hasColor && detailAiStatus.colorStyles.length > 1" class="ai-dl-styles">
          <button
            v-for="st in detailAiStatus.colorStyles"
            :key="st.key"
            type="button"
            class="ai-style-chip"
            :class="{ active: dlAiColorStyle === st.key }"
            @click="dlAiColorStyle = st.key; dlAiColor = true"
          >{{ st.label }}</button>
        </div>
      </div>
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

    <Transition name="menu-pop">
      <button
        v-if="showBackTop"
        type="button"
        class="back-top-btn"
        :title="t('common.backToTop')"
        :aria-label="t('common.backToTop')"
        @click="scrollBackToTop"
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m18 15-6-6-6 6"/></svg>
      </button>
    </Transition>

    <Teleport to="body">
      <Transition name="menu-pop">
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
          <button
            v-if="sourceSupportsFavorite"
            type="button"
            class="card-context-item"
            @click="onQuickFavorite({ comicId: searchCardMenu.item.id, title: searchCardMenu.item.title, favorited: favoritedComicIds.includes(searchCardMenu.item.id) })"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path :fill="favoritedComicIds.includes(searchCardMenu.item.id) ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9 6.6 19.8l1-6.1-4.4-4.3 6.1-.9L12 3z"/></svg>
            {{ favoritedComicIds.includes(searchCardMenu.item.id) ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud') }}
          </button>
          <button type="button" class="card-context-item" @click="openDetail(searchCardMenu.item); closeSearchCardMenu()">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 10v6M12 7h.01"/></svg>
            {{ t('comics.openDetail') }}
          </button>
        </div>
      </Transition>
    </Teleport>

    <AppModal
      v-if="favoriteModal"
      :title="favoriteModal.input.title || t('comics.favoritePickFolder')"
      :description="favoriteModal.input.description"
      @close="closeFavoriteModal(true)"
    >
      <div class="fav-modal-body">
        <div v-if="favoriteModal.input.options?.length" class="fav-option-list" role="radiogroup">
          <button
            v-for="opt in favoriteModal.input.options"
            :key="opt.id"
            type="button"
            role="radio"
            class="fav-option"
            :class="{ selected: favoriteModal.selected === opt.id }"
            :aria-checked="favoriteModal.selected === opt.id"
            @click="favoriteModal.selected = opt.id"
          >
            <span class="fav-option-label">{{ opt.label }}</span>
            <span v-if="opt.description" class="fav-option-desc">{{ opt.description }}</span>
          </button>
        </div>
        <div v-if="favoriteModal.input.allowCreate" class="fav-create-row">
          <input
            v-model="favoriteModal.newFolder"
            class="input"
            type="text"
            :placeholder="favoriteModal.input.placeholder || t('comics.favoriteNewFolderPlaceholder')"
            @keyup.enter="submitFavoriteModal(true)"
          />
          <button
            type="button"
            class="btn"
            :disabled="favoriteModal.submitting || !favoriteModal.newFolder.trim()"
            @click="submitFavoriteModal(true)"
          >{{ t('comics.favoriteCreateAndAdd') }}</button>
        </div>
        <div class="fav-modal-actions">
          <button type="button" class="btn" :disabled="favoriteModal.submitting" @click="closeFavoriteModal(true)">{{ t('comics.cancel') }}</button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="favoriteModal.submitting || favoriteModal.selected === null"
            @click="submitFavoriteModal(false)"
          >{{ t('common.confirm') }}</button>
        </div>
      </div>
    </AppModal>

    <!-- 列表封面快捷下载：遇到有 AI 全彩成品的绅士漫画时确认下载版本 -->
    <AppModal
      v-if="quickDlModal"
      title="选择下载版本"
      :description="`${quickDlModal.comicTitle} 已有 AI 全彩成品，请选择要下载的图片版本${quickDlModal.status.hasTranslation ? '（已自动附带 AI 翻译，离线可随时开关）' : ''}`"
      @close="finishQuickDlModal(null)"
    >
      <div v-if="quickDlModal.status.colorStyles.length > 1" class="ai-dl-modal">
        <div class="ai-dl-modal-styles">
          <button
            v-for="st in quickDlModal.status.colorStyles"
            :key="st.key"
            type="button"
            class="ai-style-chip"
            :class="{ active: quickDlModal.selectedStyle === st.key }"
            @click="quickDlModal.selectedStyle = st.key"
          >{{ st.label }}</button>
        </div>
      </div>
      <template #footer>
        <div class="ai-dl-modal-actions">
          <button type="button" class="btn btn-sm" @click="finishQuickDlModal(false)">下载原图</button>
          <button type="button" class="btn btn-sm btn-primary" @click="finishQuickDlModal(true)">
            下载全彩 · {{ quickDlModal.status.colorStyles.find(s => s.key === quickDlModal?.selectedStyle)?.label || '厚涂' }}
          </button>
        </div>
      </template>
    </AppModal>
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
.ai-dl-bar {
  display: flex; align-items: center; flex-wrap: wrap; gap: 14px;
  margin: 0 0 12px; padding: 8px 14px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-size: var(--fs-small);
}
.ai-dl-label { font-weight: var(--fw-semibold); color: var(--brand); }
.ai-dl-opt { display: inline-flex; align-items: center; gap: 6px; color: var(--text); cursor: pointer; }
.ai-dl-opt input { accent-color: var(--brand); cursor: pointer; }
.ai-dl-styles, .ai-dl-modal-styles { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ai-style-chip {
  padding: 2px 10px; border: 1px solid var(--border); border-radius: var(--radius-pill);
  background: var(--card); color: var(--text-2); font-size: var(--fs-caption); cursor: pointer;
}
.ai-style-chip.active { background: var(--brand-soft); border-color: var(--brand); color: var(--brand); font-weight: var(--fw-semibold); }
.ai-dl-modal { display: flex; flex-direction: column; gap: 14px; padding: 16px 20px; }
.ai-dl-modal-actions { display: flex; justify-content: flex-end; gap: 10px; }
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
  opacity: 0; transition: opacity var(--dur-fast) var(--ease-fluid), transform var(--dur-fast) var(--ease-fluid);
  backdrop-filter: blur(4px);
}
.result-card-wrap:hover .quick-dl-btn,
.quick-dl-btn:focus-visible,
.quick-dl-btn.busy { opacity: 1; }
.quick-dl-btn:hover:not(:disabled) { transform: scale(1.06); background: rgba(15, 23, 42, 0.9); }
.quick-dl-btn:disabled { cursor: wait; }
/* 触控设备没有 hover: 常显下载按钮, 并在不改变视觉大小的前提下外扩点击热区 (HIG 建议 44px) */
@media (hover: none) {
  .quick-dl-btn { opacity: 1; }
}
@media (pointer: coarse) {
  .quick-dl-btn::after { content: ''; position: absolute; inset: -8px; }
}
.dl-spin {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35); border-top-color: #fff;
  animation: lr-spin 0.7s linear infinite;
}
@keyframes lr-spin { to { transform: rotate(360deg); } }
.card-context-menu {
  position: fixed; z-index: 999; min-width: 156px;
  transform-origin: top left;
  background: color-mix(in srgb, var(--card) 88%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  border: 1px solid color-mix(in srgb, var(--border-strong) 65%, transparent);
  border-radius: var(--radius-lg); padding: 5px; box-shadow: var(--shadow-lg);
}
@media (prefers-reduced-transparency: reduce) {
  .card-context-menu { background: var(--card); }
}
.card-context-item {
  width: 100%; display: flex; align-items: center; gap: 8px;
  border: 0; background: none; color: var(--text);
  font-size: var(--fs-sm); padding: 8px 10px; border-radius: var(--radius-sm);
  cursor: pointer; text-align: left;
}
.card-context-item:hover { background: var(--surface-2); }
.back-top-btn {
  position: fixed;
  right: 28px;
  bottom: calc(28px + var(--lr-safe-bottom));
  z-index: 30;
  width: 38px;
  height: 38px;
  border-radius: var(--radius-pill);
  border: 1px solid color-mix(in srgb, var(--border-strong) 70%, transparent);
  background: color-mix(in srgb, var(--card) 86%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  color: var(--text);
  display: grid;
  place-items: center;
  cursor: pointer;
  box-shadow: var(--shadow-lg);
  transform-origin: bottom right;
  transition: background var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
}
.back-top-btn:hover {
  background: var(--surface-2);
  border-color: var(--border-strong);
  transform: translateY(-2px);
}
.back-top-btn:active {
  transform: scale(0.94);
}
@media (prefers-reduced-transparency: reduce) {
  .back-top-btn { background: var(--card); }
}
.result-cover, .detail-cover {
  position: relative; aspect-ratio: 3 / 4; border-radius: 10px; overflow: hidden;
  background: var(--surface-2); border: 1px solid var(--border);
}
.comic-state-pill {
  position: absolute; top: 6px; left: 6px;
  padding: 2px 7px; border-radius: var(--radius-pill);
  font-size: var(--fs-caption); font-weight: var(--fw-semibold); line-height: 1.2;
  color: var(--on-brand); backdrop-filter: blur(4px);
}
.comic-state-pill.is-done { background: color-mix(in srgb, var(--success) 88%, transparent); color: var(--on-success); }
.comic-state-pill.is-active { background: color-mix(in srgb, var(--brand) 90%, transparent); }
.result-cover img, .detail-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover-placeholder { width: 100%; height: 100%; display: grid; place-items: center; color: var(--text-3); }
.cover-placeholder svg { width: 38%; height: 38%; }
.result-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-subtitle { font-size: 11px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-card:hover .result-title { color: var(--brand); }

.empty {
  display: flex; flex-direction: column; align-items: center; text-align: center;
  padding: 40px 16px; border: 1px dashed var(--border);
  border-radius: var(--radius-lg, 14px); background: var(--card);
}
.empty-icon { color: var(--text-3); width: 38px; height: 38px; margin-bottom: 12px; }
.empty-icon svg { width: 100%; height: 100%; }
.empty-title { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
.load-more { display: flex; justify-content: center; padding: 22px 0; }

.browse-panel { margin-top: 4px; }
.detail-head { display: flex; gap: 22px; margin: 8px 0 20px; animation: lr-detail-in var(--dur-slow) var(--ease); }
.detail-cover { width: 176px; flex: none; }
.detail-meta { min-width: 0; flex: 1; }
.detail-title-row { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; margin: 0 0 8px; }
.detail-meta h2 { font-size: var(--fs-h1); margin: 0; line-height: 1.3; }
.detail-status-badges { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; padding-top: 3px; }
.detail-badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 9px; border-radius: var(--radius-pill);
  font-size: var(--fs-caption); font-weight: var(--fw-semibold); line-height: 1.4;
}
.detail-badge.is-downloaded {
  background: var(--success-soft); color: var(--success);
  border: 1px solid color-mix(in srgb, var(--success) 28%, transparent);
}
.detail-badge.is-favorited {
  background: var(--warning-soft); color: var(--warning);
  border: 1px solid color-mix(in srgb, var(--warning) 30%, transparent);
}
.detail-creator { font-size: 13px; color: var(--text-3); margin: 0 0 10px; }
.detail-desc { font-size: 13px; line-height: 1.7; color: var(--text-2); margin: 0 0 10px; max-height: 8.5em; overflow: hidden; }
.title-meta { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 10px; }
.meta-pill {
  border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
  border-radius: 6px; padding: 3px 9px; font-size: 12px; cursor: default;
}
.meta-pill.clickable { cursor: pointer; }
.meta-pill.clickable:hover { color: var(--text); border-color: var(--brand); }
.detail-stats { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-3); margin: 0 0 10px; }
.detail-start { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 14px; }
.btn-fav { gap: 5px; }
.btn-fav.is-favorited {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: color-mix(in srgb, var(--warning) 36%, transparent);
}
.btn-fav.is-favorited:hover:not(:disabled) {
  background: color-mix(in srgb, var(--warning) 18%, transparent);
  border-color: color-mix(in srgb, var(--warning) 50%, transparent);
}
.fav-modal-body { display: flex; flex-direction: column; gap: 14px; padding: 14px 18px 18px; }
.fav-option-list { display: flex; flex-direction: column; gap: 6px; max-height: 280px; overflow-y: auto; }
.fav-option {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  width: 100%; padding: 9px 12px; border-radius: var(--radius);
  border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
  font-size: var(--fs-small); text-align: left; cursor: pointer;
  transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
}
.fav-option:hover { background: var(--surface-3); }
.fav-option.selected {
  border-color: var(--brand);
  background: var(--brand-soft);
  color: var(--brand);
  font-weight: var(--fw-semibold);
}
.fav-option-desc { font-size: var(--fs-caption); color: var(--text-3); font-weight: var(--fw-normal); }
.fav-create-row { display: flex; gap: 8px; align-items: center; }
.fav-create-row .input { flex: 1; height: var(--control-h); padding: 0 10px; }
.fav-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.meta-groups {
  border: 1px solid var(--border); border-radius: var(--radius-lg, 14px);
  padding: 12px 16px; margin: 0 0 20px; background: var(--card);
}
.meta-group { display: flex; gap: 12px; align-items: flex-start; padding: 6px 0; }
.meta-group-name { flex: none; width: 48px; font-size: 12px; color: var(--text-3); padding-top: 6px; }
.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.chip {
  border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
  border-radius: 999px; padding: 5px 12px; font-size: 12px; cursor: default;
}
.chip.clickable { cursor: pointer; }
.chip.clickable:hover { color: var(--text); border-color: var(--brand); }
.chapter-list { border: 1px solid var(--border); border-radius: var(--radius-lg, 14px); overflow: hidden; }
.chapter-row {
  display: flex; align-items: center; gap: 10px; padding: 10px 14px;
  border-bottom: 1px solid var(--border); background: var(--card);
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
