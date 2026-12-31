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
let measureRaf = 0
/** 缓存每个气泡按当前容器尺寸计算出的最大适配字号，切字号档位时零回流 */
let cachedFitSig = ''
let cachedMaxFs: number[] = []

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
  if (!img) return
  // 无论图片是否已解码完成，先绑定 load 与 ResizeObserver，避免新页解码后漏测
  if (watchedImg !== img) {
    watchedImg?.removeEventListener('load', scheduleMeasure)
    watchedImg = img
    watchedImg.addEventListener('load', scheduleMeasure)
    observer?.disconnect()
    observer?.observe(img)
    observer?.observe(parent)
  }
  if (!img.complete || !img.naturalWidth || !img.naturalHeight) return
  // 使用未受祖先 transform: scale(zoom) 与翻页动画影响的局部布局坐标
  let L = img.offsetLeft
  let T = img.offsetTop
  let W = img.offsetWidth
  let H = img.offsetHeight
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
  const nextL = Math.round(L)
  const nextT = Math.round(T)
  const nextW = Math.round(W)
  const nextH = Math.round(H)
  const cur = boxRect.value
  if (cur.left === nextL && cur.top === nextT && cur.width === nextW && cur.height === nextH) return
  boxRect.value = { left: nextL, top: nextT, width: nextW, height: nextH }
}

function scheduleMeasure() {
  if (measureRaf) return
  measureRaf = requestAnimationFrame(() => {
    measureRaf = 0
    measure()
  })
}

/**
 * 批量写-批量读的 6 步二分查找：整页回流次数从 6N 降为恒定 6 次；
 * 缓存 maxFitFs，仅 scale 档位变化时 0 次回流直接按比例应用。
 */
function fitTextBoxes() {
  const el = rootEl.value
  if (!el) return
  const scale = Math.max(0.7, Math.min(1.15, props.scale ?? 0.92))
  const nodes = Array.from(el.querySelectorAll<HTMLElement>('.mtr-box'))
  if (!nodes.length) return
  const sig = `${boxRect.value.width}x${boxRect.value.height}|${props.lang}|${props.page?.path ?? ''}|${nodes.length}`
  if (cachedFitSig === sig && cachedMaxFs.length === nodes.length) {
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].style.fontSize = `${Math.max(8, cachedMaxFs[i] * scale)}px`
    }
    return
  }

  const items = nodes.map(box => ({
    box,
    inner: box.firstElementChild as HTMLElement | null,
    bw: box.clientWidth,
    bh: box.clientHeight,
    lo: 8,
    hi: Math.min(44, Math.max(box.clientWidth, box.clientHeight)),
  }))

  for (let step = 0; step < 6; step++) {
    // 批量写
    for (const it of items) {
      if (!it.inner || it.bw < 6 || it.bh < 6) continue
      it.box.style.fontSize = `${(it.lo + it.hi) / 2}px`
    }
    // 批量读
    for (const it of items) {
      if (!it.inner || it.bw < 6 || it.bh < 6) continue
      const mid = (it.lo + it.hi) / 2
      if (it.inner.scrollWidth <= it.bw + 1 && it.inner.scrollHeight <= it.bh + 1) {
        it.lo = mid
      } else {
        it.hi = mid
      }
    }
  }

  cachedFitSig = sig
  cachedMaxFs = items.map(it => it.lo)
  for (const it of items) {
    if (!it.inner || it.bw < 6 || it.bh < 6) continue
    it.box.style.fontSize = `${Math.max(8, it.lo * scale)}px`
  }
}

watch([() => props.visible, () => props.page, () => props.lang], () => {
  if (!props.visible) return
  void nextTick(() => {
    measure()
    void nextTick(fitTextBoxes)
  })
})

watch(() => props.scale, () => {
  if (!props.visible) return
  void nextTick(fitTextBoxes)
})

watch(boxRect, () => {
  if (props.visible) void nextTick(fitTextBoxes)
})

onMounted(() => {
  observer = new ResizeObserver(() => scheduleMeasure())
  const parent = rootEl.value?.parentElement
  if (parent) observer.observe(parent)
  measure()
  window.addEventListener('resize', scheduleMeasure)
})

onBeforeUnmount(() => {
  if (measureRaf) cancelAnimationFrame(measureRaf)
  observer?.disconnect()
  observer = null
  watchedImg?.removeEventListener('load', scheduleMeasure)
  watchedImg = null
  window.removeEventListener('resize', scheduleMeasure)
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
