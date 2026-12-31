/**
 * 历史 PDF 重排缓存清理器：PDF 流式重排已下线，仅保留 IndexedDB `lightread-derived` 的统计与清空能力，
 * 方便老用户在设置页回收旧版本留下的缓存空间。
 */
const DB_NAME = 'lightread-derived'
const PACKAGES = 'reflow'
const FIGURES = 'reflowFigures'

interface FigureRow {
  data?: Blob
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('indexedDB unavailable'))
        return
      }
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        const pk = db.createObjectStore(PACKAGES, { keyPath: 'key' })
        pk.createIndex('bookId', 'bookId')
        const fg = db.createObjectStore(FIGURES, { keyPath: 'key' })
        fg.createIndex('pkgKey', 'pkgKey')
        fg.createIndex('bookId', 'bookId')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    dbPromise.catch(() => { dbPromise = null })
  }
  return dbPromise
}

const done = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  req.onsuccess = () => resolve(req.result)
  req.onerror = () => reject(req.error)
})

const finished = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve()
  tx.onerror = () => reject(tx.error)
  tx.onabort = () => reject(tx.error)
})

/** 统计全部历史 PDF 重排与图表缓存条目和体积 */
export async function reflowCacheStats(): Promise<{ count: number; bytes: number }> {
  try {
    const db = await openDb()
    const tx = db.transaction([PACKAGES, FIGURES], 'readonly')
    const pkgCount = await done(tx.objectStore(PACKAGES).count())
    let figCount = 0
    let bytes = 0
    await new Promise<void>(resolve => {
      const req = tx.objectStore(FIGURES).openCursor()
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) { resolve(); return }
        figCount++
        bytes += (cursor.value as FigureRow)?.data?.size ?? 0
        cursor.continue()
      }
      req.onerror = () => resolve()
    })
    return { count: pkgCount + figCount, bytes }
  } catch {
    return { count: 0, bytes: 0 }
  }
}

/** 清空全部历史 PDF 重排与图表缓存 */
export async function clearReflowCache(): Promise<void> {
  try {
    const db = await openDb()
    const tx = db.transaction([PACKAGES, FIGURES], 'readwrite')
    tx.objectStore(PACKAGES).clear()
    tx.objectStore(FIGURES).clear()
    await finished(tx)
  } catch (e) {
    console.warn('[pdf-reflow] cache clear', e)
  }
}
