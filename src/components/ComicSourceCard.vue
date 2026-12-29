<script setup lang="ts">
/**
 * 公共漫画源卡片组件: 统一封装封面淡入、右上角纯图标状态徽章（已收藏/已下载/下载中）
 * 与悬停快捷操作按钮及右键菜单触发，供发现面板与搜索结果共用。
 */
import { onMounted, ref, watch } from 'vue'
import { t } from '../i18n'

const props = defineProps<{
  coverId: string
  coverSrc?: string
  title: string
  subtitle?: string
  showQuickDownload?: boolean
  showQuickFavorite?: boolean
  downloading?: boolean
  favoriting?: boolean
  isActive?: boolean
  isDone?: boolean
  isFavorited?: boolean
}>()

const emit = defineEmits<{
  open: []
  quickDownload: []
  quickFavorite: []
  contextmenu: [event: MouseEvent]
}>()

const imgEl = ref<HTMLImageElement | null>(null)
const imgLoaded = ref(false)

function syncImgLoaded() {
  if (imgEl.value?.complete && imgEl.value.naturalWidth > 0) imgLoaded.value = true
}

onMounted(syncImgLoaded)
watch(() => props.coverSrc, src => {
  imgLoaded.value = false
  if (src) queueMicrotask(syncImgLoaded)
})
</script>

<template>
  <div class="lr-comic-card-wrap" @contextmenu.prevent.stop="emit('contextmenu', $event)">
    <button type="button" class="lr-comic-card" :data-cover-id="coverId" @click="emit('open')">
      <div class="lr-comic-cover">
        <img
          v-if="coverSrc"
          ref="imgEl"
          :src="coverSrc"
          :class="{ 'is-loaded': imgLoaded }"
          alt=""
          loading="lazy"
          @load="imgLoaded = true"
          @error="imgLoaded = true"
        />
        <div v-else class="lr-cover-placeholder" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
        </div>
      </div>
      <span class="lr-comic-title">{{ title }}</span>
      <span v-if="subtitle" class="lr-comic-subtitle">{{ subtitle }}</span>
    </button>

    <!-- 右上角统一图标簇: 已收藏/已下载/下载中常驻纯图标展示，未触发操作悬停浮现 -->
    <div v-if="showQuickDownload || showQuickFavorite || isFavorited || isDone || isActive" class="lr-quick-actions">
      <button
        v-if="showQuickFavorite || isFavorited"
        type="button"
        class="lr-quick-btn lr-quick-fav-btn"
        :class="{ 'is-favorited': isFavorited, 'always-show': isFavorited || favoriting, busy: favoriting }"
        :disabled="favoriting || !showQuickFavorite"
        :title="isFavorited ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud')"
        :aria-label="isFavorited ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud')"
        @click.stop="showQuickFavorite && emit('quickFavorite')"
      >
        <svg v-if="!favoriting" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path :fill="isFavorited ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9 6.6 19.8l1-6.1-4.4-4.3 6.1-.9L12 3z"/></svg>
        <span v-else class="lr-dl-spin" aria-hidden="true" />
      </button>
      <button
        v-if="showQuickDownload || isDone || isActive"
        type="button"
        class="lr-quick-btn lr-quick-dl-btn"
        :class="{
          'is-active': isActive || downloading,
          'is-done': !isActive && !downloading && isDone,
          'always-show': isActive || downloading || isDone,
          busy: downloading || isActive,
        }"
        :disabled="downloading || isActive || !showQuickDownload"
        :title="isActive ? t('comics.downloading') : isDone ? t('comics.downloadedBadge') : t('comics.quickDownload')"
        :aria-label="isActive ? t('comics.downloading') : isDone ? t('comics.downloadedBadge') : t('comics.quickDownload')"
        @click.stop="showQuickDownload && emit('quickDownload')"
      >
        <span v-if="downloading || isActive" class="lr-dl-spin" aria-hidden="true" />
        <svg v-else-if="isDone" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m5 12.5 4.5 4.5L19 7.5"/></svg>
        <svg v-else viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/></svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.lr-comic-card-wrap {
  position: relative;
  min-width: 0;
}
.lr-comic-card {
  display: flex;
  width: 100%;
  flex-direction: column;
  text-align: left;
  border: 0;
  background: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  min-width: 0;
}
.lr-comic-cover {
  position: relative;
  aspect-ratio: 3 / 4;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: var(--surface-2);
  border: 1px solid var(--border);
  transition: transform var(--dur-fast) var(--ease), box-shadow var(--dur-fast) var(--ease);
}
.lr-comic-card:hover .lr-comic-cover {
  box-shadow: var(--shadow-md);
}
.lr-comic-card:active .lr-comic-cover {
  transform: scale(0.985);
}
.lr-comic-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  opacity: 0;
  transition: opacity var(--dur) var(--ease);
}
.lr-comic-cover img.is-loaded {
  opacity: 1;
}
.lr-cover-placeholder {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  color: var(--text-3);
  padding: 22%;
}
.lr-cover-placeholder svg {
  width: 100%;
  height: 100%;
}
.lr-comic-title {
  display: block;
  font-size: var(--fs-small);
  font-weight: var(--fw-medium);
  margin-top: 7px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lr-comic-card:hover .lr-comic-title {
  color: var(--brand);
}
.lr-comic-subtitle {
  display: block;
  font-size: var(--fs-caption);
  color: var(--text-3);
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lr-quick-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  gap: 5px;
  z-index: 2;
}
.lr-quick-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--radius-pill);
  border: 1px solid color-mix(in srgb, #fff 28%, transparent);
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  display: none;
  place-items: center;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transform: scale(0.92);
  transition: opacity var(--dur-fast) var(--ease-fluid), transform var(--dur-fast) var(--ease-spring), background var(--dur-fast) var(--ease-fluid), border-color var(--dur-fast) var(--ease-fluid);
  box-shadow: var(--shadow-sm);
}
.lr-quick-btn.always-show,
.lr-comic-card-wrap:hover .lr-quick-btn,
.lr-comic-card-wrap:focus-within .lr-quick-btn {
  display: grid;
  opacity: 1;
  pointer-events: auto;
  transform: none;
}
/* 触控设备无 hover，常显快捷操作按钮以便直接点按 */
@media (hover: none) {
  .lr-quick-btn {
    display: grid;
    opacity: 1;
    pointer-events: auto;
    transform: none;
  }
}
.lr-quick-btn:hover:not(:disabled) {
  background: rgba(15, 23, 42, 0.9);
  transform: scale(1.07);
}
.lr-quick-btn:active:not(:disabled) {
  transform: scale(0.94);
}
.lr-quick-btn:disabled {
  cursor: default;
}
.lr-quick-btn.busy:disabled {
  cursor: wait;
}
.lr-quick-fav-btn.is-favorited {
  background: color-mix(in srgb, var(--warning) 92%, transparent);
  border-color: color-mix(in srgb, #fff 40%, transparent);
  color: var(--on-warning);
}
.lr-quick-fav-btn.is-favorited:hover:not(:disabled) {
  background: var(--warning);
}
.lr-quick-dl-btn.is-done {
  background: color-mix(in srgb, var(--success) 90%, transparent);
  border-color: color-mix(in srgb, #fff 38%, transparent);
  color: var(--on-success);
}
.lr-quick-dl-btn.is-done:hover:not(:disabled) {
  background: var(--success);
}
.lr-quick-dl-btn.is-active {
  background: color-mix(in srgb, var(--brand) 92%, transparent);
  border-color: color-mix(in srgb, #fff 38%, transparent);
  color: var(--on-brand);
}
.lr-dl-spin {
  width: 11px;
  height: 11px;
  border-radius: var(--radius-pill);
  border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
  border-top-color: currentColor;
  animation: lr-spin 0.7s linear infinite;
}
@keyframes lr-spin {
  to { transform: rotate(360deg); }
}
</style>
