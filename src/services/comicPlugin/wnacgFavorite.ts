/**
 * 绅士漫画（WNACG）云端收藏直连工作流。
 *
 * 解决上游插件 breeze-plugin-shen-shi-man-hua@0.1.8 的两个问题：
 * 1. 上游 `startFavoriteAction` 会先 GET `/users-addfav-id-{aid}.html` 来抓 `<select name="favc_id">`，
 *    连续收藏时网站服务端/会话可能直接把第二本自动写入上一个书架且不再返回 `<select>`，
 *    导致插件落入 `eG()` 顺序爬取全部收藏分页（30+ 页），右上角按钮一直转圈直到 30s 超时且不弹选夹窗。
 * 2. 上游 `removeAll` 同样调用 `eG()` 爬完所有收藏分页才删除，收藏量多时必然超时。
 *
 * 本模块直接从 `/users-users_fav.html` 解析书架列表（并短期缓存，无任何收藏副作用），
 * 选定后直接 POST `/users-save_fav-id-{aid}.html`；取消收藏时逐页查找并在命中该 `aid` 后立即停止。
 */
import { fetchRemote } from '../net'
import type { FavoriteActionType, FavoriteWorkflowResult } from './types'
import { readWnacgSessionContext, resolveWnacgAid } from './wnacgAi'

export interface WnacgFavFolder {
  id: string
  label: string
}

export interface WnacgFavoriteSession {
  result: FavoriteWorkflowResult
  continueWith: (input: { value?: string; created?: string | boolean; cancelled?: boolean }) => Promise<FavoriteWorkflowResult>
  dispose: () => void
}

const FOLDER_CACHE_TTL = 60_000
const folderCache = new Map<string, { at: number; baseUrl: string; cookie: string; folders: WnacgFavFolder[] }>()

function unauthorizedError(message = '请先登录账号密码'): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = 'unauthorized'
  return err
}

function isLoginHtml(html: string): boolean {
  if (!html) return false
  if (html.includes('wn-fav-tabs') || html.includes('wn-fav-move-sel') || html.includes('fav_nav')) return false
  return /users-login|會員登入|会员登录|請先登入|请先登录/i.test(html)
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 从 `/users-users_fav.html` 解析书架列表（兼容新版 `#wn-fav-move-sel` / `.wn-fav-tabs` 与旧版 `.fav_nav`） */
export function parseWnacgFavFolders(html: string): WnacgFavFolder[] {
  const out: WnacgFavFolder[] = []
  const seen = new Set<string>()
  const push = (id: string, label: string) => {
    const cleanId = id.trim()
    const cleanLabel = label.replace(/\s+/g, ' ').trim()
    if (!cleanId || !cleanLabel || seen.has(cleanId)) return
    seen.add(cleanId)
    out.push({ id: cleanId, label: cleanLabel })
  }

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    // 优先读 #wn-fav-move-sel（完整包含「默认书架 (0)」与全部自定义书架）
    for (const opt of Array.from(doc.querySelectorAll('#wn-fav-move-sel option, select[name="favc_id"] option'))) {
      const val = (opt.getAttribute('value') ?? '').trim()
      if (!val) continue
      push(val, opt.textContent ?? '')
    }
    if (out.length) return out

    // 兜底读 .wn-fav-tabs a / .fav_nav .nav_list a
    for (const a of Array.from(doc.querySelectorAll('.wn-fav-tabs a, .fav_nav .nav_list a'))) {
      const href = (a.getAttribute('href') ?? '').trim()
      const m = href.match(/users-users_fav(?:-page-\d+)?-c-(\d+)\.html/i)
      if (!m) continue
      push(m[1], a.textContent || a.getAttribute('title') || '')
    }
  } else {
    // 非 DOM 环境（单测）正则兜底
    for (const m of html.matchAll(/<option\b[^>]*value=["']([^"']+)["'][^>]*>([\s\S]*?)<\/option>/gi)) {
      push(m[1], stripTags(m[2]))
    }
    if (out.length) return out
    for (const m of html.matchAll(/href=["'][^"']*users-users_fav(?:-page-\d+)?-c-(\d+)\.html["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      push(m[1], stripTags(m[2]))
    }
  }

  if (out.length && !seen.has('0')) {
    out.unshift({ id: '0', label: '默认书架' })
  }
  return out
}

/** 从收藏页 HTML 提取指定 `aid` 对应的删除条目 ID（`users-fav_del-id-{entryId}`）及是否有下一页 */
export function parseWnacgFavPageEntries(html: string): { entries: Array<{ aid: string; entryId: string }>; hasNext: boolean } {
  const entries: Array<{ aid: string; entryId: string }> = []
  const seen = new Set<string>()
  const push = (aid: string, entryId: string) => {
    if (!aid || !entryId) return
    const key = `${aid}:${entryId}`
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ aid, entryId })
  }

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    for (const card of Array.from(doc.querySelectorAll('.wn-fav-card, .asTB'))) {
      const aidAttr = (card.getAttribute('data-aid') ?? '').trim()
      const href = (card.querySelector('.wn-fav-title, .wn-fav-cover, .l_title a')?.getAttribute('href') ?? '').trim()
      const aid = aidAttr || href.match(/aid-(\d+)/i)?.[1] || ''
      const delAttr = (card.querySelector('a[onclick*="users-fav_del-id-"]')?.getAttribute('onclick') ?? '').trim()
      const entryId = delAttr.match(/users-fav_del-id-(\d+)/)?.[1] || ''
      push(aid, entryId)
    }
  }
  const hasNext = /class=["'][^"']*\bnext\b[^"']*["'][^>]*>\s*<a\b/i.test(html)
  return { entries, hasNext }
}

async function fetchHtml(uuid: string, path: string, referer?: string, timeoutMs = 15_000): Promise<{ baseUrl: string; html: string }> {
  const { baseUrl, cookie, ua } = readWnacgSessionContext(uuid)
  if (!cookie) throw unauthorizedError()
  const headers: Record<string, string> = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
    cookie,
    referer: referer || `${baseUrl}/`,
  }
  if (ua) headers['user-agent'] = ua
  const res = await fetchRemote(`${baseUrl}${path}`, undefined, {
    method: 'GET',
    headers,
    raw: true,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (/users-login/i.test(res.url || '')) throw unauthorizedError()
  if (!res.ok) throw new Error(`请求失败 (${res.status})`)
  const html = await res.text()
  if (isLoginHtml(html)) throw unauthorizedError()
  return { baseUrl, html }
}

async function postForm(uuid: string, path: string, form: Record<string, string>, referer: string, timeoutMs = 15_000): Promise<void> {
  const { baseUrl, cookie, ua } = readWnacgSessionContext(uuid)
  if (!cookie) throw unauthorizedError()
  const headers: Record<string, string> = {
    accept: 'application/json, text/javascript, */*; q=0.01',
    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'x-requested-with': 'XMLHttpRequest',
    cookie,
    referer,
  }
  if (ua) headers['user-agent'] = ua
  const res = await fetchRemote(`${baseUrl}${path}`, undefined, {
    method: 'POST',
    headers,
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
    raw: true,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const loc = res.headers.get('location') ?? ''
    if (!loc || /users-login/i.test(loc)) throw unauthorizedError()
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`表单请求失败 (${res.status})`)
  let parsed: Record<string, unknown> | null = null
  try {
    const raw = JSON.parse(text)
    if (raw && typeof raw === 'object') parsed = raw as Record<string, unknown>
  } catch { /* 非 JSON 响应按 HTML 检查 */ }
  if (parsed && (parsed.ret === false || parsed.ret === 0 || parsed.ret === 'false' || parsed.ret === '0')) {
    const html = String(parsed.html ?? '')
    if (isLoginHtml(html)) throw unauthorizedError()
    throw new Error(stripTags(html) || '操作失败')
  }
  if (!parsed && isLoginHtml(text)) throw unauthorizedError()
}

async function loadFolders(uuid: string, forceRefresh = false): Promise<{ baseUrl: string; folders: WnacgFavFolder[] }> {
  const { baseUrl: curBase, cookie } = readWnacgSessionContext(uuid)
  if (!cookie) {
    folderCache.delete(uuid)
    throw unauthorizedError()
  }
  const cached = folderCache.get(uuid)
  if (
    !forceRefresh
    && cached
    && cached.cookie === cookie
    && cached.baseUrl === curBase
    && Date.now() - cached.at < FOLDER_CACHE_TTL
  ) {
    return { baseUrl: cached.baseUrl, folders: cached.folders }
  }
  const { baseUrl, html } = await fetchHtml(uuid, '/users-users_fav.html')
  const folders = parseWnacgFavFolders(html)
  folderCache.set(uuid, { at: Date.now(), baseUrl, cookie, folders })
  return { baseUrl, folders }
}

/** 启动绅士漫画直连收藏工作流（仅处理 add / move / removeAll） */
export async function startWnacgFavoriteWorkflow(
  uuid: string,
  payload: { comicId: string; action: FavoriteActionType },
): Promise<WnacgFavoriteSession> {
  const aid = resolveWnacgAid(payload.comicId, '')
  const noopDispose = () => {}
  if (!aid) {
    const fail: FavoriteWorkflowResult = { status: 'failed', message: 'comicId 不能为空' }
    return { result: fail, continueWith: async () => fail, dispose: noopDispose }
  }

  if (payload.action === 'removeAll') {
    const entryIds: string[] = []
    for (let page = 1; page <= 50; page++) {
      const path = page === 1 ? '/users-users_fav.html' : `/users-users_fav-page-${page}-c-0.html`
      const { html } = await fetchHtml(uuid, path)
      const { entries, hasNext } = parseWnacgFavPageEntries(html)
      for (const e of entries) {
        if (e.aid === aid && !entryIds.includes(e.entryId)) entryIds.push(e.entryId)
      }
      // 找到对应条目立即停止，不再无意义爬完剩余几十页
      if (entryIds.length || !hasNext) break
    }
    if (!entryIds.length) {
      const done: FavoriteWorkflowResult = { status: 'completed', favorited: false, committed: false }
      return { result: done, continueWith: async () => done, dispose: noopDispose }
    }
    for (const entryId of entryIds) {
      await fetchHtml(uuid, `/users-fav_del-id-${entryId}.html`)
    }
    const done: FavoriteWorkflowResult = { status: 'completed', favorited: false, committed: true }
    return { result: done, continueWith: async () => done, dispose: noopDispose }
  }

  // add / move: 直接读取书架列表，不触碰有自动收藏副作用的 /users-addfav-id-{aid}.html
  const { baseUrl, folders } = await loadFolders(uuid)
  const hasFolders = folders.length > 0
  const isMove = payload.action === 'move'
  const first: FavoriteWorkflowResult = {
    status: 'awaitingInput',
    favorited: isMove,
    committed: false,
    input: {
      type: 'select',
      key: 'favc_id',
      title: isMove ? '移动到书架' : hasFolders ? '加入书架' : '新建书架',
      description: isMove
        ? '请选择目标书架，或输入名称创建新书架后移动。'
        : hasFolders
          ? '请选择已有书架，或输入名称创建新书架后加入。'
          : '当前账号还没有书架，请输入名称新建书架，创建后会自动加入这本漫画。',
      required: true,
      selection: 'single',
      options: folders.map(f => ({ id: f.id, label: f.label })),
      allowCreate: true,
      createField: {
        key: 'favc_name',
        type: 'text',
        label: '新建书架名称',
        placeholder: '输入书架名称',
        required: true,
      },
    },
  }

  const continueWith = async (
    input: { value?: string; created?: string | boolean; cancelled?: boolean },
  ): Promise<FavoriteWorkflowResult> => {
    if (input.cancelled) {
      return { status: 'cancelled', favorited: isMove, committed: false }
    }
    let folderId = typeof input.value === 'string' ? input.value.trim() : ''
    const createdName = typeof input.created === 'string' ? input.created.trim() : ''
    if (createdName) {
      const prevIds = new Set(folders.map(f => f.id))
      await postForm(uuid, '/users-favc_save-id.html', { favc_name: createdName }, `${baseUrl}/`)
      const refreshed = await loadFolders(uuid, true)
      const created = refreshed.folders.find(f => f.label === createdName && !prevIds.has(f.id))
        ?? refreshed.folders.find(f => f.label === createdName)
      if (!created) throw new Error('书架创建成功，但未能获取新书架 ID')
      folderId = created.id
    }
    if (!folderId) throw new Error('请选择已有书架，或输入新书架名称')
    await postForm(
      uuid,
      `/users-save_fav-id-${aid}.html`,
      { favc_id: folderId },
      `${baseUrl}/users-addfav-id-${aid}.html`,
    )
    return { status: 'completed', favorited: true, committed: true }
  }

  return { result: first, continueWith, dispose: noopDispose }
}
