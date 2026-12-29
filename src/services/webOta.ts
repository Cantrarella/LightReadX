/**
 * 桌面端前端在线热更新（OTA）客户端：
 * - 从 GitHub Release `web-ota-latest` 拉取 `ota-manifest.json` 与 `web-ota.zip`；
 * - 由 Rust 端 `web_ota_install` 流式下载、校验 SHA-256 并原子解压到本地补丁目录；
 * - 支持一键重启生效与一键还原内置版本。
 */
import { isTauri } from '../storage/types'
import { fetchRemote, remoteProxy } from './net'

const REPO = 'Cantrarella/LightReadX'
/** 直接走 GitHub Releases 静态下载直链，不消耗 api.github.com 每小时 60 次匿名配额，彻底避免 403 限流 */
const OTA_DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download/web-ota-latest`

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
  const bust = `?t=${Date.now()}`
  const mRes = await fetchRemote(`${OTA_DOWNLOAD_BASE}/ota-manifest.json${bust}`, undefined, {
    headers: { 'User-Agent': 'LightReadX' },
    signal: AbortSignal.timeout(12_000),
  })
  if (mRes.status === 404) {
    throw new Error('暂未发布前端热更补丁包')
  }
  if (!mRes.ok) throw new Error(`读取热更清单失败 (HTTP ${mRes.status})`)
  const manifest = await mRes.json() as {
    otaVersion: string
    minNativeVersion?: string
    baseNativeVersion?: string
    notes?: string
  }
  if (!manifest?.otaVersion) {
    throw new Error('热更清单格式无效')
  }
  let sha256 = ''
  try {
    const sRes = await fetchRemote(`${OTA_DOWNLOAD_BASE}/SHA256SUMS${bust}`, undefined, {
      headers: { 'User-Agent': 'LightReadX' },
      signal: AbortSignal.timeout(10_000),
    })
    if (sRes.ok) {
      const text = await sRes.text()
      const line = text.split(/\r?\n/).find((l: string) => l.includes('web-ota.zip'))
      sha256 = line?.trim().split(/\s+/)[0] ?? ''
    }
  } catch { /* 无校验和时仍可由清单校验兜底 */ }
  const currentOta = status.otaVersion ?? ''
  const hasUpdate = !!manifest.otaVersion && manifest.otaVersion !== currentOta
  return {
    otaVersion: manifest.otaVersion,
    minNativeVersion: manifest.minNativeVersion ?? '',
    baseNativeVersion: manifest.baseNativeVersion ?? '',
    notes: manifest.notes || '',
    zipUrl: `${OTA_DOWNLOAD_BASE}/web-ota.zip`,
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
