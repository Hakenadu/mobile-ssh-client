mod commands;
mod keepalive;
pub mod ssh;

use std::time::Duration;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(keepalive::init())
        .manage(ssh::SshState::default())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            watch_connections(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ssh_connect,
            commands::ssh_disconnect,
            commands::ssh_reconnect,
            commands::ssh_sessions,
            commands::keepalive_configure,
            commands::ssh_exec,
            commands::shell_open,
            commands::shell_attach,
            commands::shell_write,
            commands::shell_resize,
            commands::shell_close,
            commands::sftp_list,
            commands::sftp_realpath,
            commands::sftp_stat,
            commands::sftp_read,
            commands::sftp_write,
            commands::sftp_mkdir,
            commands::sftp_create_file,
            commands::sftp_rename,
            commands::sftp_chmod,
            commands::sftp_delete,
            commands::sftp_copy,
            commands::key_generate,
            commands::key_public,
            commands::store_get,
            commands::store_set,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// Tells the UI when a connection dropped (network change, server restart,
/// phone asleep too long) so it can reconnect, and keeps the background
/// service notification up to date.
fn watch_connections(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(3));
        loop {
            ticker.tick().await;
            let lost: Vec<String> = {
                let state = app.state::<ssh::SshState>();
                let conns = state.connections.lock().unwrap();
                conns
                    .iter()
                    .filter(|(_, c)| {
                        c.is_closed()
                            && !c
                                .lost_reported
                                .swap(true, std::sync::atomic::Ordering::Relaxed)
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            };
            if !lost.is_empty() {
                keepalive::refresh(&app);
                for id in lost {
                    let _ = app.emit("connection-lost", id);
                }
            }
        }
    });
}
