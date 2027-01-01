<script setup lang="ts">
/**
 * 漫画阅读器: 在线 (插件抓图) 与本地 (CBZ/CBR) 共用。
 *
 * 在线走插件 fetchImageBytes 抓图 (处理防盗链), 本地走 comicLocal 解包图片;
 * 两者都转 object URL 交给 <img>, 共享同一套外壳 (顶栏/底栏自动隐藏、缩放、
 * 单页/长条、章节抽屉、页码进度) 与书签/背景音/全屏/阅读模式。
 * 大图很占内存, 所以按"离当前页的距离"做 LRU 回收。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { t } from '../i18n'
import { toast } from '../services/toast'
import { getStorage, isTauri, type AnnotationRec } from '../storage'
import { useSettings, type ComicTurnEffect } from '../stores/settings'
import { useLibrary } from '../stores/library'
import { useReadingTimer } from '../composables/useReadingTimer'
import { useAmbient } from '../services/ambient'
import AmbientPanel from '../components/AmbientPanel.vue'
import ComicTranslationOverlay from '../components/ComicTranslationOverlay.vue'
import {
  fetchWnacgColorMap,
  fetchWnacgTranslation,
  isWnacgPlugin,
  probeWnacgAiStatus,
  resolveWnacgAid,
  wnacgPageKey,
  type WnacgAiStatus,
  type WnacgMtrPage,
} from '../services/comicPlugin/wnacgAi'
import { setWindowFullscreen } from '../services/windowChrome'
import { resolvedTheme, setPageTheme } from '../services/appearance'
import { setPageBarsDark } from '../services/systemBars'
import { openLocalComicArchive, type LocalComicArchive } from '../services/comicLocal'
import { findLocalComicSeries } from '../services/comicSeries'
import { comicLocationOf, comicProgressOf, comicResumeIndex } from '../services/comicProgress'
import {
  chapterRequestId, normalizeChapter, normalizeDetail, openPlugin,
  type ComicPluginHost,
} from '../services/comicPlugin'
import { bytesToObjectUrl } from '../services/comicPlugin/download'
import { maybeDescrambleJmImage, parseJmPhotoUrl } from '../services/comicPlugin/jmDescramble'
import { cacheGet, cachePut } from '../services/comicPlugin/imageCache'
import type { ComicChapter, ComicChapterResult, ComicDetailResult, ComicPage } from '../services/comicPlugin/types'

const route = useRoute()
const router = useRouter()
const settings = useSettings()
const library = useLibrary()

/** 漫画阅读器独立深浅主题: 支持在浅色全局主题下单独以深色背景看漫画 */
const comicDark = computed(() =>
  settings.comicReader.theme === 'dark'
    || (settings.comicReader.theme === 'auto' && resolvedTheme.value === 'dark'),
)
function toggleComicTheme() {
  settings.comicReader.theme = comicDark.value ? 'light' : 'dark'
}
watch(
  comicDark,
  dark => {
    setPageBarsDark(dark)
    setPageTheme(dark ? 'dark' : 'light')
  },
  { immediate: true },
)

/** 本地漫画模式: /read/comic-local/:id 无 uuid/comicId/chapterId 三段 */
const isLocal = computed(() => route.path.startsWith('/read/comic-local'))
const bookId = computed(() => String(route.params.id ?? ''))

/** 当前这本书的 id; 离开阅读器时 route 已经切走 (isLocal 变 false, params 也没了),
 *  不能再靠 route 判断, 否则卸载时的补存/时长冲账会被自己挡掉 */
const activeBookId = ref(isLocal.value ? bookId.value : '')
watch(bookId, (id, prev) => {
  if (!isLocal.value || !id || id === prev) return
  flushLibraryProgress()
  activeBookId.value = id
  void bootLocal()
  void loadBookmarks()
})

/** 阅读时长 (今日/本周): 只有本地漫画在书库里有记录, 在线漫画没有 bookId 就不计 */
const { ping: pingReading } = useReadingTimer(() => activeBookId.value)

const uuid = computed(() => isLocal.value ? '' : String(route.params.uuid ?? ''))
const comicId = computed(() => isLocal.value ? '' : String(route.params.comicId ?? ''))
const chapterId = computed(() => isLocal.value ? '' : String(route.params.chapterId ?? ''))

/** 顶栏/底栏 自动隐藏 */
const barsVisible = ref(true)
let barsTimer: number | undefined
function showBars(autoHide = false) {
  window.clearTimeout(barsTimer)
  barsVisible.value = true
  // 浮层面板打开期间不自动收起顶栏，避免页面或锚点跳动
  if (autoHide && !readerModeOpen.value && !ambientPanel.value && !tocOpen.value && !aiPanelOpen.value) {
    barsTimer = window.setTimeout(() => { barsVisible.value = false }, 2600)
  }
}
function hideBars() { window.clearTimeout(barsTimer); barsVisible.value = false }
function toggleToc() {
  tocOpen.value = !tocOpen.value
  if (tocOpen.value) {
    readerModeOpen.value = false
    ambientPanel.value = false
    aiPanelOpen.value = false
    showBars(false)
  } else {
    showBars(true)
  }
}

const loading = ref(true)
const bootError = ref('')
const comicTitle = ref(String(route.query.title ?? ''))
const chapters = ref<ComicChapter[]>([])
const chapterName = ref('')
const pages = ref<ComicPage[]>([])
const pageIndex = ref(0)
const zoom = ref(1)
const tocOpen = ref(false)

// ---- 翻页方式 / 页面视图 / 翻页动效 (持久化在 settings.comicReader) ----
// pageMode: 'paged' 分页翻页 / 'scroll' 连续滚动 (即旧「长条」)
// turnEffect: 'slide' 无缝滑动 / 'cover' 叠层覆盖 / 'flip' 3D 翻页 / 'instant' 极速瞬切
// spreadMode: 'auto' 自动 (宽窗口双页、窄窗口单页) / 'single' 单页 / 'facing' 对页
const pageMode = computed(() => settings.comicReader.pageMode)
const turnEffect = computed<ComicTurnEffect>(() => settings.comicReader.turnEffect ?? 'slide')
const spreadMode = computed(() => settings.comicReader.spreadMode)
const isRtl = computed(() => settings.comicReader.direction === 'rtl')
/** 旧「单页 / 长条」模式: 现在由 pageMode 驱动 (paged→单页, scroll→长条) */
const mode = computed<'single' | 'long'>(() => pageMode.value === 'scroll' ? 'long' : 'single')

/** 翻页动效状态: 保留上一页快照做无缝同屏过渡，连点快速翻页时立刻打断上一帧 */
const prevSpread = ref<number[] | null>(null)
const turnDir = ref<1 | -1>(1)
const animating = ref(false)
const animEpoch = ref(0)
let animTimer: number | undefined

const TURN_DURATION_MS: Record<ComicTurnEffect, number> = {
  slide: 260,
  cover: 280,
  flip: 340,
  instant: 0,
}

function stopTurnAnim() {
  window.clearTimeout(animTimer)
  animTimer = undefined
  prevSpread.value = null
  animating.value = false
}

function startTurnAnim(oldSpread: number[], visualDir: 1 | -1) {
  const effect = turnEffect.value
  const duration = TURN_DURATION_MS[effect]
  if (!duration || !oldSpread.length) {
    stopTurnAnim()
    return
  }
  window.clearTimeout(animTimer)
  prevSpread.value = oldSpread
  turnDir.value = visualDir
  animEpoch.value++
  animating.value = true
  animTimer = window.setTimeout(() => {
    prevSpread.value = null
    animating.value = false
    animTimer = undefined
  }, duration + 20)
}

const turnMotionClass = computed(() => {
  if (!animating.value || turnEffect.value === 'instant') return ''
  return `fx-${turnEffect.value} ${turnDir.value > 0 ? 'dir-fwd' : 'dir-bwd'}`
})

/** 宽窗口: 宽度达应用默认窗口宽度 (1180px, 见 tauri.conf.json) 即并排双页; 拉伸窗口实时响应。
 *  用 window.innerWidth + resize 事件直接判断 (比 matchMedia 更可靠, WebView2 / 浏览器均稳定触发) */
const wideWindow = ref(window.innerWidth >= 1180)
function syncWideWindow() { wideWindow.value = window.innerWidth >= 1180 }

/** 生效的页面视图: 'auto' 时按窗口宽窄在「对页 / 单页」间自动切, 手动选则用手动值 */
const effectiveSpreadMode = computed<'single' | 'facing'>(() => {
  if (spreadMode.value === 'auto') return wideWindow.value ? 'facing' : 'single'
  return spreadMode.value
})

/** 当前页所在的「页对」(对页时双页并排): 单页 = [当前页], 对页 = 1-2/3-4 顺序配对 */
const currentSpread = computed<number[]>(() => {
  const total = pages.value.length
  if (!total) return []
  const p = Math.min(Math.max(0, pageIndex.value), total - 1)
  if (effectiveSpreadMode.value === 'single' || mode.value === 'long') return [p]
  // 对页: 偶数页与下一页配对 (0-1, 2-3, 4-5 ...)
  const start = p % 2 === 0 ? p : p - 1
  const second = start + 1
  return second < total ? [start, second] : [start]
})
const urls = reactive<Record<number, string>>({})
const errors = reactive<Record<number, boolean>>({})

const scrollEl = ref<HTMLElement>()

let host: ComicPluginHost | null = null
let localArchive: LocalComicArchive | null = null
let observer: IntersectionObserver | null = null
let pageEpoch = 0
let nextPageRequestId = 0
const inflight = new Map<number, number>()
/** 最多同时留多少张解码后的图, 超了按离当前页的距离回收 */
const MAX_CACHED = 14

// ---- 书签 (本地漫画按 bookId+页索引存, 在线按 comicId+章节+页存) ----
const annotations = ref<AnnotationRec[]>([])
const bookmarkKey = computed(() => {
  const page = pageIndex.value
  return isLocal.value
    ? `page:${bookId.value}:${page}`
    : `page:${comicId.value}:${chapterId.value}:${page}`
})
const isBookmarked = computed(() => annotations.value.some(a => a.cfi === bookmarkKey.value))

async function loadBookmarks() {
  try {
    const storage = await getStorage()
    const targetId = isLocal.value ? bookId.value : comicId.value
    if (!targetId) { annotations.value = []; return }
    annotations.value = (await storage.listAnnotations(targetId)).filter(a => a.kind === 'bookmark')
  } catch { annotations.value = [] }
}

async function toggleBookmark() {
  const key = bookmarkKey.value
  if (!key) return
  const storage = await getStorage()
  const targetId = isLocal.value ? bookId.value : comicId.value
  if (!targetId) return
  const existing = annotations.value.find(a => a.cfi === key)
  if (existing) {
    await storage.deleteAnnotation(existing.id)
    annotations.value = annotations.value.filter(a => a.id !== existing.id)
    toast(t('reader.bookmarkRemoved'))
    return
  }
  const rec: Omit<AnnotationRec, 'id'> = {
    bookId: targetId,
    kind: 'bookmark',
    cfi: key,
    text: `${comicTitle.value || t('reader.position')} · ${pageIndex.value + 1}`,
    color: 'bookmark',
    createdAt: Date.now(),
  }
  const id = await storage.addAnnotation(rec)
  annotations.value.push({ ...rec, id })
  toast(t('reader.bookmarkAdded'), 'success')
}

// ---- 背景音 ----
const ambient = useAmbient()
const ambientPanel = ref(false)
function toggleAmbientPanel() {
  ambientPanel.value = !ambientPanel.value
  if (ambientPanel.value) {
    readerModeOpen.value = false
    tocOpen.value = false
    aiPanelOpen.value = false
    showBars(false)
  } else {
    showBars(true)
  }
}

// ---- 一键全屏 ----
const isFullscreen = ref(false)
async function toggleFullscreen() {
  try {
    if (isTauri()) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      const next = !(await getCurrentWindow().isFullscreen())
      await setWindowFullscreen(next)
      isFullscreen.value = next
    } else if (document.fullscreenElement) {
      await document.exitFullscreen()
      isFullscreen.value = false
    } else {
      await document.documentElement.requestFullscreen()
      isFullscreen.value = true
    }
    if (isFullscreen.value) setTimeout(hideBars, 400)
  } catch { /* 平台拒绝全屏时忽略 */ }
}
function syncFullscreenState() {
  if (!isTauri()) isFullscreen.value = !!document.fullscreenElement
}

// ---- 阅读模式面板 (漫画专属) ----
const readerModeOpen = ref(false)
function toggleReaderMode() {
  readerModeOpen.value = !readerModeOpen.value
  if (readerModeOpen.value) {
    ambientPanel.value = false
    tocOpen.value = false
    aiPanelOpen.value = false
    showBars(false)
  } else {
    showBars(true)
  }
}

// ---- 绅士漫画 AI 翻译 / AI 全彩成品开关 (每次进章默认关闭，按需开启) ----
const AI_PREF_KEY = 'lightread.comicAiPref.v1'
function readAiPref(): { lang: 'sc' | 'tw'; style: string; scale: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(AI_PREF_KEY) || '{}')
    const sc = Number(raw?.scale)
    const validSc = sc === 0.78 || sc === 0.92 || sc === 1.04 ? sc : 0.92
    return {
      lang: raw?.lang === 'tw' ? 'tw' : 'sc',
      style: typeof raw?.style === 'string' && raw.style ? raw.style : 'default',
      scale: validSc,
    }
  } catch {
    return { lang: 'sc', style: 'default', scale: 0.92 }
  }
}
function saveAiPref(lang: 'sc' | 'tw', style: string, scale: number) {
  try { localStorage.setItem(AI_PREF_KEY, JSON.stringify({ lang, style, scale })) } catch { /* 忽略 */ }
}

const initAiPref = readAiPref()
const aiPanelOpen = ref(false)
const aiStatus = ref<WnacgAiStatus | null>(null)
const aiTransOn = ref(false)
const aiTransLang = ref<'sc' | 'tw'>(initAiPref.lang)
const aiTransScale = ref<number>(initAiPref.scale)
const aiTransLoading = ref(false)
const aiTransPages = ref<Record<string, WnacgMtrPage>>({})
const aiColorOn = ref(false)
const aiColorStyle = ref<string>(initAiPref.style)
const aiColorLoading = ref(false)
const aiColorMaps = ref<Record<string, Record<string, string>>>({})
let aiProbeSeq = 0

const hasAiFeature = computed(() => !!(aiStatus.value?.hasTranslation || aiStatus.value?.hasColor))
const aiActive = computed(() => aiTransOn.value || aiColorOn.value)
const currentAiColorLabel = computed(() => {
  const found = aiStatus.value?.colorStyles.find(s => s.key === aiColorStyle.value)
  return found?.label || aiStatus.value?.colorStyles[0]?.label || '厚涂'
})

function toggleAiPanel() {
  aiPanelOpen.value = !aiPanelOpen.value
  if (aiPanelOpen.value) {
    readerModeOpen.value = false
    ambientPanel.value = false
    tocOpen.value = false
    showBars(false)
  } else {
    showBars(true)
  }
}

function resetAiState() {
  aiProbeSeq++
  aiStatus.value = null
  aiPanelOpen.value = false
  aiTransOn.value = false
  aiTransLoading.value = false
  aiTransPages.value = {}
  aiColorOn.value = false
  aiColorLoading.value = false
  aiColorMaps.value = {}
}

async function probeAiForChapter(chapterIdStr: string) {
  resetAiState()
  if (isLocal.value || !isWnacgPlugin(uuid.value)) return
  const aid = resolveWnacgAid(comicId.value, chapterIdStr)
  if (!aid) return
  const seq = ++aiProbeSeq
  const status = await probeWnacgAiStatus(uuid.value, aid)
  if (unmounted || seq !== aiProbeSeq) return
  aiStatus.value = status
  if (status.colorStyles.length && !status.colorStyles.some(s => s.key === aiColorStyle.value)) {
    aiColorStyle.value = status.colorStyles[0].key
  }
}

function effectivePageUrl(index: number): string {
  const page = pages.value[index]
  if (!page) return ''
  if (aiColorOn.value) {
    const map = aiColorMaps.value[aiColorStyle.value]
    if (map) {
      const key = wnacgPageKey(page.url)
      const colored = map[key] || map[page.url]
      if (colored) return colored
    }
  }
  return page.url
}

function translationForPage(index: number): WnacgMtrPage | undefined {
  if (!aiTransOn.value) return undefined
  if (isLocal.value) return aiTransPages.value[String(index)]
  const page = pages.value[index]
  if (!page) return undefined
  const key = wnacgPageKey(page.url)
  return aiTransPages.value[key] || aiTransPages.value[page.url] || aiTransPages.value[String(index)]
}

function reloadRenderedPages() {
  stopTurnAnim()
  pageEpoch++
  inflight.clear()
  for (const k of Object.keys(urls)) {
    URL.revokeObjectURL(urls[Number(k)])
    delete urls[Number(k)]
  }
  for (const k of Object.keys(errors)) delete errors[Number(k)]
  if (mode.value === 'long') {
    const cur = pageIndex.value
    for (let i = Math.max(0, cur - 1); i <= Math.min(pages.value.length - 1, cur + 3); i++) {
      void loadPage(i, true)
    }
    void nextTick(() => setupObserver())
  } else {
    preloadAround(pageIndex.value)
  }
}

async function setAiTranslation(on: boolean) {
  if (!on) {
    aiTransOn.value = false
    return
  }
  if (Object.keys(aiTransPages.value).length > 0) {
    aiTransOn.value = true
    return
  }
  const aid = aiStatus.value?.aid
  if (!aid) return
  const seq = aiProbeSeq
  aiTransLoading.value = true
  try {
    const pagesMap = await fetchWnacgTranslation(uuid.value, aid)
    if (unmounted || seq !== aiProbeSeq) return
    if (!Object.keys(pagesMap).length) {
      toast('未获取到该作品的 AI 翻译数据', 'error')
      return
    }
    aiTransPages.value = pagesMap
    aiTransOn.value = true
  } catch {
    if (!unmounted && seq === aiProbeSeq) toast('AI 翻译数据加载失败', 'error')
  } finally {
    if (!unmounted && seq === aiProbeSeq) aiTransLoading.value = false
  }
}

function setAiTransLang(lang: 'sc' | 'tw') {
  aiTransLang.value = lang
  saveAiPref(lang, aiColorStyle.value, aiTransScale.value)
}

function setAiTransScale(scale: number) {
  aiTransScale.value = scale
  saveAiPref(aiTransLang.value, aiColorStyle.value, scale)
}

async function ensureAiColorMap(style: string): Promise<boolean> {
  const aid = aiStatus.value?.aid
  if (!aid) return false
  if (aiColorMaps.value[style] && Object.keys(aiColorMaps.value[style]).length > 0) return true
  const seq = aiProbeSeq
  aiColorLoading.value = true
  try {
    const map = await fetchWnacgColorMap(uuid.value, aid, style)
    if (unmounted || seq !== aiProbeSeq) return false
    if (!Object.keys(map).length) {
      toast('未获取到该风格的 AI 全彩图片', 'error')
      return false
    }
    aiColorMaps.value = { ...aiColorMaps.value, [style]: map }
    return true
  } catch {
    if (!unmounted && seq === aiProbeSeq) toast('AI 全彩数据加载失败', 'error')
    return false
  } finally {
    if (!unmounted && seq === aiProbeSeq) aiColorLoading.value = false
  }
}

async function setAiColor(on: boolean) {
  if (!on) {
    if (aiColorOn.value) {
      aiColorOn.value = false
      reloadRenderedPages()
    }
    return
  }
  const ok = await ensureAiColorMap(aiColorStyle.value)
  if (!ok) return
  aiColorOn.value = true
  reloadRenderedPages()
}

async function selectAiColorStyle(style: string) {
  aiColorStyle.value = style
  saveAiPref(aiTransLang.value, style, aiTransScale.value)
  if (!aiColorOn.value) return
  const ok = await ensureAiColorMap(style)
  if (ok) reloadRenderedPages()
}

const total = computed(() => pages.value.length)
const activeChapterId = computed(() => isLocal.value ? activeBookId.value : chapterId.value)
const chapterIndex = computed(() => chapters.value.findIndex(c => chapterRequestId(c) === activeChapterId.value))
const currentChapter = computed(() => chapters.value[chapterIndex.value])
const hasChapterNav = computed(() => !isLocal.value || chapters.value.length > 1)
const progressText = computed(() => `${Math.min(pageIndex.value + 1, Math.max(total.value, 1))} / ${Math.max(total.value, 1)}`)
const stageStyle = computed(() => mode.value === 'single'
  ? { transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom.value})` }
  : {})
const pageWidth = computed(() => `min(100%, ${Math.round(900 * zoom.value)}px)`)

// ---- 缩放 / 拖拽 ----
const pan = reactive({ x: 0, y: 0 })
let drag: { x: number; y: number; ox: number; oy: number; moved: boolean } | null = null

function clampZoom(value: number) {
  return Math.min(4, Math.max(0.5, Math.round(value * 100) / 100))
}
function setZoom(value: number) {
  zoom.value = clampZoom(value)
  if (zoom.value <= 1) { pan.x = 0; pan.y = 0 }
}
function zoomBy(delta: number) { setZoom(zoom.value + delta) }
function resetZoom() { setZoom(1) }

/** 单页模式: 滚轮直接缩放 (模板上已 preventDefault) */
function onWheel(event: WheelEvent) {
  // 触控板一次会连发几十个事件, 按绝对值收敛一下步长
  const step = Math.abs(event.deltaY) > 40 ? 0.15 : 0.05
  zoomBy(event.deltaY < 0 ? step : -step)
}

/** 长条模式: 普通滚轮留给纵向滚动, Ctrl + 滚轮才缩放 */
function onLongWheel(event: WheelEvent) {
  if (!event.ctrlKey) return
  event.preventDefault()
  const step = Math.abs(event.deltaY) > 40 ? 0.15 : 0.05
  zoomBy(event.deltaY < 0 ? step : -step)
}

function onPointerDown(event: PointerEvent) {
  if (mode.value !== 'single' || zoom.value <= 1) return
  drag = { x: event.clientX, y: event.clientY, ox: pan.x, oy: pan.y, moved: false }
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
}
function onPointerMove(event: PointerEvent) {
  if (!drag) return
  const dx = event.clientX - drag.x
  const dy = event.clientY - drag.y
  if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true
  pan.x = drag.ox + dx
  pan.y = drag.oy + dy
}
function onPointerUp() {
  // 拖动过就不算点击翻页
  if (drag?.moved) { drag = null; return }
  drag = null
}

/** 单页模式点左右半屏翻页 (放大后不响应, 免得和拖拽抢); 从右到左时点左侧翻下一页 */
const anyPanelOpen = () => tocOpen.value || readerModeOpen.value || aiPanelOpen.value || ambientPanel.value
function closeAllPanels() {
  tocOpen.value = false
  readerModeOpen.value = false
  aiPanelOpen.value = false
  ambientPanel.value = false
  showBars(true)
}

function onStageClick(event: MouseEvent) {
  if (anyPanelOpen()) {
    closeAllPanels()
    return
  }
  if (mode.value !== 'single' || zoom.value > 1) return
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const onLeft = event.clientX - box.left < box.width / 2
  const next = settings.comicReader.direction === 'rtl' ? (onLeft ? 1 : -1) : (onLeft ? -1 : 1)
  goPage(next)
}

// ---- 取图 ----
function evict(budget = MAX_CACHED) {
  const keys = Object.keys(urls).map(Number)
  if (keys.length <= budget) return
  const protectedPages = new Set<number>([...currentSpread.value, ...(prevSpread.value ?? [])])
  const evictable = keys.filter(k => !protectedPages.has(k))
  const excess = keys.length - budget
  if (excess <= 0 || !evictable.length) return
  const current = pageIndex.value
  evictable.sort((a, b) => Math.abs(b - current) - Math.abs(a - current))
  for (const index of evictable.slice(0, excess)) {
    URL.revokeObjectURL(urls[index])
    delete urls[index]
    delete errors[index]
  }
}

/** 提前解码图片位图到浏览器缓存，翻页切入瞬间零白闪 */
function predecodeUrl(url: string) {
  const img = new Image()
  img.src = url
  void img.decode?.().catch(() => { /* 忽略解码取消 */ })
}

async function loadPage(index: number, force = false) {
  const page = pages.value[index]
  if (!page) return
  const localMode = isLocal.value
  const archive = localMode ? localArchive : null
  const activeHost = localMode ? null : host
  if (!localMode && !activeHost) return
  if (localMode && !archive) return
  if (inflight.has(index) || (!force && (urls[index] || errors[index]))) return
  if (force) { delete errors[index]; if (urls[index]) { URL.revokeObjectURL(urls[index]); delete urls[index] } }

  const epoch = pageEpoch
  const requestId = ++nextPageRequestId
  const isRequestActive = () =>
    !unmounted
    && pageEpoch === epoch
    && inflight.get(index) === requestId
    && (!localMode || (archive !== null && localArchive === archive))

  inflight.set(index, requestId)
  try {
    if (localMode) {
      const url = await archive!.readPageUrl(index)
      if (!isRequestActive()) {
        URL.revokeObjectURL(url)
        return
      }
      urls[index] = url
      predecodeUrl(url)
      delete errors[index]
      evict()
      return
    }
    const targetUrl = effectivePageUrl(index)
    const origUrl = pages.value[index]?.url || targetUrl
    const fetchOrCached = async (urlToLoad: string): Promise<Uint8Array> => {
      // 先看本地缓存: 同一话重看不用再走一遍插件抓图（禁漫混淆图用独立缓存前缀避免命中旧版未还原缓存）
      const cacheKey = parseJmPhotoUrl(urlToLoad) ? `jm-clean:${urlToLoad}` : urlToLoad
      const cached = await cacheGet(cacheKey)
      if (!isRequestActive()) return new Uint8Array(0)
      if (cached?.length) return cached
      const rawBytes = await activeHost!.callBytes('fetchImageBytes', { url: urlToLoad }, { timeoutMs: 60_000 })
      if (!isRequestActive()) return new Uint8Array(0)
      if (!rawBytes?.length) throw new Error('empty')
      const descrambled = await maybeDescrambleJmImage(rawBytes, urlToLoad)
      if (!isRequestActive()) return new Uint8Array(0)
      void cachePut(cacheKey, descrambled)
      return descrambled
    }

    let resolvedUrl = targetUrl
    let bytes: Uint8Array
    try {
      bytes = await fetchOrCached(targetUrl)
    } catch (err) {
      // AI 全彩单页遇 403/404 时自动回退该页原图，避免单页缺图导致无法阅读
      const msg = String((err as Error)?.message ?? err ?? '')
      if (targetUrl !== origUrl && /\b(403|404)\b/.test(msg) && isRequestActive()) {
        resolvedUrl = origUrl
        bytes = await fetchOrCached(origUrl)
      } else {
        throw err
      }
    }
    if (!isRequestActive() || !bytes.length) return
    const url = bytesToObjectUrl(bytes, resolvedUrl)
    urls[index] = url
    predecodeUrl(url)
    delete errors[index]
    evict()
  } catch {
    if (isRequestActive()) errors[index] = true
  } finally {
    if (inflight.get(index) === requestId) {
      inflight.delete(index)
    }
  }
}

/** 单页/仿真翻页模式: 预载当前页对 + 左右各一个页对 (对页模式下多预载相邻双页) */
function preloadAround(_index: number) {
  const spread = currentSpread.value
  const want = new Set<number>(spread)
  for (const p of spread) { want.add(p + 1); want.add(p - 1) }
  // 对页: 相邻页对也要预载
  if (effectiveSpreadMode.value !== 'single') {
    for (const p of spread) { want.add(p + 2); want.add(p - 2) }
  }
  for (const i of want) {
    if (i >= 0 && i < pages.value.length) void loadPage(i)
  }
}

function retry(index: number) { void loadPage(index, true) }

// ---- 章节 ----
function setupObserver() {
  observer?.disconnect()
  observer = null
  if (!scrollEl.value) return
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const index = Number((entry.target as HTMLElement).dataset.pageIndex)
      void loadPage(index)
    }
  }, { root: scrollEl.value, rootMargin: '900px 0px' })
  scrollEl.value.querySelectorAll<HTMLElement>('[data-page-index]').forEach(el => observer?.observe(el))
}

function clearPages() {
  stopTurnAnim()
  pageEpoch++
  observer?.disconnect()
  observer = null
  for (const url of Object.values(urls)) URL.revokeObjectURL(url)
  for (const key of Object.keys(urls)) delete urls[Number(key)]
  for (const key of Object.keys(errors)) delete errors[Number(key)]
  inflight.clear()
  pages.value = []
  pageIndex.value = 0
  pan.x = 0
  pan.y = 0
}

const PROGRESS_KEY = 'lightread.comic.reader.v1'
function readProgress(): Record<string, { chapterId: string; page: number }> {
  try { return JSON.parse(localStorage.getItem(PROGRESS_KEY) ?? '{}') } catch { return {} }
}
function saveProgress() {
  const all = readProgress()
  if (isLocal.value) {
    if (!bookId.value) return
    all[`local:${bookId.value}`] = { chapterId: '', page: pageIndex.value }
  } else {
    if (!comicId.value || !chapterId.value) return
    all[`${uuid.value}:${comicId.value}`] = { chapterId: chapterId.value, page: pageIndex.value }
  }
  try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(all)) } catch { /* 空间满了就算了 */ }
}

// ---- 书库进度 (最近阅读卡片 / 继续阅读百分比) ----
// 藏书页与漫画页的「最近阅读」卡片读的是书库元数据的 lastReadAt + progress;
// 只写上面那份 localStorage 的话卡片永远不出现、百分比永远是 0。
// 翻页很密 (长条模式滚动会连续触发), 所以落库走 800ms 防抖, 离开阅读器时强制补存一次。
let librarySaveTimer: ReturnType<typeof setTimeout> | undefined

function flushLibraryProgress() {
  clearTimeout(librarySaveTimer)
  librarySaveTimer = undefined
  if (!activeBookId.value) return
  const total = pages.value.length
  if (!total) return
  void library.saveProgress(
    activeBookId.value,
    comicLocationOf(pageIndex.value),
    comicProgressOf(pageIndex.value, total),
  )
}

function scheduleLibraryProgress() {
  if (!activeBookId.value) return
  clearTimeout(librarySaveTimer)
  librarySaveTimer = setTimeout(flushLibraryProgress, 800)
}

let unmounted = false
let chapterLoadSeq = 0

async function loadChapter(id: string) {
  if (!host || !id) return
  const seq = ++chapterLoadSeq
  loading.value = true
  resetAiState()
  clearPages()
  chapterName.value = ''
  try {
    const raw = await host.call<ComicChapterResult>(
      'getChapter',
      { comicId: comicId.value, chapterId: id },
      { timeoutMs: 60_000 },
    )
    if (unmounted || seq !== chapterLoadSeq) return
    const content = normalizeChapter(raw)
    chapterName.value = content.chapterName || currentChapter.value?.name || ''
    pages.value = content.pages
    if (!pages.value.length) throw new Error(t('comics.noPages'))
    void probeAiForChapter(id)

    // 续读: 同一话上次看到第几页
    const saved = readProgress()[`${uuid.value}:${comicId.value}`]
    const start = saved && saved.chapterId === id ? Math.min(saved.page, pages.value.length - 1) : 0
    pageIndex.value = start

    await new Promise(resolve => requestAnimationFrame(resolve))
    if (unmounted || seq !== chapterLoadSeq) return
    if (mode.value === 'long') {
      setupObserver()
      scrollToPage(start)
    } else preloadAround(start)
  } catch (e: any) {
    if (unmounted || seq !== chapterLoadSeq) return
    bootError.value = e?.message ?? t('common.unknownError')
    toast(bootError.value, 'error', 6000)
  } finally {
    if (!unmounted && seq === chapterLoadSeq) {
      loading.value = false
      showBars(true)
    }
  }
}

async function boot() {
  const seq = ++chapterLoadSeq
  loading.value = true
  bootError.value = ''
  if (isLocal.value) { await bootLocal(); return }
  try {
    const createdHost = await openPlugin(uuid.value)
    if (unmounted || seq !== chapterLoadSeq) {
      createdHost.dispose()
      return
    }
    host = createdHost
    const raw = await host.call<ComicDetailResult>('getComicDetail', { comicId: comicId.value }, { timeoutMs: 45_000 })
    if (unmounted || seq !== chapterLoadSeq) return
    const info = normalizeDetail(raw)
    chapters.value = [...info.chapters].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    comicTitle.value = info.info?.title || comicTitle.value
    if (!chapters.value.length) throw new Error(t('comics.noChapters'))
    const target = chapterId.value || chapterRequestId(chapters.value[0])
    if (target !== chapterId.value) {
      void router.replace({ path: `/read/comic/${uuid.value}/${comicId.value}/${encodeURIComponent(target)}`, query: route.query })
      return
    }
    await loadChapter(target)
  } catch (e: any) {
    if (unmounted || seq !== chapterLoadSeq) return
    bootError.value = e?.message ?? t('common.unknownError')
    loading.value = false
    toast(bootError.value, 'error', 6000)
  }
}

/** 本地漫画: 仅扫描目录建立页表, 阅读时按页按需解压并配合 LRU 回收 (不走插件) */
async function bootLocal() {
  const seq = ++chapterLoadSeq
  loading.value = true
  bootError.value = ''
  resetAiState()
  clearPages()
  pan.x = 0
  pan.y = 0
  zoom.value = 1
  try {
    localArchive?.close()
    localArchive = null
    const opened = await openLocalComicArchive(activeBookId.value)
    if (unmounted || seq !== chapterLoadSeq) {
      opened.close()
      return
    }
    localArchive = opened
    const series = findLocalComicSeries(library.books, activeBookId.value)
    if (series) {
      comicTitle.value = series.seriesTitle
      chapters.value = series.chapters.map(c => ({
        id: c.book.id,
        requestId: c.book.id,
        name: c.chapterName,
        order: c.order,
      }))
      chapterName.value = series.chapters.find(c => c.book.id === activeBookId.value)?.chapterName ?? ''
    } else {
      chapters.value = []
      comicTitle.value = localArchive.title || comicTitle.value
      chapterName.value = ''
    }
    pages.value = localArchive.pageIds.map((id, i) => ({ id, url: `local:${i}` }))
    if (!pages.value.length) throw new Error(t('comics.noPages'))
    // 本地 CBZ 若附带 wnacg-mtr.json，离线也支持顶栏 AI 翻译开关（默认关闭）
    const aiSeq = ++aiProbeSeq
    void localArchive.readAiTranslation().then(localTrans => {
      if (unmounted || aiSeq !== aiProbeSeq || !localTrans) return
      aiTransPages.value = localTrans
      aiStatus.value = { aid: '', hasTranslation: true, hasColor: false, colorStyles: [] }
    })

    // 续读: 优先 localStorage 里的精确页码 (历史进度都在), 没有就按书库进度折算 (清过缓存的兜底)
    const saved = readProgress()[`local:${activeBookId.value}`]
    const meta = library.books.find(b => b.id === activeBookId.value)
      ?? await (await getStorage()).getBook(activeBookId.value)
    if (unmounted || seq !== chapterLoadSeq) return
    const start = saved
      ? Math.min(Math.max(saved.page, 0), pages.value.length - 1)
      : comicResumeIndex(meta?.location, meta?.progress, pages.value.length)
    pageIndex.value = start

    await new Promise(resolve => requestAnimationFrame(resolve))
    if (unmounted || seq !== chapterLoadSeq) return
    if (mode.value === 'long') {
      setupObserver()
      scrollToPage(start)
    } else {
      preloadAround(start)
    }
    // 打开即算「最近阅读」: 先落一次库, 卡片不用等翻页才出现
    flushLibraryProgress()
  } catch (e: any) {
    if (unmounted || seq !== chapterLoadSeq) return
    bootError.value = e?.message ?? t('common.unknownError')
    toast(bootError.value, 'error', 6000)
  } finally {
    if (!unmounted && seq === chapterLoadSeq) {
      loading.value = false
      showBars(true)
    }
  }
}

// ---- 导航 ----
/** 翻页步长: 对页下, 一次翻「一整个页对」(两页); 单页翻一页 */
function pageStep(): number {
  if (effectiveSpreadMode.value === 'single' || mode.value === 'long') return 1
  return 2
}

function goPage(delta: number) {
  if (mode.value === 'single') {
    const step = pageStep()
    const first = Math.floor(pageIndex.value / step) * step
    const next = first + delta * step
    if (next >= 0 && next < pages.value.length) {
      setPage(next)
      return
    }
    // 到头了: 有章节列表（在线或本地多话合集）自动切上一话/下一话
    if (chapters.value.length <= 1) return
    if (delta > 0) switchChapter(1)
    else switchChapter(-1)
    return
  }
  // 长条模式: 滚动翻页
  const next = pageIndex.value + delta
  if (next >= 0 && next < pages.value.length) {
    setPage(next)
    return
  }
  if (chapters.value.length <= 1) return
  if (delta > 0) switchChapter(1)
  else switchChapter(-1)
}

function setPage(index: number) {
  const oldPage = pageIndex.value
  const oldSpread = [...currentSpread.value]
  pageIndex.value = index
  saveProgress()
  scheduleLibraryProgress()
  pingReading()
  if (mode.value === 'long') {
    scrollToPage(index)
  } else {
    const nextSpread = currentSpread.value
    if (oldSpread.join('-') !== nextSpread.join('-')) {
      const logicalDir = index >= oldPage ? 1 : -1
      const visualDir: 1 | -1 = isRtl.value ? (logicalDir > 0 ? -1 : 1) : logicalDir
      startTurnAnim(oldSpread, visualDir)
    }
    preloadAround(index)
    pan.x = 0
    pan.y = 0
  }
}

function switchChapter(offset: number) {
  const target = chapters.value[chapterIndex.value + offset]
  if (!target) return
  tocOpen.value = false
  if (isLocal.value) {
    void router.replace({
      path: `/read/comic-local/${encodeURIComponent(chapterRequestId(target))}`,
      query: route.query,
    })
    return
  }
  void router.replace({
    path: `/read/comic/${uuid.value}/${comicId.value}/${encodeURIComponent(chapterRequestId(target))}`,
    query: route.query,
  })
}

function openChapter(chapter: ComicChapter) {
  if (chapterRequestId(chapter) === activeChapterId.value) { tocOpen.value = false; return }
  tocOpen.value = false
  if (isLocal.value) {
    void router.replace({
      path: `/read/comic-local/${encodeURIComponent(chapterRequestId(chapter))}`,
      query: route.query,
    })
    return
  }
  void router.replace({
    path: `/read/comic/${uuid.value}/${comicId.value}/${encodeURIComponent(chapterRequestId(chapter))}`,
    query: route.query,
  })
}

function exit() {
  const back = String(route.query.back ?? '')
  if (back) { void router.push(back); return }
  if (isLocal.value) { void router.push('/comics'); return }
  void router.push(`/comics/source/${encodeURIComponent(uuid.value)}?comicId=${encodeURIComponent(comicId.value)}&title=${encodeURIComponent(comicTitle.value)}`)
}

function onKey(event: KeyboardEvent) {
  if (event.target instanceof HTMLInputElement) return
  const rtl = settings.comicReader.direction === 'rtl'
  switch (event.key) {
    case 'Escape':
      if (anyPanelOpen()) { closeAllPanels(); break }
      exit()
      break
    case 'ArrowRight': goPage(rtl ? -1 : 1); break
    case 'ArrowLeft': goPage(rtl ? 1 : -1); break
    case 'ArrowDown': if (mode.value === 'single') goPage(rtl ? -1 : 1); break
    case 'ArrowUp': if (mode.value === 'single') goPage(rtl ? 1 : -1); break
    case '+': case '=': zoomBy(0.25); break
    case '-': zoomBy(-0.25); break
    case '0': resetZoom(); break
    case 'm': toggleMode(); break
    default: return
  }
  event.preventDefault()
}

function scrollToPage(index: number) {
  const el = scrollEl.value?.querySelector<HTMLElement>(`[data-page-index="${index}"]`)
  el?.scrollIntoView({ block: 'start' })
}

function toggleMode() {
  settings.comicReader.pageMode = settings.comicReader.pageMode === 'scroll' ? 'paged' : 'scroll'
}

watch(mode, value => {
  pan.x = 0
  pan.y = 0
  zoom.value = 1
  if (value === 'long') {
    setupObserver()
    scrollToPage(pageIndex.value)
  } else {
    observer?.disconnect()
    observer = null
    preloadAround(pageIndex.value)
  }
}, { flush: 'post' })

/** 长条模式滚动时把最靠近顶部视口的页记成当前页 */
function onScroll() {
  if (mode.value !== 'long' || !scrollEl.value) return
  const rows = scrollEl.value.querySelectorAll<HTMLElement>('[data-page-index]')
  const top = scrollEl.value.scrollTop
  let best = pageIndex.value
  for (const row of rows) {
    if (row.offsetTop - 40 <= top) best = Number(row.dataset.pageIndex)
    else break
  }
  if (best !== pageIndex.value) { pageIndex.value = best; saveProgress(); scheduleLibraryProgress() }
}

watch(chapterId, id => { if (id && host) void loadChapter(id) })

onMounted(() => {
  void boot()
  void loadBookmarks()
  window.addEventListener('keydown', onKey)
  window.addEventListener('resize', syncWideWindow)
  document.addEventListener('fullscreenchange', syncFullscreenState)
  showBars(true)
})
onBeforeUnmount(() => {
  unmounted = true
  setPageTheme(null)
  window.clearTimeout(barsTimer)
  stopTurnAnim()
  // 离开阅读器: 防抖中的进度立刻落库, 不然最后几页会漏记
  flushLibraryProgress()
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('resize', syncWideWindow)
  document.removeEventListener('fullscreenchange', syncFullscreenState)
  ambient.stop()
  clearPages()
  localArchive?.close()
  localArchive = null
  host?.dispose()
  host = null
})
</script>

<template>
  <div class="comic-reader" @mousemove="barsVisible || showBars(true)">
    <div v-if="!barsVisible" class="bar-peek top" @mouseenter="showBars()" />
    <div v-if="!barsVisible" class="bar-peek bottom" @mouseenter="showBars()" />

    <header class="bar top" :class="{ hidden: !barsVisible }" @mouseenter="showBars()">
      <button class="icon-btn" :title="t('comics.readerExit')" @click="exit">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M14.7 5.3a1 1 0 0 1 0 1.4L9.42 12l5.3 5.3a1 1 0 0 1-1.42 1.4l-6-6a1 1 0 0 1 0-1.4l6-6a1 1 0 0 1 1.42 0z"/></svg>
      </button>
      <div class="book-title">
        <strong>{{ comicTitle }}</strong>
        <span v-if="chapterName" class="chapter">{{ chapterName }}</span>
      </div>
      <div class="bar-spacer" />
      <span class="counter">{{ progressText }}</span>
      <button class="icon-btn" :title="t('comics.readerZoomOut')" @click="zoomBy(-0.25)">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M5 11h14v2H5z"/></svg>
      </button>
      <button class="zoom-label" :title="t('comics.readerFit')" @click="resetZoom">{{ Math.round(zoom * 100) }}%</button>
      <button class="icon-btn" :title="t('comics.readerZoomIn')" @click="zoomBy(0.25)">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z"/></svg>
      </button>
      <button class="icon-btn" :title="mode === 'single' ? t('comics.readerLong') : t('comics.readerSingle')" @click="toggleMode">
        <svg v-if="mode === 'single'" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 5h16v6H4zM4 13h16v6H4z"/></svg>
        <svg v-else viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm1 2v14h10V5H7z"/></svg>
      </button>
      <button class="icon-btn" :class="{ 'auto-on': tocOpen }" v-if="hasChapterNav" :title="t('comics.readerToc')" @click="toggleToc">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 6a1 1 0 0 1 1-1h1a1 1 0 0 1 0 2H5a1 1 0 0 1-1-1zm5 0a1 1 0 0 1 1-1h9a1 1 0 1 1 0 2h-9a1 1 0 0 1-1-1zM4 12a1 1 0 0 1 1-1h1a1 1 0 1 1 0 2H5a1 1 0 0 1-1-1zm5 0a1 1 0 0 1 1-1h9a1 1 0 1 1 0 2h-9a1 1 0 0 1-1-1zM4 18a1 1 0 0 1 1-1h1a1 1 0 1 1 0 2H5a1 1 0 0 1-1-1zm5 0a1 1 0 0 1 1-1h9a1 1 0 1 1 0 2h-9a1 1 0 0 1-1-1z"/></svg>
      </button>
      <button class="icon-btn" :class="{ 'auto-on': isBookmarked }" :title="isBookmarked ? t('reader.removeBookmark') : t('reader.addBookmark')" @click="toggleBookmark">
        <svg viewBox="0 0 24 24" width="18" height="18">
          <path v-if="isBookmarked" fill="currentColor" d="M6 3h12a1 1 0 0 1 1 1v16.2a.8.8 0 0 1-1.24.67L12 17.6l-5.76 3.27A.8.8 0 0 1 5 20.2V4a1 1 0 0 1 1-1z"/>
          <path v-else fill="currentColor" d="M6 3h12a1 1 0 0 1 1 1v16.2a.8.8 0 0 1-1.24.67L12 17.6l-5.76 3.27A.8.8 0 0 1 5 20.2V4a1 1 0 0 1 1-1zm1 2v13.48l4.5-2.55a1 1 0 0 1 .99 0l4.51 2.55V5H7z"/>
        </svg>
      </button>
      <button class="icon-btn" :class="{ 'auto-on': ambientPanel || ambient.state.playing }" :title="t('ambient.title')" @click="toggleAmbientPanel">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 3a1 1 0 0 1 1 1v16a1 1 0 1 1-2 0V4a1 1 0 0 1 1-1zM8 7a1 1 0 0 1 1 1v8a1 1 0 1 1-2 0V8a1 1 0 0 1 1-1zm8 0a1 1 0 0 1 1 1v8a1 1 0 1 1-2 0V8a1 1 0 0 1 1-1zM4 10a1 1 0 0 1 1 1v2a1 1 0 1 1-2 0v-2a1 1 0 0 1 1-1zm16 0a1 1 0 0 1 1 1v2a1 1 0 1 1-2 0v-2a1 1 0 0 1 1-1z"/></svg>
      </button>
      <button
        v-if="hasAiFeature"
        class="icon-btn ai-trigger"
        :class="{ 'auto-on': aiPanelOpen || aiActive }"
        title="AI 翻译 / 全彩"
        aria-label="AI 翻译 / 全彩"
        @click="toggleAiPanel"
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path fill="currentColor" d="M12 2.5 14.3 8.7 20.5 11l-6.2 2.3L12 19.5l-2.3-6.2L3.5 11l6.2-2.3L12 2.5zm6.5 12.5 1.1 2.9 2.9 1.1-2.9 1.1-1.1 2.9-1.1-2.9-2.9-1.1 2.9-1.1 1.1-2.9z"/>
        </svg>
      </button>
      <button class="icon-btn" :class="{ 'auto-on': readerModeOpen }" :title="t('comics.readerMode')" @click="toggleReaderMode">
        <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm0 2a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm-1.8 4.4 5.4 3.1a.6.6 0 0 1 0 1l-5.4 3.1a.6.6 0 0 1-.9-.5V8.9a.6.6 0 0 1 .9-.5z"/></svg>
      </button>
      <button class="icon-btn" :title="comicDark ? '切换浅色背景' : '切换深色背景'" :aria-label="comicDark ? '切换浅色背景' : '切换深色背景'" @click="toggleComicTheme">
        <svg v-if="comicDark" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M12 4V2m0 20v-2m8-8h2M2 12h2m13.66-5.66 1.41-1.41M4.93 19.07l1.41-1.41m11.32 1.41 1.41 1.41M4.93 4.93l1.41 1.41M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z"/></svg>
        <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
      </button>
      <button class="icon-btn" :class="{ 'auto-on': isFullscreen }" :title="isFullscreen ? t('reader.exitFullscreen') : t('reader.fullscreen')" @click="toggleFullscreen">
        <svg v-if="!isFullscreen" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M4 9a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2h3a1 1 0 0 1 0 2H5v3a1 1 0 0 1-1 1zm16 0a1 1 0 0 1-1-1V5h-3a1 1 0 1 1 0-2h3a2 2 0 0 1 2 2v3a1 1 0 0 1-1 1zM4 15a1 1 0 0 1 1 1v3h3a1 1 0 1 1 0 2H5a2 2 0 0 1-2-2v-3a1 1 0 0 1 1-1zm16 0a1 1 0 0 1 1 1v3a2 2 0 0 1-2 2h-3a1 1 0 1 1 0-2h3v-3a1 1 0 0 1 1-1z"/></svg>
        <svg v-else viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M8 3a1 1 0 0 1 1 1v3a2 2 0 0 1-2 2H4a1 1 0 0 1 0-2h3V4a1 1 0 0 1 1-1zm8 0a1 1 0 0 1 1 1v3h3a1 1 0 1 1 0 2h-3a2 2 0 0 1-2-2V4a1 1 0 0 1 1-1zM4 15h3a2 2 0 0 1 2 2v3a1 1 0 1 1-2 0v-3H4a1 1 0 0 1 0-2zm13 0h3a1 1 0 1 1 0 2h-3v3a1 1 0 1 1-2 0v-3a2 2 0 0 1 2-2z"/></svg>
      </button>
    </header>

    <!-- 单页 / 分页翻页 (对页视图时并排显示双页；支持无缝滑动 / 叠层覆盖 / 3D 翻页 / 极速瞬切) -->
    <div
      v-if="mode === 'single'"
      class="stage"
      :class="{ zoomable: zoom > 1, 'fs-immersive': isFullscreen && !barsVisible }"
      @wheel.prevent="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @click="onStageClick"
      @dblclick="zoom > 1 ? resetZoom() : setZoom(2)"
    >
      <p v-if="loading" class="stage-hint">{{ t('comics.loadingChapter') }}</p>
      <p v-else-if="bootError" class="stage-hint error">{{ bootError }}</p>
      <div v-else class="turn-viewport" :class="[turnMotionClass, { 'has-3d': turnEffect === 'flip' }]">
        <!-- 离场旧页层 (仅在翻页动效进行期间渲染，支持快速连点打断) -->
        <div
          v-if="prevSpread && animating"
          :key="'out-' + animEpoch"
          class="page-layer layer-out"
          aria-hidden="true"
        >
          <div class="page-box" :class="{ spread: prevSpread.length > 1, rtl: isRtl }">
            <div v-for="p in prevSpread" :key="p" class="page-cell">
              <img v-if="urls[p]" :src="urls[p]" :alt="String(p + 1)" draggable="false" />
              <div v-else class="page-fallback">{{ t('comics.loadingChapter') }}</div>
            </div>
          </div>
        </div>

        <!-- 当前页层 -->
        <div
          :key="'in-' + (animating ? animEpoch : 'idle')"
          class="page-layer layer-in"
        >
          <div class="page-box" :class="{ spread: currentSpread.length > 1, rtl: isRtl }" :style="stageStyle">
            <div
              v-for="p in currentSpread"
              :key="p"
              class="page-cell"
              :class="{ current: p === pageIndex }"
            >
              <template v-if="urls[p]">
                <img
                  :src="urls[p]"
                  :alt="String(p + 1)"
                  draggable="false"
                />
                <ComicTranslationOverlay
                  v-if="aiTransOn"
                  :page="translationForPage(p)"
                  :lang="aiTransLang"
                  :scale="aiTransScale"
                  :visible="aiTransOn"
                />
              </template>
              <div v-else-if="errors[p]" class="page-fallback">
                <span>{{ t('comics.imageFailed') }}</span>
                <button class="btn btn-sm" @click.stop="retry(p)">{{ t('comics.readerRetry') }}</button>
              </div>
              <div v-else class="page-fallback">{{ t('comics.loadingChapter') }}</div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 长条 -->
    <div v-else ref="scrollEl" class="long-strip" :class="{ 'bars-open': barsVisible }" @scroll.passive="onScroll" @wheel="onLongWheel" @click="anyPanelOpen() && closeAllPanels()">
      <div
        v-for="(page, index) in pages"
        :key="page.id || index"
        class="long-page"
        :data-page-index="index"
        :style="{ width: pageWidth }"
      >
        <template v-if="urls[index]">
          <img :src="urls[index]" :alt="String(index + 1)" draggable="false" />
          <ComicTranslationOverlay
            v-if="aiTransOn"
            :page="translationForPage(index)"
            :lang="aiTransLang"
            :scale="aiTransScale"
            :visible="aiTransOn"
          />
        </template>
        <div v-else-if="errors[index]" class="page-fallback">
          <span>{{ t('comics.imageFailed') }} #{{ index + 1 }}</span>
          <button class="btn btn-sm" @click="retry(index)">{{ t('comics.readerRetry') }}</button>
        </div>
        <div v-else class="page-fallback">{{ index + 1 }}</div>
      </div>
      <div v-if="!pages.length" class="stage-hint">{{ loading ? t('comics.loadingChapter') : bootError }}</div>
    </div>

    <footer class="bar bottom" :class="{ hidden: !barsVisible }" @mouseenter="showBars()">
      <button v-if="hasChapterNav" class="btn btn-ghost" :disabled="chapterIndex <= 0" @click="switchChapter(-1)">{{ t('comics.prevChapter') }}</button>
      <div class="progress-row">
        <button class="icon-btn" :disabled="(currentSpread[0] ?? pageIndex) <= 0" @click="goPage(-1)">
          <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M15 6l-6 6 6 6z"/></svg>
        </button>
        <div class="progress-slider-wrap" :class="{ disabled: total <= 1 }">
          <div class="progress-slider-track" aria-hidden="true">
            <div class="progress-slider-fill" :style="{ width: `${total > 1 ? (pageIndex / (total - 1)) * 100 : 0}%` }" />
          </div>
          <div
            class="progress-slider-thumb"
            :style="{ left: `${total > 1 ? (pageIndex / (total - 1)) * 100 : 0}%` }"
            aria-hidden="true"
          />
          <div
            v-if="total > 1"
            class="progress-slider-tip"
            :style="{ left: `clamp(36px, ${(pageIndex / (total - 1)) * 100}%, calc(100% - 36px))` }"
            aria-hidden="true"
          >{{ pageIndex + 1 }} / {{ total }}</div>
          <input
            class="progress-slider"
            type="range"
            min="0"
            :max="Math.max(total - 1, 0)"
            :value="pageIndex"
            :disabled="total <= 1"
            @input="setPage(Number(($event.target as HTMLInputElement).value))"
          />
        </div>
        <button class="icon-btn" :disabled="(currentSpread[currentSpread.length - 1] ?? pageIndex) >= total - 1" @click="goPage(1)">
          <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 6l6 6-6 6z"/></svg>
        </button>
      </div>
      <button v-if="hasChapterNav" class="btn btn-ghost" :disabled="chapterIndex < 0 || chapterIndex >= chapters.length - 1" @click="switchChapter(1)">{{ t('comics.nextChapter') }}</button>
    </footer>

    <!-- 全屏时右上角悬浮退出按钮 -->
    <button v-if="isFullscreen && !barsVisible" class="icon-btn fs-exit" :title="t('reader.exitFullscreen')" @click="toggleFullscreen">
      <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M8 3a1 1 0 0 1 1 1v3a2 2 0 0 1-2 2H4a1 1 0 0 1 0-2h3V4a1 1 0 0 1 1-1zm8 0a1 1 0 0 1 1 1v3h3a1 1 0 1 1 0 2h-3a2 2 0 0 1-2-2V4a1 1 0 0 1 1-1zM4 15h3a2 2 0 0 1 2 2v3a1 1 0 1 1-2 0v-3H4a1 1 0 0 1 0-2zm13 0h3a1 1 0 1 1 0 2h-3v3a1 1 0 1 1-2 0v-3a2 2 0 0 1 2-2z"/></svg>
    </button>

    <!-- 章节目录 -->
    <aside v-if="tocOpen" class="toc" @click.stop>
      <div class="toc-head">
        <span>{{ t('comics.readerToc') }}</span>
        <button class="icon-btn" @click="toggleToc">
          <svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="toc-list">
        <button
          v-for="chapter in chapters"
          :key="chapterRequestId(chapter)"
          class="toc-row"
          :class="{ active: chapterRequestId(chapter) === activeChapterId }"
          @click="openChapter(chapter)"
        >
          <span class="toc-order">{{ chapter.order ?? '' }}</span>
          <span class="toc-name">{{ chapter.name }}</span>
        </button>
      </div>
    </aside>

    <!-- 背景音面板 (复用全局单例 useAmbient) -->
    <AmbientPanel v-if="ambientPanel" @close="ambientPanel = false; showBars(true)" />

    <!-- 阅读模式面板 (漫画专属) -->
    <aside v-if="readerModeOpen" class="reader-mode" role="dialog" :aria-label="t('comics.readerMode')" @click.stop>
      <div class="rm-head">
        <strong>{{ t('comics.readerMode') }}</strong>
        <button class="icon-btn" @click="readerModeOpen = false; showBars(true)">
          <svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
        </button>
      </div>

      <div class="rm-section">
        <span class="rm-title">{{ t('comics.readerDirection') }}</span>
        <div class="rm-segmented">
          <button :class="{ active: settings.comicReader.direction === 'ltr' }" @click="settings.comicReader.direction = 'ltr'">{{ t('comics.readerDirectionLtr') }}</button>
          <button :class="{ active: settings.comicReader.direction === 'rtl' }" @click="settings.comicReader.direction = 'rtl'">{{ t('comics.readerDirectionRtl') }}</button>
        </div>
      </div>

      <div class="rm-section">
        <span class="rm-title">{{ t('comics.readerPageMode') }}</span>
        <div class="rm-segmented">
          <button :class="{ active: settings.comicReader.pageMode === 'paged' }" @click="settings.comicReader.pageMode = 'paged'">{{ t('comics.readerPagePaged') }}</button>
          <button :class="{ active: settings.comicReader.pageMode === 'scroll' }" @click="settings.comicReader.pageMode = 'scroll'">{{ t('comics.readerPageScroll') }}</button>
        </div>
      </div>

      <div v-if="settings.comicReader.pageMode === 'paged'" class="rm-section">
        <span class="rm-title">{{ t('comics.readerTurnEffect') }}</span>
        <div class="rm-segmented rm-segmented-grid">
          <button :class="{ active: turnEffect === 'slide' }" @click="settings.comicReader.turnEffect = 'slide'">{{ t('comics.readerTurnSlide') }}</button>
          <button :class="{ active: turnEffect === 'cover' }" @click="settings.comicReader.turnEffect = 'cover'">{{ t('comics.readerTurnCover') }}</button>
          <button :class="{ active: turnEffect === 'flip' }" @click="settings.comicReader.turnEffect = 'flip'">{{ t('comics.readerTurnFlip') }}</button>
          <button :class="{ active: turnEffect === 'instant' }" @click="settings.comicReader.turnEffect = 'instant'">{{ t('comics.readerTurnInstant') }}</button>
        </div>
      </div>

      <div class="rm-section">
        <span class="rm-title">{{ t('comics.readerPageView') }}</span>
        <div class="rm-segmented">
          <button :class="{ active: settings.comicReader.spreadMode === 'auto' }" @click="settings.comicReader.spreadMode = 'auto'">{{ t('comics.readerSpreadAuto') }}</button>
          <button :class="{ active: settings.comicReader.spreadMode === 'single' }" @click="settings.comicReader.spreadMode = 'single'">{{ t('comics.readerSpreadSingle') }}</button>
          <button :class="{ active: settings.comicReader.spreadMode === 'facing' }" @click="settings.comicReader.spreadMode = 'facing'">{{ t('comics.readerSpreadFacing') }}</button>
        </div>
        <span class="rm-desc">{{ t('comics.readerSpreadAutoDesc') }}</span>
      </div>

      <p class="rm-hint">{{ t('comics.readerModeHint') }}</p>
    </aside>

    <!-- AI 翻译 / AI 全彩悬浮小面板 -->
    <aside v-if="aiPanelOpen && hasAiFeature" class="reader-mode ai-panel" @click.stop>
      <div class="rm-head">
        <span>AI 增强</span>
        <button class="icon-btn" aria-label="关闭" @click="aiPanelOpen = false; showBars(true)">
          <svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
        </button>
      </div>

      <div v-if="aiStatus?.hasTranslation" class="rm-section">
        <label class="rm-toggle">
          <span class="rm-toggle-text">
            <span>AI 翻译</span>
            <span class="rm-desc">{{ aiTransLoading ? '正在加载译文…' : '在原图气泡上叠加中文译文' }}</span>
          </span>
          <span class="rm-switch">
            <input
              type="checkbox"
              role="switch"
              :checked="aiTransOn"
              :disabled="aiTransLoading"
              @change="async e => { const el = e.target as HTMLInputElement; await setAiTranslation(el.checked); el.checked = aiTransOn }"
            />
            <span class="rm-switch-track" aria-hidden="true"></span>
          </span>
        </label>
        <div v-if="aiTransOn" class="rm-segmented">
          <button :class="{ active: aiTransLang === 'sc' }" @click="setAiTransLang('sc')">简体中文</button>
          <button :class="{ active: aiTransLang === 'tw' }" @click="setAiTransLang('tw')">繁體中文</button>
        </div>
        <div v-if="aiTransOn" class="rm-segmented">
          <button :class="{ active: aiTransScale === 0.78 }" @click="setAiTransScale(0.78)">字号 · 小</button>
          <button :class="{ active: aiTransScale === 0.92 }" @click="setAiTransScale(0.92)">字号 · 中</button>
          <button :class="{ active: aiTransScale === 1.04 }" @click="setAiTransScale(1.04)">字号 · 大</button>
        </div>
      </div>

      <div v-if="aiStatus?.hasColor" class="rm-section">
        <label class="rm-toggle">
          <span class="rm-toggle-text">
            <span>AI 全彩</span>
            <span class="rm-desc">{{ aiColorLoading ? '正在加载彩图…' : `已上色全彩版本 · 当前：${currentAiColorLabel}` }}</span>
          </span>
          <span class="rm-switch">
            <input
              type="checkbox"
              role="switch"
              :checked="aiColorOn"
              :disabled="aiColorLoading"
              @change="async e => { const el = e.target as HTMLInputElement; await setAiColor(el.checked); el.checked = aiColorOn }"
            />
            <span class="rm-switch-track" aria-hidden="true"></span>
          </span>
        </label>
        <div v-if="aiStatus.colorStyles.length > 1" class="rm-segmented">
          <button
            v-for="st in aiStatus.colorStyles"
            :key="st.key"
            :class="{ active: aiColorStyle === st.key }"
            :disabled="aiColorLoading"
            @click="selectAiColorStyle(st.key)"
          >{{ st.label }}</button>
        </div>
      </div>

      <p class="rm-hint">仅展示绅士漫画官网已有成品，切换章节默认关闭。</p>
    </aside>
  </div>
</template>

<style scoped>
.comic-reader {
  position: relative;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  user-select: none;
}

/* ---- 顶/底栏 (对齐 ReaderView 的外壳) ---- */
.bar {
  position: absolute; left: 0; right: 0; z-index: 10;
  display: flex; align-items: center; gap: 8px;
  padding: 8px 14px;
  background: var(--card);
  border-bottom: 1px solid var(--border);
  transition: transform 0.25s, opacity 0.25s;
}
.bar.top { top: 0; padding-top: calc(8px + var(--lr-safe-top)); }
.bar.bottom {
  bottom: 0; top: auto;
  border-bottom: none; border-top: 1px solid var(--border);
  padding-bottom: calc(8px + var(--lr-safe-bottom));
  gap: 12px;
}
.bar.hidden { opacity: 0; pointer-events: none; }
.bar.top.hidden { transform: translateY(-100%); }
.bar.bottom.hidden { transform: translateY(100%); }

.bar-peek { position: absolute; left: 0; right: 0; height: 14px; z-index: 9; }
.bar-peek.top { top: 0; }
.bar-peek.bottom { bottom: 0; }

.book-title { display: flex; align-items: baseline; gap: 10px; flex: 1; min-width: 0; overflow: hidden; }
.book-title strong { font-size: var(--fs-base); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex-shrink: 1; }
.book-title .chapter { font-size: var(--fs-xs); color: var(--text-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex-shrink: 2; }
.bar-spacer { flex: 0 0 auto; }
.counter { font-size: var(--fs-xs); color: var(--text-3); font-variant-numeric: tabular-nums; white-space: nowrap; }

.icon-btn {
  width: var(--control-h-sm, 30px); height: var(--control-h-sm, 30px);
  border: none; background: none; border-radius: var(--radius-sm);
  color: var(--text-2); display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer;
}
.icon-btn:hover:not(:disabled) { background: var(--bg); color: var(--brand); }
.icon-btn:disabled { opacity: 0.35; cursor: default; }
.icon-btn.auto-on { color: var(--brand); }
.zoom-label {
  min-width: 48px; height: var(--control-h-sm, 30px);
  border: none; background: none; color: var(--text-2);
  font-size: var(--fs-xs); font-variant-numeric: tabular-nums; cursor: pointer; border-radius: var(--radius-sm);
}
.zoom-label:hover { background: var(--bg); color: var(--text); }

/* ---- 单页 ---- */
.stage {
  flex: 1;
  min-height: 0;
  display: flex; align-items: center; justify-content: center;
  overflow: hidden;
  /* 固定保留上下安全区，顶栏/底栏自动隐显或打开浮层面板时页面绝不跳动放大 */
  padding: calc(54px + var(--lr-safe-top)) 12px calc(54px + var(--lr-safe-bottom));
  cursor: pointer;
}
/* 仅全屏沉浸且工具栏隐藏时释放上下边距 */
.stage.fs-immersive {
  padding: calc(10px + var(--lr-safe-top)) 12px calc(10px + var(--lr-safe-bottom));
}
.stage.zoomable { cursor: grab; }
.stage.zoomable:active { cursor: grabbing; }

.turn-viewport {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
.turn-viewport.has-3d {
  perspective: 1800px;
}
.page-layer {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  will-change: transform, opacity;
}
.page-layer.layer-out {
  pointer-events: none;
  z-index: 1;
}
.page-layer.layer-in {
  z-index: 2;
}

.page-box {
  display: flex; align-items: center; justify-content: center; gap: 10px;
  max-width: 100%; max-height: 100%; height: 100%;
  transition: transform 0.12s ease-out; transform-origin: center center; will-change: transform;
}
/* 对页视图: 双页并排；日漫从右到左时首图居右 */
.page-box.spread { gap: 12px; }
.page-box.spread.rtl { flex-direction: row-reverse; }
.page-cell { position: relative; display: flex; align-items: center; justify-content: center; max-height: 100%; height: 100%; }
.page-cell img {
  display: block;
  max-width: calc(100vw - 24px);
  max-height: 100%;
  width: auto; height: auto;
  object-fit: contain;
  border-radius: var(--radius-xs);
  pointer-events: none;
}
/* 双页并排时, 单张图最多占一半宽度 (留出并排空间) */
.page-box.spread .page-cell img { max-width: calc(50vw - 32px); }

/* ---- 动效 1: 无缝滑动 (Slide) ---- */
.fx-slide.dir-fwd .layer-out { animation: comic-slide-out-left 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-slide.dir-fwd .layer-in  { animation: comic-slide-in-right 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-slide.dir-bwd .layer-out { animation: comic-slide-out-right 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-slide.dir-bwd .layer-in  { animation: comic-slide-in-left 260ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
@keyframes comic-slide-out-left  { from { transform: translate3d(0, 0, 0); } to { transform: translate3d(-100%, 0, 0); } }
@keyframes comic-slide-in-right  { from { transform: translate3d(100%, 0, 0); } to { transform: translate3d(0, 0, 0); } }
@keyframes comic-slide-out-right { from { transform: translate3d(0, 0, 0); } to { transform: translate3d(100%, 0, 0); } }
@keyframes comic-slide-in-left   { from { transform: translate3d(-100%, 0, 0); } to { transform: translate3d(0, 0, 0); } }

/* ---- 动效 2: 叠层覆盖 (Cover Stack) ---- */
.fx-cover.dir-fwd .layer-out { z-index: 1; animation: comic-cover-under-out 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-cover.dir-fwd .layer-in  { z-index: 3; animation: comic-cover-over-in 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-cover.dir-fwd .layer-in .page-cell img { box-shadow: var(--shadow-lg); }
.fx-cover.dir-bwd .layer-out { z-index: 3; animation: comic-cover-over-out 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
.fx-cover.dir-bwd .layer-out .page-cell img { box-shadow: var(--shadow-lg); }
.fx-cover.dir-bwd .layer-in  { z-index: 1; animation: comic-cover-under-in 280ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
@keyframes comic-cover-under-out {
  from { transform: scale(1); opacity: 1; }
  to   { transform: scale(0.955); opacity: 0.45; }
}
@keyframes comic-cover-over-in {
  from { transform: translate3d(100%, 0, 0); }
  to   { transform: translate3d(0, 0, 0); }
}
@keyframes comic-cover-over-out {
  from { transform: translate3d(0, 0, 0); }
  to   { transform: translate3d(100%, 0, 0); }
}
@keyframes comic-cover-under-in {
  from { transform: scale(0.955); opacity: 0.45; }
  to   { transform: scale(1); opacity: 1; }
}

/* ---- 动效 3: 3D 书页翻折 (Page Flip) ---- */
.fx-flip .layer-out {
  z-index: 3;
  backface-visibility: hidden;
  transform-style: preserve-3d;
}
.fx-flip .layer-in {
  z-index: 1;
}
.fx-flip.dir-fwd .layer-out {
  transform-origin: left center;
  animation: comic-flip-out-fwd 340ms cubic-bezier(0.32, 0.72, 0.24, 1) forwards;
}
.fx-flip.dir-fwd .layer-in {
  animation: comic-flip-reveal 340ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
.fx-flip.dir-bwd .layer-out {
  transform-origin: right center;
  animation: comic-flip-out-bwd 340ms cubic-bezier(0.32, 0.72, 0.24, 1) forwards;
}
.fx-flip.dir-bwd .layer-in {
  animation: comic-flip-reveal 340ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
}
@keyframes comic-flip-out-fwd {
  0%   { transform: rotateY(0deg); filter: brightness(1); opacity: 1; }
  70%  { transform: rotateY(-78deg); filter: brightness(0.76); opacity: 0.92; }
  100% { transform: rotateY(-95deg); filter: brightness(0.6); opacity: 0; }
}
@keyframes comic-flip-out-bwd {
  0%   { transform: rotateY(0deg); filter: brightness(1); opacity: 1; }
  70%  { transform: rotateY(78deg); filter: brightness(0.76); opacity: 0.92; }
  100% { transform: rotateY(95deg); filter: brightness(0.6); opacity: 0; }
}
@keyframes comic-flip-reveal {
  from { transform: scale(0.985); filter: brightness(0.88); }
  to   { transform: scale(1); filter: brightness(1); }
}

@media (prefers-reduced-motion: reduce) {
  .turn-viewport .page-layer { animation-duration: 1ms !important; }
}
.stage-hint { color: var(--text-3); font-size: var(--fs-sm); }
.stage-hint.error { color: var(--danger, #d9534f); }
.page-fallback {
  width: min(70vw, 520px); min-height: 220px;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  background: var(--surface-2); color: var(--text-3); font-size: var(--fs-sm); border-radius: var(--radius-lg);
}

/* ---- 长条 ---- */
.long-strip {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex; flex-direction: column; align-items: center;
  gap: 8px;
  padding: calc(12px + var(--lr-safe-top)) 0 calc(16px + var(--lr-safe-bottom));
  transition: padding 0.25s var(--ease);
}
.long-strip.bars-open {
  padding-top: calc(54px + var(--lr-safe-top));
  padding-bottom: calc(58px + var(--lr-safe-bottom));
}
.long-page { position: relative; width: min(100%, 900px); }
.long-page img { display: block; width: 100%; height: auto; }

/* ---- 底栏进度（方案 A: 极简细线 + 悬停微浮圆点 + 页码气泡） ---- */
.progress-row { flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0; }
.progress-slider-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 28px;
  display: flex;
  align-items: center;
}
.progress-slider-wrap.disabled { opacity: 0.4; }
.progress-slider-track {
  position: absolute;
  left: 0;
  right: 0;
  height: 3px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--text) 16%, transparent);
  overflow: hidden;
  pointer-events: none;
  transition: height var(--dur-fast) var(--ease);
}
.progress-slider-wrap:not(.disabled):hover .progress-slider-track,
.progress-slider-wrap:not(.disabled):focus-within .progress-slider-track {
  height: 5px;
}
.progress-slider-fill {
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--brand);
}
.progress-slider-thumb {
  position: absolute;
  width: 12px;
  height: 12px;
  border-radius: var(--radius-pill);
  background: var(--card);
  border: 2px solid var(--brand);
  box-shadow: var(--shadow-sm);
  transform: translateX(-50%) scale(0.92);
  pointer-events: none;
  transition: transform var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.progress-slider-wrap:not(.disabled):hover .progress-slider-thumb,
.progress-slider-wrap:not(.disabled):focus-within .progress-slider-thumb {
  transform: translateX(-50%) scale(1.15);
  box-shadow: var(--ring);
}
.progress-slider-tip {
  position: absolute;
  bottom: calc(100% + 6px);
  transform: translateX(-50%) translateY(4px);
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  background: var(--text);
  color: var(--bg);
  font-size: var(--fs-caption);
  font-weight: var(--fw-semibold);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
}
.progress-slider-wrap:not(.disabled):hover .progress-slider-tip,
.progress-slider-wrap:not(.disabled):focus-within .progress-slider-tip {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}
.progress-slider {
  position: relative;
  z-index: 2;
  width: 100%;
  height: 28px;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.progress-slider:disabled { cursor: default; }

/* ---- 目录抽屉 ---- */
.toc {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 20;
  width: min(340px, 80vw);
  display: flex; flex-direction: column;
  background: var(--card);
  border-left: 1px solid var(--border);
  box-shadow: var(--shadow-lg);
}
.toc-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 14px; font-size: var(--fs-sm); font-weight: 600;
  border-bottom: 1px solid var(--border);
}
.toc-list { flex: 1; overflow-y: auto; padding: 6px; }
.toc-row {
  width: 100%; display: flex; align-items: center; gap: 10px;
  padding: 8px 10px; border: 0; background: none; border-radius: var(--radius-sm);
  color: var(--text-2); font-size: var(--fs-sm); text-align: left; cursor: pointer;
}
.toc-row:hover { background: var(--bg); color: var(--text); }
.toc-row.active { background: var(--brand-soft); color: var(--brand); font-weight: 600; }
.toc-order { color: var(--text-3); min-width: 22px; font-variant-numeric: tabular-nums; }
.toc-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---- 全屏退出悬浮按钮 ---- */
.fs-exit {
  position: absolute; top: 10px; right: 12px; z-index: 30;
  background: var(--card); border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
}

/* ---- 阅读模式面板 (漫画专属) ---- */
.reader-mode {
  position: absolute; top: calc(48px + var(--lr-safe-top)); right: 12px; z-index: 25;
  width: min(352px, calc(100% - 24px));
  max-height: calc(100% - 72px - var(--lr-safe-top) - var(--lr-safe-bottom));
  overflow-y: auto;
  display: flex; flex-direction: column; gap: 14px;
  padding: 14px 16px;
  background: color-mix(in srgb, var(--card) 88%, transparent);
  -webkit-backdrop-filter: blur(26px) saturate(1.45);
  backdrop-filter: blur(26px) saturate(1.45);
  border: 1px solid color-mix(in srgb, var(--border-strong) 68%, transparent);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  color: var(--text);
}
@media (prefers-reduced-transparency: reduce) {
  .reader-mode { background: var(--card); }
}
.ai-panel { width: min(320px, calc(100% - 24px)); }
.rm-head {
  display: flex; align-items: center; justify-content: space-between;
  font-size: var(--fs-base); font-weight: 600;
}
.rm-section { display: flex; flex-direction: column; gap: 8px; }
.rm-title { font-size: var(--fs-xs); color: var(--text-3); }
.rm-segmented { display: flex; gap: 6px; }
.rm-segmented-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.rm-segmented button {
  flex: 1; padding: 8px 10px; font-size: var(--fs-sm); cursor: pointer;
  border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--card); color: var(--text-2);
}
.rm-segmented button.active {
  border-color: var(--brand); background: var(--brand-soft); color: var(--brand); font-weight: 600;
}
.rm-toggle {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  cursor: pointer;
}
.rm-toggle-text { display: flex; flex-direction: column; gap: 2px; font-size: var(--fs-sm); color: var(--text-2); }
.rm-desc { font-size: var(--fs-xs); color: var(--text-3); line-height: 1.4; }
.rm-switch { position: relative; flex: none; width: 36px; height: 20px; }
.rm-switch input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.rm-switch-track {
  position: absolute; inset: 0; border-radius: var(--radius-pill);
  background: var(--surface-3); transition: background var(--dur) var(--ease); pointer-events: none;
}
.rm-switch-track::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
  border-radius: 50%; background: #ffffff; box-shadow: var(--shadow-sm);
  transition: transform var(--dur) var(--ease);
}
.rm-switch input:checked + .rm-switch-track { background: var(--brand); }
.rm-switch input:checked + .rm-switch-track::after { transform: translateX(16px); background: var(--on-brand); }
.rm-hint { margin: 0; font-size: var(--fs-xs); color: var(--text-3); line-height: 1.5; border-top: 1px solid var(--border); padding-top: 10px; }
</style>
