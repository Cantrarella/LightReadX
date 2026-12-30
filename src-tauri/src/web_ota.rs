//! 桌面端前端在线热更新（OTA）：
//! - 在不重新编译 Rust / 不重打完整安装包的情况下，直接下载纯前端构建产物 `web-ota.zip`
//!   并校验 SHA-256，原子解压到 `<app_local_data_dir>/web-ota/active/`。
//! - 通过自定义协议 `lrota`（Windows 上为 `http://lrota.localhost/`）提供本地补丁文件，
//!   窗口源仍保持 `http://tauri.localhost`，完整保留 localStorage / IndexedDB / SQLite / IPC。
//! - 内置自动失效与回滚：升级新版原生 `.exe` 后自动清理旧热更包；补丁启动失败时前端自动调用
//!   `web_ota_clear` 回退内置版本，绝不白屏变砖。

use std::{
  fs,
  io,
  path::{Component, Path, PathBuf},
  time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{http, AppHandle, Manager};

use crate::{app_update::fetch_to_file, backup_zip};

const OTA_ROOT: &str = "web-ota";
const ACTIVE_DIR: &str = "active";
const STAGING_DIR: &str = "staging";
const MANIFEST_FILE: &str = "ota-manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaManifest {
  pub ota_version: String,
  #[serde(default)]
  pub min_native_version: String,
  #[serde(default)]
  pub base_native_version: String,
  pub entry_js: String,
  #[serde(default)]
  pub entry_css: Vec<String>,
  #[serde(default)]
  pub notes: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtaStatus {
  pub active: bool,
  pub ota_version: Option<String>,
  pub native_version: String,
}

fn ota_root_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let dir = app
    .path()
    .app_local_data_dir()
    .map_err(|e| format!("file: 无法定位本地数据目录: {e}"))?
    .join(OTA_ROOT);
  fs::create_dir_all(&dir).map_err(|e| format!("file: {e}"))?;
  Ok(dir)
}

fn active_dir(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(ota_root_dir(app)?.join(ACTIVE_DIR))
}

/// 校验相对路径安全（禁止 `..` / 绝对路径 / 盘符）
fn safe_rel_path(rel: &str) -> Option<PathBuf> {
  let clean = rel.trim().trim_start_matches('/');
  if clean.is_empty() {
    return None;
  }
  let mut out = PathBuf::new();
  for comp in Path::new(clean).components() {
    match comp {
      Component::Normal(part) => out.push(part),
      Component::CurDir => {}
      _ => return None,
    }
  }
  if out.as_os_str().is_empty() {
    None
  } else {
    Some(out)
  }
}

fn parse_semver(v: &str) -> (u32, u32, u32) {
  let parts: Vec<u32> = v
    .trim()
    .trim_start_matches('v')
    .split('.')
    .take(3)
    .map(|p| p.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0))
    .collect();
  (
    parts.first().copied().unwrap_or(0),
    parts.get(1).copied().unwrap_or(0),
    parts.get(2).copied().unwrap_or(0),
  )
}

fn read_valid_manifest(dir: &Path, native_version: &str) -> Option<OtaManifest> {
  let text = fs::read_to_string(dir.join(MANIFEST_FILE)).ok()?;
  let manifest: OtaManifest = serde_json::from_str(&text).ok()?;
  let entry_rel = safe_rel_path(&manifest.entry_js)?;
  if !dir.join(entry_rel).is_file() {
    return None;
  }
  // 若原生安装包已升级到高于补丁记录的 base_native_version，则自动失效，避免旧热更覆盖新版原生
  if !manifest.base_native_version.is_empty()
    && parse_semver(native_version) > parse_semver(&manifest.base_native_version)
  {
    return None;
  }
  if !manifest.min_native_version.is_empty()
    && parse_semver(native_version) < parse_semver(&manifest.min_native_version)
  {
    return None;
  }
  Some(manifest)
}

pub fn active_manifest(app: &AppHandle) -> Option<OtaManifest> {
  let native_ver = app.package_info().version.to_string();
  let dir = active_dir(app).ok()?;
  if !dir.exists() {
    return None;
  }
  match read_valid_manifest(&dir, &native_ver) {
    Some(m) => Some(m),
    None => {
      // 失效或损坏的热更包静默清理
      let _ = fs::remove_dir_all(&dir);
      None
    }
  }
}

/// 若存在有效热更包，返回在页面脚本前执行的初始化脚本，通知前端从 `http://lrota.localhost/` 引导
pub fn init_script_for(app: &AppHandle) -> Option<String> {
  let manifest = active_manifest(app)?;
  let json = serde_json::to_string(&manifest).ok()?;
  Some(format!(
    "window.__LIGHTREAD_OTA__ = Object.assign({json}, {{ baseUrl: 'http://lrota.localhost' }});"
  ))
}

fn mime_for(path: &Path) -> &'static str {
  match path
    .extension()
    .and_then(|e| e.to_str())
    .unwrap_or_default()
    .to_ascii_lowercase()
    .as_str()
  {
    "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
    "css" => "text/css; charset=utf-8",
    "html" | "htm" => "text/html; charset=utf-8",
    "json" => "application/json; charset=utf-8",
    "wasm" => "application/wasm",
    "woff2" => "font/woff2",
    "woff" => "font/woff",
    "ttf" => "font/ttf",
    "svg" => "image/svg+xml",
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "webp" => "image/webp",
    "txt" => "text/plain; charset=utf-8",
    _ => "application/octet-stream",
  }
}

/// 自定义协议 `lrota`：安全读取 `<app_local_data_dir>/web-ota/active/` 下的静态资源
pub fn handle_protocol(
  app: &AppHandle,
  request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
  let raw_path = request.uri().path();
  let build_err = |status: u16, msg: &str| {
    http::Response::builder()
      .status(status)
      .header("Access-Control-Allow-Origin", "*")
      .body(msg.as_bytes().to_vec())
      .unwrap()
  };
  let Some(rel) = safe_rel_path(raw_path) else {
    return build_err(400, "invalid path");
  };
  let Ok(dir) = active_dir(app) else {
    return build_err(500, "ota dir unavailable");
  };
  let target = dir.join(&rel);
  if !target.is_file() {
    return build_err(404, "not found");
  }
  match fs::read(&target) {
    Ok(bytes) => http::Response::builder()
      .status(200)
      .header("Content-Type", mime_for(&target))
      .header("Access-Control-Allow-Origin", "*")
      .header("Cache-Control", "no-store")
      .body(bytes)
      .unwrap(),
    Err(_) => build_err(500, "read failed"),
  }
}

fn extract_zip_to(zip_path: &Path, dest: &Path) -> Result<(), String> {
  if dest.exists() {
    fs::remove_dir_all(dest).map_err(|e| format!("file: 清理暂存目录失败: {e}"))?;
  }
  fs::create_dir_all(dest).map_err(|e| format!("file: 创建暂存目录失败: {e}"))?;
  let mut file = fs::File::open(zip_path).map_err(|e| format!("file: {e}"))?;
  let entries = backup_zip::read_central(&mut file)?;
  for entry in &entries {
    if entry.name.ends_with('/') {
      continue;
    }
    let Some(rel) = safe_rel_path(&entry.name) else {
      return Err(format!("archive: 非法路径 {}", entry.name));
    };
    let out_path = dest.join(rel);
    if let Some(parent) = out_path.parent() {
      fs::create_dir_all(parent).map_err(|e| format!("file: {e}"))?;
    }
    let mut reader = backup_zip::open_entry(&mut file, entry)?;
    let mut out_file = fs::File::create(&out_path).map_err(|e| format!("file: {e}"))?;
    io::copy(&mut reader, &mut out_file).map_err(|e| format!("file: {e}"))?;
  }
  Ok(())
}

#[tauri::command]
pub fn web_ota_status(app: AppHandle) -> OtaStatus {
  let native_version = app.package_info().version.to_string();
  let manifest = active_manifest(&app);
  OtaStatus {
    active: manifest.is_some(),
    ota_version: manifest.map(|m| m.ota_version),
    native_version,
  }
}

#[tauri::command]
pub async fn web_ota_install(
  app: AppHandle,
  url: String,
  expected_sha256: Option<String>,
  proxy: Option<String>,
) -> Result<OtaManifest, String> {
  let trimmed_url = url.trim();
  if !trimmed_url.starts_with("https://") {
    return Err("security: 热更包地址必须使用 https://".into());
  }
  let want = expected_sha256
    .as_deref()
    .map(str::trim)
    .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    .ok_or_else(|| "integrity: 缺少有效的 SHA-256 校验值".to_string())?;

  let root = ota_root_dir(&app)?;
  let zip_path = root.join("download.zip.part");
  let _ = fs::remove_file(&zip_path);
  let (sha256, _size) = fetch_to_file(
    trimmed_url,
    &zip_path,
    Duration::from_secs(15),
    Duration::from_secs(30),
    None,
    proxy.as_deref(),
    |_| {},
  )
  .await?;

  if !sha256.eq_ignore_ascii_case(want) {
    let _ = fs::remove_file(&zip_path);
    return Err(format!("integrity: 热更包校验失败 (期望 {want}, 实际 {sha256})"));
  }

  let native_ver = app.package_info().version.to_string();
  let staging = root.join(STAGING_DIR);
  let active = root.join(ACTIVE_DIR);
  let backup = root.join("prev");

  let manifest = tauri::async_runtime::spawn_blocking(move || -> Result<OtaManifest, String> {
    extract_zip_to(&zip_path, &staging)?;
    let _ = fs::remove_file(&zip_path);
    let manifest = read_valid_manifest(&staging, &native_ver)
      .ok_or_else(|| "archive: 热更包清单无效或与当前原生版本不兼容".to_string())?;
    let _ = fs::remove_dir_all(&backup);
    if active.exists() {
      fs::rename(&active, &backup).map_err(|e| format!("file: 备份旧热更失败: {e}"))?;
    }
    if let Err(e) = fs::rename(&staging, &active) {
      if backup.exists() {
        let _ = fs::rename(&backup, &active);
      }
      return Err(format!("file: 启用热更包失败: {e}"));
    }
    let _ = fs::remove_dir_all(&backup);
    Ok(manifest)
  })
  .await
  .map_err(|e| format!("file: {e}"))??;

  Ok(manifest)
}

#[tauri::command]
pub fn web_ota_clear(app: AppHandle) -> Result<(), String> {
  if let Ok(dir) = active_dir(&app) {
    if dir.exists() {
      fs::remove_dir_all(&dir).map_err(|e| format!("file: {e}"))?;
    }
  }
  Ok(())
}

#[tauri::command]
pub fn web_ota_restart(app: AppHandle) {
  app.restart();
}
