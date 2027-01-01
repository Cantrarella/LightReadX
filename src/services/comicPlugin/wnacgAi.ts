/**
 * 绅士漫画（WNACG）官网成品 AI 翻译与 AI 全彩只读客户端。
 *
 * 复用已安装的绅士漫画插件所保存的域名与登录 Cookie，直接调用官网公开 JSON 接口：
 *   - mtr_status / mtr_result      → 已有译文气泡坐标与简/繁文本
 *   - mcolor_status / mcolor_result → 已有全彩风格与逐页 WebP URL 映射
 * 仅查看他人已生成的成品，不触发任何付费/扣点任务；探测失败静默返回不可用，绝不影响正常阅读。
 */
import { fetchRemote } from '../net'
import * as registry from './registry'

export const WNACG_PLUGIN_UUID = '7166a5fc-b66c-4146-8c40-0f999b592a0a'

export interface WnacgMtrBox {
  x: number
  y: number
  w: number
  h: number
  zs?: string
  zh?: string
  v?: number | boolean
  bg?: string
  c?: string
  skip?: number | boolean
  bubble?: number
  safe?: number[]
  mask?: number[][]
}

export interface WnacgMtrPage {
  path: string
  boxes: WnacgMtrBox[]
}

export interface WnacgColorStyleOption {
  key: string
  label: string
}

export interface WnacgAiStatus {
  aid: string
  hasTranslation: boolean
  hasColor: boolean
  colorStyles: WnacgColorStyleOption[]
}

const STYLE_LABELS: Record<string, string> = {
  default: '厚涂',
  lighting: '光影',
  cel: '赛璐璐',
  anime: '动漫',
  impasto: '厚涂',
  painterly: '厚涂',
  watercolor: '水彩',
  oil: '油画',
}

export function isWnacgPlugin(uuid: string): boolean {
  return uuid === WNACG_PLUGIN_UUID
}

/** 从 chapterId / comicId 提取作品数字 aid（合集漫画优先取章节 aid） */
export function resolveWnacgAid(comicId: string, chapterId: string): string {
  for (const raw of [chapterId, comicId]) {
    const s = String(raw ?? '').trim()
    if (!s) continue
    const m = s.match(/aid-(\d+)/i) || s.match(/^(\d+)$/)
    if (m?.[1]) return m[1]
  }
  return ''
}

/** 对齐官网 mtr.js pageKey：从图片 URL 提取 data/... 相对键并去掉 .wNNN.webp 变体后缀 */
export function wnacgPageKey(src: string): string {
  if (!src) return ''
  try {
    const full = src.startsWith('//') ? `https:${src}` : src
    const pathname = new URL(full, 'https://www.wnacg.com').pathname.replace(/\.w\d+\.webp$/i, '')
    const idx = pathname.indexOf('/data/')
    return idx >= 0 ? pathname.slice(idx + 1) : pathname.replace(/^\/+/, '')
  } catch {
    return ''
  }
}

function readCachedString(uuid: string, key: string): string {
  try {
    const raw = localStorage.getItem(`lrx.comic.cache.${uuid}.${key}`)
    if (raw == null) return ''
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'string' ? parsed.trim() : ''
    } catch {
      return raw.trim()
    }
  } catch {
    return ''
  }
}

export function readWnacgSessionContext(uuid: string): { baseUrl: string; cookie: string; ua: string } {
  const cfg = registry.getPluginConfig(uuid)
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const pickUrl = (...candidates: string[]) => {
    for (const c of candidates) {
      if (c && /^https?:\/\//i.test(c)) return c.replace(/\/+$/, '')
    }
    return 'https://www.wnacg.com'
  }
  const baseUrl = pickUrl(
    readCachedString(uuid, 'wnacg.pin_url.mem'),
    str(cfg['wnacg.login_url_persist']),
    readCachedString(uuid, 'wnacg.anon_url.mem'),
    str(cfg['wnacg.base_url_persist']),
  )
  const cookie = readCachedString(uuid, 'wnacg.cookie.mem') || str(cfg['wnacg.cookie_persist'])
  const ua = readCachedString(uuid, 'wnacg.ua.mem') || str(cfg['wnacg.user_agent'])
  return { baseUrl, cookie, ua }
}

function normalizeUrl(raw: string, baseUrl: string): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (s.startsWith('//')) return `https:${s}`
  try {
    return new URL(s, `${baseUrl}/`).toString()
  } catch {
    return s
  }
}

async function fetchWnacgJson(uuid: string, pathAndQuery: string, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
  const { baseUrl, cookie, ua } = readWnacgSessionContext(uuid)
  const url = `${baseUrl}${pathAndQuery}`
  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    referer: `${baseUrl}/`,
  }
  if (cookie) headers.cookie = cookie
  if (ua) headers['user-agent'] = ua
  try {
    const res = await fetchRemote(url, undefined, {
      method: 'GET',
      headers,
      raw: true,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const data = await res.json()
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function labelForStyle(key: string, stylesMeta: unknown): string {
  if (Array.isArray(stylesMeta)) {
    for (const item of stylesMeta) {
      if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>
        if (String(o.key ?? o.id ?? o.style ?? '') === key) {
          const name = String(o.short ?? o.label ?? o.name ?? '').trim()
          if (name) return name
        }
      }
    }
  }
  return STYLE_LABELS[key] ?? key
}

/** 静默探测当前作品是否已有成品 AI 翻译或 AI 全彩 */
export async function probeWnacgAiStatus(uuid: string, aid: string): Promise<WnacgAiStatus> {
  const empty: WnacgAiStatus = { aid, hasTranslation: false, hasColor: false, colorStyles: [] }
  if (!isWnacgPlugin(uuid) || !aid) return empty

  const [mtr, mcol] = await Promise.all([
    fetchWnacgJson(uuid, `/index.php?ctl=photos&act=mtr_status&aid=${encodeURIComponent(aid)}`, 10_000),
    fetchWnacgJson(uuid, `/index.php?ctl=photos&act=mcolor_status&aid=${encodeURIComponent(aid)}`, 10_000),
  ])

  const hasTranslation = !!(mtr && mtr.ok !== false && mtr.state === 'done')

  const styleKeys: string[] = []
  const pushKey = (k: string) => {
    const clean = k.trim()
    if (clean && !styleKeys.includes(clean)) styleKeys.push(clean)
  }
  if (mcol && mcol.ok !== false) {
    if (Array.isArray(mcol.completed_styles)) {
      for (const s of mcol.completed_styles) pushKey(String(s ?? ''))
    }
    if (mcol.style_states && typeof mcol.style_states === 'object') {
      for (const [sk, raw] of Object.entries(mcol.style_states as Record<string, unknown>)) {
        const st = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
        if (!st) continue
        const cnt = Number(st.colored_pages ?? st.done_pages ?? 0)
        if (st.state === 'done' || cnt > 0) pushKey(sk)
      }
    }
    if (!styleKeys.length && (mcol.state === 'done' || Number(mcol.done_pages ?? 0) > 0)) {
      pushKey(String(mcol.style ?? 'default') || 'default')
    }
  }

  const colorStyles: WnacgColorStyleOption[] = styleKeys.map(key => ({
    key,
    label: labelForStyle(key, mcol?.styles),
  }))

  return {
    aid,
    hasTranslation,
    hasColor: colorStyles.length > 0,
    colorStyles,
  }
}

/** 拉取已有 AI 翻译结果，按 page.path 建索引 */
export async function fetchWnacgTranslation(uuid: string, aid: string): Promise<Record<string, WnacgMtrPage>> {
  const data = await fetchWnacgJson(uuid, `/index.php?ctl=photos&act=mtr_result&aid=${encodeURIComponent(aid)}`, 20_000)
  const map: Record<string, WnacgMtrPage> = {}
  const pages = Array.isArray(data?.pages) ? data.pages : []
  for (const raw of pages) {
    if (!raw || typeof raw !== 'object') continue
    const p = raw as Record<string, unknown>
    const path = typeof p.path === 'string' ? p.path.trim() : ''
    const boxes = Array.isArray(p.boxes) ? (p.boxes as WnacgMtrBox[]) : []
    if (!path || !boxes.length) continue
    map[path] = { path, boxes }
    const norm = wnacgPageKey(path)
    if (norm && norm !== path) map[norm] = { path, boxes }
  }
  return map
}

/** 拉取指定风格的 AI 全彩逐页 WebP 映射（pageKey -> 完整 URL） */
export async function fetchWnacgColorMap(uuid: string, aid: string, style: string): Promise<Record<string, string>> {
  const { baseUrl } = readWnacgSessionContext(uuid)
  const data = await fetchWnacgJson(
    uuid,
    `/index.php?ctl=photos&act=mcolor_result&aid=${encodeURIComponent(aid)}&style=${encodeURIComponent(style || 'default')}`,
    20_000,
  )
  const map: Record<string, string> = {}
  const pages = data?.pages
  if (!pages || typeof pages !== 'object' || Array.isArray(pages)) return map
  for (const [k, raw] of Object.entries(pages as Record<string, unknown>)) {
    const rawUrl = typeof raw === 'string'
      ? raw
      : (raw && typeof raw === 'object' ? String((raw as Record<string, unknown>).url ?? '') : '')
    const url = normalizeUrl(rawUrl, baseUrl)
    if (!url) continue
    map[k] = url
    const norm = wnacgPageKey(k)
    if (norm && norm !== k) map[norm] = url
  }
  return map
}
