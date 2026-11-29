//! Integration test against a real SSH server.
//!
//! Runs only when `MSSH_TEST_HOST` is set, e.g.
//! `MSSH_TEST_HOST=127.0.0.1 MSSH_TEST_PORT=2222 MSSH_TEST_USER=tester MSSH_TEST_PASSWORD=secret cargo test --test live_server`

use mobile_ssh_lib::ssh::{self, AuthMethod, ConnectRequest};

fn request(accept: Option<String>) -> Option<ConnectRequest> {
    let host = std::env::var("MSSH_TEST_HOST").ok()?;
    Some(ConnectRequest {
        host,
        port: std::env::var("MSSH_TEST_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(22),
        username: std::env::var("MSSH_TEST_USER").unwrap_or_else(|_| "root".into()),
        auth: AuthMethod::Password {
            password: std::env::var("MSSH_TEST_PASSWORD").unwrap_or_default(),
        },
        accept_host_key: accept,
        known_host_key: None,
    })
}

#[tokio::test]
async fn connect_exec_and_sftp_roundtrip() {
    let Some(req) = request(None) else {
        eprintln!("MSSH_TEST_HOST not set, skipping");
        return;
    };

    // 1. Unknown host key must be rejected with a machine readable error.
    let err = match ssh::connect(req).await {
        Ok(_) => panic!("unknown host key must not be accepted silently"),
        Err(e) => e,
    };
    assert!(err.starts_with("HOSTKEY|unknown|SHA256:"), "{err}");
    let fingerprint = err.split('|').nth(2).unwrap().to_string();

    // 2. Accepting the fingerprint connects.
    let (conn, info) = ssh::connect(request(Some(fingerprint.clone())).unwrap())
        .await
        .expect("connect");
    assert_eq!(info.host_key, fingerprint);
    assert!(info.home.starts_with('/'), "home {}", info.home);

    // 3. exec
    let out = ssh::exec(&conn, "echo hello && echo oops >&2; exit 3", 5_000)
        .await
        .unwrap();
    assert_eq!(out.stdout.trim(), "hello");
    assert_eq!(out.stderr.trim(), "oops");
    assert_eq!(out.code, Some(3));

    // 4. SFTP write / list / read / delete
    let sftp = conn.sftp().await.unwrap();
    let dir = ssh::join_path(&info.home, "mssh-test dir");
    let _ = ssh::exec(&conn, &format!("rm -rf {}", ssh::sh_quote(&dir)), 5_000).await;
    sftp.create_dir(dir.as_str()).await.unwrap();
    let file = ssh::join_path(&dir, "hällo.txt");
    sftp.write(file.as_str(), "Grüße\n".as_bytes())
        .await
        .unwrap();
    let entries = ssh::list_dir(&sftp, &dir).await.unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "hällo.txt");
    assert_eq!(entries[0].kind, "file");
    assert_eq!(
        sftp.read(file.as_str()).await.unwrap(),
        "Grüße\n".as_bytes()
    );
    let out = ssh::exec(&conn, &format!("rm -rf -- {}", ssh::sh_quote(&dir)), 5_000)
        .await
        .unwrap();
    assert_eq!(out.code, Some(0));

    ssh::disconnect(&conn).await;
}
