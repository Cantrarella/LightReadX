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
  downloading?: boolean
  isActive?: boolean
  isDone?: boolean
}>()

const emit = defineEmits<{
  open: []
  quickDownload: []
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
        <span v-if="isActive" class="lr-state-pill is-active">{{ t('comics.downloading') }}</span>
        <span v-else-if="isDone" class="lr-state-pill is-done">{{ t('comics.downloadedBadge') }}</span>
      </div>
      <span class="lr-comic-title">{{ title }}</span>
      <span v-if="subtitle" class="lr-comic-subtitle">{{ subtitle }}</span>
    </button>
    <button
      v-if="showQuickDownload"
      type="button"
      class="lr-quick-dl-btn"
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
.lr-state-pill {
  position: absolute;
  top: 6px;
  left: 6px;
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
.lr-quick-dl-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  width: var(--icon-btn);
  height: var(--icon-btn);
  border-radius: var(--radius-pill);
  border: 1px solid color-mix(in srgb, #fff 28%, transparent);
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
  opacity: 0;
  transform: scale(0.92);
  transition: opacity var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}
.lr-comic-card-wrap:hover .lr-quick-dl-btn,
.lr-comic-card-wrap:focus-within .lr-quick-dl-btn,
.lr-quick-dl-btn.busy {
  opacity: 1;
  transform: none;
}
.lr-quick-dl-btn:hover:not(:disabled) {
  background: rgba(15, 23, 42, 0.9);
  transform: scale(1.06);
}
.lr-quick-dl-btn:active:not(:disabled) {
  transform: scale(0.94);
}
.lr-quick-dl-btn:disabled {
  cursor: wait;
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
