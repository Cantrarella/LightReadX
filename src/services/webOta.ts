/**
 * 桌面端前端在线热更新（OTA）客户端：
 * - 从 GitHub Release `web-ota-latest` 拉取 `ota-manifest.json` 与 `web-ota.zip`；
 * - 由 Rust 端 `web_ota_install` 流式下载、校验 SHA-256 并原子解压到本地补丁目录；
 * - 支持一键重启生效与一键还原内置版本。
 */
import { isTauri } from '../storage/types'
import { fetchRemote, remoteProxy } from './net'

const REPO = 'Cantrarella/LightReadX'
const OTA_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/tags/web-ota-latest`

export interface WebOtaStatus {
  active: boolean
  otaVersion: string | null
  nativeVersion: string
}

export interface WebOtaRemoteInfo {
  otaVersion: string
  minNativeVersion: string
  baseNativeVersion: string
  notes: string
  zipUrl: string
  sha256: string
  hasUpdate: boolean
}

export async function getWebOtaStatus(): Promise<WebOtaStatus | null> {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<WebOtaStatus>('web_ota_status')
  } catch {
    return null
  }
}

export async function checkWebOtaUpdate(): Promise<WebOtaRemoteInfo> {
  const status = await getWebOtaStatus()
  if (!status) throw new Error('仅桌面安装版支持前端热更新')
  const res = await fetchRemote(OTA_RELEASE_API, undefined, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LightReadX' },
    signal: AbortSignal.timeout(12_000),
  })
  if (res.status === 404) {
    throw new Error('暂未发布前端热更补丁包')
  }
  if (!res.ok) throw new Error(`检查热更新失败 (HTTP ${res.status})`)
  const rel = await res.json() as {
    assets?: Array<{ name: string; browser_download_url: string }>
    body?: string
  }
  const assets = rel.assets ?? []
  const manifestAsset = assets.find(a => a.name === 'ota-manifest.json')
  const zipAsset = assets.find(a => a.name === 'web-ota.zip')
  const sumAsset = assets.find(a => a.name === 'SHA256SUMS')
  if (!manifestAsset || !zipAsset) {
    throw new Error('热更发布缺少必要文件')
  }
  const mRes = await fetchRemote(manifestAsset.browser_download_url, undefined, {
    signal: AbortSignal.timeout(12_000),
  })
  if (!mRes.ok) throw new Error(`读取热更清单失败 (HTTP ${mRes.status})`)
  const manifest = await mRes.json() as {
    otaVersion: string
    minNativeVersion?: string
    baseNativeVersion?: string
    notes?: string
  }
  let sha256 = ''
  if (sumAsset) {
    try {
      const sRes = await fetchRemote(sumAsset.browser_download_url, undefined, {
        signal: AbortSignal.timeout(10_000),
      })
      if (sRes.ok) {
        const text = await sRes.text()
        const line = text.split(/\r?\n/).find((l: string) => l.includes('web-ota.zip'))
        sha256 = line?.trim().split(/\s+/)[0] ?? ''
      }
    } catch { /* 无校验和时仍可由清单校验兜底 */ }
  }
  const currentOta = status.otaVersion ?? ''
  const hasUpdate = !!manifest.otaVersion && manifest.otaVersion !== currentOta
  return {
    otaVersion: manifest.otaVersion,
    minNativeVersion: manifest.minNativeVersion ?? '',
    baseNativeVersion: manifest.baseNativeVersion ?? '',
    notes: manifest.notes || rel.body || '',
    zipUrl: zipAsset.browser_download_url,
    sha256,
    hasUpdate,
  }
}

export async function installWebOta(info: WebOtaRemoteInfo): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('web_ota_install', {
    url: info.zipUrl,
    expectedSha256: info.sha256 || null,
    proxy: remoteProxy() || null,
  })
}

export async function clearWebOta(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('web_ota_clear')
}

export async function restartAppForOta(): Promise<void> {
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('web_ota_restart')
}
