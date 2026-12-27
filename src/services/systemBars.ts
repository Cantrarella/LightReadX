// 纯 Windows 桌面版: 保留原有导出签名供调用方兼容，移除 Android/iOS 原生系统栏桥接。

export function installAndroidSafeArea() {
  // 桌面端无需安全区桥接
}

/** 应用外观 (浅色 / 深色) 变化时调用 */
export function setAppBarsDark(_dark: boolean) {
  // 桌面端无需系统栏深浅切换
}

/** 沉浸式页面按自身背景指定系统栏深浅; 离开页面时传 null 恢复跟随应用外观 */
export function setPageBarsDark(_dark: boolean | null) {
  // 桌面端无需系统栏深浅切换
}

/** 沉浸阅读: 桌面端空操作 */
export function setSystemBarsHidden(_hidden: boolean) {
  // 桌面端无需隐藏系统栏
}

/**
 * 阅读时屏幕常亮: 桌面端使用 Screen Wake Lock API (支持时)。
 */
let wakeLock: { release(): Promise<void> } | null = null
export async function setKeepScreenOn(on: boolean) {
  try {
    if (on && !wakeLock) wakeLock = await (navigator as any).wakeLock?.request('screen') ?? null
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null }
  } catch { wakeLock = null }
}
