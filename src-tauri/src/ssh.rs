//! SSH / SFTP core built on `russh`.
//!
//! Everything that needs raw TCP sockets lives here, so the very same code runs
//! on Android, iOS, Windows, macOS and Linux. The web UI only talks to this
//! module through Tauri commands (see `commands.rs`).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handle, KeyboardInteractiveAuthResponse, Msg};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key};
use russh::{ChannelMsg, ChannelWriteHalf, Disconnect};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;

/// Errors are sent to the UI as plain strings. Host key problems use a
/// machine readable prefix so the UI can show a proper trust dialog.
pub type SshResult<T> = Result<T, String>;

pub fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Debug, Clone, Deserialize)]
// `rename_all` only renames the variant tags; the fields inside the
// variants (e.g. `privateKey`) need `rename_all_fields` as well.
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum AuthMethod {
    Password {
        password: String,
    },
    Key {
        private_key: String,
        passphrase: Option<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectRequest {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethod,
    /// Fingerprint the user explicitly confirmed in the trust dialog.
    pub accept_host_key: Option<String>,
    /// Fingerprint stored from an earlier connection (known hosts).
    pub known_host_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResponse {
    pub id: String,
    pub host_key: String,
    pub host_key_algorithm: String,
    pub home: String,
}

/// Host key verification state shared between the russh handler and the
/// connect routine.
#[derive(Default)]
struct HostKeySeen {
    fingerprint: String,
    algorithm: String,
}

pub struct ClientHandler {
    known: Option<String>,
    accept: Option<String>,
    seen: Arc<Mutex<HostKeySeen>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let (fp, alg) = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => (
                key.fingerprint(HashAlg::Sha256).to_string(),
                key.algorithm().to_string(),
            ),
            PublicKeyOrCertificate::Certificate(cert) => (
                cert.public_key().fingerprint(HashAlg::Sha256).to_string(),
                cert.algorithm().to_string(),
            ),
        };
        {
            let mut seen = self.seen.lock().unwrap();
            seen.fingerprint = fp.clone();
            seen.algorithm = alg;
        }
        let trusted_known = self.known.as_deref() == Some(fp.as_str());
        let trusted_now = self.accept.as_deref() == Some(fp.as_str());
        Ok(trusted_known || trusted_now)
    }
}

pub struct Connection {
    pub handle: Handle<ClientHandler>,
    sftp: OnceCell<Arc<SftpSession>>,
    /// Set once the UI was told that this connection dropped.
    pub lost_reported: AtomicBool,
}

impl Connection {
    pub async fn sftp(&self) -> SshResult<Arc<SftpSession>> {
        self.sftp
            .get_or_try_init(|| async {
                let channel = self.handle.channel_open_session().await.map_err(err)?;
                channel.request_subsystem(true, "sftp").await.map_err(err)?;
                let sftp = SftpSession::new(channel.into_stream()).await.map_err(err)?;
                Ok::<_, String>(Arc::new(sftp))
            })
            .await
            .cloned()
    }

    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }
}

/// What is needed to restore the UI after the WebView was recreated (Android
/// destroys the activity in the background) and to reconnect after the
/// network dropped. Lives as long as the session, independent of `Connection`.
pub struct SessionInfo {
    pub request: ConnectRequest,
    /// Opaque UI data (profile id, display name ...), handed back on restore.
    pub meta: serde_json::Value,
    pub home: String,
    pub host_key: String,
    pub host_key_algorithm: String,
}

/// Receives terminal output; returns `false` once the receiver is gone.
pub type OutputSink = Box<dyn Fn(&[u8]) -> bool + Send>;

/// Size of the per-shell scrollback kept on the native side for re-attaching.
pub const SHELL_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Default)]
pub struct ShellOutput {
    buffer: VecDeque<u8>,
    sink: Option<OutputSink>,
    /// `Some(code)` once the remote shell exited.
    pub exit: Option<Option<u32>>,
}

impl ShellOutput {
    /// Keeps the tail of the output and forwards it to the attached UI, if any.
    pub fn push(&mut self, data: &[u8]) {
        if data.len() >= SHELL_BUFFER_BYTES {
            self.buffer.clear();
            self.buffer.extend(&data[data.len() - SHELL_BUFFER_BYTES..]);
        } else {
            let overflow = (self.buffer.len() + data.len()).saturating_sub(SHELL_BUFFER_BYTES);
            self.buffer.drain(..overflow);
            self.buffer.extend(data);
        }
        if let Some(sink) = &self.sink {
            if !sink(data) {
                self.sink = None;
            }
        }
    }

    /// Buffered output for a re-attaching terminal. Starts after the first
    /// line break when the buffer was truncated, so the replay does not begin
    /// in the middle of an escape sequence or a UTF-8 character.
    pub fn snapshot(&self) -> Vec<u8> {
        let (a, b) = self.buffer.as_slices();
        let mut out = Vec::with_capacity(self.buffer.len());
        out.extend_from_slice(a);
        out.extend_from_slice(b);
        if self.buffer.len() >= SHELL_BUFFER_BYTES {
            if let Some(nl) = out.iter().position(|&c| c == b'\n') {
                out.drain(..=nl);
            }
        }
        out
    }

    /// Replays the buffer to `sink` and makes it the new receiver (atomically,
    /// so no output is lost or duplicated in between).
    pub fn attach(&mut self, sink: OutputSink) {
        let snapshot = self.snapshot();
        if snapshot.is_empty() || sink(&snapshot) {
            self.sink = Some(sink);
        }
    }

    pub fn detach(&mut self) {
        self.sink = None;
    }
}

pub struct Shell {
    pub connection_id: String,
    pub writer: ChannelWriteHalf<Msg>,
    /// Creation order, so restored tabs keep their order.
    pub seq: u64,
    pub output: Mutex<ShellOutput>,
}

#[derive(Default)]
pub struct SshState {
    pub connections: Mutex<HashMap<String, Arc<Connection>>>,
    pub sessions: Mutex<HashMap<String, SessionInfo>>,
    pub shells: Mutex<HashMap<String, Arc<Shell>>>,
    pub shell_seq: AtomicU64,
}

impl SshState {
    pub fn connection(&self, id: &str) -> SshResult<Arc<Connection>> {
        self.connections
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Verbindung nicht gefunden (getrennt?)".to_string())
    }

    pub fn shell(&self, id: &str) -> SshResult<Arc<Shell>> {
        self.shells
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| "Terminal-Sitzung nicht gefunden".to_string())
    }

    /// (all sessions, sessions whose connection dropped)
    pub fn connection_counts(&self) -> (usize, usize) {
        let conns = self.connections.lock().unwrap();
        let lost = conns.values().filter(|c| c.is_closed()).count();
        (conns.len(), lost)
    }
}

pub async fn connect(req: ConnectRequest) -> SshResult<(Connection, ConnectResponse)> {
    let config = Arc::new(client::Config {
        // Mobile networks drop idle TCP connections quickly: keep them alive.
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 4,
        nodelay: true,
        ..Default::default()
    });

    let seen = Arc::new(Mutex::new(HostKeySeen::default()));
    let handler = ClientHandler {
        known: req.known_host_key.clone(),
        accept: req.accept_host_key.clone(),
        seen: seen.clone(),
    };

    let addr = (req.host.as_str(), req.port);
    let connect = client::connect(config, addr, handler);
    let result = tokio::time::timeout(Duration::from_secs(20), connect)
        .await
        .map_err(|_| "Zeitüberschreitung beim Verbinden".to_string())?;

    let mut handle = match result {
        Ok(h) => h,
        Err(russh::Error::UnknownKey) => {
            let seen = seen.lock().unwrap();
            // HOSTKEY|<state>|<fingerprint>|<algorithm>
            let state = if req.known_host_key.is_some() {
                "changed"
            } else {
                "unknown"
            };
            return Err(format!(
                "HOSTKEY|{state}|{}|{}",
                seen.fingerprint, seen.algorithm
            ));
        }
        Err(e) => return Err(format!("Verbindung fehlgeschlagen: {e}")),
    };

    authenticate(&mut handle, &req).await?;

    let (fingerprint, algorithm) = {
        let seen = seen.lock().unwrap();
        (seen.fingerprint.clone(), seen.algorithm.clone())
    };

    let connection = Connection {
        handle,
        sftp: OnceCell::new(),
        lost_reported: AtomicBool::new(false),
    };

    // Resolve the home directory via SFTP (also warms up the SFTP channel).
    let home = match connection.sftp().await {
        Ok(sftp) => sftp.canonicalize(".").await.unwrap_or_else(|_| "/".into()),
        Err(_) => "/".into(),
    };

    let response = ConnectResponse {
        id: uuid::Uuid::new_v4().to_string(),
        host_key: fingerprint,
        host_key_algorithm: algorithm,
        home,
    };
    Ok((connection, response))
}

async fn authenticate(handle: &mut Handle<ClientHandler>, req: &ConnectRequest) -> SshResult<()> {
    match &req.auth {
        AuthMethod::Password { password } => {
            let res = handle
                .authenticate_password(&req.username, password)
                .await
                .map_err(err)?;
            if res.success() {
                return Ok(());
            }
            // Many servers only allow keyboard-interactive for passwords.
            let mut resp = handle
                .authenticate_keyboard_interactive_start(&req.username, None::<String>)
                .await
                .map_err(err)?;
            for _ in 0..5 {
                match resp {
                    KeyboardInteractiveAuthResponse::Success => return Ok(()),
                    KeyboardInteractiveAuthResponse::Failure { .. } => break,
                    KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                        let answers = prompts.iter().map(|_| password.clone()).collect();
                        resp = handle
                            .authenticate_keyboard_interactive_respond(answers)
                            .await
                            .map_err(err)?;
                    }
                }
            }
            Err("Anmeldung fehlgeschlagen: Benutzername oder Passwort falsch".into())
        }
        AuthMethod::Key {
            private_key,
            passphrase,
        } => {
            let key = decode_secret_key(
                private_key.trim(),
                passphrase.as_deref().filter(|p| !p.is_empty()),
            )
            .map_err(|e| format!("Privater Schlüssel ungültig: {e}"))?;
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(err)?
                .flatten();
            let res = handle
                .authenticate_publickey(
                    &req.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await
                .map_err(err)?;
            if res.success() {
                Ok(())
            } else {
                Err("Anmeldung mit Schlüssel abgelehnt".into())
            }
        }
    }
}

pub async fn disconnect(conn: &Connection) {
    if let Some(sftp) = conn.sftp.get() {
        let _ = sftp.close().await;
    }
    let _ = conn
        .handle
        .disconnect(Disconnect::ByApplication, "bye", "en")
        .await;
}

/// Output of a non-interactive command.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<u32>,
}

pub async fn exec(conn: &Connection, command: &str, timeout_ms: u64) -> SshResult<ExecOutput> {
    let mut channel = conn.handle.channel_open_session().await.map_err(err)?;
    channel.exec(true, command).await.map_err(err)?;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut code = None;
    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                ChannelMsg::Close => break,
                _ => {}
            }
            // Protect the UI from runaway output (e.g. `compgen -c` on huge PATHs).
            if stdout.len() > 8 * 1024 * 1024 {
                break;
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_millis(timeout_ms.max(500)), collect).await;
    let _ = channel.close().await;
    Ok(ExecOutput {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        code,
    })
}

// ---------------------------------------------------------------------------
// SFTP helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    /// "dir" | "file" | "symlink" | "other"
    pub kind: &'static str,
    /// For symlinks: whether the target is a directory.
    pub target_is_dir: bool,
    pub size: u64,
    pub mtime: Option<u32>,
    pub permissions: Option<u32>,
    pub user: Option<String>,
    pub group: Option<String>,
}

pub fn join_path(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

pub async fn list_dir(sftp: &SftpSession, path: &str) -> SshResult<Vec<FileEntry>> {
    let mut out = Vec::new();
    let entries = sftp.read_dir(path).await.map_err(err)?;
    for entry in entries {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = entry.metadata();
        let ft = entry.file_type();
        let kind = if ft.is_dir() {
            "dir"
        } else if ft.is_symlink() {
            "symlink"
        } else if ft.is_file() {
            "file"
        } else {
            "other"
        };
        let full = join_path(path, &name);
        let mut target_is_dir = false;
        if kind == "symlink" {
            if let Ok(target) = sftp.metadata(full.as_str()).await {
                target_is_dir = target.file_type().is_dir();
            }
        }
        out.push(FileEntry {
            name,
            path: full,
            kind,
            target_is_dir,
            size: meta.size.unwrap_or(0),
            mtime: meta.mtime,
            permissions: meta.permissions,
            user: meta.user.clone(),
            group: meta.group.clone(),
        });
    }
    Ok(out)
}

/// POSIX shell quoting for paths we hand to `exec`.
pub fn sh_quote(s: &str) -> String {
    shell_escape::unix::escape(s.into()).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collecting_sink() -> (OutputSink, Arc<Mutex<Vec<u8>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        (
            Box::new(move |d: &[u8]| {
                g.lock().unwrap().extend_from_slice(d);
                true
            }),
            got,
        )
    }

    #[test]
    fn shell_output_replays_buffer_on_attach_and_then_streams() {
        let mut out = ShellOutput::default();
        out.push(b"hello ");
        out.push(b"world");
        let (sink, got) = collecting_sink();
        out.attach(sink);
        assert_eq!(&*got.lock().unwrap(), b"hello world");
        out.push(b"!");
        assert_eq!(&*got.lock().unwrap(), b"hello world!");
        // A second UI (recreated WebView) takes over; the first one gets nothing more.
        let (sink2, got2) = collecting_sink();
        out.attach(sink2);
        out.push(b"?");
        assert_eq!(&*got.lock().unwrap(), b"hello world!");
        assert_eq!(&*got2.lock().unwrap(), b"hello world!?");
    }

    #[test]
    fn shell_output_keeps_only_the_tail_and_starts_at_a_line() {
        let mut out = ShellOutput::default();
        out.push(&vec![b'a'; SHELL_BUFFER_BYTES - 3]);
        out.push(b"\x1b[3");
        out.push(b"1mline\nrest");
        let snap = out.snapshot();
        assert_eq!(snap, b"rest");
        // One huge chunk.
        let mut big = vec![b'x'; SHELL_BUFFER_BYTES * 2];
        big[SHELL_BUFFER_BYTES * 2 - 10] = b'\n';
        out.push(&big);
        assert_eq!(out.snapshot().len(), 9);
    }

    #[test]
    fn dead_sink_is_dropped() {
        let mut out = ShellOutput::default();
        out.attach(Box::new(|_| false));
        out.push(b"x");
        assert!(out.sink.is_none());
    }

    /// The exact JSON shapes the Angular UI sends (see `core/models.ts`).
    #[test]
    fn deserializes_connect_requests_from_the_ui() {
        let key: ConnectRequest = serde_json::from_str(
            r#"{"host":"h","port":22,"username":"u",
                "auth":{"kind":"key","privateKey":"PRIV","passphrase":"pw"},
                "knownHostKey":null,"acceptHostKey":"SHA256:x"}"#,
        )
        .unwrap();
        match key.auth {
            AuthMethod::Key {
                private_key,
                passphrase,
            } => {
                assert_eq!(private_key, "PRIV");
                assert_eq!(passphrase.as_deref(), Some("pw"));
            }
            other => panic!("expected key auth, got {other:?}"),
        }
        assert_eq!(key.accept_host_key.as_deref(), Some("SHA256:x"));

        // Passphrase omitted (key without passphrase).
        let key: ConnectRequest = serde_json::from_str(
            r#"{"host":"h","port":22,"username":"u","auth":{"kind":"key","privateKey":"PRIV"}}"#,
        )
        .unwrap();
        assert!(matches!(
            key.auth,
            AuthMethod::Key {
                passphrase: None,
                ..
            }
        ));

        let pw: ConnectRequest = serde_json::from_str(
            r#"{"host":"h","port":2222,"username":"u","auth":{"kind":"password","password":"s"}}"#,
        )
        .unwrap();
        assert!(matches!(pw.auth, AuthMethod::Password { ref password } if password == "s"));
    }
}
