import { nextTick, onBeforeUnmount, reactive, type Ref } from 'vue'
import { openPlugin, type ComicPluginHost } from '../services/comicPlugin'
import { bytesToObjectUrl } from '../services/comicPlugin/download'

interface CoverCacheHandle {
  count: () => number
  clearMemory: () => void
}
const activeCoverCaches = new Set<CoverCacheHandle>()

/** 统计当前所有活跃漫画源视图中内存缓存的封面数量 */
export function getComicCoverMemoryCount(): number {
  let total = 0
  for (const h of activeCoverCaches) total += h.count()
  return total
}

/** 释放全部漫画源内存封面缓存 (revokeObjectURL), 下次浏览按需重新加载 */
export function clearAllComicCoverMemory(): void {
  for (const h of activeCoverCaches) h.clearMemory()
}

export interface UseComicCoversOptions {
  /** 预取上限（每批列表追加时入队的首屏封面数） */
  prefetchLimit?: number
  /** 并发拉取协程数 */
  workers?: number
  /** 内存缓存最大封面数，超出按 FIFO 淘汰并 revokeObjectURL */
  maxCached?: number
  /** 限定封面 DOM 查询范围（避免同页多个面板互相观察） */
  container?: () => HTMLElement | null | undefined
}

const MAX_RETRIES = 2

/**
 * 漫画源封面并发拉取与懒加载管理：
 * - 单飞宿主锁 + 统一有界并发池：分页追加时不再中断上一页仍在加载的封面
 * - 可视区域优先（IntersectionObserver 命中插队到队首），单张失败支持重新滚入视图自动重试
 * - 超出上限自动 revokeObjectURL，防止长时间浏览内存无限增长
 */
export function useComicCovers(
  getUuid: () => string,
  options: UseComicCoversOptions = {},
) {
  const prefetchLimit = options.prefetchLimit ?? 12
  const workers = options.workers ?? 4
  const maxCached = options.maxCached ?? 220

  const covers = reactive<Record<string, string>>({})
  const coverOrder: string[] = []
  const coverUrls = new Map<string, string>()
  const coverInFlight = new Set<string>()
  const queuedKeys = new Set<string>()
  const retryCounts = new Map<string, number>()
  const queue: Array<{ key: string; url: string }> = []

  let host: ComicPluginHost | null = null
  let hostPromise: Promise<ComicPluginHost> | null = null
  let hostUuid = ''
  let disposed = false
  let epoch = 0
  let activeWorkers = 0
  let observer: IntersectionObserver | null = null
  let lastSelector = '[data-cover-id]'

  function setCover(key: string, objectUrl: string) {
    if (disposed) {
      URL.revokeObjectURL(objectUrl)
      return
    }
    const existing = covers[key]
    if (existing && existing !== objectUrl) URL.revokeObjectURL(existing)
    covers[key] = objectUrl
    retryCounts.delete(key)
    const idx = coverOrder.indexOf(key)
    if (idx !== -1) coverOrder.splice(idx, 1)
    coverOrder.push(key)
    while (coverOrder.length > maxCached) {
      const oldest = coverOrder.shift()
      if (oldest && covers[oldest]) {
        URL.revokeObjectURL(covers[oldest])
        delete covers[oldest]
      }
    }
  }

  async function ensureHost(): Promise<ComicPluginHost> {
    const targetUuid = getUuid()
    if (host && hostUuid === targetUuid) return host
    if ((host || hostPromise) && hostUuid !== targetUuid) {
      host?.dispose()
      host = null
      hostPromise = null
    }
    if (!hostPromise) {
      hostUuid = targetUuid
      hostPromise = openPlugin(targetUuid).then(created => {
        if (disposed || getUuid() !== targetUuid) {
          created.dispose()
          throw new Error('Comic cover host disposed before ready')
        }
        host = created
        return created
      }).catch(err => {
        if (hostUuid === targetUuid) hostPromise = null
        throw err
      })
    }
    return hostPromise
  }

  function pump() {
    if (disposed) return
    while (activeWorkers < workers && queue.length > 0) {
      const next = queue.shift()!
      queuedKeys.delete(next.key)
      if (covers[next.key] || coverInFlight.has(next.key)) continue
      activeWorkers++
      const myEpoch = epoch
      coverInFlight.add(next.key)
      void (async () => {
        try {
          const h = await ensureHost()
          if (disposed || myEpoch !== epoch) return
          const bytes = await h.callBytes('fetchImageBytes', { url: next.url }, { timeoutMs: 20_000 })
          if (!disposed && myEpoch === epoch && bytes?.length) {
            setCover(next.key, bytesToObjectUrl(bytes, next.url))
          }
        } catch {
          retryCounts.set(next.key, (retryCounts.get(next.key) ?? 0) + 1)
        } finally {
          coverInFlight.delete(next.key)
          activeWorkers--
          pump()
        }
      })()
    }
  }

  function enqueue(key: string, url: string, highPriority = false) {
    if (!key || !url || disposed || covers[key] || coverInFlight.has(key)) return
    if ((retryCounts.get(key) ?? 0) >= MAX_RETRIES) return
    if (queuedKeys.has(key)) {
      if (highPriority) {
        const idx = queue.findIndex(item => item.key === key)
        if (idx > 0) {
          const [item] = queue.splice(idx, 1)
          queue.unshift(item)
        }
      }
      return
    }
    queuedKeys.add(key)
    if (highPriority) queue.unshift({ key, url })
    else queue.push({ key, url })
    pump()
  }

  async function fetchOne(key: string, url: string, timeoutMs = 20_000): Promise<void> {
    if (!url || covers[key] || disposed) return
    const myEpoch = epoch
    const targetUuid = getUuid()
    const h = await ensureHost()
    if (disposed || myEpoch !== epoch || getUuid() !== targetUuid) return
    const bytes = await h.callBytes('fetchImageBytes', { url }, { timeoutMs })
    if (disposed || myEpoch !== epoch || getUuid() !== targetUuid) return
    if (bytes?.length) setCover(key, bytesToObjectUrl(bytes, url))
  }

  function watchSelector(selector: string) {
    lastSelector = selector
    if (typeof IntersectionObserver === 'undefined' || disposed) return
    observer?.disconnect()
    const scope = options.container?.() ?? null
    const root = (scope?.closest('.main') as HTMLElement | null) ?? null
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const key = (entry.target as HTMLElement).dataset.coverId
        const url = key ? coverUrls.get(key) : undefined
        if (!key || !url) continue
        if (covers[key]) {
          observer?.unobserve(entry.target)
          continue
        }
        enqueue(key, url, true)
      }
    }, { root, rootMargin: '420px 0px' })
    void nextTick(() => {
      if (disposed || !observer) return
      const targetScope = options.container?.() ?? document
      targetScope.querySelectorAll<HTMLElement>(lastSelector).forEach(el => {
        const key = el.dataset.coverId
        if (key && !covers[key]) observer?.observe(el)
      })
    })
  }

  async function loadList(
    items: Array<{ key: string; url: string }>,
    selector: string,
  ) {
    let prefetched = 0
    for (const item of items) {
      if (!item.key || !item.url) continue
      coverUrls.set(item.key, item.url)
      if (!covers[item.key] && !coverInFlight.has(item.key) && !queuedKeys.has(item.key) && prefetched < prefetchLimit) {
        enqueue(item.key, item.url, false)
        prefetched++
      }
    }
    watchSelector(selector)
  }

  function cancelPending() {
    epoch++
    queue.length = 0
    queuedKeys.clear()
    retryCounts.clear()
    observer?.disconnect()
  }

  function clearMemory() {
    epoch++
    queue.length = 0
    queuedKeys.clear()
    retryCounts.clear()
    observer?.disconnect()
    for (const url of Object.values(covers)) URL.revokeObjectURL(url)
    for (const key of Object.keys(covers)) delete covers[key]
    coverOrder.length = 0
    coverInFlight.clear()
    // 仍在挂载态（如 KeepAlive 缓存页）时重新建立懒加载观察，切回页面可自动按需补图
    if (!disposed && lastSelector) watchSelector(lastSelector)
  }

  const cacheHandle: CoverCacheHandle = {
    count: () => coverOrder.length,
    clearMemory,
  }
  activeCoverCaches.add(cacheHandle)

  function dispose() {
    disposed = true
    activeCoverCaches.delete(cacheHandle)
    epoch++
    queue.length = 0
    queuedKeys.clear()
    retryCounts.clear()
    observer?.disconnect()
    observer = null
    host?.dispose()
    host = null
    hostPromise = null
    for (const url of Object.values(covers)) URL.revokeObjectURL(url)
    for (const key of Object.keys(covers)) delete covers[key]
    coverOrder.length = 0
    coverUrls.clear()
    coverInFlight.clear()
  }

  onBeforeUnmount(dispose)

  return {
    covers,
    fetchOne,
    loadList,
    cancelPending,
    dispose,
  }
}

export function bindUuidRef(uuidRef: Ref<string>) {
  return () => uuidRef.value
}
