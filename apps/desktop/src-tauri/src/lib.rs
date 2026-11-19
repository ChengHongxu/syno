use tauri::{Emitter, Manager};

/// 离线队列条目
#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct OfflineQueueEntry {
    pub id: String,
    pub op_name: String,
    pub payload: serde_json::Value,
    pub token: String,
    pub queued_at: i64,
}

/// 获取当前 Service Worker 缓存状态（桌面端通过 tauri 协议内嵌 web）
#[tauri::command]
fn get_app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// 通知主窗口网络状态变化
#[tauri::command]
fn notify_network_status(app: tauri::AppHandle, online: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("network-status-changed", online);
    }
}

/// 读取离线队列长度（使用 tauri-plugin-store 持久化）
#[tauri::command]
async fn get_offline_queue_len(app: tauri::AppHandle) -> usize {
    // store 由 JS 侧通过 @tauri-apps/plugin-store 管理；
    // Rust 侧提供读取接口供系统托盘显示
    let _ = app;
    0
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .setup(|app| {
            // 开发模式：指向本地 Vite dev server
            // 生产模式：加载打包后的 dist/
            #[cfg(debug_assertions)]
            {
                let window = app.get_webview_window("main").unwrap();
                window.open_devtools();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            notify_network_status,
            get_offline_queue_len,
        ])
        .run(tauri::generate_context!())
        .expect("error while running syno desktop");
}
