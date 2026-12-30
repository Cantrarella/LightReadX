fn main() {
  // 本机模型引擎 (src/local_llm): 仅 Windows 桌面端启用
  println!("cargo:rustc-check-cfg=cfg(llm_engine)");
  let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
  if std::env::var_os("CARGO_FEATURE_LOCAL_LLM").is_some() && target_os == "windows" {
    println!("cargo:rustc-cfg=llm_engine");
  }
  tauri_build::build()
}
