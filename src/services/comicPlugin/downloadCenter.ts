/**
 * 漫画下载中心: 一张全局任务表, 页面切走 / 重进都还在, 失败和中断都能重试。
 *
 * 之前下载进度只存在详情页组件的局部 reactive 里 —— 一离开那个页面就没了,
 * 用户既看不到进度也不知道下载到底跑没跑完。这里把它做成单例:
 * 任务落 localStorage (只存元信息, 图片字节始终在内存里随任务走),
 * 重启后未完成的任务标成「已中断」, 可以一键重下。
 */
import { computed, reactive } from 'vue'
import {
  cancelDownload, downloadChapterAsCbz, pauseDownload, clearPauseFlag,
  safeFileName, type DownloadPhase,
} from './download'
import { cacheDropTask } from './downloadCache'
import { notifyDownloadDone } from './notify'
import { chapterRequestId, matchesChapterKey, parseAiColorTag, stripSeriesMetaTags } from './normalize'
import { getStorage } from '../../storage'
import { useSettings } from '../../stores/settings'
import { useLibrary } from '../../stores/library'
import type { BookMeta } from '../../storage/types'
import type { ComicChapter } from './types'

export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface DownloadTask {
  id: string
  uuid: string
  comicId: string
  chapterId: string
  /** 原站章节顺序（用于书架合集与阅读器准确排序） */
  chapterOrder?: number
  comicTitle: string
  chapterName: string
  cover?: string
  status: TaskStatus
  phase: DownloadPhase
  loaded: number
  total: number
  error?: string
  bookId?: string
  /** 整章失败自动重试的次数 (超过上限才标 failed) */
  attempts?: number
  /** 绅士漫画 AI 下载选项 (持久化保存, 重启后继续下载不丢失) */
  aiTranslation?: boolean
  aiColorStyle?: string
  aiColorLabel?: string
  /** 切换版本重下时待替换的旧书 ID */
  replaceBookId?: string
  createdAt: number
  updatedAt: number
}

/** 断点缓存键: 全彩与原图严格隔离, 避免切换版本后混打包 */
export function taskCacheKey(task: Pick<DownloadTask, 'id' | 'aiColorStyle'>): string {
  return task.aiColorStyle ? `${task.id}:color:${task.aiColorStyle}` : task.id
}

const STORAGE_KEY = 'lightread.comicDownloads.v1'
/** 同时跑几个章节: 每个任务有自己的插件宿主, 2 个足够, 再多会互相抢带宽 */
const MAX_PARALLEL = 2
/** 整章失败自动重试的总次数 (超过才标 failed, 防止无限重下) */
const MAX_AUTO_RETRIES = 2
/** 单页下载失败的重试次数 (指数退避) */
const PAGE_RETRIES = 3

export const downloadState = reactive({
  tasks: [] as DownloadTask[],
  /** 页面里改任务时用来触发一次落盘 */
  dirty: 0,
})

const running = new Set<string>()
let pumpScheduled = false

/** 读取漫画下载偏好 (并发 / 休息防封), 供下载循环使用 */
function downloadPrefs() {
  try {
    const s = useSettings()
    const cd = s.comicDownload
    return {
      concurrency: Math.min(16, Math.max(1, Number(cd?.concurrency) || 8)),
      rest: !!cd?.rest,
      restEvery: Math.max(1, Number(cd?.restEvery) || 30),
      restFor: Math.max(1, Number(cd?.restFor) || 10),
    }
  } catch {
    return { concurrency: 8, rest: false, restEvery: 30, restFor: 10 }
  }
}

function load(): DownloadTask[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    return raw.filter((t: DownloadTask) => {
      if (!t?.id || seen.has(t.id)) return false
      seen.add(t.id)
      return true
    }).map((t: DownloadTask) => (
      // 上次退出时还在跑/暂停/排队的, 现在肯定已经停了
      t.status === 'running' || t.status === 'queued' || t.status === 'paused'
        ? { ...t, status: 'interrupted' as TaskStatus, error: t.error }
        : t
    ))
  } catch {
    return []
  }
}

let initialized = false
export function initDownloads() {
  if (initialized) return
  initialized = true
  downloadState.tasks = load()
}

const FINISHED_HISTORY_LIMIT = 200

function isUnfinishedStatus(status: TaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'paused' || status === 'interrupted'
}

export function trimTasksForPersist(tasks: DownloadTask[]): DownloadTask[] {
  let finished = 0
  return tasks.filter(t => {
    if (isUnfinishedStatus(t.status)) return true
    if (finished >= FINISHED_HISTORY_LIMIT) return false
    finished++
    return true
  })
}

let saveTimer: number | undefined
function persist() {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    try {
      // 已结束历史只留最近 200 条, 未完成任务全部保留以免重启丢失
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimTasksForPersist(downloadState.tasks)))
    } catch { /* 空间满了不影响运行 */ }
  }, 300)
}

export function taskId(uuid: string, comicId: string, chapter: ComicChapter | string): string {
  const chapterId = typeof chapter === 'string' ? chapter : chapterRequestId(chapter)
  return `${uuid}:${comicId}:${chapterId}`
}

export function findTask(uuid: string, comicId: string, chapter: ComicChapter | string): DownloadTask | undefined {
  const id = taskId(uuid, comicId, chapter)
  return downloadState.tasks.find(t => t.id === id)
}

function isLegacyDownload(book: BookMeta, uuid: string, comicId: string, fileName?: string): boolean {
  return !!fileName && book.source === '漫画源下载'
    && stripSeriesMetaTags(book.description) === `${uuid} · ${comicId}` && book.fileName === fileName
}

export function matchesDownloadedBook(task: DownloadTask, book: BookMeta): boolean {
  if (book.id !== task.bookId) return false
  if (matchesChapterKey(book.description, task.uuid, task.comicId, task.chapterId)) return true
  const fileName = safeFileName(`${task.comicTitle} - ${task.chapterName}.cbz`)
  return isLegacyDownload(book, task.uuid, task.comicId, fileName)
}

/**
 * 在藏书里找这一章已入库的书, 找到就说明不用再下。
 * 主键是 description 里的完整章节 key; 旧版本下载只写了 `uuid · comicId` (没有章节),
 * 所以再用文件名兜底一次, 老记录也能认出来。查库失败不阻断下载。
 */
export async function findDownloadedBook(
  uuid: string,
  comicId: string,
  chapterId: string,
  fileName?: string,
): Promise<BookMeta | undefined> {
  try {
    const books = await (await getStorage()).listBooks()
    const byKey = books.find(b => matchesChapterKey(b.description, uuid, comicId, chapterId))
    if (byKey) return byKey
    return books.find(b => isLegacyDownload(b, uuid, comicId, fileName))
  } catch {
    return undefined
  }
}

export const activeTasks = computed(() => downloadState.tasks.filter(t => t.status === 'queued' || t.status === 'running' || t.status === 'paused'))
export const activeCount = computed(() => activeTasks.value.length)
export const failedTasks = computed(() => downloadState.tasks.filter(t => t.status === 'failed' || t.status === 'interrupted'))
export const finishedTasks = computed(() => downloadState.tasks.filter(t => t.status === 'done'))

/** 队列总进度: 供下载页顶部展示「还剩几章 / 整体进度」 */
export const queueSummary = computed(() => {
  const tasks = downloadState.tasks
  const running = tasks.filter(t => t.status === 'running')
  const queued = tasks.filter(t => t.status === 'queued')
  const paused = tasks.filter(t => t.status === 'paused')
  const done = tasks.filter(t => t.status === 'done')
  const failed = tasks.filter(t => t.status === 'failed' || t.status === 'interrupted')

  // 整体完成度: 已完成章数 / 所有任务章数 (没任务的空队列记 0)
  const total = tasks.length
  const remaining = queued.length + paused.length
  const activeChapter = running.length

  // 当前正在跑的任务里, 页级进度 (取第一个 running 的 loaded/total)
  const cur = running[0]
  const currentLoaded = cur?.loaded ?? 0
  const currentTotal = cur?.total ?? 0

  return {
    total,
    remaining,
    activeChapter,
    done: done.length,
    failed: failed.length,
    currentLoaded,
    currentTotal,
    percent: total ? Math.round((done.length / total) * 100) : 0,
  }
})

function patch(id: string, changes: Partial<DownloadTask>) {
  const task = downloadState.tasks.find(t => t.id === id)
  if (!task) return
  Object.assign(task, changes, { updatedAt: Date.now() })
  downloadState.dirty++
  persist()
}

/**
 * 加入队列。已存在则复用 (失败/中断的会重排)。
 *
 * 先查藏书: 这一章已经入库就直接标 done 并指到已有的书 (skipped = true), 不重复下载。
 * 任务表去重挡不住「清掉下载记录后再下」, 那会在藏书里多出一本同名书。
 * 反过来, 记录标着 done 但书已被删掉时会重新下载, 相当于自愈。
 */
export async function enqueue(input: {
  uuid: string
  comicId: string
  chapter: ComicChapter
  comicTitle: string
  cover?: string
  aiTranslation?: boolean
  aiColorStyle?: string
  aiColorLabel?: string
}): Promise<{ task: DownloadTask; skipped: boolean }> {
  initDownloads()
  const chapterId = chapterRequestId(input.chapter)
  const id = taskId(input.uuid, input.comicId, input.chapter)
  const fileName = safeFileName(`${input.comicTitle} - ${input.chapter.name || chapterId}.cbz`)
  const active = downloadState.tasks.find(t => t.id === id)
  if (active && (active.status === 'queued' || active.status === 'running')) {
    return { task: active, skipped: false }
  }

  const downloaded = await findDownloadedBook(input.uuid, input.comicId, chapterId, fileName)
  // 查库期间，另一次入队或重试可能已接管任务。
  const existing = downloadState.tasks.find(t => t.id === id)
  if (existing && (existing.status === 'queued' || existing.status === 'running')) {
    return { task: existing, skipped: false }
  }

  const wantColor = (input.aiColorStyle ?? '').trim()
  const existingColor = downloaded ? parseAiColorTag(downloaded.description) : ''
  const isDifferentVersion = !!downloaded && wantColor !== existingColor

  const build = (): DownloadTask => ({
    id,
    uuid: input.uuid,
    comicId: input.comicId,
    chapterId,
    chapterOrder: input.chapter.order,
    comicTitle: input.comicTitle,
    chapterName: input.chapter.name || chapterId,
    cover: input.cover,
    aiTranslation: input.aiTranslation,
    aiColorStyle: wantColor || undefined,
    aiColorLabel: wantColor ? (input.aiColorLabel || wantColor) : undefined,
    replaceBookId: isDifferentVersion ? downloaded.id : undefined,
    status: 'queued',
    phase: 'chapter',
    loaded: 0,
    total: 0,
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  })

  if (downloaded && !isDifferentVersion) {
    const task = existing ?? build()
    Object.assign(task, {
      status: 'done' as TaskStatus, phase: 'done' as DownloadPhase,
      bookId: downloaded.id, error: undefined, updatedAt: Date.now(),
    })
    if (!existing) downloadState.tasks.unshift(task)
    persist()
    return { task, skipped: true }
  }

  const task = existing ?? build()
  Object.assign(task, {
    status: 'queued' as TaskStatus, phase: 'chapter' as DownloadPhase,
    loaded: 0, total: 0, error: undefined, bookId: undefined,
    aiTranslation: input.aiTranslation,
    aiColorStyle: wantColor || undefined,
    aiColorLabel: wantColor ? (input.aiColorLabel || wantColor) : undefined,
    replaceBookId: isDifferentVersion ? downloaded?.id : undefined,
    updatedAt: Date.now(),
  })
  if (!existing) downloadState.tasks.unshift(task)
  persist()
  schedule()
  return { task, skipped: false }
}

function schedule() {
  if (pumpScheduled) return
  pumpScheduled = true
  void Promise.resolve().then(() => { pumpScheduled = false; pump() })
}

function pump() {
  while (running.size < MAX_PARALLEL) {
    const next = downloadState.tasks.find(t => t.status === 'queued' && !running.has(t.id))
    if (!next) return
    void run(next)
  }
}

/** 仅在浏览器/WebView 环境下弹应用内提示，避免 Node 单元测试因 i18n/DOM 依赖报错 */
function notifyInAppToast(kind: 'done' | 'failed', task: DownloadTask, reason?: string) {
  if (typeof document === 'undefined') return
  void Promise.all([import('../toast'), import('../../i18n')]).then(([{ toast }, { t }]) => {
    if (kind === 'done') {
      toast(t('downloads.toastComicDone', { title: task.comicTitle }), 'success', 4000)
    } else {
      toast(
        t('downloads.toastFailed', { title: task.comicTitle, chapter: task.chapterName, reason: reason ?? 'unknown' }),
        'error',
        6000,
        { label: t('downloads.retry'), run: () => retry(task.id) },
      )
    }
  }).catch(() => { /* 忽略提示加载失败 */ })
}

async function run(task: DownloadTask) {
  running.add(task.id)
  patch(task.id, { status: 'running', phase: 'chapter', loaded: 0, total: 0, error: undefined })
  try {
    const chapter = {
      id: task.chapterId,
      requestId: task.chapterId,
      name: task.chapterName,
      order: task.chapterOrder,
    } as ComicChapter
    const cacheKey = taskCacheKey(task)
    const result = await downloadChapterAsCbz(task.uuid, task.comicId, chapter, {
      taskGroupKey: task.id,
      cacheKey,
      maxPageRetries: PAGE_RETRIES,
      concurrency: downloadPrefs().concurrency,
      restEvery: downloadPrefs().rest ? downloadPrefs().restEvery : 0,
      restFor: downloadPrefs().rest ? downloadPrefs().restFor * 1000 : 0,
      aiTranslation: task.aiTranslation,
      aiColorStyle: task.aiColorStyle,
      replaceBookId: task.replaceBookId,
      onProgress: progress => patch(task.id, {
        phase: progress.phase,
        loaded: progress.loaded,
        total: progress.total,
        error: progress.message,
      }),
    })
    if (result.ok) {
      const replacedId = task.replaceBookId
      patch(task.id, {
        status: 'done', phase: 'done', error: undefined, attempts: 0,
        bookId: result.bookId, replaceBookId: undefined, loaded: task.total || task.loaded,
      })
      // 完成, 清掉断点缓存
      void cacheDropTask(cacheKey)
      // 原地替换版本（如原图↔全彩）后清掉旧封面缓存，再刷新书库让新封面立即可见
      const lib = useLibrary()
      void (replacedId ? lib.invalidateCover(replacedId).catch(() => {}) : Promise.resolve())
        .then(() => lib.refresh())
        .catch(() => { /* 刷新失败不影响下载完成标记 */ })
      // 完成通知 (同一部漫画全部章节下完时弹一次应用内提示, 避免多章节连环刷屏)
      const stillActive = downloadState.tasks.some(t => t.status === 'queued' || t.status === 'running' || t.status === 'paused')
      const sameComicActive = downloadState.tasks.some(
        t => t.id !== task.id && t.uuid === task.uuid && t.comicId === task.comicId
          && (t.status === 'queued' || t.status === 'running' || t.status === 'paused'),
      )
      if (!sameComicActive) {
        notifyInAppToast('done', task)
      }
      void notifyDownloadDone(
        task.comicTitle,
        stillActive ? task.chapterName : `${task.chapterName} · 全部下载完成`,
      )
    } else if (result.error === 'paused') {
      // 暂停: 保留已下进度, 标 paused, 不重排
      patch(task.id, { status: 'paused', error: undefined })
    } else if (result.error === 'cancelled') {
      patch(task.id, { status: 'cancelled', error: undefined })
      void cacheDropTask(cacheKey)
    } else {
      // 失败: 先自动重试 (指数退避重排), 超过次数才标 failed
      const attempts = (task.attempts ?? 0) + 1
      const errMsg = result.error ?? 'unknown'
      if (attempts <= MAX_AUTO_RETRIES) {
        patch(task.id, { status: 'queued', attempts, error: errMsg })
      } else {
        patch(task.id, { status: 'failed', attempts, error: errMsg })
        notifyInAppToast('failed', task, errMsg)
      }
    }
  } catch (e: any) {
    const attempts = (task.attempts ?? 0) + 1
    const errMsg = e?.message ?? String(e)
    if (attempts <= MAX_AUTO_RETRIES) {
      patch(task.id, { status: 'queued', attempts, error: errMsg })
    } else {
      patch(task.id, { status: 'failed', attempts, error: errMsg })
      notifyInAppToast('failed', task, errMsg)
    }
  } finally {
    running.delete(task.id)
    schedule()
  }
}

export function cancel(id: string) {
  cancelDownload(id)
  const task = downloadState.tasks.find(t => t.id === id)
  if (task && task.status === 'queued') patch(id, { status: 'cancelled' })
  if (task && task.status === 'paused') {
    patch(id, { status: 'cancelled' })
    void cacheDropTask(taskCacheKey(task))
  }
}

/** 暂停一个正在跑的任务 (已下字节保留, 恢复接着下) */
export function pause(id: string) {
  const task = downloadState.tasks.find(t => t.id === id)
  if (!task) return
  if (task.status === 'queued') {
    patch(id, { status: 'paused' })
  } else if (task.status === 'running') {
    pauseDownload(id)
  }
}

export function resume(id: string) {
  const task = downloadState.tasks.find(t => t.id === id)
  if (!task || task.status !== 'paused') return
  clearPauseFlag(id)
  patch(id, { status: 'queued', phase: 'chapter', error: undefined })
  schedule()
}

export function pauseAll() {
  for (const task of downloadState.tasks) {
    if (task.status === 'queued') patch(task.id, { status: 'paused' })
    else if (task.status === 'running') pauseDownload(task.id)
  }
}

export function resumeAll() {
  for (const task of downloadState.tasks) {
    if (task.status === 'paused') {
      clearPauseFlag(task.id)
      patch(task.id, { status: 'queued', phase: 'chapter', error: undefined })
    }
  }
  schedule()
}

export function retry(id: string) {
  const task = downloadState.tasks.find(t => t.id === id)
  if (!task) return
  clearPauseFlag(id)
  patch(id, { status: 'queued', phase: 'chapter', loaded: 0, total: 0, error: undefined, attempts: 0 })
  schedule()
}

export function remove(id: string) {
  const index = downloadState.tasks.findIndex(t => t.id === id)
  if (index < 0) return
  const task = downloadState.tasks[index]
  const status = task.status
  if (status === 'running') cancelDownload(id)
  if (status === 'running' || status === 'paused') clearPauseFlag(id)
  downloadState.tasks.splice(index, 1)
  persist()
  void cacheDropTask(taskCacheKey(task))
}

/**
 * 清掉已结束的记录, 进行中和排队的一律保留。
 * only: 'failed' 只清失败/中断; 'done' 只清已完成; 'all' 全清 (含已取消)。
 * 只动记录, 不动已入库的文件。
 */
/**
 * 清掉已结束的记录, 进行中和排队的一律保留。
 * only: 'failed' 只清失败/中断; 'done' 只清已完成; 'all' 全清 (含已取消)。
 * withFiles: 同时把已完成记录对应的 CBZ 文件从藏书里删掉 (释放空间)。
 * 只动记录, 不动已入库的文件 (除非 withFiles)。
 */
export async function clearFinished(only: 'failed' | 'done' | 'all' = 'all', withFiles = false) {
  const doneToDelete = withFiles
    ? downloadState.tasks.filter(t => t.status === 'done' && t.bookId)
    : []
  const keep: DownloadTask[] = []
  const dropped: DownloadTask[] = []
  for (const t of downloadState.tasks) {
    if (t.status === 'running' || t.status === 'queued' || t.status === 'paused') {
      keep.push(t)
    } else if (only === 'failed' && t.status !== 'failed' && t.status !== 'interrupted') {
      keep.push(t)
    } else if (only === 'done' && t.status !== 'done') {
      keep.push(t)
    } else {
      dropped.push(t)
    }
  }
  downloadState.tasks = keep
  persist()
  for (const t of dropped) {
    if (t.status !== 'done') void cacheDropTask(taskCacheKey(t))
  }

  // 连文件一起删 (在记录清掉之后, 避免 UI 还在引用)
  if (doneToDelete.length) {
    try {
      const storage = await getStorage()
      for (const t of doneToDelete) {
        if (!t.bookId) continue
        try {
          const book = await storage.getBook(t.bookId)
          if (book && matchesDownloadedBook(t, book)) await storage.deleteBook(book.id)
        } catch { /* 单个文件删除失败不影响后续记录 */ }
      }
    } catch { /* 删除文件失败不阻断 */ }
  }
}
