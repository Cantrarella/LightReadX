/**
 * 书源存储 (Pinia store)。
 *
 * 管理 Legado JSON 书源：导入（单文件/批量/远程订阅）、列表。
 *
 * 持久化策略：
 *  - 浏览器 / Tauri 桌面端：优先写入 IndexedDB（无 localStorage 5MB 配额上限），
 *    首次加载自动将旧版 localStorage['lrx-book-sources'] 数据迁移至 IndexedDB 并释放配额；
 *  - 无 IndexedDB 的测试环境（Node 单测）：自动回退 localStorage；
 *  - 写入失败（磁盘满 / 配额超限）时记录 persistError 并弹出错误提示，不再静默丢失。
 */
import { defineStore } from 'pinia'
import type { BookSource } from '../services/legado/types'
import { toast } from '../services/toast.ts'

const STORAGE_KEY = 'lrx-book-sources'
const IDB_NAME = 'lrx-book-sources-db'
const IDB_STORE = 'kv'
const IDB_RECORD_KEY = 'records'

/** 书源记录 */
export interface BookSourceRecord {
  /** 本地唯一 id（由 bookSourceUrl 或随机生成） */
  id: string
  /** 完整书源 JSON */
  source: BookSource
  /** 是否启用 */
  enabled: boolean
  /** 导入时间 */
  addedAt: number
}

interface BookSourceState {
  /** 全部书源记录 */
  records: BookSourceRecord[]
  /** 是否已完成初始加载 */
  loaded: boolean
  /** 最近一次持久化失败原因（正常时为 null） */
  persistError: string | null
}

function hasIndexedDB(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null
}

function openBookSourceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('打开书源数据库失败'))
  })
}

async function readFromIndexedDB(): Promise<BookSourceRecord[] | null> {
  const db = await openBookSourceDb()
  try {
    return await new Promise<BookSourceRecord[] | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(IDB_RECORD_KEY)
      req.onsuccess = () => {
        const val = req.result
        resolve(Array.isArray(val) ? (val as BookSourceRecord[]) : null)
      }
      req.onerror = () => reject(req.error ?? new Error('读取书源数据库失败'))
    })
  } finally {
    db.close()
  }
}

async function writeToIndexedDB(records: BookSourceRecord[]): Promise<void> {
  // 剥离 Vue/Pinia Proxy，避免 structuredClone 抛出 DataCloneError
  const plain: BookSourceRecord[] = JSON.parse(JSON.stringify(records))
  const db = await openBookSourceDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(plain, IDB_RECORD_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('写入书源数据库失败'))
      tx.onabort = () => reject(tx.error ?? new Error('书源数据库事务被中止'))
    })
  } finally {
    db.close()
  }
}

function loadFromLocalStorage(): BookSourceRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 串行化 IndexedDB 写入，防止高频导入/切换开关时旧事务覆盖新状态 */
let idbWriteQueue: Promise<void> = Promise.resolve()
/** 内存变更计数，防止异步 load 晚于用户写操作到达而覆盖最新数据 */
let mutationSeq = 0

function reportPersistError(err: unknown): string {
  const isQuota = err instanceof Error && /QuotaExceeded|quota/i.test(`${err.name} ${err.message}`)
  const msg = isQuota
    ? '书源保存失败：本地存储空间不足，请精简书源或清理缓存后重试'
    : '书源保存失败：写入本地存储出错，请检查磁盘空间后重试'
  console.warn('[book-source] 持久化失败', err)
  if (typeof window !== 'undefined') {
    toast(msg, 'error', 4200)
  }
  return msg
}

function persistRecords(
  records: BookSourceRecord[],
  onError: (msg: string | null) => void,
): void {
  mutationSeq++
  if (hasIndexedDB()) {
    const snapshot: BookSourceRecord[] = JSON.parse(JSON.stringify(records))
    idbWriteQueue = idbWriteQueue
      .then(() => writeToIndexedDB(snapshot))
      .then(() => {
        onError(null)
      })
      .catch(err => {
        onError(reportPersistError(err))
      })
    return
  }

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records))
    onError(null)
  } catch (err) {
    onError(reportPersistError(err))
  }
}

/** 由书源生成稳定 id（优先 bookSourceUrl，重复时加序号） */
function sourceId(source: BookSource, existing: BookSourceRecord[]): string {
  const base = source.bookSourceUrl || source.bookSourceName || 'unknown'
  let id = base
  let i = 2
  while (existing.some(r => r.id === id)) {
    id = `${base}#${i++}`
  }
  return id
}

export const useBookSourceStore = defineStore('bookSources', {
  state: (): BookSourceState => ({
    records: [],
    loaded: false,
    persistError: null,
  }),

  getters: {
    /** 启用的书源 */
    enabledSources(state): BookSourceRecord[] {
      return state.records.filter(r => r.enabled)
    },
    /** 书源总数 */
    count(state): number {
      return state.records.length
    },
  },

  actions: {
    /** 从持久化层加载书源（幂等；浏览器/桌面端自动水合 IndexedDB 并迁移旧 localStorage） */
    load(): Promise<void> {
      if (this.loaded) return Promise.resolve()
      this.loaded = true

      // 先同步读一次旧 localStorage 作为首帧兜底（Node 单测或首次迁移前均即时可用）
      const legacy = loadFromLocalStorage()
      if (legacy.length > 0 && this.records.length === 0) {
        this.records = legacy
      }

      if (!hasIndexedDB()) return Promise.resolve()

      const seqAtStart = mutationSeq
      return readFromIndexedDB()
        .then(async idbRecords => {
          // 若异步读取期间发生了新的写操作，则以内存最新状态为准，不再回滚
          if (mutationSeq !== seqAtStart) return
          if (idbRecords !== null) {
            this.records = idbRecords
            // 若旧 localStorage 仍有残留，清理以释放 5MB 配额
            if (legacy.length > 0) {
              try { localStorage.removeItem(STORAGE_KEY) } catch { /* 忽略 */ }
            }
          } else if (legacy.length > 0) {
            // 一次性自动迁移旧 localStorage 数据至 IndexedDB
            await writeToIndexedDB(legacy)
            try { localStorage.removeItem(STORAGE_KEY) } catch { /* 忽略 */ }
          }
        })
        .catch(err => {
          console.warn('[book-source] IndexedDB 读取失败，保留当前内存数据', err)
        })
    },

    /**
     * 导入书源。支持：
     *  - 单个书源对象
     *  - 书源数组
     *  - 带 bookSourceUrl 的旧格式（自动规范化）
     * @returns 导入数量
     */
    importSources(input: unknown): number {
      const list: BookSource[] = []
      if (Array.isArray(input)) {
        for (const item of input) {
          if (item && typeof item === 'object' && (item as BookSource).bookSourceUrl) {
            list.push(item as BookSource)
          }
        }
      } else if (input && typeof input === 'object' && (input as BookSource).bookSourceUrl) {
        list.push(input as BookSource)
      }

      if (list.length === 0) return 0

      let added = 0
      for (const source of list) {
        // 去重：同 bookSourceUrl 且同名则跳过
        const dup = this.records.some(
          r => r.source.bookSourceUrl === source.bookSourceUrl && r.source.bookSourceName === source.bookSourceName,
        )
        if (dup) continue
        this.records.push({
          id: sourceId(source, this.records),
          source,
          enabled: source.enabled ?? true,
          addedAt: Date.now(),
        })
        added++
      }
      if (added > 0) {
        persistRecords(this.records, msg => { this.persistError = msg })
      }
      return added
    },

    /** 清空所有书源 */
    clearAll() {
      this.records = []
      persistRecords(this.records, msg => { this.persistError = msg })
    },

    /** 删除单个书源（按本地 id） */
    removeSource(id: string) {
      const before = this.records.length
      this.records = this.records.filter(r => r.id !== id)
      if (this.records.length !== before) {
        persistRecords(this.records, msg => { this.persistError = msg })
      }
    },

    /** 批量删除书源（按本地 id 集合），返回删除数量 */
    removeSources(ids: Iterable<string>): number {
      const set = new Set(ids)
      const before = this.records.length
      this.records = this.records.filter(r => !set.has(r.id))
      const removed = before - this.records.length
      if (removed > 0) {
        persistRecords(this.records, msg => { this.persistError = msg })
      }
      return removed
    },

    /** 启用 / 停用单个书源 */
    setEnabled(id: string, enabled: boolean) {
      const rec = this.records.find(r => r.id === id)
      if (!rec || rec.enabled === enabled) return
      rec.enabled = enabled
      persistRecords(this.records, msg => { this.persistError = msg })
    },

    /** 切换单个书源启用状态，返回新状态 */
    toggleEnabled(id: string): boolean {
      const rec = this.records.find(r => r.id === id)
      if (!rec) return false
      rec.enabled = !rec.enabled
      persistRecords(this.records, msg => { this.persistError = msg })
      return rec.enabled
    },

    /** 导出全部书源为 JSON 文本（供备份/分享） */
    exportSources(): string {
      const list = this.records.map(r => ({ ...r.source, enabled: r.enabled }))
      return JSON.stringify(list, null, 2)
    },
  },
})

/** 解析 JSON 文本为书源（自动识别单个/数组/带 data 字段的订阅包） */
export function parseBookSourceJson(text: string): unknown {
  const parsed = JSON.parse(text)
  // 订阅包常见格式：{ data: [...] } 或直接数组
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.data)) return obj.data
    if (Array.isArray(obj.bookSources)) return obj.bookSources
    if (Array.isArray(obj.sources)) return obj.sources
  }
  return parsed
}
