//! Tauri commands exposed to the web UI.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use russh::keys::ssh_key::LineEnding;
use russh::keys::{Algorithm, PrivateKey};
use russh::{ChannelMsg, Pty};
use russh_sftp::protocol::FileAttributes;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::keepalive;
use crate::ssh::{
    self, ConnectRequest, ConnectResponse, ExecOutput, FileEntry, OutputSink, SessionInfo, Shell,
    ShellOutput, SshResult, SshState, err,
};

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, SshState>,
    request: ConnectRequest,
    meta: Option<serde_json::Value>,
) -> SshResult<ConnectResponse> {
    let (conn, response) = ssh::connect(request.clone()).await?;
    state.sessions.lock().unwrap().insert(
        response.id.clone(),
        SessionInfo {
            request,
            meta: meta.unwrap_or(serde_json::Value::Null),
            home: response.home.clone(),
            host_key: response.host_key.clone(),
            host_key_algorithm: response.host_key_algorithm.clone(),
        },
    );
    state
        .connections
        .lock()
        .unwrap()
        .insert(response.id.clone(), Arc::new(conn));
    keepalive::refresh(&app);
    Ok(response)
}

/// Re-establishes a dropped connection under the same id (the UI keeps its
/// tabs, open files and terminal scrollback). Only the host key seen on the
/// first connect is trusted.
#[tauri::command]
pub async fn ssh_reconnect(
    app: AppHandle,
    state: State<'_, SshState>,
    id: String,
) -> SshResult<ConnectResponse> {
    let mut request = {
        let sessions = state.sessions.lock().unwrap();
        let info = sessions
            .get(&id)
            .ok_or_else(|| "Verbindung nicht gefunden (getrennt?)".to_string())?;
        let mut r = info.request.clone();
        r.known_host_key = Some(info.host_key.clone());
        r
    };
    request.accept_host_key = None;
    let (conn, mut response) = ssh::connect(request).await?;
    response.id = id.clone();
    // The user may have disconnected while we were connecting.
    if !state.sessions.lock().unwrap().contains_key(&id) {
        ssh::disconnect(&conn).await;
        return Err("Verbindung wurde getrennt".into());
    }
    let old = state
        .connections
        .lock()
        .unwrap()
        .insert(id.clone(), Arc::new(conn));
    state
        .shells
        .lock()
        .unwrap()
        .retain(|_, shell| shell.connection_id != id);
    if let Some(old) = old {
        ssh::disconnect(&old).await;
    }
    keepalive::refresh(&app);
    Ok(response)
}

#[tauri::command]
pub async fn ssh_disconnect(
    app: AppHandle,
    state: State<'_, SshState>,
    id: String,
) -> SshResult<()> {
    state.sessions.lock().unwrap().remove(&id);
    let conn = state.connections.lock().unwrap().remove(&id);
    state
        .shells
        .lock()
        .unwrap()
        .retain(|_, shell| shell.connection_id != id);
    keepalive::refresh(&app);
    if let Some(conn) = conn {
        ssh::disconnect(&conn).await;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveShell {
    shell_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    id: String,
    meta: serde_json::Value,
    home: String,
    host_key: String,
    host_key_algorithm: String,
    connected: bool,
    shells: Vec<LiveShell>,
}

/// Sessions held by the native side. A freshly loaded WebView (Android
/// recreates it after the activity was destroyed in the background) uses this
/// to restore its tabs and re-attach to the running shells.
#[tauri::command]
pub async fn ssh_sessions(state: State<'_, SshState>) -> SshResult<Vec<LiveSession>> {
    let sessions = state.sessions.lock().unwrap();
    let conns = state.connections.lock().unwrap();
    let shells = state.shells.lock().unwrap();
    let mut out: Vec<LiveSession> = sessions
        .iter()
        .map(|(id, info)| {
            let mut live: Vec<(u64, String)> = shells
                .iter()
                .filter(|(_, s)| &s.connection_id == id && s.output.lock().unwrap().exit.is_none())
                .map(|(sid, s)| (s.seq, sid.clone()))
                .collect();
            live.sort();
            LiveSession {
                id: id.clone(),
                meta: info.meta.clone(),
                home: info.home.clone(),
                host_key: info.host_key.clone(),
                host_key_algorithm: info.host_key_algorithm.clone(),
                connected: conns.get(id).is_some_and(|c| !c.is_closed()),
                shells: live
                    .into_iter()
                    .map(|(_, shell_id)| LiveShell { shell_id })
                    .collect(),
            }
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// Settings for the Android background service.
#[tauri::command]
pub async fn keepalive_configure(app: AppHandle, keep_awake: bool) -> SshResult<()> {
    keepalive::set_keep_awake(&app, keep_awake);
    Ok(())
}

#[tauri::command]
pub async fn ssh_exec(
    state: State<'_, SshState>,
    id: String,
    command: String,
    timeout_ms: Option<u64>,
) -> SshResult<ExecOutput> {
    let conn = state.connection(&id)?;
    ssh::exec(&conn, &command, timeout_ms.unwrap_or(15_000)).await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellExit {
    shell_id: String,
    code: Option<u32>,
}

/// Terminal modes sent with the PTY request. Mirrors what OpenSSH sends for a
/// modern xterm: DEL as erase (matches xterm.js' Backspace), UTF-8 aware line
/// editing (IUTF8) and the usual control characters, so readline, vim, htop,
/// opencode & co. behave exactly like in a desktop terminal.
const PTY_MODES: &[(Pty, u32)] = &[
    (Pty::VINTR, 0x03),
    (Pty::VQUIT, 0x1c),
    (Pty::VERASE, 0x7f),
    (Pty::VKILL, 0x15),
    (Pty::VEOF, 0x04),
    (Pty::VSTART, 0x11),
    (Pty::VSTOP, 0x13),
    (Pty::VSUSP, 0x1a),
    (Pty::VREPRINT, 0x12),
    (Pty::VWERASE, 0x17),
    (Pty::VLNEXT, 0x16),
    (Pty::ICRNL, 1),
    (Pty::IXON, 0),
    (Pty::IUTF8, 1),
    (Pty::ISIG, 1),
    (Pty::ICANON, 1),
    (Pty::IEXTEN, 1),
    (Pty::ECHO, 1),
    (Pty::ECHOE, 1),
    (Pty::ECHOK, 1),
    (Pty::ECHOCTL, 1),
    (Pty::ECHOKE, 1),
    (Pty::OPOST, 1),
    (Pty::ONLCR, 1),
    (Pty::CS8, 1),
    (Pty::TTY_OP_ISPEED, 38400),
    (Pty::TTY_OP_OSPEED, 38400),
];

/// Opens an interactive PTY shell. Output is streamed as raw bytes through
/// `on_data` (an `ArrayBuffer` on the JS side, no JSON encoding overhead).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn shell_open(
    app: AppHandle,
    state: State<'_, SshState>,
    id: String,
    cols: u32,
    rows: u32,
    pixel_width: Option<u32>,
    pixel_height: Option<u32>,
    on_data: Channel<InvokeResponseBody>,
) -> SshResult<String> {
    let conn = state.connection(&id)?;
    let channel = conn.handle.channel_open_session().await.map_err(err)?;
    channel
        .request_pty(
            false,
            "xterm-256color",
            cols.max(10),
            rows.max(4),
            pixel_width.unwrap_or(0),
            pixel_height.unwrap_or(0),
            PTY_MODES,
        )
        .await
        .map_err(err)?;
    // COLORTERM is usually rejected by AcceptEnv, but it does not hurt to ask.
    let _ = channel.set_env(false, "COLORTERM", "truecolor").await;
    channel.request_shell(true).await.map_err(err)?;

    let (mut reader, writer) = channel.split();
    let shell_id = uuid::Uuid::new_v4().to_string();
    let shell = Arc::new(Shell {
        connection_id: id,
        writer,
        seq: state.shell_seq.fetch_add(1, Ordering::Relaxed),
        output: Mutex::new(ShellOutput::default()),
    });
    shell.output.lock().unwrap().attach(channel_sink(on_data));
    state
        .shells
        .lock()
        .unwrap()
        .insert(shell_id.clone(), shell.clone());

    let sid = shell_id.clone();
    tauri::async_runtime::spawn(async move {
        let mut code = None;
        // Output is buffered on this side and keeps being read while no UI is
        // attached (app in the background, WebView recreated), so the
        // channel never stalls and the terminal can be restored later.
        while let Some(msg) = reader.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    shell.output.lock().unwrap().push(&data);
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                // EOF usually arrives *before* the exit status; keep reading
                // until the channel is really closed.
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        shell.output.lock().unwrap().exit = Some(code);
        if let Some(state) = app.try_state::<SshState>() {
            state.shells.lock().unwrap().remove(&sid);
        }
        let _ = app.emit(
            "shell-exit",
            ShellExit {
                shell_id: sid,
                code,
            },
        );
    });

    Ok(shell_id)
}

fn channel_sink(on_data: Channel<InvokeResponseBody>) -> OutputSink {
    Box::new(move |data: &[u8]| on_data.send(InvokeResponseBody::Raw(data.to_vec())).is_ok())
}

/// Re-attaches a (new) UI to a running shell: replays the buffered output and
/// streams everything after it through `on_data`.
#[tauri::command]
pub async fn shell_attach(
    state: State<'_, SshState>,
    shell_id: String,
    on_data: Channel<InvokeResponseBody>,
) -> SshResult<()> {
    let shell = state.shell(&shell_id)?;
    shell.output.lock().unwrap().attach(channel_sink(on_data));
    Ok(())
}

#[tauri::command]
pub async fn shell_write(
    state: State<'_, SshState>,
    shell_id: String,
    data: String,
    binary: Option<bool>,
) -> SshResult<()> {
    let shell = state.shell(&shell_id)?;
    // xterm.js emits some legacy mouse reports as "binary" strings where every
    // char is one raw byte (code points 0..=255) - those must not be UTF-8 encoded.
    let bytes: Vec<u8> = if binary.unwrap_or(false) {
        data.chars().map(|c| c as u32 as u8).collect()
    } else {
        data.into_bytes()
    };
    shell.writer.data_bytes(bytes).await.map_err(err)
}

#[tauri::command]
pub async fn shell_resize(
    state: State<'_, SshState>,
    shell_id: String,
    cols: u32,
    rows: u32,
    pixel_width: Option<u32>,
    pixel_height: Option<u32>,
) -> SshResult<()> {
    let shell = state.shell(&shell_id)?;
    shell
        .writer
        .window_change(
            cols.max(10),
            rows.max(4),
            pixel_width.unwrap_or(0),
            pixel_height.unwrap_or(0),
        )
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn shell_close(state: State<'_, SshState>, shell_id: String) -> SshResult<()> {
    let shell = state.shells.lock().unwrap().remove(&shell_id);
    if let Some(shell) = shell {
        let _ = shell.writer.eof().await;
        let _ = shell.writer.close().await;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// SFTP
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, SshState>,
    id: String,
    path: String,
) -> SshResult<Vec<FileEntry>> {
    let sftp = state.connection(&id)?.sftp().await?;
    ssh::list_dir(&sftp, &path).await
}

#[tauri::command]
pub async fn sftp_realpath(
    state: State<'_, SshState>,
    id: String,
    path: String,
) -> SshResult<String> {
    let sftp = state.connection(&id)?.sftp().await?;
    sftp.canonicalize(path).await.map_err(err)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatResult {
    is_dir: bool,
    size: u64,
    mtime: Option<u32>,
    permissions: Option<u32>,
}

#[tauri::command]
pub async fn sftp_stat(
    state: State<'_, SshState>,
    id: String,
    path: String,
) -> SshResult<StatResult> {
    let sftp = state.connection(&id)?.sftp().await?;
    let m = sftp.metadata(path).await.map_err(err)?;
    Ok(StatResult {
        is_dir: m.file_type().is_dir(),
        size: m.size.unwrap_or(0),
        mtime: m.mtime,
        permissions: m.permissions,
    })
}

/// Reads a whole file and returns it as raw bytes (`ArrayBuffer` in JS).
#[tauri::command]
pub async fn sftp_read(
    state: State<'_, SshState>,
    id: String,
    path: String,
    max_bytes: Option<u64>,
) -> SshResult<Response> {
    let sftp = state.connection(&id)?.sftp().await?;
    if let Some(max) = max_bytes {
        let meta = sftp.metadata(path.as_str()).await.map_err(err)?;
        if meta.size.unwrap_or(0) > max {
            return Err(format!(
                "Datei ist zu groß ({} Bytes, Limit {max})",
                meta.size.unwrap_or(0)
            ));
        }
    }
    let data = sftp.read(path).await.map_err(err)?;
    Ok(Response::new(data))
}

/// Writes raw bytes. The path is passed URI-encoded in the `x-path` header and
/// the connection id in `x-id`, the body is the file content.
#[tauri::command]
pub async fn sftp_write(state: State<'_, SshState>, request: Request<'_>) -> SshResult<()> {
    let header = |name: &str| -> SshResult<String> {
        let raw = request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| format!("Header {name} fehlt"))?;
        Ok(percent_decode(raw))
    };
    let id = header("x-id")?;
    let path = header("x-path")?;
    let body = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(v) => {
            serde_json::from_value::<Vec<u8>>(v.clone()).map_err(err)?
        }
    };
    let sftp = state.connection(&id)?.sftp().await?;
    sftp.write(path, &body).await.map_err(err)
}

#[tauri::command]
pub async fn sftp_mkdir(state: State<'_, SshState>, id: String, path: String) -> SshResult<()> {
    let sftp = state.connection(&id)?.sftp().await?;
    sftp.create_dir(path).await.map_err(err)
}

#[tauri::command]
pub async fn sftp_create_file(
    state: State<'_, SshState>,
    id: String,
    path: String,
) -> SshResult<()> {
    let sftp = state.connection(&id)?.sftp().await?;
    if sftp.try_exists(path.as_str()).await.map_err(err)? {
        return Err("Datei existiert bereits".into());
    }
    sftp.write(path, &[]).await.map_err(err)
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, SshState>,
    id: String,
    from: String,
    to: String,
) -> SshResult<()> {
    let sftp = state.connection(&id)?.sftp().await?;
    sftp.rename(from, to).await.map_err(err)
}

#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, SshState>,
    id: String,
    path: String,
    mode: u32,
) -> SshResult<()> {
    let sftp = state.connection(&id)?.sftp().await?;
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(mode & 0o7777);
    sftp.set_metadata(path, attrs).await.map_err(err)
}

/// Deletes files or whole directory trees. Directory trees are removed with
/// `rm -rf` via exec because that is orders of magnitude faster than walking
/// the tree over SFTP; plain files go through SFTP.
#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, SshState>,
    id: String,
    paths: Vec<String>,
) -> SshResult<()> {
    let conn = state.connection(&id)?;
    let sftp = conn.sftp().await?;
    for path in paths {
        if path == "/" || path.is_empty() {
            return Err("Das Wurzelverzeichnis wird nicht gelöscht".into());
        }
        let meta = sftp.symlink_metadata(path.as_str()).await.map_err(err)?;
        if meta.file_type().is_dir() {
            let out = ssh::exec(
                &conn,
                &format!("rm -rf -- {}", ssh::sh_quote(&path)),
                120_000,
            )
            .await?;
            if out.code.unwrap_or(1) != 0 {
                return Err(format!("Löschen fehlgeschlagen: {}", out.stderr.trim()));
            }
        } else {
            sftp.remove_file(path).await.map_err(err)?;
        }
    }
    Ok(())
}

/// Copies files/directories on the server (`cp -a`).
#[tauri::command]
pub async fn sftp_copy(
    state: State<'_, SshState>,
    id: String,
    paths: Vec<String>,
    target_dir: String,
) -> SshResult<()> {
    let conn = state.connection(&id)?;
    let sources: Vec<String> = paths.iter().map(|p| ssh::sh_quote(p)).collect();
    let cmd = format!(
        "cp -a -- {} {}",
        sources.join(" "),
        ssh::sh_quote(&target_dir)
    );
    let out = ssh::exec(&conn, &cmd, 300_000).await?;
    if out.code.unwrap_or(1) != 0 {
        return Err(format!("Kopieren fehlgeschlagen: {}", out.stderr.trim()));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Keys and local storage
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedKey {
    private_key: String,
    public_key: String,
    fingerprint: String,
}

/// Generates a fresh Ed25519 key pair in OpenSSH format (like `ssh-keygen -t ed25519`).
#[tauri::command]
pub async fn key_generate(comment: Option<String>) -> SshResult<GeneratedKey> {
    let mut rng = rand::rng();
    let mut key = PrivateKey::random(&mut rng, Algorithm::Ed25519).map_err(err)?;
    key.set_comment(comment.unwrap_or_else(|| "mobile-ssh".into()));
    let private_key = key.to_openssh(LineEnding::LF).map_err(err)?.to_string();
    let public_key = key.public_key().to_openssh().map_err(err)?;
    let fingerprint = key
        .public_key()
        .fingerprint(russh::keys::HashAlg::Sha256)
        .to_string();
    Ok(GeneratedKey {
        private_key,
        public_key,
        fingerprint,
    })
}

/// Derives the public key (to copy into `authorized_keys`) from a private key.
#[tauri::command]
pub async fn key_public(private_key: String, passphrase: Option<String>) -> SshResult<String> {
    let key = russh::keys::decode_secret_key(
        private_key.trim(),
        passphrase.as_deref().filter(|p| !p.is_empty()),
    )
    .map_err(err)?;
    key.public_key().to_openssh().map_err(err)
}

const STORE_NAMES: &[&str] = &["profiles", "known_hosts", "keys", "settings", "history"];

fn store_path(app: &AppHandle, name: &str) -> SshResult<std::path::PathBuf> {
    if !STORE_NAMES.contains(&name) {
        return Err(format!("Unbekannter Speicher: {name}"));
    }
    let dir = app.path().app_data_dir().map_err(err)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir.join(format!("{name}.json")))
}

/// Tiny JSON document store in the app's private data directory.
#[tauri::command]
pub async fn store_get(app: AppHandle, name: String) -> SshResult<Option<serde_json::Value>> {
    let path = store_path(&app, &name)?;
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(serde_json::from_str(&s).ok()),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub async fn store_set(app: AppHandle, name: String, value: serde_json::Value) -> SshResult<()> {
    let path = store_path(&app, &name)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&value).map_err(err)?).map_err(err)?;
    std::fs::rename(tmp, path).map_err(err)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::percent_decode;

    #[test]
    fn decodes_percent_encoding() {
        assert_eq!(percent_decode("%2Fhome%2Fa%20b%C3%A4"), "/home/a bä");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("bad%zz"), "bad%zz");
    }
}
