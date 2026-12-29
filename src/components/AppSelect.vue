<script setup lang="ts" generic="T extends string | number | (string | number)[]">
import { computed, nextTick, onBeforeUnmount, ref, useAttrs, useSlots, type VNode } from 'vue'
import AppModal from './AppModal.vue'
import { t } from '../i18n'

defineOptions({ inheritAttrs: false })
interface Option { value: string | number; label: string; description?: string; disabled?: boolean; group?: string }
const props = defineProps<{ modelValue: T; options?: Option[]; multiple?: boolean; disabled?: boolean; title?: string; description?: string; hint?: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: T]; change: [] }>()
const slots = useSlots(), attrs = useAttrs()
const opened = ref(false)
const query = ref('')
const triggerEl = ref<HTMLButtonElement | null>(null)
const popoverEl = ref<HTMLElement | null>(null)
const popoverStyle = ref<Record<string, string>>({})

function textOf(children: unknown): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children)
  return Array.isArray(children) ? children.map(child => textOf(child?.children ?? child)).join('') : ''
}
function collect(nodes: VNode[], group?: string): Option[] {
  return nodes.flatMap(node => {
    if (node.type === 'option') return [{ value: node.props?.value ?? textOf(node.children), label: textOf(node.children).trim(), disabled: node.props?.disabled != null && node.props.disabled !== false, group }]
    return Array.isArray(node.children) ? collect(node.children as VNode[], node.type === 'optgroup' ? String(node.props?.label ?? '') : group) : []
  })
}

const options = computed(() => props.options ?? collect(slots.default?.() ?? []))
const filtered = computed(() => options.value.filter(option => !query.value.trim() || `${option.label} ${option.description ?? ''} ${option.group ?? ''}`.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())))
const isSelected = (value: string | number) => Array.isArray(props.modelValue) ? props.modelValue.includes(value) : props.modelValue === value
const label = computed(() => options.value.filter(option => isSelected(option.value)).map(option => option.label).join(', ') || options.value[0]?.label || t('common.choose'))
const heading = computed(() => props.title || String(attrs['aria-label'] || t('common.choose')))

/** 常规单选短列表使用紧凑的 macOS 风格锚定下拉菜单；长列表/多选/带长说明则用弹窗 */
const useModal = computed(() => Boolean(props.multiple || options.value.length > 12 || props.description || props.hint))

function updatePopoverPos() {
  const el = triggerEl.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const width = Math.max(rect.width, 168)
  const estH = Math.min(options.value.length * 34 + 16, 320)
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
  const spaceBelow = window.innerHeight - rect.bottom - 10
  if (spaceBelow < estH && rect.top > spaceBelow) {
    popoverStyle.value = {
      left: `${left}px`,
      bottom: `${Math.max(8, window.innerHeight - rect.top + 5)}px`,
      minWidth: `${width}px`,
      transformOrigin: 'bottom left',
    }
  } else {
    popoverStyle.value = {
      left: `${left}px`,
      top: `${Math.min(rect.bottom + 5, window.innerHeight - 40)}px`,
      minWidth: `${width}px`,
      transformOrigin: 'top left',
    }
  }
}

function closePopover() {
  opened.value = false
  document.removeEventListener('pointerdown', onOutsidePointerDown, true)
  window.removeEventListener('scroll', closePopover, true)
  window.removeEventListener('resize', closePopover)
  window.removeEventListener('keydown', onPopoverKeydown, true)
}

function onOutsidePointerDown(e: PointerEvent) {
  if (e.target instanceof Node && (popoverEl.value?.contains(e.target) || triggerEl.value?.contains(e.target))) return
  closePopover()
}

function onPopoverKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closePopover()
    triggerEl.value?.focus()
  }
}

async function toggleOpen() {
  if (props.disabled) return
  if (opened.value) {
    if (!useModal.value) closePopover()
    else opened.value = false
    return
  }
  query.value = ''
  if (useModal.value) {
    opened.value = true
    return
  }
  updatePopoverPos()
  opened.value = true
  document.addEventListener('pointerdown', onOutsidePointerDown, true)
  window.addEventListener('scroll', closePopover, true)
  window.addEventListener('resize', closePopover)
  window.addEventListener('keydown', onPopoverKeydown, true)
  await nextTick()
  const active = popoverEl.value?.querySelector<HTMLElement>('.app-pop-option[aria-pressed="true"], .app-pop-option:not(:disabled)')
  active?.focus({ preventScroll: true })
}

onBeforeUnmount(closePopover)

function choose(option: Option) {
  if (option.disabled) return
  const value = props.multiple ? (isSelected(option.value) ? (props.modelValue as (string | number)[]).filter(item => item !== option.value) : [...(Array.isArray(props.modelValue) ? props.modelValue : []), option.value]) : option.value
  if (props.multiple || value !== props.modelValue) { emit('update:modelValue', value as T); emit('change') }
  if (!props.multiple) {
    if (!useModal.value) closePopover()
    else opened.value = false
  }
}

function moveFocus(event: KeyboardEvent, selector: string) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const buttons = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(selector)]
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  event.preventDefault()
  buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
}
</script>

<template>
  <button
    ref="triggerEl"
    v-bind="attrs"
    type="button"
    class="input app-select-trigger"
    :class="{ open: opened }"
    :disabled="disabled"
    :aria-haspopup="useModal ? 'dialog' : 'listbox'"
    :aria-expanded="opened"
    @click="toggleOpen"
  >
    <span>{{ label }}</span>
    <svg class="app-select-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5" /></svg>

    <!-- 桌面短列表: 锚定 Liquid Glass 弹出菜单 -->
    <Teleport to="body">
      <Transition name="menu-pop">
        <div
          v-if="opened && !useModal"
          ref="popoverEl"
          class="app-select-popover"
          :style="popoverStyle"
          role="listbox"
          :aria-label="heading"
          @click.stop
          @keydown="moveFocus($event, '.app-pop-option:not(:disabled)')"
        >
          <template v-for="(option, index) in options" :key="option.value">
            <p v-if="option.group && (index === 0 || options[index - 1].group !== option.group)" class="app-pop-group">{{ option.group }}</p>
            <button
              type="button"
              role="option"
              class="app-pop-option"
              :data-value="option.value"
              :disabled="option.disabled"
              :aria-selected="isSelected(option.value)"
              :aria-pressed="isSelected(option.value)"
              @click="choose(option)"
            >
              <span class="app-pop-check" aria-hidden="true">
                <svg v-if="isSelected(option.value)" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.2 4.2L19 7" /></svg>
              </span>
              <span class="app-pop-label">{{ option.label }}</span>
            </button>
          </template>
        </div>
      </Transition>
    </Teleport>

    <!-- 长列表 / 多选: 精致桌面弹窗 -->
    <AppModal v-if="opened && useModal" :title="heading" :description="description" initial-focus=".app-select-option[aria-pressed='true'], .app-select-option:not(:disabled)" @close="opened = false">
      <div v-if="options.length > 12" class="app-select-search"><input v-model="query" type="search" class="input" :placeholder="t('common.search')" :aria-label="t('common.search')" /></div>
      <div class="app-select-list" role="group" :aria-label="heading" @keydown="moveFocus($event, '.app-select-option:not(:disabled)')">
        <template v-for="(option, index) in filtered" :key="option.value">
          <p v-if="option.group && (index === 0 || filtered[index - 1].group !== option.group)" class="app-select-group">{{ option.group }}</p>
          <button type="button" class="app-select-option" :data-value="option.value" :disabled="option.disabled" :aria-pressed="isSelected(option.value)" @click="choose(option)">
            <span class="app-select-copy"><span class="app-select-name">{{ option.label }}</span><span v-if="option.description" class="app-select-description">{{ option.description }}</span></span>
            <span class="app-select-check" :class="{ multiple }" aria-hidden="true"><svg v-if="isSelected(option.value)" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6" /></svg></span>
          </button>
        </template>
        <p v-if="!filtered.length" class="app-select-group">{{ t('reader.noResults') }}</p>
      </div>
      <template v-if="hint || multiple" #footer><button v-if="multiple" type="button" class="btn btn-primary app-select-done" @click="opened = false">{{ t('common.done') }}</button><span v-else>{{ hint }}</span></template>
    </AppModal>
  </button>
</template>

<style scoped>
.app-select-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  height: var(--control-h);
  min-height: var(--control-h);
  padding: 0 9px 0 11px;
  font-size: var(--fs-sm);
  text-align: left;
  cursor: pointer;
}
.app-select-trigger span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.app-select-chevron {
  flex-shrink: 0;
  color: var(--text-3);
  transition: transform var(--dur-fast) var(--ease);
}
.app-select-trigger.open .app-select-chevron {
  transform: rotate(180deg);
}

/* 桌面锚定 Liquid Glass 弹出菜单 */
.app-select-popover {
  position: fixed;
  z-index: 1400;
  max-width: min(280px, calc(100vw - 16px));
  max-height: min(320px, calc(100vh - 24px));
  overflow-y: auto;
  padding: 5px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--text) 9%, transparent);
  background: color-mix(in srgb, var(--card) 86%, transparent);
  -webkit-backdrop-filter: blur(28px) saturate(1.6);
  backdrop-filter: blur(28px) saturate(1.6);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.14), 0 2px 6px rgba(0, 0, 0, 0.06);
}
@media (prefers-reduced-transparency: reduce) {
  .app-select-popover { background: var(--card); }
}
.app-pop-group {
  margin: 0;
  padding: 6px 10px 4px;
  font-size: var(--fs-caption);
  font-weight: var(--fw-semibold);
  color: var(--text-3);
}
.app-pop-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: var(--control-h);
  padding: 5px 10px 5px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: var(--fw-regular);
  text-align: left;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease), color var(--dur-fast) var(--ease);
}
.app-pop-option:hover:not(:disabled),
.app-pop-option:focus-visible {
  outline: none;
  background: var(--surface-2);
}
.app-pop-option[aria-pressed='true'] {
  background: var(--brand-soft);
  color: var(--brand);
  font-weight: var(--fw-semibold);
}
.app-pop-option:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.app-pop-check {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  color: var(--brand);
}
.app-pop-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 长列表 / 多选弹窗模式 */
.app-select-search {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 10px 12px 6px;
  background: color-mix(in srgb, var(--card) 92%, transparent);
}
.app-select-search input {
  width: 100%;
  height: var(--control-h);
  font-size: var(--fs-sm);
}
.app-select-list { padding: 6px 8px 8px; }
.app-select-group {
  margin: 0;
  padding: 8px 10px 4px;
  color: var(--text-3);
  font-size: var(--fs-caption);
  font-weight: var(--fw-semibold);
}
.app-select-option {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 34px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease), border-color var(--dur-fast) var(--ease);
}
.app-select-option + .app-select-option { margin-top: 2px; }
.app-select-option[aria-pressed='true'] {
  background: var(--brand-soft);
  border-color: color-mix(in srgb, var(--brand) 38%, transparent);
}
.app-select-copy { flex: 1; min-width: 0; }
.app-select-name {
  display: block;
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.app-select-description {
  display: block;
  margin-top: 2px;
  font-size: var(--fs-caption);
  line-height: 1.4;
  color: var(--text-3);
}
.app-select-check {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border: 1.5px solid var(--border-strong);
  border-radius: var(--radius-pill);
}
.app-select-check.multiple { border-radius: var(--radius-sm); }
[aria-pressed='true'] .app-select-check {
  background: var(--brand);
  border-color: var(--brand);
  color: var(--on-brand);
}
.app-select-option:focus-visible { outline: none; box-shadow: var(--ring); }
.app-select-done { width: 100%; }
@media (hover: hover) {
  .app-select-option:not([aria-pressed='true']):hover { background: var(--surface-2); }
}
</style>
