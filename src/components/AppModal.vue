<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { t } from '../i18n'
import { useRouter } from 'vue-router'

const props = defineProps<{ title: string; description?: string; initialFocus?: string; wide?: boolean }>()
const router = useRouter()
const emit = defineEmits<{ close: [] }>()
const panel = ref<HTMLElement>()
const mask = ref<HTMLElement>()
const titleId = `app-modal-${Math.random().toString(36).slice(2)}`
let previousFocus: HTMLElement | null = null
const inertElements: Array<[HTMLElement, boolean]> = []
const scrollElements: Array<[HTMLElement, string]> = []
let removeNavigationGuard: (() => void) | undefined
let closeWatcher: { destroy(): void } | undefined
const focusable = () => [...(panel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [href], [tabindex="0"]') ?? [])].filter(el => el.getClientRects().length)
function keydown(event: KeyboardEvent) {
  if (mask.value?.inert) return
  // Do not let reader shortcuts run behind an open choice / confirmation panel.
  event.stopPropagation()
  if (event.key === 'Escape') { event.preventDefault(); emit('close'); return }
  if (event.key !== 'Tab') return
  const items = focusable(), first = items[0], last = items.at(-1)
  if (!first) { event.preventDefault(); panel.value?.focus(); return }
  if (event.shiftKey && (document.activeElement === first || !panel.value?.contains(document.activeElement))) {
    event.preventDefault(); last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
}
onMounted(async () => {
  previousFocus = document.activeElement as HTMLElement | null
  for (const el of document.querySelectorAll<HTMLElement>('#app, [data-app-modal], [role=dialog], [role=alertdialog]')) {
    if (el === mask.value || mask.value?.contains(el)) continue
    inertElements.push([el, el.inert]); el.inert = true
  }
  for (const el of [document.body, ...document.querySelectorAll<HTMLElement>('.main')]) {
    scrollElements.push([el, el.style.overflow]); el.style.overflow = 'hidden'
  }
  // Tauri Back navigates history directly. Cancel that navigation and dismiss the top panel;
  // vue-router restores the previous history position without adding phantom entries.
  removeNavigationGuard = router.beforeEach(() => {
    if (mask.value?.inert) return
    emit('close')
    return false
  })
  // Browser close requests (Escape) require no system UI.
  const Watcher = (window as unknown as { CloseWatcher?: new () => EventTarget & { destroy(): void } }).CloseWatcher
  if (Watcher) {
    const watcher = new Watcher()
    watcher.addEventListener('close', () => emit('close'))
    closeWatcher = watcher
  }
  await nextTick()
  const target = (props.initialFocus ? props.initialFocus.split(',').map(selector => panel.value?.querySelector<HTMLElement>(selector.trim())).find(Boolean) : null) ?? focusable()[0] ?? panel.value
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'nearest' })
})
onBeforeUnmount(() => {
  removeNavigationGuard?.()
  closeWatcher?.destroy()
  for (const [el, value] of inertElements) el.inert = value
  for (const [el, value] of scrollElements) el.style.overflow = value
  if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
})
</script>

<template>
  <Teleport to="body">
    <div ref="mask" class="modal-mask app-modal-mask" data-app-modal @keydown="keydown" @click.self="emit('close')">
      <section ref="panel" class="app-modal" :class="{ wide }" role="dialog" aria-modal="true" :aria-labelledby="titleId" :aria-describedby="description ? `${titleId}-desc` : undefined" tabindex="-1">
        <header class="app-modal-header">
          <div class="app-modal-head-text"><h2 :id="titleId">{{ title }}</h2><p v-if="description" :id="`${titleId}-desc`">{{ description }}</p></div>
          <button type="button" class="app-modal-close" :aria-label="t('common.close')" @click="emit('close')">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </header>
        <div class="app-modal-body"><slot /></div>
        <footer v-if="$slots.footer" class="app-modal-footer"><slot name="footer" /></footer>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.app-modal-mask { z-index: 1300; }
.app-modal {
  display: flex;
  flex-direction: column;
  width: min(408px, calc(100vw - 32px));
  max-height: 82vh;
  max-height: 82dvh;
  color: var(--text);
  background: color-mix(in srgb, var(--card) 86%, transparent);
  -webkit-backdrop-filter: blur(32px) saturate(1.6);
  backdrop-filter: blur(32px) saturate(1.6);
  border: 1px solid color-mix(in srgb, var(--text) 9%, transparent);
  border-radius: 16px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.15), 0 2px 8px rgba(0, 0, 0, 0.06);
  overflow: hidden;
  animation: modal-in var(--dur) var(--ease);
}
@media (prefers-reduced-transparency: reduce) {
  .app-modal { background: var(--card); }
}
.app-modal.wide { width: min(760px, calc(100vw - 32px)); }
.app-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: 16px 16px 13px 20px;
  flex-shrink: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--text) 7%, transparent);
}
.app-modal-head-text { min-width: 0; }
.app-modal-header h2 {
  margin: 0;
  font-size: var(--fs-md);
  line-height: 1.35;
  font-weight: var(--fw-semibold);
  letter-spacing: -0.01em;
}
.app-modal-header p {
  margin: 3px 0 0;
  font-size: var(--fs-caption);
  line-height: 1.45;
  color: var(--text-3);
}
.app-modal-close {
  display: grid;
  place-items: center;
  width: var(--icon-btn);
  height: var(--icon-btn);
  flex-shrink: 0;
  border: 0;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease), transform var(--dur-fast) var(--ease);
}
.app-modal-close:hover {
  background: var(--surface-2);
  color: var(--text);
}
.app-modal-close:active {
  transform: scale(0.94);
}
.app-modal-close:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.app-modal-body { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.app-modal-footer {
  padding: 11px 18px;
  flex-shrink: 0;
  border-top: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  background: color-mix(in srgb, var(--surface-2) 38%, transparent);
  font-size: var(--fs-caption);
  line-height: 1.45;
  color: var(--text-3);
}
</style>
