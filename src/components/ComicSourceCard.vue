<script setup lang="ts">
/**
 * 公共漫画源卡片组件: 统一封装封面淡入、已入库/下载中角标、
 * 悬停快捷下载按钮及右键菜单触发，供发现面板与搜索结果共用。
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
        <div v-if="isActive || isDone || isFavorited" class="lr-badge-stack">
          <span v-if="isActive" class="lr-state-pill is-active">{{ t('comics.downloading') }}</span>
          <span v-else-if="isDone" class="lr-state-pill is-done">{{ t('comics.downloadedBadge') }}</span>
          <span v-if="isFavorited" class="lr-state-pill is-fav">
            <svg viewBox="0 0 24 24" width="10" height="10" aria-hidden="true"><path fill="currentColor" d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3 6.2 20.4l1.1-6.5-4.7-4.6 6.5-.9L12 2.5z"/></svg>
            {{ t('comics.favoritedBadge') }}
          </span>
        </div>
      </div>
      <span class="lr-comic-title">{{ title }}</span>
      <span v-if="subtitle" class="lr-comic-subtitle">{{ subtitle }}</span>
    </button>
    <div v-if="showQuickDownload || showQuickFavorite" class="lr-quick-actions" :class="{ busy: downloading || favoriting }">
      <button
        v-if="showQuickFavorite"
        type="button"
        class="lr-quick-btn lr-quick-fav-btn"
        :class="{ 'is-favorited': isFavorited, busy: favoriting }"
        :disabled="favoriting"
        :title="isFavorited ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud')"
        :aria-label="isFavorited ? t('comics.unfavoriteCloud') : t('comics.favoriteCloud')"
        @click.stop="emit('quickFavorite')"
      >
        <svg v-if="!favoriting" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path :fill="isFavorited ? 'currentColor' : 'none'" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 16.9 6.6 19.8l1-6.1-4.4-4.3 6.1-.9L12 3z"/></svg>
        <span v-else class="lr-dl-spin" aria-hidden="true" />
      </button>
      <button
        v-if="showQuickDownload"
        type="button"
        class="lr-quick-btn"
        :class="{ busy: downloading }"
        :disabled="downloading"
        :title="t('comics.quickDownload')"
        :aria-label="t('comics.quickDownload')"
        @click.stop="emit('quickDownload')"
      >
        <svg v-if="!downloading" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/></svg>
        <span v-else class="lr-dl-spin" aria-hidden="true" />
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
.lr-badge-stack {
  position: absolute;
  top: 6px;
  left: 6px;
  max-width: calc(100% - 40px);
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  pointer-events: none;
}
.lr-state-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: var(--radius-pill);
  font-size: var(--fs-caption);
  font-weight: var(--fw-semibold);
  line-height: 1.2;
  color: var(--on-brand);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}
.lr-state-pill.is-done {
  background: color-mix(in srgb, var(--success) 88%, transparent);
}
.lr-state-pill.is-active {
  background: color-mix(in srgb, var(--brand) 90%, transparent);
}
.lr-state-pill.is-fav {
  background: color-mix(in srgb, var(--warning) 90%, transparent);
}
.lr-quick-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  gap: 4px;
  opacity: 0;
  transform: scale(0.92);
  transform-origin: top right;
  transition: opacity var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
}
.lr-comic-card-wrap:hover .lr-quick-actions,
.lr-comic-card-wrap:focus-within .lr-quick-actions,
.lr-quick-actions.busy {
  opacity: 1;
  transform: none;
}
.lr-quick-btn {
  width: var(--icon-btn);
  height: var(--icon-btn);
  border-radius: var(--radius-pill);
  border: 1px solid color-mix(in srgb, #fff 28%, transparent);
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
  transition: transform var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}
.lr-quick-btn:hover:not(:disabled) {
  background: rgba(15, 23, 42, 0.9);
  transform: scale(1.06);
}
.lr-quick-btn:active:not(:disabled) {
  transform: scale(0.94);
}
.lr-quick-btn:disabled {
  cursor: wait;
}
.lr-quick-fav-btn.is-favorited {
  background: color-mix(in srgb, var(--warning) 90%, transparent);
  border-color: color-mix(in srgb, #fff 36%, transparent);
  color: var(--on-brand);
}
.lr-quick-fav-btn.is-favorited:hover:not(:disabled) {
  background: var(--warning);
}
.lr-dl-spin {
  width: 12px;
  height: 12px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  animation: lr-spin 0.7s linear infinite;
}
@keyframes lr-spin {
  to { transform: rotate(360deg); }
}
</style>
