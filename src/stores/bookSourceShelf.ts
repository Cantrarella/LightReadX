/**
 * 书源追更书架 Store（借鉴 Legado / hectorqin-reader 轻量化追更模式）：
 * - 仅存书籍元数据 + 绑定书源 + 当前章节进度，点击「加入书架」0 等待；
 * - 独立于本地实体「藏书」，不污染本地书库/同步模型；
 * - 支持自动记录续读进度、换源同步更新、按最近阅读排序。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

const STORAGE_KEY = 'lrx-book-source-shelf-v1'

export interface BookSourceShelfItem {
  /** 规范化唯一键：`${name}|${author}` */
  id: string
  name: string
  author: string
  coverUrl?: string
  intro?: string
  lastChapter?: string
  /** 当前绑定的书源 URL 与名称 */
  sourceUrl: string
  sourceName: string
  bookUrl: string
  /** 当前阅读进度（0-based 章节下标） */
  readingIndex: number
  readingChapterName?: string
  totalChapters?: number
  addedAt: number
  lastReadAt: number
}

export function makeShelfBookId(name: string, author?: string): string {
  return `${name.trim()}|${(author ?? '').trim()}`
}

export const useBookSourceShelfStore = defineStore('bookSourceShelf', () => {
  const items = ref<BookSourceShelfItem[]>([])
  const loaded = ref(false)

  function load() {
    if (loaded.value) return
    loaded.value = true
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        items.value = parsed.filter(
          (x): x is BookSourceShelfItem =>
            !!x && typeof x.id === 'string' && typeof x.name === 'string' && typeof x.bookUrl === 'string',
        )
      }
    } catch (err) {
      console.warn('[book-source-shelf] 读取本地书架失败', err)
    }
  }

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items.value))
    } catch (err) {
      console.warn('[book-source-shelf] 持久化失败', err)
    }
  }

  const sortedItems = computed(() =>
    [...items.value].sort((a, b) => (b.lastReadAt || b.addedAt) - (a.lastReadAt || a.addedAt)),
  )

  function findById(id: string): BookSourceShelfItem | undefined {
    return items.value.find(item => item.id === id)
  }

  function has(name: string, author?: string): boolean {
    return !!findById(makeShelfBookId(name, author))
  }

  function addOrUpdate(input: {
    name: string
    author?: string
    coverUrl?: string
    intro?: string
    lastChapter?: string
    sourceUrl: string
    sourceName: string
    bookUrl: string
    readingIndex?: number
    readingChapterName?: string
    totalChapters?: number
  }): BookSourceShelfItem {
    const id = makeShelfBookId(input.name, input.author)
    const now = Date.now()
    const existing = findById(id)
    if (existing) {
      existing.coverUrl = input.coverUrl ?? existing.coverUrl
      existing.intro = input.intro ?? existing.intro
      existing.lastChapter = input.lastChapter ?? existing.lastChapter
      existing.sourceUrl = input.sourceUrl
      existing.sourceName = input.sourceName
      existing.bookUrl = input.bookUrl
      if (typeof input.readingIndex === 'number' && input.readingIndex >= 0) {
        existing.readingIndex = input.readingIndex
      }
      if (input.readingChapterName) existing.readingChapterName = input.readingChapterName
      if (typeof input.totalChapters === 'number' && input.totalChapters > 0) {
        existing.totalChapters = input.totalChapters
      }
      existing.lastReadAt = now
      persist()
      return existing
    }
    const created: BookSourceShelfItem = {
      id,
      name: input.name.trim(),
      author: (input.author ?? '').trim(),
      coverUrl: input.coverUrl,
      intro: input.intro,
      lastChapter: input.lastChapter,
      sourceUrl: input.sourceUrl,
      sourceName: input.sourceName,
      bookUrl: input.bookUrl,
      readingIndex: Math.max(0, input.readingIndex ?? 0),
      readingChapterName: input.readingChapterName,
      totalChapters: input.totalChapters,
      addedAt: now,
      lastReadAt: now,
    }
    items.value.unshift(created)
    persist()
    return created
  }

  function updateProgress(
    name: string,
    author: string | undefined,
    readingIndex: number,
    readingChapterName?: string,
    totalChapters?: number,
  ) {
    const existing = findById(makeShelfBookId(name, author))
    if (!existing) return
    existing.readingIndex = Math.max(0, readingIndex)
    if (readingChapterName) existing.readingChapterName = readingChapterName
    if (typeof totalChapters === 'number' && totalChapters > 0) {
      existing.totalChapters = totalChapters
    }
    existing.lastReadAt = Date.now()
    persist()
  }

  function remove(id: string) {
    const before = items.value.length
    items.value = items.value.filter(item => item.id !== id)
    if (items.value.length !== before) persist()
  }

  function clear() {
    items.value = []
    persist()
  }

  return {
    items,
    sortedItems,
    load,
    findById,
    has,
    addOrUpdate,
    updateProgress,
    remove,
    clear,
  }
})
