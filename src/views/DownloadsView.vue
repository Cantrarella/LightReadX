<script setup lang="ts">
/**
 * 下载页: 漫画章节下载的全局任务列表。
 * 顶栏保持克制，按分组就近放置清理/重试动作，多话漫画自动归组折叠。
 */
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '../i18n'
import { useLibrary } from '../stores/library'
import AppSelect from '../components/AppSelect.vue'
import { exportBooksToFolder } from '../services/bookExport'
import { readerPath } from '../services/readerRoute'
import { toast } from '../services/toast'
import { askConfirm, deleteConfirmOptions } from '../services/confirm'
import {
  clearFinished, downloadState, failedTasks, finishedTasks, queueSummary,
  initDownloads, matchesDownloadedBook, remove, retry, cancel, pause, resume, pauseAll, resumeAll,
  type DownloadTask,
} from '../services/comicPlugin/downloadCenter'
import { exportBookToPdf, openBookFolder } from '../services/comicPlugin/export'

const router = useRouter()
const library = useLibrary()

onMounted(() => {
  initDownloads()
  void library.refresh()
})

const pendingTasks = computed(() => downloadState.tasks.filter(t => t.status === 'queued'))
const runningTasks = computed(() => downloadState.tasks.filter(t => t.status === 'running'))
const pausedTasks = computed(() => downloadState.tasks.filter(t => t.status === 'paused'))
const activeTasks = computed(() => [...runningTasks.value, ...pendingTasks.value, ...pausedTasks.value])
const failedList = computed(() => failedTasks.value)
const doneList = computed(() => finishedTasks.value)
const totalCount = computed(() => downloadState.tasks.length)
const activeCount = computed(() => activeTasks.value.length)

interface ComicGroup {
  key: string
  comicTitle: string
  tasks: DownloadTask[]
}

function groupByComic(list: DownloadTask[]): ComicGroup[] {
  const map = new Map<string, ComicGroup>()
  for (const task of list) {
    const key = `${task.uuid}::${task.comicId}`
    let g = map.get(key)
    if (!g) {
      g = { key, comicTitle: task.comicTitle, tasks: [] }
      map.set(key, g)
    }
    g.tasks.push(task)
  }
  return [...map.values()]
}

const activeGroups = computed(() => groupByComic(activeTasks.value))
const doneGroups = computed(() => groupByComic(doneList.value))
const expandedGroups = reactive(new Set<string>())

function toggleGroup(groupId: string) {
  if (expandedGroups.has(groupId)) expandedGroups.delete(groupId)
  else expandedGroups.add(groupId)
}

function groupPercent(tasks: DownloadTask[]): number {
  if (!tasks.length) return 0
  const sum = tasks.reduce((acc, task) => acc + percent(task), 0)
  return Math.round(sum / tasks.length)
}

function percent(task: DownloadTask): number {
  if (task.status === 'done') return 100
  if (!task.total) return task.status === 'running' ? 4 : 0
  return Math.min(100, Math.round((task.loaded / task.total) * 100))
}

function statusText(task: DownloadTask): string {
  if (task.status === 'queued') return t('downloads.queued')
  if (task.status === 'paused') return t('downloads.paused')
  if (task.status === 'cancelled') return t('downloads.cancelled')
  if (task.status === 'interrupted') return t('downloads.interrupted')
  if (task.status === 'failed') return task.error || t('downloads.failedLabel')
  if (task.status === 'done') return t('downloads.doneLabel')
  if (task.phase === 'packing' || task.phase === 'importing') return t('comics.packing')
  if (task.phase === 'chapter') return t('downloads.fetching')
  return task.total ? `${task.loaded} / ${task.total}` : t('comics.downloading')
}

function bookOf(task: DownloadTask) {
  return library.books.find(b => matchesDownloadedBook(task, b))
}

function taskCover(task: DownloadTask): string {
  const book = bookOf(task)
  if (book) {
    const url = library.coverUrls[book.id]
    if (url) return url
    if (book.hasCover) void library.ensureCover(book).catch(() => {})
  }
  return ''
}

function openBook(task: DownloadTask) {
  const book = bookOf(task)
  if (book) { void router.push(readerPath(book)); return }
  void router.push('/comics')
}

/** 记录标着已完成, 但书已经被用户从本地漫画删掉了 —— 这时给「重新下载」而不是「打开」 */
function bookMissing(task: DownloadTask): boolean {
  return task.status === 'done' && !library.books.some(b => matchesDownloadedBook(task, b))
}

async function clearOnly(only: 'failed' | 'done' | 'all') {
  if (only === 'all') {
    const ok = await askConfirm(t('downloads.clearAllConfirm'), { confirmLabel: t('downloads.clearAll') })
    if (!ok) return
  } else if (only === 'done') {
    const ok = await askConfirm(t('downloads.clearDoneConfirm', { count: doneList.value.length }), { confirmLabel: t('downloads.clearDone') })
    if (!ok) return
  }
  await clearFinished(only)
  toast(t('downloads.cleared'), 'success')
}

/** 清完成记录 + 连文件一起删 (释放空间) */
async function clearDoneWithFiles() {
  const n = doneList.value.length
  if (!n) return
  const ok = await askConfirm(t('downloads.clearWithFilesConfirm', { count: n }), deleteConfirmOptions(t('downloads.clearWithFilesTitle')))
  if (!ok) return
  await clearFinished('done', true)
  void library.refresh()
  toast(t('downloads.clearedWithFiles'), 'success')
}

function retryAll() {
  for (const task of failedList.value) retry(task.id)
}

function pauseGroup(tasks: DownloadTask[]) {
  for (const task of tasks) {
    if (task.status === 'running' || task.status === 'queued') pause(task.id)
  }
}

function resumeGroup(tasks: DownloadTask[]) {
  for (const task of tasks) {
    if (task.status === 'paused') resume(task.id)
  }
}

// ---- 导出 (CBZ / PDF) ----
const selected = reactive(new Set<string>())
const exporting = reactive(new Set<string>())

/** 可导出的已完成任务: 书还在本地漫画里 */
const exportableDone = computed(() => doneList.value.filter(t => !bookMissing(t)))

const allSelected = computed(() =>
  exportableDone.value.length > 0 && exportableDone.value.every(t => selected.has(t.id)),
)

function toggleSelect(id: string) {
  if (selected.has(id)) selected.delete(id)
  else selected.add(id)
}

function isGroupSelected(tasks: DownloadTask[]): boolean {
  const valid = tasks.filter(t => !bookMissing(t))
  return valid.length > 0 && valid.every(t => selected.has(t.id))
}

function toggleSelectGroup(tasks: DownloadTask[]) {
  const valid = tasks.filter(t => !bookMissing(t))
  if (!valid.length) return
  const allOn = valid.every(t => selected.has(t.id))
  for (const task of valid) {
    if (allOn) selected.delete(task.id)
    else selected.add(task.id)
  }
}

function toggleSelectAll() {
  if (allSelected.value) {
    for (const t of exportableDone.value) selected.delete(t.id)
  } else {
    for (const t of exportableDone.value) selected.add(t.id)
  }
}

function selectedBookIds(): string[] {
  return exportableDone.value.filter(t => selected.has(t.id) && t.bookId).map(t => t.bookId as string)
}

async function exportSingle(task: DownloadTask) {
  if (!task.bookId || exporting.has(task.id)) return
  exporting.add(task.id)
  try {
    const result = await exportBookToPdf(task.bookId, () => { /* 单本进度不单独展示 */ })
    if (result.ok) toast(t('downloads.exportDone'), 'success')
    else if (result.error !== '已取消') toast(`${t('downloads.exportFailed')}: ${result.error}`, 'error')
  } finally {
    exporting.delete(task.id)
  }
}

const exportFormat = ref<'cbz' | 'pdf'>('cbz')
const batchExporting = ref(false)

async function exportSelected() {
  if (batchExporting.value) return
  const ids = selectedBookIds()
  if (!ids.length) { toast(t('downloads.noSelection'), 'info'); return }
  batchExporting.value = true
  try {
    if (exportFormat.value === 'cbz') {
      const seenBookIds = new Set<string>()
      const books = exportableDone.value
        .filter(task => selected.has(task.id) && task.bookId)
        .map(task => library.books.find(b => matchesDownloadedBook(task, b)))
        .filter((b): b is NonNullable<typeof b> => {
          if (!b || seenBookIds.has(b.id)) return false
          seenBookIds.add(b.id)
          return true
        })
      if (!books.length) {
        toast(t('downloads.fileMissing'), 'info')
        return
      }
      const res = await exportBooksToFolder(books)
      if (!res) return
      if (res.failed) {
        toast(t('library.batchExportPartial', { exported: res.exported, failed: res.failed, msg: res.firstError ?? '' }), 'error', 7000)
      } else {
        selected.clear()
        toast(t('library.batchExportDone', { count: res.exported }), 'success')
      }
      return
    }
    let okCount = 0
    for (const task of exportableDone.value) {
      if (!selected.has(task.id) || !task.bookId) continue
      exporting.add(task.id)
      try {
        const result = await exportBookToPdf(task.bookId, () => { /* 批量进度逐本提示 */ })
        if (result.ok) okCount++
        else if (result.error !== '已取消') toast(`${t('downloads.exportFailed')}: ${result.error}`, 'error')
      } finally {
        exporting.delete(task.id)
      }
    }
    if (okCount > 0) {
      selected.clear()
      toast(t('downloads.exportDone'), 'success')
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    toast(t('library.exportFailed', { msg }), 'error', 6000)
  } finally {
    batchExporting.value = false
  }
}

async function openFolder(task: DownloadTask) {
  if (!task.bookId) return
  const result = await openBookFolder(task.bookId)
  if (!result.ok) toast(`${t('downloads.exportFailed')}: ${result.error}`, 'error')
}
</script>

<template>
  <div class="downloads-page">
    <header class="toolbar">
      <div class="heading">
        <h1>{{ t('downloads.title') }}</h1>
        <span v-if="totalCount" class="count">{{ t('downloads.count', { count: totalCount }) }}</span>
      </div>
      <div class="spacer" />
      <div v-if="runningTasks.length || pendingTasks.length || pausedTasks.length" class="toolbar-actions">
        <button v-if="runningTasks.length || pendingTasks.length" class="btn" @click="pauseAll">{{ t('downloads.pauseAll') }}</button>
        <button v-if="pausedTasks.length" class="btn btn-primary" @click="resumeAll">{{ t('downloads.resumeAll') }}</button>
      </div>
    </header>

    <div v-if="!totalCount" class="empty-card">
      <div class="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0 4-4m-4 4-4-4M4 17v3h16v-3"/></svg>
      </div>
      <p class="empty-title">{{ t('downloads.emptyTitle') }}</p>
      <p class="hint">{{ t('downloads.emptyHint') }}</p>
      <div class="empty-actions">
        <button class="btn btn-primary" @click="router.push('/comic-sources')">{{ t('downloads.goComicSources') }}</button>
      </div>
    </div>

    <section v-if="totalCount && queueSummary.remaining" class="queue-summary">
      <div class="queue-head">
        <span class="queue-label">{{ t('downloads.queueSummary', { remaining: queueSummary.remaining, done: queueSummary.done }) }}</span>
        <span class="queue-current">
          <template v-if="queueSummary.currentTotal">{{ queueSummary.currentLoaded }} / {{ queueSummary.currentTotal }} · </template>
          {{ queueSummary.percent }}%
        </span>
      </div>
      <div class="bar-track queue-bar"><div class="bar-fill" :style="{ width: queueSummary.percent + '%' }" /></div>
    </section>

    <!-- 进行中 (同漫画 ≥2 话自动归组折叠) -->
    <section v-if="activeCount" class="group">
      <div class="group-head">
        <h2 class="group-title">{{ t('downloads.groupActive') }} <span class="badge">{{ activeCount }}</span></h2>
      </div>
      <div class="task-list">
        <template v-for="group in activeGroups" :key="`a:${group.key}`">
          <div v-if="group.tasks.length === 1" class="task" :class="{ paused: group.tasks[0].status === 'paused' }">
            <div class="task-main">
              <div class="task-title">
                {{ group.tasks[0].comicTitle }}
                <span class="task-chapter">{{ group.tasks[0].chapterName }}</span>
                <span v-if="group.tasks[0].aiColorStyle" class="task-ai-tag">全彩{{ group.tasks[0].aiColorLabel ? `·${group.tasks[0].aiColorLabel}` : '' }}</span>
                <span v-if="group.tasks[0].aiTranslation" class="task-ai-tag">含译文</span>
              </div>
              <div class="bar-track"><div class="bar-fill" :style="{ width: percent(group.tasks[0]) + '%' }" /></div>
            </div>
            <div class="task-status">{{ statusText(group.tasks[0]) }}</div>
            <div class="task-actions">
              <button v-if="group.tasks[0].status === 'paused'" class="btn btn-sm btn-primary" @click="resume(group.tasks[0].id)">{{ t('downloads.resume') }}</button>
              <button v-else class="btn btn-sm btn-ghost" @click="pause(group.tasks[0].id)">{{ t('downloads.pause') }}</button>
              <button class="btn btn-sm btn-ghost btn-icon" :title="t('comics.cancel')" :aria-label="t('comics.cancel')" @click="cancel(group.tasks[0].id)">
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18 6 6 18M6 6l12 12"/></svg>
              </button>
            </div>
          </div>
          <div v-else class="task-group-card">
            <div class="task task-group-row" role="button" tabindex="0" @click="toggleGroup(`a:${group.key}`)" @keydown.enter.prevent="toggleGroup(`a:${group.key}`)">
              <svg class="chevron" :class="{ open: expandedGroups.has(`a:${group.key}`) }" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/>
              </svg>
              <div class="task-main">
                <div class="task-title">{{ group.comicTitle }}<span class="task-chapter">{{ t('downloads.comicChaptersCount', { count: group.tasks.length }) }}</span></div>
                <div class="bar-track"><div class="bar-fill" :style="{ width: groupPercent(group.tasks) + '%' }" /></div>
              </div>
              <div class="task-status">{{ groupPercent(group.tasks) }}%</div>
              <div class="task-actions" @click.stop>
                <button v-if="group.tasks.some(x => x.status === 'paused')" class="btn btn-sm btn-primary" @click="resumeGroup(group.tasks)">{{ t('downloads.resume') }}</button>
                <button v-if="group.tasks.some(x => x.status === 'running' || x.status === 'queued')" class="btn btn-sm btn-ghost" @click="pauseGroup(group.tasks)">{{ t('downloads.pause') }}</button>
              </div>
            </div>
            <div v-if="expandedGroups.has(`a:${group.key}`)" class="task-sublist">
              <div v-for="task in group.tasks" :key="task.id" class="task task-sub" :class="{ paused: task.status === 'paused' }">
                <div class="task-main">
                  <div class="task-title">
                    {{ task.chapterName }}
                    <span v-if="task.aiColorStyle" class="task-ai-tag">全彩{{ task.aiColorLabel ? `·${task.aiColorLabel}` : '' }}</span>
                    <span v-if="task.aiTranslation" class="task-ai-tag">含译文</span>
                  </div>
                  <div class="bar-track"><div class="bar-fill" :style="{ width: percent(task) + '%' }" /></div>
                </div>
                <div class="task-status">{{ statusText(task) }}</div>
                <div class="task-actions">
                  <button v-if="task.status === 'paused'" class="btn btn-sm btn-primary" @click="resume(task.id)">{{ t('downloads.resume') }}</button>
                  <button v-else class="btn btn-sm btn-ghost" @click="pause(task.id)">{{ t('downloads.pause') }}</button>
                  <button class="btn btn-sm btn-ghost btn-icon" :title="t('comics.cancel')" :aria-label="t('comics.cancel')" @click="cancel(task.id)">
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18 6 6 18M6 6l12 12"/></svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>
    </section>

    <!-- 失败 / 已中断 -->
    <section v-if="failedList.length" class="group">
      <div class="group-head">
        <h2 class="group-title">{{ t('downloads.groupFailed') }} <span class="badge danger">{{ failedList.length }}</span></h2>
        <div class="group-actions">
          <button class="btn btn-sm" @click="retryAll">{{ t('downloads.retryAll') }}</button>
          <button class="btn btn-sm btn-ghost" @click="clearOnly('failed')">{{ t('downloads.clearFailed') }}</button>
        </div>
      </div>
      <div class="task-list">
        <div v-for="task in failedList" :key="task.id" class="task failed">
          <div class="task-main">
            <div class="task-title">
              {{ task.comicTitle }}
              <span class="task-chapter">{{ task.chapterName }}</span>
              <span v-if="task.aiColorStyle" class="task-ai-tag">全彩{{ task.aiColorLabel ? `·${task.aiColorLabel}` : '' }}</span>
              <span v-if="task.aiTranslation" class="task-ai-tag">含译文</span>
            </div>
            <div class="task-reason">{{ statusText(task) }}</div>
          </div>
          <div class="task-actions">
            <button class="btn btn-sm btn-primary" @click="retry(task.id)">{{ t('downloads.retry') }}</button>
            <button class="btn btn-sm btn-ghost btn-icon" :title="t('downloads.remove')" :aria-label="t('downloads.remove')" @click="remove(task.id)">
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- 已完成 (同漫画 ≥2 话自动归组折叠) -->
    <section v-if="doneList.length" class="group">
      <div class="group-head">
        <h2 class="group-title">{{ t('downloads.groupDone') }} <span class="badge">{{ doneList.length }}</span></h2>
        <div class="group-actions">
          <button v-if="exportableDone.length" class="btn btn-sm btn-ghost" @click="toggleSelectAll">{{ t('downloads.selectAll') }}</button>
          <AppSelect v-if="exportableDone.length" v-model="exportFormat" class="export-format-select" :aria-label="t('downloads.exportFormat')">
            <option value="cbz">CBZ</option>
            <option value="pdf">PDF</option>
          </AppSelect>
          <button v-if="exportableDone.length" class="btn btn-sm btn-primary" :disabled="!selectedBookIds().length || batchExporting" @click="exportSelected">
            {{ selectedBookIds().length
              ? t('downloads.exportSelectedCountAs', { format: exportFormat.toUpperCase(), count: selectedBookIds().length })
              : t('downloads.exportSelectedAs', { format: exportFormat.toUpperCase() }) }}
          </button>
          <button class="btn btn-sm" @click="clearOnly('done')">{{ t('downloads.clearDone') }}</button>
          <button class="btn btn-sm btn-danger" @click="clearDoneWithFiles">{{ t('downloads.clearWithFiles') }}</button>
        </div>
      </div>
      <div class="task-list">
        <template v-for="group in doneGroups" :key="`d:${group.key}`">
          <div v-if="group.tasks.length === 1" class="task done">
            <label v-if="!bookMissing(group.tasks[0])" class="task-check" @click.stop>
              <input type="checkbox" :checked="selected.has(group.tasks[0].id)" @change="toggleSelect(group.tasks[0].id)" />
            </label>
            <div class="task-thumb" @click="!bookMissing(group.tasks[0]) && openBook(group.tasks[0])">
              <img v-if="taskCover(group.tasks[0])" :src="taskCover(group.tasks[0])" alt="" loading="lazy" />
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
            </div>
            <div class="task-main">
              <div class="task-title">
                {{ group.tasks[0].comicTitle }}
                <span class="task-chapter">{{ group.tasks[0].chapterName }}</span>
                <span v-if="group.tasks[0].aiColorStyle" class="task-ai-tag">全彩{{ group.tasks[0].aiColorLabel ? `·${group.tasks[0].aiColorLabel}` : '' }}</span>
                <span v-if="group.tasks[0].aiTranslation" class="task-ai-tag">含译文</span>
              </div>
              <div class="task-reason" :class="{ missing: bookMissing(group.tasks[0]) }">
                {{ bookMissing(group.tasks[0]) ? t('downloads.fileMissing') : t('downloads.doneLabel') }}
              </div>
            </div>
            <div class="task-actions">
              <button v-if="bookMissing(group.tasks[0])" class="btn btn-sm btn-primary" @click="retry(group.tasks[0].id)">{{ t('downloads.redownload') }}</button>
              <button v-else class="btn btn-sm" @click="openBook(group.tasks[0])">{{ t('downloads.open') }}</button>
              <button v-if="!bookMissing(group.tasks[0])" class="btn btn-sm btn-ghost" :disabled="exporting.has(group.tasks[0].id)" @click="exportSingle(group.tasks[0])">
                {{ exporting.has(group.tasks[0].id) ? t('downloads.exporting') : t('downloads.exportPdf') }}
              </button>
              <button v-if="!bookMissing(group.tasks[0])" class="btn btn-sm btn-ghost btn-icon" :title="t('downloads.exportFolder')" :aria-label="t('downloads.exportFolder')" @click="openFolder(group.tasks[0])">
                <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
              </button>
              <button class="btn btn-sm btn-ghost btn-icon" :title="t('downloads.remove')" :aria-label="t('downloads.remove')" @click="remove(group.tasks[0].id)">
                <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18 6 6 18M6 6l12 12"/></svg>
              </button>
            </div>
          </div>
          <div v-else class="task-group-card">
            <div class="task task-group-row" role="button" tabindex="0" @click="toggleGroup(`d:${group.key}`)" @keydown.enter.prevent="toggleGroup(`d:${group.key}`)">
              <label class="task-check" @click.stop>
                <input type="checkbox" :checked="isGroupSelected(group.tasks)" @change="toggleSelectGroup(group.tasks)" />
              </label>
              <svg class="chevron" :class="{ open: expandedGroups.has(`d:${group.key}`) }" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 18 6-6-6-6"/>
              </svg>
              <div class="task-thumb">
                <img v-if="taskCover(group.tasks[0])" :src="taskCover(group.tasks[0])" alt="" loading="lazy" />
                <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>
              </div>
              <div class="task-main">
                <div class="task-title">{{ group.comicTitle }}<span class="task-chapter">{{ t('downloads.comicChaptersCount', { count: group.tasks.length }) }}</span></div>
                <div class="task-reason">{{ t('downloads.doneLabel') }}</div>
              </div>
              <div class="task-actions" @click.stop>
                <button v-if="!bookMissing(group.tasks[0])" class="btn btn-sm" @click="openBook(group.tasks[0])">{{ t('downloads.open') }}</button>
              </div>
            </div>
            <div v-if="expandedGroups.has(`d:${group.key}`)" class="task-sublist">
              <div v-for="task in group.tasks" :key="task.id" class="task task-sub done">
                <label v-if="!bookMissing(task)" class="task-check" @click.stop>
                  <input type="checkbox" :checked="selected.has(task.id)" @change="toggleSelect(task.id)" />
                </label>
                <div class="task-main">
                  <div class="task-title">
                    {{ task.chapterName }}
                    <span v-if="task.aiColorStyle" class="task-ai-tag">全彩{{ task.aiColorLabel ? `·${task.aiColorLabel}` : '' }}</span>
                    <span v-if="task.aiTranslation" class="task-ai-tag">含译文</span>
                  </div>
                  <div class="task-reason" :class="{ missing: bookMissing(task) }">
                    {{ bookMissing(task) ? t('downloads.fileMissing') : t('downloads.doneLabel') }}
                  </div>
                </div>
                <div class="task-actions">
                  <button v-if="bookMissing(task)" class="btn btn-sm btn-primary" @click="retry(task.id)">{{ t('downloads.redownload') }}</button>
                  <button v-else class="btn btn-sm" @click="openBook(task)">{{ t('downloads.open') }}</button>
                  <button v-if="!bookMissing(task)" class="btn btn-sm btn-ghost" :disabled="exporting.has(task.id)" @click="exportSingle(task)">
                    {{ exporting.has(task.id) ? t('downloads.exporting') : t('downloads.exportPdf') }}
                  </button>
                  <button v-if="!bookMissing(task)" class="btn btn-sm btn-ghost btn-icon" :title="t('downloads.exportFolder')" :aria-label="t('downloads.exportFolder')" @click="openFolder(task)">
                    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
                  </button>
                  <button class="btn btn-sm btn-ghost btn-icon" :title="t('downloads.remove')" :aria-label="t('downloads.remove')" @click="remove(task.id)">
                    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18 6 6 18M6 6l12 12"/></svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>
    </section>
  </div>
</template>

<style scoped>
.downloads-page {
  min-height: 100%;
  max-width: calc(var(--page-max) + 2 * var(--page-x));
  margin: 0 auto;
  padding: 0 var(--page-x) calc(var(--page-bottom) + var(--lr-safe-bottom));
}
.toolbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin: 0 calc(-1 * var(--page-x)) 18px;
  padding: calc(var(--page-top) + 20px) calc(var(--page-x) + var(--chrome-inset-right)) 12px var(--page-x);
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.4);
  backdrop-filter: blur(24px) saturate(1.4);
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}
@media (prefers-reduced-transparency: reduce) {
  .toolbar { background: var(--bg); }
}
.heading { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.toolbar h1 { font-size: var(--page-title); font-weight: var(--fw-semibold); letter-spacing: -0.01em; white-space: nowrap; }
.count { color: var(--text-3); font-size: var(--fs-small); white-space: nowrap; }
.spacer { flex: 1; }
.toolbar-actions { display: flex; align-items: center; gap: 8px; }

.empty-card {
  display: flex; flex-direction: column; align-items: center; text-align: center;
  max-width: 460px; margin: 48px auto 0; padding: 36px 24px;
  border: 1px solid color-mix(in srgb, var(--text) 6.5%, transparent);
  border-radius: var(--radius-lg);
  background: var(--card);
}
.empty-icon { color: var(--text-3); width: 38px; height: 38px; margin-bottom: 12px; }
.empty-icon svg { width: 100%; height: 100%; }
.empty-title { font-size: var(--fs-subtitle); font-weight: var(--fw-semibold); margin: 0 0 6px; }
.hint { color: var(--text-3); font-size: var(--fs-small); line-height: 1.65; margin: 0; }
.empty-actions { margin-top: 18px; }

.queue-summary {
  margin-bottom: 22px; padding: 14px 16px;
  background: var(--card);
  border: 1px solid color-mix(in srgb, var(--text) 6.5%, transparent);
  border-radius: var(--radius-lg);
}
.queue-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.queue-label { font-size: var(--fs-small); font-weight: var(--fw-semibold); color: var(--text-2); }
.queue-current { font-size: var(--fs-caption); color: var(--text-3); font-variant-numeric: tabular-nums; }
.queue-bar { height: 8px; }

.group { margin-bottom: 26px; }
.group-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 10px; }
.group-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.export-format-select { width: auto; height: var(--control-h-sm); min-height: 0; padding: 0 10px; border-radius: var(--radius-sm); }
.group-title { display: flex; align-items: center; gap: 8px; font-size: var(--fs-body); font-weight: var(--fw-semibold); color: var(--text-2); margin: 0; }
.badge {
  font-size: var(--fs-caption); font-weight: var(--fw-semibold); color: var(--text-3);
  background: var(--surface-2); border-radius: var(--radius-pill); padding: 1px 8px;
}
.badge.danger { color: var(--danger); background: var(--danger-soft); }
.task-ai-tag {
  margin-left: 6px; padding: 1px 6px; border-radius: var(--radius-pill);
  font-size: var(--fs-caption); font-weight: var(--fw-medium);
  color: var(--brand); background: var(--brand-soft); vertical-align: middle;
}

.task-list { display: flex; flex-direction: column; gap: 8px; }
.task {
  display: flex; align-items: center; gap: 12px;
  padding: 11px 14px;
  background: var(--card);
  border: 1px solid color-mix(in srgb, var(--text) 6.5%, transparent);
  border-radius: var(--radius-lg);
  transition: border-color var(--dur-fast) var(--ease), background var(--dur-fast) var(--ease);
}
.task:hover {
  background: color-mix(in srgb, var(--text) 3%, var(--card));
  border-color: color-mix(in srgb, var(--text) 11%, transparent);
}
.task-group-card {
  background: var(--card);
  border: 1px solid color-mix(in srgb, var(--text) 6.5%, transparent);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.task-group-row {
  border: 0; border-radius: 0; cursor: pointer;
}
.task-group-row:hover { background: color-mix(in srgb, var(--surface-2) 55%, var(--card)); }
.chevron {
  flex: none; color: var(--text-3);
  transition: transform var(--dur-fast) var(--ease);
}
.chevron.open { transform: rotate(90deg); }
.task-sublist {
  border-top: 1px solid var(--border);
  background: color-mix(in srgb, var(--surface-2) 35%, var(--card));
}
.task-sub {
  border: 0; border-radius: 0; background: transparent;
  padding: 9px 14px 9px 38px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 60%, transparent);
}
.task-sub:last-child { border-bottom: 0; }
.task-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.task-title { font-size: var(--fs-small); font-weight: var(--fw-semibold); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-chapter { font-weight: var(--fw-regular); color: var(--text-3); font-size: var(--fs-caption); margin-left: 8px; }
.task-reason { font-size: var(--fs-caption); color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task.failed .task-reason, .task-reason.missing { color: var(--danger); }
.task.paused .bar-fill { background: var(--text-3); }
.task-status { font-size: var(--fs-caption); color: var(--text-3); font-variant-numeric: tabular-nums; min-width: 72px; text-align: right; }
.task-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.task-check { display: flex; align-items: center; flex: none; cursor: pointer; }
.task-check input { width: 15px; height: 15px; accent-color: var(--brand); cursor: pointer; }
.task-thumb {
  width: 36px; height: 48px; flex: none;
  border-radius: var(--radius-sm); overflow: hidden;
  background: var(--surface-2); border: 1px solid var(--border);
  display: grid; place-items: center; color: var(--text-3);
  cursor: pointer;
}
.task-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.task-thumb svg { width: 18px; height: 18px; }

.bar-track { height: 6px; border-radius: var(--radius-pill); background: var(--surface-2); overflow: hidden; }
.bar-fill { height: 100%; background: var(--brand); border-radius: var(--radius-pill); transition: width var(--dur) var(--ease); }
</style>
