mod commands;
pub mod ssh;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(ssh::SshState::default())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ssh_connect,
            commands::ssh_disconnect,
            commands::ssh_exec,
            commands::shell_open,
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
