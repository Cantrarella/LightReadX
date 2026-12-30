<script setup lang="ts">
import { localPack, localTtsAvailable, refreshLocalPack } from './services/localTts'
import { useRoute, useRouter } from 'vue-router'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ToastHost from './components/ToastHost.vue'
import ConfirmHost from './components/ConfirmHost.vue'
import LibraryUploadStatus from './components/LibraryUploadStatus.vue'
import WindowTitleBar from './components/WindowTitleBar.vue'
import ColumnResizer from './components/ColumnResizer.vue'
import { sidebarRange, sidebarWidthOf } from './services/columnWidths'
import { initWindowChrome, windowChrome } from './services/windowChrome'
import { useSettings } from './stores/settings'
import { watchReadingViewport } from './services/readingViewport'
import { useAppearance } from './services/appearance'
import { t } from './i18n'
import { isTauri } from './storage'
import { startNativeDrop } from './services/nativeDrop'
import { startExternalOpen } from './services/externalOpen'
import { toast } from './services/toast'
import { requestAutoSync, startAutoSync, syncConfigured } from './services/sync'
import { deviceChannelsAvailable, startTransferPolling, transferState } from './services/transfer'
import { activeCount, initDownloads } from './services/comicPlugin/downloadCenter'
import {
  canInAppInstall,
  downloadErrorMessage,
  downloadInstaller,
  installWithPrompt,
  openDownload,
  pickRecommendedDownload,
  watchPendingInstall,
  watchUpdateAvailability,
  type UpdateInfo,
} from './services/updater'

const settings = useSettings()
onBeforeUnmount(watchReadingViewport())
settings.persistOnChange()
useAppearance()
const route = useRoute()
const router = useRouter()

/** 桌面端侧栏折叠状态 (持久化至 localStorage) */
const SIDEBAR_COLLAPSED_KEY = 'lightread.sidebar.collapsed'
const sidebarCollapsed = ref(false)
try {
  sidebarCollapsed.value = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
} catch { /* 忽略 */ }
function toggleSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.value
  try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed.value ? '1' : '0') } catch { /* 忽略 */ }
}
/** 漫画源页同 uuid 内切换查询参数、藏书页切换 ?booklist= 时复用组件实例，避免 KeepAlive 缓存多份实例 */
const routerViewKey = computed(() =>
  (route.path.startsWith('/comics/source/') || route.path === '/library') ? route.path : route.fullPath,
)

/* 各页面共用 .main 这一个滚动容器: 换页时记下离开页的位置, 进入页回到它自己上次的位置 (没去过就是顶部),
   不再把设置页 / 阅读记录的滚动偏移带进藏书、书源。同一路径只改查询参数 (设置分区等) 不动 */
const mainEl = ref<HTMLElement | null>(null)
const pageScroll = new Map<string, number>()
// 仅在本次运行内存中记住上次停留的漫画源路径；重开软件默认回到漫画源列表首页
const lastComicSourcesPath = ref('/comic-sources')

const isReadingRoute = (p: string) =>
  p.startsWith('/read/') || p.startsWith('/read-paper/') || p.startsWith('/read-djvu/')

router.beforeEach((to, from) => {
  if (mainEl.value && to.path !== from.path) pageScroll.set(from.path, mainEl.value.scrollTop)
})
router.afterEach((to, from) => {
  if (to.path.startsWith('/comic-sources') || to.path.startsWith('/comics/source') || to.path.startsWith('/comics/store')) {
    lastComicSourcesPath.value = to.fullPath
  }
  if (to.path === from.path) return
  // 从阅读页返回藏书/漫画书架时，刚读完的书/漫画已自动排到最上方，强制回到顶部避免停留在旧位置
  const returningToShelfFromReader =
    isReadingRoute(from.path) && (to.path === '/library' || to.path === '/comics')
  if (returningToShelfFromReader) pageScroll.delete(to.path)
  const top = returningToShelfFromReader ? 0 : (pageScroll.get(to.path) ?? 0)
  const restore = () => mainEl.value?.scrollTo({ top })
  // 新页面挂载后再滚; 列表异步加载时内容还不够高, 稍后再补一次
  void nextTick(restore)
  if (top) setTimeout(restore, 300)
})
let stopNativeDrop: (() => void) | undefined
let stopExternalOpen: (() => void) | undefined
let stopSync: (() => void) | undefined
let stopSyncWatch: (() => void) | undefined
let stopTransfer: (() => void) | undefined
let stopTransferWatch: (() => void) | undefined
let stopUpdateChecks: (() => void) | undefined
let stopPendingInstall: (() => void) | undefined

const updateInfo = ref<UpdateInfo | null>(null)
const updateBusy = ref(false)
const updateProgress = ref<number | null>(null)
const downloadedInstaller = ref('')
const sidebarDownload = computed(() => {
  return updateInfo.value ? pickRecommendedDownload(updateInfo.value.assets) : null
})
const showSidebarUpdate = computed(() => Boolean(updateInfo.value?.hasUpdate))
const sidebarUpdateLabel = computed(() => {
  if (updateBusy.value) {
    return updateProgress.value == null
      ? t('update.downloadingShort')
      : `${Math.round(updateProgress.value * 100)}%`
  }
  return downloadedInstaller.value ? t('update.openShort') : t('update.action')
})
const sidebarUpdateTitle = computed(() => t(sidebarDownload.value ? 'update.sidebarTitle' : 'update.platformPendingTitle', {
  version: updateInfo.value?.version ?? '',
}))

async function handleSidebarUpdate() {
  if (updateBusy.value || !updateInfo.value) return

  const download = sidebarDownload.value
  if (!downloadedInstaller.value && (!download || !canInAppInstall())) {
    try {
      await openDownload(download?.url ?? updateInfo.value.pageUrl)
      toast(t(download ? 'update.browserDownloadStarted' : 'update.platformPending'), download ? 'success' : 'info', 6000)
    } catch {
      toast(t('update.cannotOpenLink'), 'error')
    }
    return
  }

  if (!downloadedInstaller.value && download) {
    updateBusy.value = true
    updateProgress.value = null
    try {
      const encodedName = download.url.split('?')[0].split('/').pop() ?? 'LightRead-installer'
      const fileName = decodeURIComponent(encodedName)
      downloadedInstaller.value = await downloadInstaller(download.url, fileName, progress => {
        updateProgress.value = progress.fraction
      })
    } catch (e) {
      toast(downloadErrorMessage(e), 'error', 10_000, { label: t('update.retry'), run: () => { void handleSidebarUpdate() } })
      return
    } finally {
      updateBusy.value = false
      updateProgress.value = null
    }
  }

  try {
    await installWithPrompt(downloadedInstaller.value)
  } catch (e: any) {
    // 安装包不见了等: 下次点击重新下载
    downloadedInstaller.value = ''
    toast(e?.message || t('update.openFailed'), 'error', 6000)
  }
}

function onGlobalContextMenu(e: MouseEvent) {
  if (e.defaultPrevented) return
  const target = e.target as HTMLElement | null
  if (target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return
  if (window.getSelection?.()?.toString().trim()) return
  e.preventDefault()
}

onMounted(async () => {
  window.addEventListener('contextmenu', onGlobalContextMenu)
  void initWindowChrome()
  // 恢复上次没跑完的下载任务 (会被标成「已中断」, 可在下载页重试)
  initDownloads()
  stopUpdateChecks = watchUpdateAvailability(info => {
    if (updateBusy.value) return
    if (info.version !== updateInfo.value?.version) downloadedInstaller.value = ''
    updateInfo.value = info
  })
  // 安卓: 去开「安装未知应用」回来后接着安装
  stopPendingInstall = watchPendingInstall()
  if (isTauri()) {
    stopNativeDrop = startNativeDrop(router, error => toast(t('library.dropFailed', { msg: String(error) }), 'error', 6000))
    stopExternalOpen = await startExternalOpen(router)
  }
  // 多端同步: 仅在已配置远端且开启自动同步时启动后台轮询
  stopSyncWatch = watch(() => settings.webdavSyncAuto && syncConfigured(), on => {
    stopSync?.()
    stopSync = on ? startAutoSync() : undefined
  }, { immediate: true })
  // 互传: 仅在开启互传且存在可用通道（已登录或已配置 WebDAV）时启动轮询
  stopTransferWatch = watch(() => settings.features.transfer && deviceChannelsAvailable().length > 0, on => {
    stopTransfer?.()
    stopTransfer = on ? startTransferPolling(() => router.push('/transfer')) : undefined
  }, { immediate: true })
  void recoverFromLocalTtsCrash()
})

/** 上次加载离线语音时闪退: 本次启动自动改用在线朗读 (Rust 侧也会拒绝再加载), 并告诉用户 */
async function recoverFromLocalTtsCrash() {
  if (!localTtsAvailable()) return
  await refreshLocalPack()
  if (!localPack.crashed) return
  if (settings.ttsEngine === 'local') settings.ttsEngine = 'edge'
  toast(t('tts.localCrashedRecovered'), 'error', 12000)
}
onBeforeUnmount(() => {
  window.removeEventListener('contextmenu', onGlobalContextMenu)
  stopNativeDrop?.()
  stopExternalOpen?.()
  stopSyncWatch?.()
  stopSync?.()
  stopTransferWatch?.()
  stopTransfer?.()
  stopUpdateChecks?.()
  stopPendingInstall?.()
})
// 阅读页（含书源在线阅读态）全屏沉浸, 隐藏侧栏并让标题栏融进当前纸张主题色
const immersive = computed(() => String(route.path).startsWith('/read') || windowChrome.immersiveOverride)
const chineseUi = computed(() => settings.language === 'zh')
const sidebarWidth = computed({
  get: () => sidebarWidthOf(settings.sidebarWidth, chineseUi.value),
  set: v => { settings.sidebarWidth = v },
})
// 退出阅读器 (/read /read-paper /read-djvu) 时同步进度与笔记
watch(immersive, (now, before) => {
  if (before && !now) requestAutoSync('reader-exit')
})

const navGroups = computed(() => [
  {
    key: 'books',
    labelKey: 'nav.groupBooks',
    items: [
      { path: '/library', labelKey: 'nav.library', icon: 'M4 3v18M9 3v18M14 4l6 16M3 21h18' },
      { path: '/catalogs', labelKey: 'nav.catalogs', icon: 'M4 5h16v15H4zM8 2v6M16 2v6M4 10h16M8 14h8' },
    ],
  },
  {
    key: 'comics',
    labelKey: 'nav.groupComics',
    items: [
      { path: '/comics', labelKey: 'nav.comics', icon: 'M3 3h8v10H3zM13 3h8v6h-8zM3 15h8v6H3zM13 11h8v10h-8z' },
      { path: '/comic-sources', labelKey: 'nav.comicSources', icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z' },
    ],
  },
  {
    key: 'tools',
    labelKey: 'nav.groupTools',
    items: [
      { path: '/downloads', labelKey: 'nav.downloads', icon: 'M12 3v12m0 0 4-4m-4 4-4-4M4 17v3h16v-3' },
      ...(settings.features.transfer
        ? [{ path: '/transfer', labelKey: 'nav.transfer', icon: 'M4 7h16m-5-4 5 4-5 4M20 17H4m5-4-5 4 5 4' }]
        : []),
    ],
  },
])

// 设置固定在侧栏左下角, 保持主导航干净
const settingsNav = { path: '/settings', labelKey: 'nav.settings', icon: 'M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1zM16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0' }
</script>

<template>
  <div class="frame">
    <WindowTitleBar v-if="windowChrome.custom" :overlay="!immersive" />
    <div class="shell" :class="{ immersive, 'immersive-scroll': windowChrome.immersiveOverride }">
      <aside v-if="!immersive" class="sidebar" :class="{ collapsed: sidebarCollapsed }" :style="{ '--sidebar-w': `${sidebarWidth}px` }">
        <ColumnResizer v-if="!sidebarCollapsed" v-model="sidebarWidth" class="sidebar-resizer" v-bind="sidebarRange(chineseUi)" :label="t('nav.resize')" />
        <button
          type="button"
          class="logo"
          :title="t(sidebarCollapsed ? 'nav.expandSidebar' : 'nav.collapseSidebar')"
          :aria-label="t(sidebarCollapsed ? 'nav.expandSidebar' : 'nav.collapseSidebar')"
          @click="toggleSidebar"
        >
          <img src="/favicon.svg" class="logo-img" width="30" height="30" alt="" aria-hidden="true" />
          <span class="logo-text">{{ t('app.name') }}</span>
        </button>
        <nav class="nav" :aria-label="t('nav.mainAria')">
          <template v-for="group in navGroups" :key="group.key">
            <div class="nav-group-label">{{ t(group.labelKey) }}</div>
            <router-link
              v-for="n in group.items"
              :key="n.path"
              :to="n.path === '/comic-sources' ? lastComicSourcesPath : n.path"
              class="nav-item"
              :title="sidebarCollapsed ? t(n.labelKey) : undefined"
            >
              <svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                <path :d="n.icon" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <span class="nav-label">{{ t(n.labelKey) }}</span>
              <span
                v-if="n.path === '/transfer' && transferState.unread"
                class="nav-badge"
                :aria-label="t('transfer.unread', { n: transferState.unread })"
              >{{ transferState.unread > 99 ? '99+' : transferState.unread }}</span>
              <span
                v-else-if="n.path === '/downloads' && activeCount > 0"
                class="nav-badge"
                :aria-label="t('downloads.groupActive')"
              >{{ activeCount > 99 ? '99+' : activeCount }}</span>
            </router-link>
          </template>
        </nav>
        <div class="sidebar-bottom">
          <router-link :to="settingsNav.path" class="nav-item sidebar-settings" :class="{ 'has-update': showSidebarUpdate }" :title="sidebarCollapsed ? t(settingsNav.labelKey) : undefined">
            <span class="sidebar-settings-icon">
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                <path :d="settingsNav.icon" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <!-- 手机底部标签栏没有更新按钮: 在「设置」图标上挂一个小圆点提示 -->
              <span v-if="showSidebarUpdate" class="sidebar-settings-badge" aria-hidden="true" />
            </span>
            <span class="nav-label">{{ t(settingsNav.labelKey) }}</span>
          </router-link>
          <button
            v-if="showSidebarUpdate"
            class="sidebar-update"
            :class="{
              downloading: updateBusy,
              determinate: updateBusy && updateProgress != null,
              ready: !updateBusy && !!downloadedInstaller,
            }"
            type="button"
            :title="sidebarUpdateTitle"
            :aria-label="sidebarUpdateTitle"
            :aria-busy="updateBusy"
            @click="handleSidebarUpdate"
          >
            <span class="sidebar-update-icon" aria-hidden="true">
              <svg class="sidebar-update-ring" viewBox="0 0 24 24" width="24" height="24">
                <circle class="ring-track" cx="12" cy="12" r="10.5" pathLength="100" />
                <circle
                  class="ring-bar"
                  cx="12"
                  cy="12"
                  r="10.5"
                  pathLength="100"
                  :stroke-dashoffset="updateProgress == null ? 72 : 100 - Math.round(updateProgress * 100)"
                />
              </svg>
              <svg class="sidebar-update-glyph" viewBox="0 0 24 24" width="15" height="15">
                <path d="M12 4.5v10m0 0 4-4m-4 4-4-4M5.5 19.5h13" />
              </svg>
              <span class="sidebar-update-dot" />
            </span>
            <span class="sidebar-update-label" aria-hidden="true">
              {{ sidebarUpdateLabel }}<span v-if="!updateBusy && !downloadedInstaller && updateInfo?.version" class="sidebar-update-version">v{{ updateInfo.version }}</span>
            </span>
          </button>
        </div>
      </aside>
      <main ref="mainEl" class="main">
        <router-view v-slot="{ Component }">
          <Transition name="page-enter">
            <KeepAlive :include="['LibraryView', 'ComicsView', 'ComicSourceView']" :max="5">
              <component :is="Component" :key="routerViewKey" />
            </KeepAlive>
          </Transition>
        </router-view>
      </main>
      <LibraryUploadStatus />
      <ToastHost />
      <ConfirmHost />
    </div>
  </div>
</template>

<style scoped>
/* .frame: 自绘标题栏 (Windows) 在上, .shell 占满其余高度; 其他平台没有标题栏, .shell 即整窗 */
.frame {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.shell {
  display: flex;
  flex: 1;
  min-height: 0;
}
/* 安卓 edge-to-edge / iOS 刘海屏: 网页铺到系统栏下, 普通页面让出状态栏与横屏两侧;
   阅读页 (immersive) 自行处理, 背景色可延伸到状态栏下 */
.shell:not(.immersive) {
  padding-top: var(--lr-safe-top);
  padding-left: var(--lr-safe-left);
  padding-right: var(--lr-safe-right);
}
.sidebar {
  width: var(--sidebar-w, 208px);
  flex-shrink: 0;
  position: relative;
  z-index: 2;
  background: color-mix(in srgb, var(--card) 88%, var(--bg));
  -webkit-backdrop-filter: blur(20px) saturate(1.3);
  backdrop-filter: blur(20px) saturate(1.3);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 18px 12px calc(16px + var(--lr-safe-bottom));
  transition: padding var(--dur) var(--ease);
}
.logo-img {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
}
.sidebar.collapsed {
  width: 60px;
  padding: 18px 8px calc(16px + var(--lr-safe-bottom));
}
.sidebar.collapsed .logo {
  justify-content: center;
  padding: 0;
}
.sidebar.collapsed .logo-text,
.sidebar.collapsed .nav-group-label,
.sidebar.collapsed .nav-label,
.sidebar.collapsed .nav-badge,
.sidebar.collapsed .sidebar-update-label {
  display: none;
}
.sidebar.collapsed .nav-item {
  width: 40px;
  height: 36px;
  margin: 0 auto;
  justify-content: center;
  padding: 0;
}
.sidebar.collapsed .nav-item:hover {
  background: color-mix(in srgb, var(--text) 6%, transparent);
}
.sidebar.collapsed .nav-item.router-link-active {
  background: rgba(168, 212, 255, 0.35);
}
:where(:root[data-theme='dark']) .sidebar.collapsed .nav-item.router-link-active {
  background: rgba(96, 178, 255, 0.24);
}
:where(:root[data-ui='ink']) .sidebar.collapsed .nav-item.router-link-active {
  background: rgba(255, 255, 255, 0.16);
}
.sidebar.collapsed .nav-item::before {
  display: none;
}
.sidebar.collapsed .nav-icon,
.sidebar.collapsed .nav-item svg {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}
.nav-group-label {
  font-size: var(--fs-caption);
  font-weight: var(--fw-semibold);
  color: var(--text-3);
  padding: 12px 10px 4px;
  line-height: 1.2;
}
.nav-icon {
  flex-shrink: 0;
}
.sidebar-toggle {
  border: 0;
  background: transparent;
  width: 100%;
  cursor: pointer;
}
@media (prefers-reduced-transparency: reduce) {
  .sidebar { background: var(--card); }
}
.logo {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 8px;
  margin-bottom: 14px;
  border: 0;
  border-radius: var(--radius);
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease);
}
.logo:hover {
  background: color-mix(in srgb, var(--text) 5%, transparent);
}
.logo:active {
  transform: scale(0.98);
}
.logo svg {
  flex-shrink: 0;
}
.logo-text {
  font-size: 20px;
  font-weight: 400;
  white-space: nowrap;
}
.nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
}
.nav-item {
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 10px 0 22px;
  border-radius: var(--radius);
  color: var(--text-2);
  font-size: var(--fs-base);
  font-weight: var(--fw-medium);
  white-space: nowrap;
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
.nav-item::before {
  content: '';
  position: absolute;
  inset: -3px -10px -3px 0;
  max-width: 210px;
  z-index: -1;
  pointer-events: none;
  opacity: 0;
  background: linear-gradient(
    90deg,
    rgba(148, 163, 184, 0.26) 0%,
    rgba(148, 163, 184, 0.14) 55%,
    rgba(148, 163, 184, 0.03) 92%,
    transparent 100%
  );
  -webkit-mask-image: url('./assets/sidebar-brush-mask.png');
  mask-image: url('./assets/sidebar-brush-mask.png');
  -webkit-mask-size: 100% 100%;
  mask-size: 100% 100%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  transition: opacity var(--dur-fast) var(--ease);
}
:where(:root[data-theme='dark']) .nav-item::before {
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.12) 0%,
    rgba(255, 255, 255, 0.06) 55%,
    rgba(255, 255, 255, 0.01) 92%,
    transparent 100%
  );
}
.nav-item:hover {
  background: transparent;
  color: var(--text);
  text-decoration: none;
}
.nav-item:hover::before {
  opacity: 1;
}
.nav-item:active {
  background: transparent;
}
.nav-item:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.nav-item.router-link-active {
  background: transparent;
  color: var(--text);
  font-weight: var(--fw-semibold);
}
.nav-item.router-link-active svg {
  color: var(--brand);
}
.nav-item.router-link-active::before {
  opacity: 1;
  background: linear-gradient(
    90deg,
    rgba(168, 212, 255, 0.72) 0%,
    rgba(190, 224, 255, 0.42) 55%,
    rgba(215, 237, 255, 0.08) 92%,
    transparent 100%
  );
}
:where(:root[data-theme='dark']) .nav-item.router-link-active::before {
  background: linear-gradient(
    90deg,
    rgba(96, 178, 255, 0.42) 0%,
    rgba(118, 192, 255, 0.22) 55%,
    rgba(138, 206, 255, 0.04) 92%,
    transparent 100%
  );
}
/* Ink 水墨模式：黑侧栏上统一使用水墨灰白笔刷 */
:where(:root[data-ui='ink']) .nav-item::before {
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.12) 0%,
    rgba(255, 255, 255, 0.06) 55%,
    rgba(255, 255, 255, 0.01) 92%,
    transparent 100%
  );
}
:where(:root[data-ui='ink']) .nav-item.router-link-active::before {
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.24) 0%,
    rgba(255, 255, 255, 0.13) 55%,
    rgba(255, 255, 255, 0.02) 92%,
    transparent 100%
  );
}
.nav-item svg {
  flex-shrink: 0;
}
.nav-label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.nav-badge {
  margin-left: auto;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--brand);
  color: var(--on-brand);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.sidebar-bottom {
  position: relative;
  height: 40px;
  flex: none;
}
.sidebar-settings {
  box-sizing: border-box;
  width: 100%;
  height: 40px;
}
.sidebar-settings.has-update {
  padding-right: 40px;
}
.sidebar-settings-icon {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}
/* 更新胶囊向左展开时会盖住「设置」文字的一半: 先把文字淡出 (不支持 :has 的旧内核只是被盖住) */
.sidebar-settings .nav-label {
  transition: opacity var(--dur) var(--ease);
}
.sidebar-bottom:has(.sidebar-update:hover, .sidebar-update:focus-visible, .sidebar-update.downloading) .sidebar-settings .nav-label {
  opacity: 0;
}
.sidebar-settings-badge {
  display: none;
  position: absolute;
  top: -2px;
  right: -3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--brand);
  box-shadow: 0 0 0 2px var(--card);
}

/* ---- 侧栏更新按钮: 平时是一枚 32px 的淡品牌色圆钮 (在 40px 的设置行里上下居中) (带呼吸小圆点), 悬停向左展开成胶囊;
   下载中保持展开, 图标外圈显示进度环 ---- */
.sidebar-update {
  position: absolute;
  top: 4px;
  right: 4px;
  width: auto;
  max-width: 32px;
  height: 32px;
  padding: 0;
  display: flex;
  align-items: center;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--brand) 22%, transparent);
  border-radius: var(--radius-pill);
  background: linear-gradient(135deg, var(--brand-light), color-mix(in srgb, var(--brand) 14%, var(--card)));
  color: var(--brand);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--brand) 12%, transparent);
  cursor: pointer;
  font: inherit;
  white-space: nowrap;
  transition:
    max-width var(--dur-slow) var(--ease),
    background-color var(--dur) var(--ease),
    border-color var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}
.sidebar-update:hover,
.sidebar-update:focus-visible,
.sidebar-update.downloading {
  max-width: 148px;
  border-color: color-mix(in srgb, var(--brand) 36%, transparent);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--brand) 22%, transparent);
}
.sidebar-update:active {
  background: color-mix(in srgb, var(--brand) 20%, var(--card));
}
.sidebar-update:focus-visible {
  outline: none;
  box-shadow: var(--ring), 0 4px 14px color-mix(in srgb, var(--brand) 22%, transparent);
}
.sidebar-update-icon {
  position: relative;
  width: 30px;
  height: 30px;
  flex: 0 0 30px;
  display: grid;
  place-items: center;
}
.sidebar-update-icon > svg {
  grid-area: 1 / 1;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.sidebar-update-glyph {
  stroke-width: 2;
  transition: transform var(--dur) var(--ease);
}
.sidebar-update:hover .sidebar-update-glyph {
  animation: sidebar-update-nudge 900ms var(--ease) 1;
}
/* 进度环: 平时隐藏, 下载中出现; 不确定进度时一段弧线转圈 */
.sidebar-update-ring {
  opacity: 0;
  transform: rotate(-90deg);
  stroke-width: 2.2;
  transition: opacity var(--dur) var(--ease);
}
.ring-track {
  stroke: color-mix(in srgb, var(--brand) 20%, transparent);
}
.ring-bar {
  stroke-dasharray: 100 100;
  transition: stroke-dashoffset var(--dur) linear;
}
.sidebar-update.downloading .sidebar-update-ring {
  opacity: 1;
}
.sidebar-update.downloading .sidebar-update-glyph {
  transform: scale(0.78);
}
.sidebar-update.downloading:not(.determinate) .sidebar-update-ring {
  animation: sidebar-update-spin 900ms linear infinite;
}
/* 「有新版」呼吸小圆点 */
.sidebar-update-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--brand);
  box-shadow: 0 0 0 2px var(--brand-light);
}
.sidebar-update-dot::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: 50%;
  background: var(--brand);
  animation: sidebar-update-pulse 2.4s var(--ease) infinite;
}
.sidebar-update.downloading .sidebar-update-dot,
.sidebar-update.ready .sidebar-update-dot {
  display: none;
}
.sidebar-update-label {
  /* 悬停展开后总宽 ≥ 114px (e2e 要求 ≥108px) */
  min-width: 72px;
  padding: 0 12px 0 1px;
  text-align: left;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  line-height: 30px;
  font-variant-numeric: tabular-nums;
  opacity: 0;
  transition: opacity var(--dur) var(--ease);
}
.sidebar-update-version {
  margin-left: 5px;
  font-size: 11px;
  font-weight: 500;
  opacity: 0.72;
}
.sidebar-update:hover .sidebar-update-label,
.sidebar-update:focus-visible .sidebar-update-label,
.sidebar-update.downloading .sidebar-update-label {
  opacity: 1;
}
.sidebar-update.downloading {
  cursor: progress;
}
:where(:root[data-theme='dark']) .sidebar-update {
  border-color: color-mix(in srgb, var(--brand) 32%, transparent);
  background: linear-gradient(135deg, var(--brand-light), color-mix(in srgb, var(--brand) 22%, var(--card)));
  box-shadow: none;
}
:where(:root[data-theme='dark']) .sidebar-update:hover,
:where(:root[data-theme='dark']) .sidebar-update.downloading {
  border-color: color-mix(in srgb, var(--brand) 50%, transparent);
  box-shadow: 0 6px 20px color-mix(in srgb, var(--brand) 18%, transparent);
}
@keyframes sidebar-update-pulse {
  0% { transform: scale(1); opacity: 0.55; }
  70%, 100% { transform: scale(2.6); opacity: 0; }
}
@keyframes sidebar-update-spin {
  to { transform: rotate(270deg); }
}
@keyframes sidebar-update-nudge {
  0%, 100% { transform: translateY(0); }
  35% { transform: translateY(2px); }
  65% { transform: translateY(-1px); }
}
.main {
  flex: 1;
  min-width: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}

.immersive .main {
  overflow: hidden;
  scrollbar-gutter: auto;
}

/* 书源等纵向滚动式沉浸阅读页：允许 .main 纵向滚动，同时保持无侧栏沉浸壳 */
.immersive.immersive-scroll .main {
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: auto;
}

/* 非阻塞轻量切页入场：仅新页面 140ms 柔和淡入微升，不延迟旧页卸载 */
.page-enter-enter-active {
  transition: opacity 140ms var(--ease-fluid), transform 140ms var(--ease-fluid);
}
.page-enter-enter-from {
  opacity: 0;
  transform: translateY(4px);
}
.page-enter-leave-active {
  display: none;
}
@media (prefers-reduced-motion: reduce) {
  .page-enter-enter-active {
    transition: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sidebar,
  .sidebar-settings .nav-label,
  .sidebar-update,
  .sidebar-update-label,
  .sidebar-update-glyph,
  .ring-bar {
    transition: none;
  }
  .sidebar-update-dot::after,
  .sidebar-update:hover .sidebar-update-glyph {
    animation: none;
  }
  .sidebar-update-dot::after {
    display: none;
  }
  /* 不确定进度时不转圈, 停成一段静止弧线 */
  .sidebar-update.downloading:not(.determinate) .sidebar-update-ring {
    animation: none;
  }
}
</style>
