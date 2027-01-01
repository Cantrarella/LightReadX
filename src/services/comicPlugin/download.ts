/**
 * 漫画章节下载: 插件逐页取图 → fflate 打包 CBZ → 走现有 importFile 入库。
 *
 * 入库后就和手动导入的漫画完全同一条路 (books/<id>.cbz), 阅读进度 / WebDAV 同步 /
 * 封面 / 藏书过滤全部沿用, 不需要另建一套存储。
 */
import { zipSync } from 'fflate'
import { importFile } from '../importer'
import { getStorage } from '../../storage'
import { openPlugin, downloadConcurrency } from './index'
import { chapterDescription, chapterRequestId, normalizeChapter, pageFileName } from './normalize'
import { cacheGetPage, cachePutPage } from './downloadCache'
import { maybeDescrambleJmImage } from './jmDescramble'
import {
  fetchWnacgColorMap,
  fetchWnacgTranslation,
  isWnacgPlugin,
  resolveWnacgAid,
  wnacgPageKey,
  type WnacgMtrPage,
} from './wnacgAi'
import type { ComicChapter, ComicChapterResult } from './types'

export type DownloadPhase = 'chapter' | 'images' | 'packing' | 'importing' | 'done' | 'cancelled' | 'error'

export interface DownloadProgress {
  phase: DownloadPhase
  loaded: number
  total: number
  message?: string
}

export interface DownloadOptions {
  taskGroupKey?: string
  onProgress?: (progress: DownloadProgress) => void
  /** 断点缓存的键前缀 (通常用任务 id); 不传则不做断点续传 */
  cacheKey?: string
  /** 单页下载失败的最大重试次数 (默认 3, 指数退避) */
  maxPageRetries?: number
  /** 单章内并发下载页数 (覆盖插件默认); 不传则用插件声明值 */
  concurrency?: number
  /** 休息/防封: 每下 restEvery 张停 restFor 毫秒; 0 或省略则不休 */
  restEvery?: number
  restFor?: number
  /** 绅士漫画: 附带官网已有 AI 翻译数据 (wnacg-mtr.json) 打包进 CBZ */
  aiTranslation?: boolean
  /** 绅士漫画: 下载指定风格的 AI 全彩图 (如 'default' 厚涂 / 'lighting' 光影) */
  aiColorStyle?: string
  /** 切换版本重下时替换已有旧书 (保留原书阅读进度/合集标记) */
  replaceBookId?: string
}

export interface DownloadResult {
  ok: boolean
  fileName: string
  bookId?: string
  error?: string
}

const activeGroups = new Map<string, Set<string>>()

/** 暂停标志: key -> 是否已请求暂停。取消/暂停共用同一套信号, 插件每张图之前查询 */
const pausedGroups = new Map<string, boolean>()

/** 请求取消正在进行的下载 (插件会在每张图之前查询 runtime.is_task_group_cancelled) */
export function cancelDownload(key: string): void {
  activeGroups.get(key)?.add(key)
}

export function isDownloadCancelled(key: string): boolean {
  return activeGroups.get(key)?.has(key) ?? false
}

/** 请求暂停 (不丢已下字节, 只停住推进; 恢复时接着下) */
export function pauseDownload(key: string): void {
  pausedGroups.set(key, true)
}

export function isDownloadPaused(key: string): boolean {
  return pausedGroups.get(key) ?? false
}

export function clearPauseFlag(key: string): void {
  pausedGroups.delete(key)
}

/** 导出给下载中心: 查重时要算出同一个文件名做兜底匹配 */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim()
  const suffix = cleaned.toLowerCase().endsWith('.cbz') ? cleaned.slice(-4) : ''
  const stem = cleaned.slice(0, suffix ? -suffix.length : undefined)
    .slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
  return stem + suffix || 'comic.cbz'
}

function imageMime(url: string): string {
  const ext = /\.([a-z0-9]+)(?:$|\?)/i.exec(url.split('?')[0])?.[1]?.toLowerCase()
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'avif') return 'image/avif'
  return 'image/jpeg'
}

/** TS 6 的 Uint8Array<ArrayBufferLike> 不能直接当 BlobPart, 先复制成确定的 ArrayBuffer */
function toBlob(bytes: Uint8Array, type: string): Blob {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return new Blob([copy.buffer as ArrayBuffer], { type })
}

let zipWorker: Worker | null = null
let zipSeq = 0
const pendingZipRejects = new Set<(err: Error) => void>()

/** 打包交给 Worker, 大章节也不会把界面卡住; Worker 起不来就退回主线程 */
function packAsync(entries: Array<{ name: string; bytes: Uint8Array }>): Promise<Uint8Array> {
  if (typeof Worker === 'undefined') {
    const map: Record<string, Uint8Array> = {}
    for (const entry of entries) map[entry.name] = entry.bytes
    return Promise.resolve(zipSync(map, { level: 0 }))
  }
  try {
    if (!zipWorker) {
      zipWorker = new Worker(new URL('./zipWorker.ts', import.meta.url), { type: 'module' })
    }
    const worker = zipWorker
    const id = ++zipSeq
    return new Promise((resolve, reject) => {
      const rejectSelf = (err: Error) => {
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        pendingZipRejects.delete(rejectSelf)
        reject(err)
      }
      pendingZipRejects.add(rejectSelf)
      const onMessage = (event: MessageEvent) => {
        if (event.data?.id !== id) return
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        pendingZipRejects.delete(rejectSelf)
        if (event.data.error) reject(new Error(event.data.error))
        else resolve(event.data.zipped as Uint8Array)
      }
      const onError = (event: ErrorEvent) => {
        // Worker 崩溃后销毁并置空，且通知所有正在等待该 Worker 的并发打包任务
        worker.terminate()
        if (zipWorker === worker) zipWorker = null
        const err = event.error instanceof Error ? event.error : new Error(event.message || 'zip worker error')
        for (const fn of [...pendingZipRejects]) fn(err)
      }
      worker.addEventListener('message', onMessage)
      worker.addEventListener('error', onError)
      worker.postMessage({
        id,
        entries: entries.map(e => ({ name: e.name, bytes: e.bytes })),
      }, entries.map(e => e.bytes.buffer as ArrayBuffer))
    })
  } catch {
    const map: Record<string, Uint8Array> = {}
    for (const entry of entries) map[entry.name] = entry.bytes
    return Promise.resolve(zipSync(map, { level: 0 }))
  }
}

/** 指数退避等待: 重试间隔 0.5s / 1s / 2s ... */
function backoff(attempt: number): Promise<void> {
  const ms = Math.min(8000, 500 * 2 ** attempt)
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 下载单章并入库; 返回的 bookId 可直接跳阅读器 */
export async function downloadChapterAsCbz(
  uuid: string,
  comicId: string,
  target: ComicChapter,
  options: DownloadOptions = {},
): Promise<DownloadResult> {
  const key = options.taskGroupKey ?? `${uuid}:${comicId}:${chapterRequestId(target)}`
  const group = new Set<string>()
  activeGroups.set(key, group)
  clearPauseFlag(key)
  const cacheKey = options.cacheKey
  const maxRetries = options.maxPageRetries ?? 3
  const report = (phase: DownloadPhase, loaded = 0, total = 0, message?: string) =>
    options.onProgress?.({ phase, loaded, total, message })

  let host: Awaited<ReturnType<typeof openPlugin>> | undefined
  try {
    host = await openPlugin(uuid, { cancelledGroups: group })
    report('chapter')

    const raw = await host.call<ComicChapterResult>(
      'getChapter',
      { comicId, chapterId: chapterRequestId(target) },
      { timeoutMs: 60_000 },
    )
    const content = normalizeChapter(raw)
    const pages = content.pages
    if (!pages.length) throw new Error('该章节没有图片')

    // 绅士漫画 AI 增强: 按本话 aid 独立拉取全彩图映射与译文数据 (缺页或无成品时静默回退原图)
    let colorMap: Record<string, string> = {}
    let transMap: Record<string, WnacgMtrPage> = {}
    let usedColorCount = 0
    if (isWnacgPlugin(uuid) && (options.aiColorStyle || options.aiTranslation)) {
      const aid = resolveWnacgAid(comicId, chapterRequestId(target))
      if (aid) {
        const [cMap, tMap] = await Promise.all([
          options.aiColorStyle ? fetchWnacgColorMap(uuid, aid, options.aiColorStyle).catch(() => ({})) : Promise.resolve({}),
          options.aiTranslation ? fetchWnacgTranslation(uuid, aid).catch(() => ({})) : Promise.resolve({}),
        ])
        colorMap = cMap
        transMap = tMap
      }
    }
    const targetUrls = pages.map(p => {
      if (options.aiColorStyle) {
        const key = wnacgPageKey(p.url)
        const colored = colorMap[key] || colorMap[p.url]
        if (colored) {
          usedColorCount++
          return colored
        }
      }
      return p.url
    })

    const concurrency = options.concurrency ?? (await downloadConcurrency(host))
    const restEvery = options.restEvery ?? 0
    const restFor = options.restFor ?? 0
    const images: Array<Uint8Array | undefined> = new Array(pages.length)
    let cursor = 0
    let loaded = 0
    let failure: string | undefined

    // 断点续传: 先把上次已落盘的页从 DB 读回来, 无论是否存在并发空洞都完整复用
    if (cacheKey) {
      report('images', 0, pages.length)
      for (let i = 0; i < pages.length; i++) {
        if (group.has(key) || isDownloadPaused(key)) break
        const cached = await cacheGetPage(cacheKey, i)
        if (cached?.length) {
          images[i] = cached
          loaded++
          report('images', loaded, pages.length)
        }
      }
    }

    const worker = async () => {
      while (!group.has(key) && !isDownloadPaused(key) && !failure) {
        const index = cursor++
        if (index >= pages.length) return
        if (images[index]?.length) continue
        // 休息防封: 每下 restEvery 张停一会儿 (在下这张之前检查)
        if (restEvery > 0 && index > 0 && index % restEvery === 0) {
          report('images', loaded, pages.length, `防封休息 ${Math.round(restFor / 1000)}s…`)
          await new Promise<void>(resolve => {
            const started = Date.now()
            const timer = setInterval(() => {
              if (group.has(key) || isDownloadPaused(key) || Date.now() - started >= restFor) {
                clearInterval(timer)
                resolve()
              }
            }, 200)
          })
          if (group.has(key) || isDownloadPaused(key)) return
        }
        let bytes: Uint8Array | undefined
        let lastError: unknown
        const pageUrl = targetUrls[index]
        const origUrl = pages[index].url
        // 单页自动重试 (指数退避), 超过次数才记失败
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          if (group.has(key) || isDownloadPaused(key)) return
          if (attempt > 0) await backoff(attempt - 1)
          try {
            const rawBytes = await host!.callBytes(
              'fetchImageBytes',
              { url: pageUrl, taskGroupKey: key },
              { timeoutMs: 60_000 },
            )
            if (!rawBytes?.length) throw new Error('图片内容为空')
            bytes = await maybeDescrambleJmImage(rawBytes, pageUrl)
            break
          } catch (err) {
            lastError = err
            if (attempt === maxRetries) break
          }
        }
        // AI 全彩单页若遇 403/404 不可达，自动回退该页原图，避免单页缺图拖垮整话下载
        if (!bytes?.length && pageUrl !== origUrl && !group.has(key) && !isDownloadPaused(key)) {
          const msg = String((lastError as Error)?.message ?? lastError ?? '')
          if (/\b(403|404)\b/.test(msg)) {
            try {
              const rawBytes = await host!.callBytes(
                'fetchImageBytes',
                { url: origUrl, taskGroupKey: key },
                { timeoutMs: 60_000 },
              )
              if (rawBytes?.length) {
                bytes = await maybeDescrambleJmImage(rawBytes, origUrl)
                targetUrls[index] = origUrl
                usedColorCount = Math.max(0, usedColorCount - 1)
              }
            } catch { /* 回退仍失败时保留原错误 */ }
          }
        }
        if (bytes?.length) {
          images[index] = bytes
          // 每页成功即落盘, 供断点续传; await 保证暂停/退出时字节已写入 DB
          if (cacheKey) await cachePutPage(cacheKey, index, bytes)
          loaded++
          report('images', loaded, pages.length)
        } else if (!isDownloadPaused(key)) {
          failure = `第 ${index + 1} 页下载失败: ${(lastError as Error)?.message ?? lastError}`
          return
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, pages.length) }, () => worker()))

    const stopped = (): DownloadResult | undefined => {
      const error = group.has(key) ? 'cancelled' : isDownloadPaused(key) ? 'paused' : undefined
      if (!error) return
      report('cancelled', loaded, pages.length, error)
      return { ok: false, fileName: '', error }
    }
    const stoppedBeforePacking = stopped()
    if (stoppedBeforePacking) return stoppedBeforePacking
    if (failure) throw new Error(failure)

    report('packing', pages.length, pages.length)
    const detectImageExt = (b: Uint8Array): string | null => {
      if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
      if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
      if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
        && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x50 && b[11] === 0x56) return 'webp'
      if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif'
      if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70
        && b[8] === 0x61 && b[9] === 0x76 && b[10] === 0x69 && (b[11] === 0x66 || b[11] === 0x73)) return 'avif'
      return null
    }
    const entries: Array<{ name: string; bytes: Uint8Array }> = []
    const mtrByIndex: Record<string, WnacgMtrPage> = {}
    let finalIdx = 0
    for (let i = 0; i < pages.length; i++) {
      const bytes = images[i]
      if (!bytes) continue
      const targetUrl = targetUrls[i]
      const fallbackName = pageFileName(
        { ...pages[i], name: targetUrl !== pages[i].url ? undefined : pages[i].name, url: targetUrl },
        finalIdx,
        pages.length,
      )
      const detectedExt = detectImageExt(bytes)
      const entryName = detectedExt ? fallbackName.replace(/\.[^.]+$/, `.${detectedExt}`) : fallbackName
      entries.push({ name: entryName, bytes })
      const key = wnacgPageKey(pages[i].url)
      const tr = transMap[key] || transMap[pages[i].url]
      if (tr) mtrByIndex[String(finalIdx)] = tr
      finalIdx++
    }
    if (Object.keys(mtrByIndex).length > 0) {
      const jsonBytes = new TextEncoder().encode(JSON.stringify({ version: 1, byIndex: mtrByIndex }))
      entries.push({ name: 'wnacg-mtr.json', bytes: jsonBytes })
    }
    let zipped: Uint8Array
    try {
      zipped = await packAsync(entries)
    } catch (err) {
      const stoppedDuringPacking = stopped()
      if (stoppedDuringPacking) return stoppedDuringPacking
      throw err
    }
    const stoppedAfterPacking = stopped()
    if (stoppedAfterPacking) return stoppedAfterPacking

    const title = (content.title || comicId).trim()
    const chapterName = (content.chapterName || target.name || chapterRequestId(target)).trim()
    const fileName = safeFileName(`${title} - ${chapterName}.cbz`)
    const file = new File([toBlob(zipped, 'application/x-cbz')], fileName, {
      type: 'application/x-cbz',
    })

    report('importing', pages.length, pages.length)
    let desc = chapterDescription(uuid, comicId, chapterRequestId(target), target.order)
    if (options.aiColorStyle && usedColorCount > 0) {
      desc = `${desc} [ai-color:${options.aiColorStyle}]`
    }
    // 原地替换旧书时保留旧书的手动合集 [series:...] 与手动排序 [order:...]，并复用同一 bookId 保留书签/书单/进度
    if (options.replaceBookId) {
      try {
        const storage = await getStorage()
        const prevBook = await storage.getBook(options.replaceBookId)
        if (prevBook?.description) {
          const seriesMatch = prevBook.description.match(/\[series:[^\]]*\]/i)
          if (seriesMatch && !/\[series:/i.test(desc)) desc = `${desc} ${seriesMatch[0]}`
          const orderMatch = prevBook.description.match(/\[order:\d+(?:\.\d+)?\]/i)
          if (orderMatch) {
            desc = desc.replace(/\s*\[order:\d+(?:\.\d+)?\]/gi, '') + ` ${orderMatch[0]}`
          }
        }
      } catch { /* 忽略旧书读取失败 */ }
    }
    const result = await importFile(
      file,
      '漫画源下载',
      {
        title: `${title} - ${chapterName}`,
        author: '',
        description: desc,
      },
      undefined,
      options.replaceBookId ? { replaceBookId: options.replaceBookId } : undefined,
    )
    if (!result.ok) throw new Error(result.error ?? '入库失败')

    report('done', pages.length, pages.length)
    return { ok: true, fileName, bookId: result.bookId }
  } catch (err) {
    const message = (err as Error)?.message ?? String(err)
    report('error', 0, 0, message)
    return { ok: false, fileName: '', error: message }
  } finally {
    host?.dispose()
    activeGroups.delete(key)
    clearPauseFlag(key)
  }
}

/** 把下载好的字节转成可直接给 <img> 用的 Blob URL (在线阅读复用) */
export function bytesToObjectUrl(bytes: Uint8Array, url: string): string {
  return URL.createObjectURL(toBlob(bytes, imageMime(url)))
}
