use std::fs;
use std::path::PathBuf;
use tauri::webview::NewWindowResponse;
use tauri::{Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// 允许在应用内加载的 URL（Tauri 本地源、开发服务器及内联资源）
fn is_app_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "blob" | "data" | "about" => true,
        "http" | "https" => {
            if url.host_str() == Some("tauri.localhost") {
                return true;
            }
            if cfg!(debug_assertions)
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
                && url.port() == Some(8090)
            {
                return true;
            }
            false
        }
        _ => false,
    }
}

/// 便携数据目录检测：
/// 1. 设置了环境变量 `KNODE_DATA_DIR` 时使用指定路径；
/// 2. 可执行文件同级存在 `Knode-data` 目录或 `portable` / `.portable` 标记时，使用同级 `Knode-data`；
/// 3. 默认返回 None，使用系统标准 `%LOCALAPPDATA%`（安装版与便携版无缝共享，且不弄乱桌面）。
fn resolve_portable_data_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("KNODE_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let dir = PathBuf::from(trimmed);
            if fs::create_dir_all(&dir).is_ok() {
                return Some(dir);
            }
        }
    }

    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let data_dir = exe_dir.join("Knode-data");
    let portable_marker =
        data_dir.is_dir() || exe_dir.join("portable").exists() || exe_dir.join(".portable").exists();

    if portable_marker && fs::create_dir_all(&data_dir).is_ok() {
        return Some(data_dir);
    }

    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let nav_handle = app.handle().clone();
            let popup_handle = app.handle().clone();

            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Knode")
                    .inner_size(1280.0, 820.0)
                    .min_inner_size(760.0, 560.0)
                    .center()
                    .resizable(true)
                    // 关闭 Tauri 原生文件拖拽拦截，保留浏览器标准 HTML5 拖拽上传体验
                    .disable_drag_drop_handler()
                    .on_navigation(move |url| {
                        if is_app_url(url) {
                            return true;
                        }
                        if matches!(url.scheme(), "http" | "https" | "mailto") {
                            let _ = nav_handle.opener().open_url(url.as_str(), None::<&str>);
                        }
                        false
                    })
                    .on_new_window(move |url, _features| {
                        // 允许 PDF / 图片附件的 blob: 和 data: 预览弹窗
                        if matches!(url.scheme(), "blob" | "data") {
                            return NewWindowResponse::Allow;
                        }
                        // 外链交由系统默认浏览器打开
                        if !is_app_url(&url) && matches!(url.scheme(), "http" | "https" | "mailto")
                        {
                            let _ = popup_handle.opener().open_url(url.as_str(), None::<&str>);
                        }
                        NewWindowResponse::Deny
                    });

            #[cfg(any(windows, target_os = "linux"))]
            if let Some(data_dir) = resolve_portable_data_dir() {
                builder = builder.data_directory(data_dir);
            }

            builder.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Knode desktop application");
}
