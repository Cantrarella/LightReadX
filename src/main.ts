import './polyfills'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import './styles/main.css'
import './styles/ink-tokens.css'
import './styles/ink-desktop.css'
import { isTauri } from './storage/types'
import { installAndroidSafeArea } from './services/systemBars'
import { installDiagnostics } from './services/diagnostics'

interface OtaBootConfig {
  otaVersion: string
  baseUrl: string
  entryJs: string
  entryCss?: string[]
}

async function tryBootOta(): Promise<boolean> {
  const w = window as unknown as { __LIGHTREAD_OTA__?: OtaBootConfig; __LIGHTREAD_OTA_ACTIVE__?: boolean }
  const ota = w.__LIGHTREAD_OTA__
  if (!ota || w.__LIGHTREAD_OTA_ACTIVE__ || !ota.baseUrl || !ota.entryJs) return false
  w.__LIGHTREAD_OTA_ACTIVE__ = true
  // 先禁用而非直接删除内置样式表，热更入口确认成功后再移除，失败回滚时可无损恢复
  const builtinLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
  const otaLinks: HTMLLinkElement[] = []
  try {
    builtinLinks.forEach(el => { el.disabled = true })
    for (const css of ota.entryCss ?? []) {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.crossOrigin = ''
      link.href = `${ota.baseUrl}/${css.replace(/^\/+/, '')}`
      document.head.appendChild(link)
      otaLinks.push(link)
    }
    const entryUrl = `${ota.baseUrl}/${ota.entryJs.replace(/^\/+/, '')}`
    await import(/* @vite-ignore */ entryUrl)
    builtinLinks.forEach(el => el.remove())
    return true
  } catch (err) {
    console.error('[web-ota] 热更启动失败，自动回退内置版本', err)
    w.__LIGHTREAD_OTA_ACTIVE__ = false
    otaLinks.forEach(el => el.remove())
    builtinLinks.forEach(el => { el.disabled = false })
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('web_ota_clear')
    } catch { /* 忽略清理失败 */ }
    return false
  }
}

void (async () => {
  if (await tryBootOta()) return

  installDiagnostics()

  // index.html 的旧 WebView 检查: 模块图能执行到这里就说明环境够新
  ;(window as unknown as { __lightreadBoot?: boolean }).__lightreadBoot = true

  // 桌面端不需要 PWA 离线缓存, 且历史版本注册过的 Service Worker 会在升级后
  // 继续供给旧版界面代码 (Windows WebView2 数据目录保留缓存) — 启动时主动清理
  if (isTauri() && 'serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations()
      .then(regs => regs.forEach(r => r.unregister()))
      .catch(() => {})
    window.caches?.keys()
      .then(keys => keys.forEach(k => caches.delete(k)))
      .catch(() => {})
  }

  installAndroidSafeArea()

  createApp(App).use(createPinia()).use(router).mount('#app')

  // 验收用的遥控通道: 只有设了 LIGHTREAD_E2E_DRIVER 的构建才带 (发版检查拒绝这个环境变量), 见 services/e2eDriver.ts
  if (typeof __E2E_DRIVER__ !== 'undefined' && __E2E_DRIVER__) void import('./services/e2eDriver').then(m => m.startE2eDriver(__E2E_DRIVER__))
})()
