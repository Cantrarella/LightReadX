/**
 * 绅士漫画（WNACG）收藏页 2026-12 改版兼容层。
 *
 * 网站将 `/users-users_fav*.html` 从旧版 `.asTB` / `.fav_nav` 改版为 `.wn-fav-card` / `.wn-fav-tabs`，
 * 而上游插件 breeze-plugin-shen-shi-man-hua@0.1.8 仍只解析旧版选择器。
 * 仅在检测到插件代码依赖 `.asTB` 且尚未支持 `wn-fav-card` 时启用；上游更新适配后自动退场。
 */

const ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, ch => ESC_MAP[ch] ?? ch)
}

/** 判断插件源码是否仍只解析旧版 `.asTB` 收藏页结构 */
export function needsWnacgFavCompat(pluginCode: string): boolean {
  return pluginCode.includes('.asTB') && !pluginCode.includes('wn-fav-card')
}

/**
 * 若响应是新版 `.wn-fav-card` 收藏页（且无旧版 `.asTB`），在文档末尾追加旧版选择器所需的镜像结构，
 * 使插件 `getCloudFavoriteData` 与 `getCloudFavoriteFilterBundle` 无需修改即可完整解析。
 */
export function adaptWnacgFavoriteHtml(url: string, html: string): string {
  if (!/users-users_fav/i.test(url)) return html
  if (!html.includes('wn-fav-card') && !html.includes('wn-fav-tabs')) return html
  if (html.includes('class="asTB"') || html.includes("class='asTB'")) return html
  if (typeof DOMParser === 'undefined') return html

  const doc = new DOMParser().parseFromString(html, 'text/html')
  const parts: string[] = []

  // 1. 收藏夹分类导航: .wn-fav-tabs a -> .fav_nav .nav_list a
  const tabs = Array.from(doc.querySelectorAll('.wn-fav-tabs a'))
  if (tabs.length) {
    const links = tabs
      .map(a => {
        const href = (a.getAttribute('href') || '').trim()
        const name = (a.textContent || a.getAttribute('title') || '').trim()
        return href && name ? `<a href="${escHtml(href)}">${escHtml(name)}</a>` : ''
      })
      .filter(Boolean)
      .join('')
    if (links) {
      parts.push(`<div class="fav_nav"><div class="nav_list">${links}</div></div>`)
    }
  }

  // 2. 收藏卡片: .wn-fav-card -> .asTB
  const cards = Array.from(doc.querySelectorAll('.wn-fav-card'))
  for (const card of cards) {
    const titleEl = card.querySelector('.wn-fav-title') || card.querySelector('.wn-fav-cover')
    const href = (titleEl?.getAttribute('href') || '').trim()
    if (!href) continue
    const title = (titleEl?.textContent || titleEl?.getAttribute('title') || '').trim()
    const imgSrc = (card.querySelector('.wn-fav-cover img')?.getAttribute('src') || '').trim()
    const cat = (card.querySelector('.wn-fav-cat')?.textContent || '').trim()
    const date = (card.querySelector('.wn-fav-date')?.textContent || '').trim()
    const delOnclick = (card.querySelector('a[onclick*="users-fav_del-id-"]')?.getAttribute('onclick') || '').trim()

    parts.push(
      `<div class="asTB">` +
        `<div class="asTBcell thumb"><img src="${escHtml(imgSrc)}" /></div>` +
        `<div class="l_title"><a href="${escHtml(href)}">${escHtml(title)}</a></div>` +
        (cat ? `<div class="l_catg"><a>${escHtml(cat)}</a></div>` : '') +
        (date ? `<div class="l_detla">${escHtml(date)}</div>` : '') +
        (delOnclick ? `<a onclick="${escHtml(delOnclick)}">del</a>` : '') +
      `</div>`,
    )
  }

  if (!parts.length) return html
  return `${html}\n${parts.join('\n')}`
}
