//! Keeps SSH sessions alive while the app is in the background.
//!
//! On Android an app without a foreground service is frozen or killed shortly
//! after it leaves the screen, which tears down every TCP connection. While at
//! least one session exists we therefore run a foreground service with a
//! persistent notification (like Termux or JuiceSSH do). The Kotlin side lives
//! in `android-overrides/` and is copied into the generated Android project in
//! CI. On every other platform this module does nothing.

use std::sync::Mutex;

use serde::Serialize;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime};

use crate::ssh::SshState;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAliveStatus {
    /// Number of open sessions (0 stops the service).
    pub count: usize,
    /// Sessions whose connection dropped (waiting for a reconnect).
    pub lost: usize,
    /// Notification text, e.g. `root@server, pi@raspberry`.
    pub text: String,
    /// Hold a partial wake lock + Wi-Fi lock so the CPU and radio stay reachable.
    pub keep_awake: bool,
}

struct KeepAlive<R: Runtime> {
    /// Updates go to one worker thread, in order: `run_mobile_plugin` blocks
    /// until Kotlin answered, which must not happen on the async runtime.
    #[cfg(target_os = "android")]
    tx: Mutex<std::sync::mpsc::Sender<KeepAliveStatus>>,
    _marker: std::marker::PhantomData<fn() -> R>,
    keep_awake: Mutex<bool>,
    last: Mutex<Option<KeepAliveStatus>>,
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("keepalive")
        .setup(|app, _api| {
            #[cfg(target_os = "android")]
            let tx = {
                let handle =
                    _api.register_android_plugin("com.hakenadu.mobilessh", "KeepAlivePlugin")?;
                let (tx, rx) = std::sync::mpsc::channel::<KeepAliveStatus>();
                std::thread::spawn(move || {
                    for status in rx {
                        if let Err(e) =
                            handle.run_mobile_plugin::<serde_json::Value>("update", status)
                        {
                            log::warn!("keepalive service update failed: {e}");
                        }
                    }
                });
                Mutex::new(tx)
            };
            app.manage(KeepAlive::<R> {
                #[cfg(target_os = "android")]
                tx,
                _marker: std::marker::PhantomData,
                keep_awake: Mutex::new(true),
                last: Mutex::new(None),
            });
            Ok(())
        })
        .build()
}

pub fn set_keep_awake<R: Runtime>(app: &AppHandle<R>, keep_awake: bool) {
    if let Some(ka) = app.try_state::<KeepAlive<R>>() {
        *ka.keep_awake.lock().unwrap() = keep_awake;
    }
    refresh(app);
}

/// Builds the notification text: up to three `user@host` labels.
pub fn describe(labels: &[String]) -> String {
    let mut text = labels
        .iter()
        .take(3)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if labels.len() > 3 {
        text.push_str(&format!(" +{}", labels.len() - 3));
    }
    text
}

/// Starts, updates or stops the foreground service to match the open sessions.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let Some(ka) = app.try_state::<KeepAlive<R>>() else {
        return;
    };
    let Some(state) = app.try_state::<SshState>() else {
        return;
    };
    let (count, lost) = state.connection_counts();
    let mut labels: Vec<String> = state
        .sessions
        .lock()
        .unwrap()
        .values()
        .map(|s| format!("{}@{}", s.request.username, s.request.host))
        .collect();
    labels.sort();
    let status = KeepAliveStatus {
        count,
        lost,
        text: describe(&labels),
        keep_awake: *ka.keep_awake.lock().unwrap(),
    };
    {
        let mut last = ka.last.lock().unwrap();
        if last.as_ref() == Some(&status) {
            return;
        }
        *last = Some(status.clone());
    }
    #[cfg(target_os = "android")]
    let _ = ka.tx.lock().unwrap().send(status);
    #[cfg(not(target_os = "android"))]
    log::debug!("keepalive: {status:?}");
}

#[cfg(test)]
mod tests {
    use super::describe;

    #[test]
    fn describes_sessions() {
        let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(describe(&l(&[])), "");
        assert_eq!(describe(&l(&["a@x", "b@y"])), "a@x, b@y");
        assert_eq!(describe(&l(&["a", "b", "c", "d", "e"])), "a, b, c +2");
    }
}
