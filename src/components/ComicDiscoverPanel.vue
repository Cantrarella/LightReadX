<script setup lang="ts">
/**
 * 漫画源「进入」页里的浏览面板 (由原发现页改造而来): 渲染 Breeze 插件的
 * Scheme + data 页面协议, 支持四种区块 / scene 分页 / 二级筛选 / 云端收藏 tab。
 *
 * 独立发现页已取消, 本组件嵌在 ComicSourceView 里, 点漫画或搜索词通过 emit
 * 交给父页面切到详情 / 搜索视图, 保证整个漫画源只有一个入口。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import { toast } from '../services/toast'
import { openExternalLink } from '../services/externalLink'
import { getPlugin, isUnauthorizedError } from '../services/comicPlugin'
import { getSourceSession, saveSourceSession } from '../services/comicPlugin/sourceSession'
import { useComicCovers } from '../composables/useComicCovers'
import AppModal from './AppModal.vue'
import ComicSourceCard from './ComicSourceCard.vue'
import {
  comicIdOf, loadDiscoverHome, loadFunctionPage, loadSceneFilter,
  loadScenePage, mergeFilterResult, normalizeScene,
  type ComicListScene, type DiscoverBlock, type DiscoverHome, type DiscoverItem,
  type DiscoverPage, type FilterField, type PluginAction,
} from '../services/comicPlugin/discover'

const props = defineProps<{
  uuid: string
  initialTab?: string
  quickDownloadingIds?: string[]
  favoritingComicId?: string
  downloadedComicIds?: string[]
  activeComicIds?: string[]
  favoritedComicIds?: string[]
  supportsFavorite?: boolean
}>()
const emit = defineEmits<{
  (e: 'openComic', payload: { comicId: string; title?: string }): void
  (e: 'openSearch', payload: { keyword: string }): void
  (e: 'quickDownload', payload: { comicId: string; title?: string; cover?: string }): void
  (e: 'quickFavorite', payload: { comicId: string; title?: string; favorited: boolean }): void
  (e: 'syncFavorites', comicIds: string[]): void
}>()
const router = useRouter()
const plugin = computed(() => getPlugin(props.uuid))

type Overlay =
  | { kind: 'scene'; scene: ComicListScene; title: string }
  | { kind: 'function'; id: string; title: string }

const home = ref<DiscoverHome | null>(null)
const panelRoot = ref<HTMLElement | null>(null)
let homeScrollTop = 0
let sceneScrollTop = 0
const activeTab = ref('')
const overlay = ref<Overlay | null>(null)
const functionPage = ref<DiscoverPage | null>(null)
const sceneItems = ref<DiscoverItem[]>([])
const scenePage = ref(1)
const sceneMax = ref(false)
const loadMoreFailed = ref(false)
const sceneExtern = ref<Record<string, unknown> | undefined>()
const sceneSentinel = ref<HTMLElement | null>(null)
let sceneObserver: IntersectionObserver | null = null
const cardMenu = ref<{ x: number; y: number; item: DiscoverItem; comicId: string } | null>(null)
const filters = ref<FilterField[]>([])
const filterSelection = reactive<Record<string, number>>({})
const childSelection = reactive<Record<string, number>>({})
const showFilter = ref(false)
const loading = ref(false)
const error = ref('')
const needLogin = ref(false)
let requestSeq = 0
let restoredViewKey: string | null = null

function currentViewKey() {
  const ovKey = overlay.value?.kind === 'scene'
    ? `scene:${overlay.value.scene.id ?? overlay.value.title}`
    : overlay.value?.kind === 'function'
      ? `fn:${overlay.value.id}`
      : ''
  return `${props.uuid}|${activeTab.value}|${ovKey}`
}

function clearSelectionMaps() {
  for (const key of Object.keys(filterSelection)) delete filterSelection[key]
  for (const key of Object.keys(childSelection)) delete childSelection[key]
}

const {
  covers,
  loadList: loadCoverList,
  cancelPending: cancelCoverPending,
} = useComicCovers(() => props.uuid, {
  prefetchLimit: 40,
  workers: 6,
  maxCached: 200,
  container: () => panelRoot.value,
})

function loadCovers(list: Array<{ id: string; cover: string }>) {
  const mapped = list
    .map(item => ({ key: item.id, url: item.cover }))
    .filter(item => item.key && item.url)
  return loadCoverList(mapped, '[data-cover-id]')
}

function syncSession() {
  const topTabScene = !overlay.value && currentTab.value?.kind === 'scene'
    ? {
        tabId: activeTab.value,
        items: sceneItems.value,
        page: scenePage.value,
        max: sceneMax.value,
        extern: sceneExtern.value,
        filters: filters.value,
        filterSelection: { ...filterSelection },
        childSelection: { ...childSelection },
      }
    : null
  saveSourceSession(props.uuid, {
    discoverHome: home.value,
    discoverTab: activeTab.value,
    discoverTabScene: topTabScene,
    discoverHomeScrollTop: homeScrollTop,
    discoverSceneScrollTop: sceneScrollTop,
    discoverOverlay: overlay.value?.kind === 'scene'
      ? {
          kind: 'scene',
          scene: overlay.value.scene,
          title: overlay.value.title,
          items: sceneItems.value,
          page: scenePage.value,
          max: sceneMax.value,
          extern: sceneExtern.value,
          filters: filters.value,
          filterSelection: { ...filterSelection },
          childSelection: { ...childSelection },
        }
      : overlay.value?.kind === 'function'
        ? {
            kind: 'function',
            id: overlay.value.id,
            title: overlay.value.title,
            page: functionPage.value,
          }
        : null,
  })
}

async function loadHome() {
  const seq = ++requestSeq
  loading.value = true
  error.value = ''
  needLogin.value = false
  loadMoreFailed.value = false
  overlay.value = null
  try {
    const res = await loadDiscoverHome(props.uuid)
    if (seq !== requestSeq) return
    home.value = res
    // 设置页「查看云端收藏」可用 ?tab=cloudFavorite 直接落到云端收藏 tab
    const requested = String(props.initialTab ?? '')
    const match = res.tabs.find(tab => tab.id === requested)
      ?? (requested === 'cloudFavorite' ? res.tabs.find(tab => tab.id.startsWith('cloudFavorite:')) : undefined)
    activeTab.value = match?.id ?? res.tabs[0]?.id ?? ''
    syncSession()
  } catch (e) {
    if (seq === requestSeq) handleError(e)
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function initPanel() {
  clearSelectionMaps()
  homeScrollTop = 0
  sceneScrollTop = 0
  loadMoreFailed.value = false
  restoredViewKey = null
  const session = getSourceSession(props.uuid)
  if (session?.discoverHome) {
    home.value = session.discoverHome
    homeScrollTop = session.discoverHomeScrollTop ?? 0
    sceneScrollTop = session.discoverSceneScrollTop ?? 0
    const requested = String(props.initialTab ?? '')
    const requestedMatch = requested
      ? (session.discoverHome.tabs.find(tab => tab.id === requested)
        ?? (requested === 'cloudFavorite' ? session.discoverHome.tabs.find(tab => tab.id.startsWith('cloudFavorite:')) : undefined))
      : undefined
    activeTab.value = requestedMatch?.id ?? session.discoverTab ?? session.discoverHome.tabs[0]?.id ?? ''
    if (requestedMatch) {
      overlay.value = null
      sceneItems.value = []
      functionPage.value = null
    } else if (session.discoverOverlay?.kind === 'scene') {
      const ov = session.discoverOverlay
      overlay.value = { kind: 'scene', scene: ov.scene, title: ov.title }
      sceneItems.value = ov.items
      scenePage.value = ov.page
      sceneMax.value = ov.max
      sceneExtern.value = ov.extern
      filters.value = ov.filters
      Object.assign(filterSelection, ov.filterSelection)
      Object.assign(childSelection, ov.childSelection)
    } else if (session.discoverOverlay?.kind === 'function') {
      const ov = session.discoverOverlay
      overlay.value = { kind: 'function', id: ov.id, title: ov.title }
      functionPage.value = ov.page
    } else {
      overlay.value = null
      const tabScene = session.discoverTabScene
      if (tabScene && tabScene.tabId === activeTab.value && tabScene.items.length) {
        sceneItems.value = tabScene.items
        scenePage.value = tabScene.page
        sceneMax.value = tabScene.max
        sceneExtern.value = tabScene.extern
        filters.value = tabScene.filters
        Object.assign(filterSelection, tabScene.filterSelection)
        Object.assign(childSelection, tabScene.childSelection)
      } else {
        sceneItems.value = []
      }
    }
    const activeTabDef = session.discoverHome.tabs.find(tab => tab.id === activeTab.value)
    const needsSceneLoad = !overlay.value && activeTabDef?.kind === 'scene' && sceneItems.value.length === 0
    if (!needsSceneLoad) {
      restoredViewKey = currentViewKey()
      void loadCovers(visibleCovers())
      const top = overlay.value ? sceneScrollTop : homeScrollTop
      if (top > 0) {
        const apply = () => {
          const el = getScrollContainer()
          if (el) el.scrollTop = top
        }
        void nextTick(() => {
          apply()
          requestAnimationFrame(apply)
        })
      }
    }
    return
  }
  void loadHome()
}

function setupSceneObserver() {
  sceneObserver?.disconnect()
  sceneObserver = null
  if (!sceneSentinel.value || !currentScene.value || sceneMax.value) return
  const root = (panelRoot.value?.closest('.main') as HTMLElement | null) ?? null
  sceneObserver = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting) && !loading.value && !sceneMax.value && !loadMoreFailed.value) {
      void loadMore()
    }
  }, { root, rootMargin: '300px 0px' })
  sceneObserver.observe(sceneSentinel.value)
}

function closeCardMenu() {
  cardMenu.value = null
}

onMounted(() => {
  initPanel()
  window.addEventListener('click', closeCardMenu)
  window.addEventListener('scroll', closeCardMenu, true)
})
onBeforeUnmount(() => {
  sceneObserver?.disconnect()
  sceneObserver = null
  window.removeEventListener('click', closeCardMenu)
  window.removeEventListener('scroll', closeCardMenu, true)
})
watch(() => props.uuid, () => {
  requestSeq++
  cancelCoverPending()
  home.value = null
  overlay.value = null
  sceneItems.value = []
  functionPage.value = null
  filters.value = []
  initPanel()
})

watch(() => props.initialTab, requested => {
  if (!requested || !home.value) return
  const match = home.value.tabs.find(tab => tab.id === requested)
    ?? (requested === 'cloudFavorite' ? home.value.tabs.find(tab => tab.id.startsWith('cloudFavorite:')) : undefined)
  if (!match) return
  overlay.value = null
  activeTab.value = match.id
  // 消费完一次性的 ?tab= 参数后清掉 query，避免切走再切回时被反复重置回该 tab
  void router.replace({ path: router.currentRoute.value.path })
})

const currentTab = computed(() => home.value?.tabs.find(tab => tab.id === activeTab.value))
const currentScene = computed<ComicListScene | null>(() => {
  if (overlay.value?.kind === 'scene') return overlay.value.scene
  return currentTab.value?.kind === 'scene' ? currentTab.value.scene ?? null : null
})
watch([sceneSentinel, currentScene, sceneMax], () => {
  void nextTick(setupSceneObserver)
})
const currentBlocks = computed<DiscoverBlock[]>(() => {
  if (overlay.value?.kind === 'function') return functionPage.value?.blocks ?? []
  if (overlay.value) return []
  return currentTab.value?.kind === 'page' ? currentTab.value.page?.blocks ?? [] : []
})
const heading = computed(() => {
  if (overlay.value) return overlay.value.title
  return currentTab.value?.title || plugin.value?.name || t('comics.discoverTitle')
})

function coverKey(item: DiscoverItem): string {
  return item.id || item.cover
}

function visibleCovers(): Array<{ id: string; cover: string }> {
  const out: Array<{ id: string; cover: string }> = []
  for (const block of currentBlocks.value) {
    for (const item of block.items) out.push({ id: coverKey(item), cover: item.cover })
    for (const section of block.sections) {
      for (const item of section.items) out.push({ id: coverKey(item), cover: item.cover })
    }
    for (const tile of block.tiles) {
      if (tile.cover) out.push({ id: `tile:${tile.title}`, cover: tile.cover })
    }
  }
  for (const item of sceneItems.value) out.push({ id: coverKey(item), cover: item.cover })
  return out
}

/** 登录失效等错误的统一处理 */
function handleError(e: unknown) {
  if (isUnauthorizedError(e)) {
    needLogin.value = true
    error.value = t('comics.loginRequired')
  } else {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

function goToSettings() {
  saveCurrentScroll()
  void router.push(`/comics/settings/${encodeURIComponent(props.uuid)}`)
}

/** 当前选中项的二级选项 (Breeze children 联动) */
function childOptions(field: FilterField) {
  const index = filterSelection[field.key]
  return index == null ? [] : field.options[index]?.children ?? []
}

function selectFilter(field: FilterField, index: number) {
  filterSelection[field.key] = index
  delete childSelection[field.key]
}

/** 当前视图 (tab / overlay) 变化时重新拉数据 */
async function reloadView() {
  const shouldSkip = restoredViewKey !== null && restoredViewKey === currentViewKey()
  restoredViewKey = null
  if (shouldSkip) return
  cancelCoverPending()
  const seq = ++requestSeq
  error.value = ''
  needLogin.value = false
  loadMoreFailed.value = false
  const scene = currentScene.value
  const fn = overlay.value?.kind === 'function' ? overlay.value : null
  if (!scene && !fn) {
    syncSession()
    void loadCovers(visibleCovers())
    return
  }
  loading.value = true
  try {
    if (fn) {
      const page = await loadFunctionPage(props.uuid, fn.id)
      if (seq !== requestSeq) return
      functionPage.value = page
    } else if (scene) {
      sceneItems.value = []
      scenePage.value = 1
      sceneMax.value = false
      const f = await loadSceneFilter(props.uuid, scene)
      if (seq !== requestSeq) return
      filters.value = f
      for (const key of Object.keys(filterSelection)) delete filterSelection[key]
      for (const key of Object.keys(childSelection)) delete childSelection[key]
      await fetchScenePage(1, seq)
    }
    if (seq === requestSeq) {
      syncSession()
      void loadCovers(visibleCovers())
    }
  } catch (e) {
    if (seq === requestSeq) handleError(e)
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

watch([activeTab, overlay], () => { void reloadView() }, { flush: 'post' })

async function fetchScenePage(page: number, seq = requestSeq) {
  const scene = currentScene.value
  if (!scene) return
  const chosen = filters.value.flatMap(field => {
    const index = filterSelection[field.key]
    if (index == null) return []
    const option = field.options[index]
    if (!option) return []
    const childIndex = childSelection[field.key]
    const child = childIndex == null ? undefined : option.children?.[childIndex]
    return child ? [option, child] : [option]
  })
  const { core, extern } = mergeFilterResult(chosen)
  const result = await loadScenePage(props.uuid, scene, page, {
    core, extern: { ...extern, ...(page > 1 ? sceneExtern.value ?? {} : {}) },
  })
  if (seq !== requestSeq) return
  if (page === 1) {
    sceneItems.value = result.items
  } else {
    const seen = new Set(sceneItems.value.map(coverKey))
    const merged = [...sceneItems.value]
    for (const item of result.items) {
      const k = coverKey(item)
      if (!seen.has(k)) { seen.add(k); merged.push(item) }
    }
    sceneItems.value = merged
  }
  scenePage.value = page
  sceneMax.value = result.hasReachedMax || result.items.length === 0
  loadMoreFailed.value = false
  sceneExtern.value = result.extern
  // 云端收藏 tab 加载后，把已收藏漫画 ID 同步给父视图用于徽章展示
  if (!overlay.value && activeTab.value.startsWith('cloudFavorite')) {
    const ids = sceneItems.value.map(comicIdOf).filter(Boolean)
    if (ids.length) emit('syncFavorites', ids)
  }
}

async function loadMore() {
  if (sceneMax.value || loading.value) return
  const seq = ++requestSeq
  loading.value = true
  loadMoreFailed.value = false
  try {
    await fetchScenePage(scenePage.value + 1, seq)
    if (seq === requestSeq) {
      syncSession()
      void loadCovers(visibleCovers())
    }
  } catch (e) {
    if (seq === requestSeq) {
      loadMoreFailed.value = true
      handleError(e)
    }
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

async function applyFilter() {
  showFilter.value = false
  needLogin.value = false
  const seq = ++requestSeq
  loading.value = true
  try {
    await fetchScenePage(1, seq)
    if (seq === requestSeq) {
      syncSession()
      void loadCovers(visibleCovers())
    }
  } catch (e) {
    if (seq === requestSeq) handleError(e)
  } finally {
    if (seq === requestSeq) loading.value = false
  }
}

function resetFilter() {
  for (const key of Object.keys(filterSelection)) delete filterSelection[key]
  for (const key of Object.keys(childSelection)) delete childSelection[key]
  void applyFilter()
}

function getScrollContainer(): HTMLElement | null {
  return (panelRoot.value?.closest('.main') as HTMLElement | null) ?? (document.scrollingElement as HTMLElement | null)
}

function saveHomeScroll() {
  const el = getScrollContainer()
  if (el) homeScrollTop = el.scrollTop
}

function saveCurrentScroll() {
  const el = getScrollContainer()
  if (!el) return
  if (overlay.value) sceneScrollTop = el.scrollTop
  else homeScrollTop = el.scrollTop
  syncSession()
}

function closeOverlay() {
  overlay.value = null
  functionPage.value = null
  sceneItems.value = []
  loadMoreFailed.value = false
  syncSession()
  const top = homeScrollTop
  const apply = () => {
    const el = getScrollContainer()
    if (el) el.scrollTop = top
  }
  void nextTick(() => {
    apply()
    requestAnimationFrame(apply)
  })
}

function quickDownloadItem(item: DiscoverItem) {
  const id = comicIdOf(item)
  if (!id) return
  closeCardMenu()
  emit('quickDownload', { comicId: id, title: item.title, cover: item.cover })
}

function isQuickDownloading(item: DiscoverItem): boolean {
  const id = comicIdOf(item)
  return !!id && !!props.quickDownloadingIds?.includes(id)
}

function isComicDownloaded(item: DiscoverItem): boolean {
  const id = comicIdOf(item)
  return !!id && !!props.downloadedComicIds?.includes(id)
}

function isComicActive(item: DiscoverItem): boolean {
  const id = comicIdOf(item)
  return !!id && !!props.activeComicIds?.includes(id)
}

function isQuickFavoriting(item: DiscoverItem): boolean {
  const id = comicIdOf(item)
  return !!id && props.favoritingComicId === id
}

function isComicFavorited(item: DiscoverItem): boolean {
  const id = comicIdOf(item)
  return !!id && !!props.favoritedComicIds?.includes(id)
}

function quickFavoriteItem(item: DiscoverItem) {
  const id = comicIdOf(item)
  if (!id) return
  closeCardMenu()
  emit('quickFavorite', { comicId: id, title: item.title, favorited: isComicFavorited(item) })
}

function openCardMenu(ev: MouseEvent, item: DiscoverItem) {
  const id = comicIdOf(item)
  if (!id) return
  cardMenu.value = {
    x: Math.min(ev.clientX, window.innerWidth - 180),
    y: Math.min(ev.clientY, window.innerHeight - 140),
    item,
    comicId: id,
  }
}

function invalidateCloudFavorite() {
  if (!overlay.value && activeTab.value.startsWith('cloudFavorite')) {
    void reloadView()
  } else {
    const session = getSourceSession(props.uuid)
    if (session?.discoverTabScene?.tabId.startsWith('cloudFavorite')) {
      saveSourceSession(props.uuid, { discoverTabScene: null })
    }
  }
}

defineExpose({
  hasOverlay: () => !!overlay.value,
  overlayTitle: () => overlay.value?.title ?? '',
  closeOverlay,
  saveScroll: saveCurrentScroll,
  reloadFromScratch: () => { void loadHome() },
  invalidateCloudFavorite,
})

function openComic(item: DiscoverItem) {
  const id = comicIdOf(item)
  if (!id) return
  emit('openComic', { comicId: id, title: item.title })
}

/** 执行 Breeze 的 PluginAction, 不支持的入口给明确提示而不是静默无反应 */
function runAction(action?: PluginAction) {
  if (!action) { toast(t('comics.discoverUnsupported'), 'error'); return }
  const payload = (action.payload ?? {}) as Record<string, unknown>
  switch (action.type) {
    case 'openComicInfo':
    case 'openComicDetail': {
      const id = String(payload.comicId ?? '')
      if (id) emit('openComic', { comicId: id })
      else toast(t('comics.discoverUnsupported'), 'error')
      break
    }
    case 'openSearch': {
      emit('openSearch', { keyword: String(payload.keyword ?? '') })
      break
    }
    case 'openComicList': {
      const scene = normalizeScene(payload.scene)
      if (scene) {
        if (!overlay.value) saveHomeScroll()
        overlay.value = { kind: 'scene', scene, title: scene.title || String(payload.title ?? t('comics.discover')) }
        void nextTick(() => {
          const el = getScrollContainer()
          if (el) el.scrollTop = 0
        })
      }
      else toast(t('comics.discoverUnsupported'), 'error')
      break
    }
    case 'openPluginFunction': {
      const id = String(payload.id ?? '')
      if (id) {
        if (!overlay.value) saveHomeScroll()
        overlay.value = { kind: 'function', id, title: String(payload.title ?? t('comics.discover')) }
        void nextTick(() => {
          const el = getScrollContainer()
          if (el) el.scrollTop = 0
        })
      }
      else toast(t('comics.discoverUnsupported'), 'error')
      break
    }
    case 'openWeb': {
      const url = String(payload.url ?? '')
      if (url) void openExternalLink(url).catch(() => {})
      else toast(t('comics.discoverUnsupported'), 'error')
      break
    }
    default:
      toast(t('comics.discoverUnsupported'), 'error')
  }
}

function onItemClick(item: DiscoverItem) {
  if (item.action) runAction(item.action)
  else openComic(item)
}

function onSectionMore(block: DiscoverBlock, sectionIndex: number) {
  const section = block.sections[sectionIndex]
  if (section?.action) runAction(section.action)
  else if (block.action) runAction(block.action)
}
</script>

<template>
  <div ref="panelRoot" class="comic-discover">
    <p v-if="!plugin" class="error-text">{{ t('comics.sourceMissing') }}</p>
    <template v-else>
      <!-- tab 与操作按钮同一行; 插件设置由父页面顶栏提供, 这里不重复 -->
      <div class="browse-bar">
        <div v-if="home?.tabs.length && !overlay" class="tab-row" role="tablist">
          <button
            v-for="tab in home.tabs" :key="tab.id" type="button" role="tab"
            class="tab" :class="{ active: activeTab === tab.id }" :aria-selected="activeTab === tab.id"
            @click="activeTab = tab.id"
          >{{ tab.title }}</button>
        </div>
        <span v-if="overlay" class="overlay-title">{{ heading }}</span>
        <div class="spacer" />
        <div class="panel-tools">
          <button v-if="currentScene && filters.length" class="btn" @click="showFilter = true">{{ t('comics.discoverFilter') }}</button>
          <button class="btn" :disabled="loading" @click="overlay ? reloadView() : loadHome()">
            <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg>
            {{ t('comics.discoverRefresh') }}
          </button>
        </div>
      </div>

      <p v-if="loading" class="hint loading-hint">{{ t('comics.discoverLoading') }}</p>
      <p v-if="error" class="error-text">{{ error }}</p>
      <div v-if="needLogin" class="login-prompt">
        <span>{{ t('comics.loginRequiredHint') }}</span>
        <button class="btn btn-primary" @click="goToSettings">{{ t('comics.goLogin') }}</button>
      </div>

      <!-- 四种 scheme 区块 -->
      <template v-if="currentBlocks.length">
        <section v-for="block in currentBlocks" :key="block.key" class="discover-block">
          <div v-if="block.title" class="block-head">
            <h2 class="block-title">{{ block.title }}</h2>
            <button v-if="block.action" class="btn btn-ghost" @click="runAction(block.action)">{{ t('comics.discoverSeeAll') }}</button>
          </div>

          <!-- chip-list: 热搜词 / 快捷入口 -->
          <div v-if="block.type === 'chip-list'" class="chip-row">
            <button v-for="(chip, i) in block.chips" :key="`${chip.label}-${i}`" type="button" class="chip" @click="runAction(chip.action)">{{ chip.label }}</button>
          </div>

          <!-- action-grid: 图标宫格 -->
          <div v-else-if="block.type === 'action-grid'" class="tile-grid">
            <button v-for="(tile, i) in block.tiles" :key="`${tile.title}-${i}`" type="button" class="tile" :data-cover-id="`tile:${tile.title}`" @click="runAction(tile.action)">
              <div class="tile-cover">
                <img v-if="tile.cover && covers[`tile:${tile.title}`]" :src="covers[`tile:${tile.title}`]" alt="" loading="lazy" />
                <div v-else class="cover-placeholder" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
                </div>
              </div>
              <span class="tile-title">{{ tile.title }}</span>
            </button>
          </div>

          <!-- comic-section-list: 分区横滑 -->
          <template v-else-if="block.type === 'comic-section-list'">
            <div v-for="(section, si) in block.sections" :key="`${section.title}-${si}`" class="section">
              <div class="section-head">
                <h3 class="section-title">{{ section.title }}<span v-if="section.subtitle" class="section-subtitle">{{ section.subtitle }}</span></h3>
                <button v-if="section.action" class="btn btn-ghost" @click="onSectionMore(block, si)">{{ t('comics.discoverSeeAll') }}</button>
              </div>
              <div class="card-row">
                <ComicSourceCard
                  v-for="item in section.items"
                  :key="coverKey(item)"
                  class="row-card"
                  :cover-id="coverKey(item)"
                  :cover-src="covers[coverKey(item)]"
                  :title="item.title"
                  :subtitle="item.subtitle"
                  :show-quick-download="!!comicIdOf(item)"
                  :show-quick-favorite="!!supportsFavorite && !!comicIdOf(item)"
                  :downloading="isQuickDownloading(item)"
                  :favoriting="isQuickFavoriting(item)"
                  :is-active="isComicActive(item)"
                  :is-done="isComicDownloaded(item)"
                  :is-favorited="isComicFavorited(item)"
                  @open="onItemClick(item)"
                  @quick-download="quickDownloadItem(item)"
                  @quick-favorite="quickFavoriteItem(item)"
                  @contextmenu="openCardMenu($event, item)"
                />
              </div>
            </div>
          </template>

          <!-- comic-grid 及未知区块按网格兜底 -->
          <div v-else class="card-grid">
            <ComicSourceCard
              v-for="item in block.items"
              :key="coverKey(item)"
              :cover-id="coverKey(item)"
              :cover-src="covers[coverKey(item)]"
              :title="item.title"
              :subtitle="item.subtitle"
              :show-quick-download="!!comicIdOf(item)"
              :show-quick-favorite="!!supportsFavorite && !!comicIdOf(item)"
              :downloading="isQuickDownloading(item)"
              :favoriting="isQuickFavoriting(item)"
              :is-active="isComicActive(item)"
              :is-done="isComicDownloaded(item)"
              :is-favorited="isComicFavorited(item)"
              @open="onItemClick(item)"
              @quick-download="quickDownloadItem(item)"
              @quick-favorite="quickFavoriteItem(item)"
              @contextmenu="openCardMenu($event, item)"
            />
          </div>
        </section>
      </template>

      <!-- scene 分页列表 -->
      <template v-if="currentScene">
        <div v-if="sceneItems.length" class="card-grid">
          <ComicSourceCard
            v-for="item in sceneItems"
            :key="coverKey(item)"
            :cover-id="coverKey(item)"
            :cover-src="covers[coverKey(item)]"
            :title="item.title"
            :subtitle="item.subtitle"
            :show-quick-download="!!comicIdOf(item)"
            :show-quick-favorite="!!supportsFavorite && !!comicIdOf(item)"
            :downloading="isQuickDownloading(item)"
            :favoriting="isQuickFavoriting(item)"
            :is-active="isComicActive(item)"
            :is-done="isComicDownloaded(item)"
            :is-favorited="isComicFavorited(item)"
            @open="onItemClick(item)"
            @quick-download="quickDownloadItem(item)"
            @quick-favorite="quickFavoriteItem(item)"
            @contextmenu="openCardMenu($event, item)"
          />
        </div>
        <div v-else-if="!loading && !error" class="empty-inline"><p class="hint">{{ t('comics.noSearchResult') }}</p></div>
        <div v-if="sceneItems.length && !sceneMax" ref="sceneSentinel" class="load-more">
          <button class="btn" :disabled="loading" @click="loadMore">
            {{ loading ? t('comics.discoverLoading') : loadMoreFailed ? t('comics.readerRetry') : t('comics.discoverLoadMore') }}
          </button>
        </div>
        <p v-else-if="sceneItems.length && sceneMax" class="hint no-more">{{ t('comics.discoverNoMore') }}</p>
      </template>

      <div v-else-if="!loading && !error && !currentBlocks.length" class="empty">
        <div class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9S14.5 18.3 12 21c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/></svg>
        </div>
        <p class="empty-title">{{ t('comics.discoverEmpty') }}</p>
        <p class="hint">{{ t('comics.discoverEmptyHint') }}</p>
        <div class="empty-actions">
          <button class="btn btn-primary" @click="emit('openSearch', { keyword: '' })">{{ t('comics.searchOnline') }}</button>
        </div>
      </div>
    </template>

    <Teleport to="body">
      <Transition name="menu-pop">
        <div
          v-if="cardMenu"
          class="card-context-menu"
          :style="{ left: `${cardMenu.x}px`, top: `${cardMenu.y}px` }"
          @click.stop
        >
          <button type="button" class="card-context-item" @click="quickDownloadItem(cardMenu.item)">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/></svg>
            {{ t('comics.quickDownloadAll') }}
          </button>
          <button v-if="supportsFavorite" type="button" class="card-context-item" @click="quickFavoriteItem(cardMenu.item)">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path :fill="isComicFavorited(cardMenu.item) ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9 6.6 19.8l1-6.1-4.4-4.3 6.1-.9L12 3z"/></svg>
            {{ isComicFavorited(cardMenu.item) ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud') }}
          </button>
          <button type="button" class="card-context-item" @click="closeCardMenu(); onItemClick(cardMenu.item)">
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 10v6M12 7h.01"/></svg>
            {{ t('comics.openDetail') }}
          </button>
        </div>
      </Transition>
    </Teleport>

    <AppModal v-if="showFilter" :title="t('comics.discoverFilter')" @close="showFilter = false">
      <div class="filter-dialog">
        <div v-for="field in filters" :key="field.key" class="filter-group">
        <h3 class="filter-label">{{ field.label }}</h3>
        <div class="chip-row">
          <button
            v-for="(option, i) in field.options" :key="`${field.key}-${i}`" type="button" class="chip"
            :class="{ active: filterSelection[field.key] === i }"
            @click="selectFilter(field, i)"
          >{{ option.label }}</button>
        </div>
        <div v-if="childOptions(field).length" class="chip-row child-row">
          <span class="child-label">{{ t('comics.filterSub') }}</span>
          <button
            v-for="(child, i) in childOptions(field)" :key="`${field.key}-child-${i}`" type="button" class="chip"
            :class="{ active: childSelection[field.key] === i }"
            @click="childSelection[field.key] = i"
          >{{ child.label }}</button>
        </div>
      </div>
        <div class="filter-actions">
          <button class="btn" @click="resetFilter">{{ t('comics.discoverFilterClear') }}</button>
          <button class="btn btn-primary" @click="applyFilter">{{ t('comics.discoverFilterApply') }}</button>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.comic-discover { position: relative; }
.browse-bar {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  border-bottom: 1px solid var(--line); margin-bottom: 16px;
}
.browse-bar .tab-row { border-bottom: 0; margin-bottom: 0; flex: 1; }
.panel-tools { display: flex; align-items: center; gap: 8px; padding-bottom: 4px; }
.overlay-title { font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spacer { flex: 1; }
.back-btn { padding-left: 8px; }
.hint { color: var(--text-3); font-size: 13px; line-height: 1.6; margin: 0; }
.loading-hint { padding: 12px 0; }
.error-text { color: var(--danger, #d9534f); font-size: 13px; padding: 10px 0; }

.tab-row { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--line); margin-bottom: 16px; }
.tab { border: 0; background: none; color: var(--text-3); padding: 9px 15px; font-size: 13px; cursor: pointer; border-bottom: 2px solid transparent; }
.tab:hover { color: var(--text); }
.tab.active { color: var(--text); border-bottom-color: var(--accent, currentColor); font-weight: 600; }

.discover-block { margin: 4px 0 26px; }
.block-head, .section-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.block-title { font-size: 15px; font-weight: 650; margin: 0; color: var(--text-2); }
.section-title { font-size: 14px; font-weight: 600; margin: 0; }
.section-subtitle { font-size: 12px; font-weight: 400; color: var(--text-3); margin-left: 8px; }
.block-head .spacer, .section-head .spacer { flex: 1; }
.block-head .btn-ghost, .section-head .btn-ghost { margin-left: auto; }

.chip-row { display: flex; flex-wrap: wrap; gap: 8px; }
.chip {
  border: 1px solid var(--line); background: var(--surface-1); color: var(--text-3);
  border-radius: 999px; padding: 6px 14px; font-size: 12px; cursor: pointer;
}
.chip:hover { color: var(--text); }
.chip.active { color: var(--text); border-color: var(--accent, currentColor); font-weight: 600; background: var(--surface-2); }

.tile-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 14px; }
.tile { display: flex; flex-direction: column; align-items: center; gap: 8px; border: 0; background: none; color: inherit; cursor: pointer; padding: 0; min-width: 0; }
.tile-cover { width: 72px; height: 72px; border-radius: 14px; overflow: hidden; background: var(--surface-2); border: 1px solid var(--line); }
.tile-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.tile-title { font-size: 12px; text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }

.card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 20px 14px; }
.card-row { display: flex; gap: 14px; overflow-x: auto; padding-bottom: 6px; scrollbar-width: none; scroll-snap-type: x proximity; }
/* 横滑行不画滚动条 (Windows 上又粗又抢眼), 卡片吸附一下手感更稳 */
.card-row::-webkit-scrollbar { display: none; }
.card-row .row-card { flex: 0 0 130px; scroll-snap-align: start; }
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
.card-cover { position: relative; aspect-ratio: 3 / 4; border-radius: 10px; overflow: hidden; background: var(--surface-2); border: 1px solid var(--line); }
.comic-state-pill {
  position: absolute; top: 6px; left: 6px;
  padding: 2px 7px; border-radius: var(--radius-pill);
  font-size: var(--fs-caption); font-weight: var(--fw-semibold); line-height: 1.2;
  color: var(--on-brand); backdrop-filter: blur(4px);
}
.comic-state-pill.is-done { background: color-mix(in srgb, var(--success) 88%, transparent); }
.comic-state-pill.is-active { background: color-mix(in srgb, var(--brand) 90%, transparent); }
.card-cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.card-title { display: block; font-size: 13px; margin-top: 7px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-subtitle { display: block; font-size: 11px; color: var(--text-3); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cover-placeholder { width: 100%; height: 100%; display: grid; place-items: center; color: var(--text-3); padding: 22%; }
.cover-placeholder svg { width: 100%; height: 100%; }

.section { margin-bottom: 22px; }
.load-more { display: flex; justify-content: center; margin: 20px 0; }
.no-more { text-align: center; padding: 16px 0; }
.empty-inline { padding: 28px 0; text-align: center; }
.empty {
  display: flex; flex-direction: column; align-items: center; text-align: center;
  padding: 40px 16px; margin-top: 16px;
  border: 1px dashed var(--line); border-radius: var(--radius-lg, 14px); background: var(--surface-1);
}
.empty-icon { color: var(--text-3); width: 38px; height: 38px; margin-bottom: 12px; }
.empty-icon svg { width: 100%; height: 100%; }
.empty-title { font-size: 15px; font-weight: 600; margin: 0 0 6px; }
.empty-actions { margin-top: 16px; }

.filter-dialog { padding: 16px 20px 20px; }
.filter-group { margin-bottom: 18px; }
.filter-label { font-size: 13px; font-weight: 600; margin: 0 0 10px; }
.child-row { margin-top: 10px; align-items: center; }
.child-label { color: var(--text-3); font-size: 12px; margin-right: 2px; }
.login-prompt {
  display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
  padding: 14px 16px; margin: 12px 0;
  border: 1px solid var(--border, var(--surface-2)); border-radius: 10px;
  background: var(--surface-2); color: var(--text-2); font-size: 13px;
}
.filter-actions { display: flex; gap: 10px; justify-content: flex-end; }
</style>
