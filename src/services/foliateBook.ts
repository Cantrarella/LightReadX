type BookOpener<T> = (file: File) => Promise<T>

/**
 * Some mobile document providers fail random reads of a selected File. Retry the
 * ZIP directory read against an owned in-memory copy, without repairing or accepting
 * genuinely truncated archives. Keep the normal path lazy for large books.
 */
export async function openBookWithFileFallback<T>(file: File, openBook: BookOpener<T>): Promise<T> {
  try {
    return await openBook(file)
  } catch (error) {
    if (!(error instanceof Error) || !/^(?:End of central directory|Central directory header) not found$/i.test(error.message)) throw error
    const buffer = await file.arrayBuffer()
    if (buffer.byteLength !== file.size) throw error
    const copy = new File([buffer], file.name, { type: file.type, lastModified: file.lastModified })
    return await openBook(copy)
  }
}

const DANGEROUS_URI_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction'])
const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript):/i

/** 剥离 EPUB 章节内联 `<script>`、`on*` 事件属性与 `javascript:` 链接；无风险内容返回 null 保持原样 */
export function sanitizeEpubDocumentText(text: string, mime: string): string | null {
  if (typeof DOMParser === 'undefined') return null
  const isXml = /xml/i.test(mime)
  const parser = new DOMParser()
  let doc = parser.parseFromString(text, isXml ? 'application/xhtml+xml' : 'text/html')
  let serializeAsXml = isXml
  if (isXml && doc.getElementsByTagName('parsererror').length > 0) {
    doc = parser.parseFromString(text, 'text/html')
    serializeAsXml = false
  }
  let dirty = false
  for (const el of Array.from(doc.querySelectorAll('script'))) {
    el.remove()
    dirty = true
  }
  const all = doc.getElementsByTagName('*')
  for (let i = 0; i < all.length; i++) {
    const el = all[i]
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || (DANGEROUS_URI_ATTRS.has(name) && DANGEROUS_URI_RE.test(attr.value))) {
        el.removeAttribute(attr.name)
        dirty = true
      }
    }
  }
  if (!dirty) return null
  if (serializeAsXml && typeof XMLSerializer !== 'undefined') {
    return new XMLSerializer().serializeToString(doc)
  }
  return `<!DOCTYPE html>\n${doc.documentElement?.outerHTML ?? ''}`
}

function wrapBookSectionsForSanitization<T>(book: T): T {
  const sections = (book as { sections?: Array<{ load?: () => Promise<unknown>; unload?: () => void }> })?.sections
  if (!Array.isArray(sections) || typeof DOMParser === 'undefined') return book
  for (const section of sections) {
    if (typeof section?.load !== 'function') continue
    const origLoad = section.load.bind(section)
    const origUnload = typeof section.unload === 'function' ? section.unload.bind(section) : null
    let sanitizedUrl: string | null = null
    section.load = async () => {
      const src = await origLoad()
      if (typeof src !== 'string' || !src.startsWith('blob:')) return src
      try {
        const res = await fetch(src)
        const blob = await res.blob()
        const mime = blob.type || 'application/xhtml+xml'
        if (!/(?:html|xml)/i.test(mime)) return src
        const cleaned = sanitizeEpubDocumentText(await blob.text(), mime)
        if (cleaned == null) return src
        if (sanitizedUrl) URL.revokeObjectURL(sanitizedUrl)
        sanitizedUrl = URL.createObjectURL(new Blob([cleaned], { type: mime }))
        return sanitizedUrl
      } catch {
        return src
      }
    }
    section.unload = () => {
      if (sanitizedUrl) {
        URL.revokeObjectURL(sanitizedUrl)
        sanitizedUrl = null
      }
      origUnload?.()
    }
  }
  return book
}

/** Shared opening path for metadata import and the reader. */
export async function makeFoliateBook(file: File) {
  const { makeBook } = await import('foliate-js/view.js')
  const book = await openBookWithFileFallback(file, makeBook)
  return wrapBookSectionsForSanitization(book)
}
