import { isTauri } from '../storage'

/** 打开外部链接：桌面端调用系统默认浏览器，网页端新标签页打开 */
export async function openExternalLink(url: string): Promise<void> {
  if (isTauri()) {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(url)
  } else {
    window.open(url, '_blank', 'noopener')
  }
}
