<script setup lang="ts">
/**
 * 漫画 AI 翻译气泡叠加层：贴合父容器内的漫画 <img> 实际渲染矩形，
 * 用 SVG 多边形遮盖原字区域并渲染自适应字号的简/繁译文（支持横排与竖排）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { WnacgMtrBox, WnacgMtrPage } from '../services/comicPlugin/wnacgAi'

const props = defineProps<{
  page?: WnacgMtrPage
  lang: 'sc' | 'tw'
  visible: boolean
  scale?: number
}>()

const rootEl = ref<HTMLElement | null>(null)
const boxRect = ref({ left: 0, top: 0, width: 0, height: 0 })
let observer: ResizeObserver | null = null
let watchedImg: HTMLImageElement | null = null

interface RenderedBubble {
  key: number
  text: string
  vertical: boolean
  bg: string
  color: string
  maskPath: string
  x: number
  y: number
  w: number
  h: number
  fontSize: number
}

function isDarkColor(color: string): boolean {
  const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (!m) return false
  const hex = m[1].length === 3
    ? m[1].split('').map(c => c + c).join('')
    : m[1]
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  return (0.299 * r + 0.587 * g + 0.114 * b) < 128
}

function buildMaskPath(b: WnacgMtrBox, W: number, H: number): string {
  if (!Array.isArray(b.mask) || !b.mask.length) return ''
  return b.mask
    .filter(p => Array.isArray(p) && p.length >= 6 && p.length % 2 === 0 && p.every(n => n >= 0 && n <= 1))
    .map(p => 'M' + p.map((n, j) => Math.round(n * (j % 2 ? H : W) * 100) / 100).join(' ') + 'Z')
    .join('')
}

function estimateFontSize(text: string, w: number, h: number): number {
  const len = Math.max(1, text.replace(/\s+/g, '').length)
  const area = Math.max(1, w * h)
  const raw = Math.sqrt((area * 0.85) / len)
  return Math.max(10, Math.min(44, Math.min(raw, Math.min(w, h) * 0.92)))
}

const bubbles = computed<RenderedBubble[]>(() => {
  if (!props.visible || !props.page?.boxes?.length) return []
  const { width: W, height: H } = boxRect.value
  if (W < 8 || H < 8) return []
  const out: RenderedBubble[] = []
  props.page.boxes.forEach((b, idx) => {
    if (b.skip) return
    const text = (props.lang === 'sc' ? (b.zs || b.zh) : (b.zh || b.zs))?.trim() ?? ''
    if (!text) return
    let x = b.x * W
    let y = b.y * H
    let w = b.w * W
    let h = b.h * H
    if (!(w > 2 && h > 2)) return
    if (Array.isArray(b.safe) && b.safe.length === 4) {
      const [l, t, r, d] = b.safe
      const sx = Math.max(x, l * W)
      const sy = Math.max(y, t * H)
      const sw = Math.min(x + w, r * W) - sx
      const sh = Math.min(y + h, d * H) - sy
      if (sw >= w * 0.5 && sh >= h * 0.5) {
        x = sx; y = sy; w = sw; h = sh
      }
    }
    const bg = (b.bg || '#ffffff').trim()
    const color = (b.c || (isDarkColor(bg) ? '#f5f5f5' : '#111111')).trim()
    const vertical = b.v === undefined ? (h > w * 1.35) : Boolean(b.v)
    out.push({
      key: idx,
      text,
      vertical,
      bg,
      color,
      maskPath: buildMaskPath(b, W, H),
      x,
      y,
      w,
      h,
      fontSize: estimateFontSize(text, w, h),
    })
  })
  return out
})

function measure() {
  const parent = rootEl.value?.parentElement
  if (!parent) return
  const img = parent.querySelector('img')
  if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return
  if (watchedImg !== img) {
    watchedImg?.removeEventListener('load', measure)
    watchedImg = img
    watchedImg.addEventListener('load', measure)
    observer?.disconnect()
    observer?.observe(img)
    observer?.observe(parent)
  }
  const ir = img.getBoundingClientRect()
  const pr = parent.getBoundingClientRect()
  let L = ir.left - pr.left - parent.clientLeft + parent.scrollLeft
  let T = ir.top - pr.top - parent.clientTop + parent.scrollTop
  let W = ir.width
  let H = ir.height
  if (!W || !H) return
  const fit = getComputedStyle(img).objectFit
  if (fit === 'contain' || fit === 'scale-down') {
    let k = Math.min(W / img.naturalWidth, H / img.naturalHeight)
    if (fit === 'scale-down') k = Math.min(k, 1)
    const cw = img.naturalWidth * k
    const ch = img.naturalHeight * k
    L += (W - cw) / 2
    T += (H - ch) / 2
    W = cw
    H = ch
  }
  boxRect.value = { left: Math.round(L), top: Math.round(T), width: Math.round(W), height: Math.round(H) }
}

/**
 * 二分查找每个气泡可完整容纳的最大字号 maxFitFs，再按用户档位（小/中/大）单调缩放，
 * 避免大字号折行后触发过度缩字导致「选大反而更小」。
 */
function fitTextBoxes() {
  const el = rootEl.value
  if (!el) return
  const scale = Math.max(0.7, Math.min(1.15, props.scale ?? 0.92))
  const nodes = el.querySelectorAll<HTMLElement>('.mtr-box')
  nodes.forEach(box => {
    const inner = box.firstElementChild as HTMLElement | null
    if (!inner) return
    const bw = box.clientWidth
    const bh = box.clientHeight
    if (bw < 6 || bh < 6) return
    let lo = 8
    let hi = Math.min(44, Math.max(bw, bh))
    for (let step = 0; step < 6; step++) {
      const mid = (lo + hi) / 2
      box.style.fontSize = `${mid}px`
      if (inner.scrollWidth <= bw + 1 && inner.scrollHeight <= bh + 1) {
        lo = mid
      } else {
        hi = mid
      }
    }
    box.style.fontSize = `${Math.max(8, lo * scale)}px`
  })
}

watch([() => props.visible, () => props.page, () => props.lang, () => props.scale], () => {
  if (!props.visible) return
  void nextTick(() => {
    measure()
    void nextTick(fitTextBoxes)
  })
})

watch(boxRect, () => {
  if (props.visible) void nextTick(fitTextBoxes)
})

onMounted(() => {
  observer = new ResizeObserver(() => measure())
  const parent = rootEl.value?.parentElement
  if (parent) observer.observe(parent)
  measure()
  window.addEventListener('resize', measure)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
  watchedImg?.removeEventListener('load', measure)
  watchedImg = null
  window.removeEventListener('resize', measure)
})
</script>

<template>
  <div
    v-if="visible && page"
    ref="rootEl"
    class="mtr-overlay"
    :style="{
      left: `${boxRect.left}px`,
      top: `${boxRect.top}px`,
      width: `${boxRect.width}px`,
      height: `${boxRect.height}px`,
    }"
    aria-hidden="true"
  >
    <svg
      v-if="boxRect.width > 0 && boxRect.height > 0"
      class="mtr-masks"
      :width="boxRect.width"
      :height="boxRect.height"
    >
      <path
        v-for="b in bubbles"
        :key="`m-${b.key}`"
        v-show="b.maskPath"
        :d="b.maskPath"
        :fill="b.bg"
      />
    </svg>
    <template v-for="b in bubbles" :key="b.key">
      <div
        v-if="!b.maskPath"
        class="mtr-back"
        :style="{
          left: `${b.x}px`,
          top: `${b.y}px`,
          width: `${b.w}px`,
          height: `${b.h}px`,
          background: b.bg,
          borderRadius: `${Math.min(8, b.w / 6, b.h / 6)}px`,
        }"
      />
      <div
        class="mtr-box"
        :class="{ vertical: b.vertical }"
        :data-base-fs="b.fontSize"
        :style="{
          left: `${b.x}px`,
          top: `${b.y}px`,
          width: `${b.w}px`,
          height: `${b.h}px`,
          color: b.color,
          fontSize: `${b.fontSize}px`,
        }"
      >
        <span class="mtr-text">{{ b.text }}</span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.mtr-overlay {
  position: absolute;
  pointer-events: none;
  overflow: hidden;
  z-index: 3;
}
.mtr-masks {
  position: absolute;
  inset: 0;
  display: block;
}
.mtr-back {
  position: absolute;
}
.mtr-box {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  line-height: 1.2;
  font-weight: 500;
  padding: 1px;
  overflow: hidden;
  word-break: break-word;
}
.mtr-box.vertical {
  writing-mode: vertical-rl;
  text-orientation: upright;
  line-height: 1.15;
}
.mtr-text {
  display: inline-block;
  max-width: 100%;
  max-height: 100%;
}
</style>
