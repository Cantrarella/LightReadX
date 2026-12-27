/**
 * 把书摘交出应用: 纯 Windows 桌面版使用系统另存为对话框与剪贴板 (网页端回退浏览器下载 / Web Share)。
 */
import { isTauri } from '../storage/types'

function browserDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.hidden = true
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 另存为; 用户取消返回 false */
export async function saveFileAs(blob: Blob, fileName: string, filter: { name: string; extensions: string[] }): Promise<boolean> {
  if (!isTauri()) {
    browserDownload(blob, fileName)
    return true
  }
  const [{ save }, { writeFile }] = await Promise.all([
    import('@tauri-apps/plugin-dialog'),
    import('@tauri-apps/plugin-fs'),
  ])
  const path = await save({ defaultPath: fileName, filters: [filter] })
  if (!path) return false
  await writeFile(path, new Uint8Array(await blob.arrayBuffer()))
  return true
}

export type SaveImageResult = 'gallery' | 'file' | 'cancelled'

/** 存图片: 桌面端走系统另存为 */
export async function saveImage(blob: Blob, fileName: string): Promise<SaveImageResult> {
  return (await saveFileAs(blob, fileName, { name: 'PNG', extensions: ['png'] })) ? 'file' : 'cancelled'
}

/** 能否拉起系统分享面板 */
export function canShareFiles(): boolean {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean }
  try {
    return !!nav.share && !!nav.canShare?.({ files: [new File([''], 'x.png', { type: 'image/png' })] })
  } catch {
    return false
  }
}

export function canShareText(): boolean {
  return !!navigator.share
}

/** 分享文件 (卡片图片 / 导出的笔记文件); 返回 false 表示用户取消 */
export async function shareFile(blob: Blob, fileName: string, mime: string, title: string): Promise<boolean> {
  try {
    await navigator.share({ files: [new File([blob], fileName, { type: mime })], title })
    return true
  } catch (e: any) {
    if (e?.name === 'AbortError') return false
    throw e
  }
}

export async function shareText(text: string, subject: string, _title: string): Promise<boolean> {
  try {
    await navigator.share({ text, title: subject })
    return true
  } catch (e: any) {
    if (e?.name === 'AbortError') return false
    throw e
  }
}

/** 复制图片到剪贴板 (桌面 / 网页); 不支持时抛错, 由调用方提示改用保存 */
export async function copyImage(blob: Blob): Promise<void> {
  const Item = (globalThis as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem
  if (!Item || !navigator.clipboard?.write) throw new Error('clipboard image unsupported')
  await navigator.clipboard.write([new Item({ 'image/png': blob })])
}

/** 复制文本 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch (e) {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.append(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    if (!ok) throw e
  }
}

/** 纯桌面版恒为 false */
export function isAndroidApp(): boolean {
  return false
}
