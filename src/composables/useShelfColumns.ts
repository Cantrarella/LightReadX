import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

export type ShelfDensity = 'compact' | 'normal' | 'large'

const MIN_COL_WIDTH: Record<ShelfDensity, number> = {
  compact: 132,
  normal: 158,
  large: 196,
}

/**
 * 根据书架容器实时宽度与密度档位计算每行列数，
 * 并返回末尾不满行时需要补齐的空书架格数，保证每排玻璃展架完整贯通。
 */
export function useShelfColumns(
  containerRef: Ref<HTMLElement | null | undefined>,
  density: Ref<ShelfDensity>,
  itemCount: Ref<number>,
) {
  const containerWidth = ref(0)
  let observer: ResizeObserver | null = null

  function measure() {
    const el = containerRef.value
    if (el) containerWidth.value = el.clientWidth
  }

  function attach() {
    observer?.disconnect()
    observer = null
    const el = containerRef.value
    if (!el) return
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(entries => {
        const w = entries[0]?.contentRect.width
        if (typeof w === 'number' && w > 0) containerWidth.value = w
      })
      observer.observe(el)
    }
  }

  onMounted(() => {
    attach()
    window.addEventListener('resize', measure, { passive: true })
  })

  watch(containerRef, () => {
    attach()
  })

  onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    window.removeEventListener('resize', measure)
  })

  const cols = computed(() => {
    const minW = MIN_COL_WIDTH[density.value]
    const w = containerWidth.value || (typeof window !== 'undefined' ? Math.max(360, window.innerWidth - 260) : 960)
    return Math.max(2, Math.floor(w / minW))
  })

  const emptySlots = computed(() => {
    const n = itemCount.value
    const c = cols.value
    if (n <= 0 || c <= 1) return 0
    const rem = n % c
    return rem === 0 ? 0 : c - rem
  })

  return { cols, emptySlots }
}
