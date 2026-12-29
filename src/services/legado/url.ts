/**
 * 书源抓取的纯工具函数（无外部依赖，可单独在 Node 测试）。
 */
import type { BookSource } from './types'

/** 从书源 JSON 字符串解析请求头 */
export function sourceHeaders(source: BookSource): Record<string, string> {
  if (!source.header) return {}
  try {
    const parsed = JSON.parse(source.header)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v != null) out[k] = String(v)
      }
      return out
    }
    return {}
  } catch {
    return {}
  }
}

/** 从 URL 提取 host（如 https://66shuba.com/path → https://66shuba.com） */
export function urlHost(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

/** 相对 URL 转绝对 URL（保留 Legado 末尾的 `,{"method":"POST",...}` 请求选项不被 URL 编码破坏） */
export function resolveUrl(base: string, url: string): string {
  if (!url) return url
  const trimmed = url.trim()
  if (!trimmed) return ''
  // 若末尾带 Legado 请求选项 ,{...}，只对 URL 部分做相对解析，选项原样保留
  const commaIdx = trimmed.indexOf(',{')
  if (commaIdx > 0 && trimmed.endsWith('}')) {
    const urlPart = trimmed.slice(0, commaIdx).trim()
    const optPart = trimmed.slice(commaIdx)
    const resolved = resolveUrl(base, urlPart)
    return resolved ? resolved + optPart : ''
  }
  // 已含协议
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  // 协议相对 //xxx
  if (trimmed.startsWith('//')) {
    const proto = base.startsWith('https') ? 'https:' : 'http:'
    return proto + trimmed
  }
  // 相对路径
  try {
    return new URL(trimmed, base).href
  } catch {
    return trimmed
  }
}

/** Legado 扩展请求描述：`url,{"method":"POST","body":"...","headers":{...},"charset":"gbk"}` */
export interface ParsedLegadoRequest {
  url: string
  method: 'GET' | 'POST'
  body?: string
  headers: Record<string, string>
  charset?: string
  webView?: boolean
}

function tryParseLooseJson(raw: string): Record<string, unknown> | null {
  const s = raw.trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return null
  try {
    const obj = JSON.parse(s)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj as Record<string, unknown> : null
  } catch {
    // 兼容单引号或未加引号键名（如 {method: 'POST', body: 'key=1'}）
    try {
      const normalized = s
        .replace(/([{,]\s*)([A-Za-z_][\w$]*)(\s*:)/g, '$1"$2"$3')
        .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, inner: string) => `"${inner.replace(/"/g, '\\"')}"`)
      const obj = JSON.parse(normalized)
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj as Record<string, unknown> : null
    } catch {
      return null
    }
  }
}

/**
 * 解析 Legado 请求字符串，拆分 URL 与末尾的 `,{"method":"POST",...}` 选项对象。
 * 找不到合法选项对象时原样作为 GET 请求返回。
 */
export function parseLegadoRequestUrl(raw: string): ParsedLegadoRequest {
  const s = raw.trim()
  const commaIdx = s.indexOf(',{')
  if (commaIdx > 0) {
    const urlPart = s.slice(0, commaIdx).trim()
    const optPart = s.slice(commaIdx + 1).trim()
    const opts = tryParseLooseJson(optPart)
    if (opts) {
      const methodRaw = typeof opts.method === 'string' ? opts.method.trim().toUpperCase() : 'GET'
      const method: 'GET' | 'POST' = methodRaw === 'POST' ? 'POST' : 'GET'
      const body = opts.body != null ? String(opts.body) : undefined
      const headers: Record<string, string> = {}
      if (opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers)) {
        for (const [k, v] of Object.entries(opts.headers as Record<string, unknown>)) {
          if (v != null) headers[k] = String(v)
        }
      } else if (typeof opts.headers === 'string') {
        const parsedH = tryParseLooseJson(opts.headers)
        if (parsedH) {
          for (const [k, v] of Object.entries(parsedH)) {
            if (v != null) headers[k] = String(v)
          }
        }
      }
      const charset = typeof opts.charset === 'string' && opts.charset.trim()
        ? opts.charset.trim().toLowerCase()
        : undefined
      const webView = opts.webView === true || opts.webView === 'true'
      return { url: urlPart, method, body, headers, charset, webView }
    }
  }
  return { url: s, method: 'GET', headers: {} }
}

/**
 * 按响应头、请求指定字符集或 HTML `<meta charset>` 智能解码字节流（解决 GBK/GB2312 中文站乱码）。
 */
export function decodeResponseBytes(
  bytes: Uint8Array,
  contentType = '',
  hintCharset?: string,
): string {
  const detectFromHeader = (ct: string): string | null => {
    const m = /charset\s*=\s*["']?([\w-]+)/i.exec(ct)
    return m ? m[1].toLowerCase() : null
  }
  const normalizeCharset = (cs: string): string => {
    if (cs === 'gb2312' || cs === 'gbk' || cs === 'gb_2312' || cs === 'x-gbk') return 'gb18030'
    return cs
  }

  let charset = hintCharset ? normalizeCharset(hintCharset) : detectFromHeader(contentType)
  if (charset) charset = normalizeCharset(charset)

  // 先用检测到的编码或 UTF-8 解码
  const tryDecode = (label: string): string | null => {
    try {
      return new TextDecoder(label).decode(bytes)
    } catch {
      return null
    }
  }

  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    const decoded = tryDecode(charset)
    if (decoded !== null) return decoded
  }

  const utf8 = tryDecode('utf-8') ?? ''
  // 若未明确指定编码，从 HTML 前 2KB 检查 <meta charset="gbk"> 或 content="text/html; charset=gb2312"
  if (!charset) {
    const head = utf8.slice(0, 2048)
    const metaMatch = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head)
    const metaCs = metaMatch ? normalizeCharset(metaMatch[1].toLowerCase()) : null
    if (metaCs && metaCs !== 'utf-8' && metaCs !== 'utf8') {
      const redecoded = tryDecode(metaCs)
      if (redecoded !== null) return redecoded
    }
  }
  return utf8
}

/** 把 Legado CSS 规则转成标准 CSS 选择器（兼容旧单测：仅取首段容器选择器） */
export function legadoCssToSelector(rule: string): string {
  let s = rule.trim()
  if (s.startsWith('@css:')) return s.slice(5)
  // 只取第一个 @ 之前的部分（bookList 通常不含取值指令）
  s = s.split('@')[0]
  s = s.replace(/^class\./, '.').replace(/^id\./, '#').replace(/^tag\./, '')
  s = s.replace(/![\d:]+$/, '')
  return s
}

/** 未知值转字符串（数组拼接） */
export function strVal(v: unknown): string {
  if (v == null) return ''
  if (Array.isArray(v)) return v.map(x => String(x)).join('').trim()
  return String(v).trim()
}
